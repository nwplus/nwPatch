import {
  BASELINE_MAX_BYTES,
  BASELINE_MAX_FILES,
  baselinePathOk,
  slackText,
} from "@nwplus/hotfix-targets/shared";
import type { Hono } from "hono";
import type { Deps } from "./app.ts";
import { BASELINE_TTL_S, baselineKey } from "./blobs.ts";
import type { Grant, Ticket } from "./store.ts";

// The fix job's VM runs the agent and the target's code, so it holds no secrets at all. It trades
// its GitHub OIDC token for a grant that works for one ticket, while it's running, until the job's
// time limit, up to the job's budget: read its inputs, stream its Slack files, call Anthropic,
// post screenshots, hand back its result.

export type OidcConfig = {
  audience: string;
  repo: string;
  ref: string;
  workflow: string;
  jwksUrl?: string;
  // The ticket workflow's dispatches when unset. The canary also runs on a schedule.
  events?: string[];
};

export type ProxyConfig = { models: string[]; maxTokens: number };

export type Claims = {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  repository: string;
  ref: string;
  workflow_ref: string;
  job_workflow_ref?: string;
  event_name: string;
  run_id: string;
  run_attempt?: string;
  runner_environment?: string;
};

// The fix job's 90 minutes, plus 5.
export const GRANT_MS = (90 + 5) * 60_000;
const ISSUER = "https://token.actions.githubusercontent.com";
const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
const b64urlBytes = (s: string) =>
  Uint8Array.from(
    atob(
      s
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(Math.ceil(s.length / 4) * 4, "="),
    ),
    (c) => c.charCodeAt(0),
  );
const b64urlJson = <T>(s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as T;

type Jwk = JsonWebKey & { kid: string };
type JwksCache = { at: number; keys: Jwk[] };

// Cached for an hour. An unknown kid refetches, but at most once every 5 minutes.
async function findKey(d: Deps, url: string, kid: string) {
  const cached = JSON.parse((await d.store.getSetting("oidc_jwks")) ?? "null") as JwksCache | null;
  const hit = cached?.keys.find((k) => k.kid === kid);
  const age = cached ? Date.now() - cached.at : Number.POSITIVE_INFINITY;
  if (hit && age < 3_600_000) return hit;
  if (cached && !hit && age < 300_000) return undefined;
  const res = await (d.fetcher ?? fetch)(url);
  if (!res.ok) return hit;
  const keys = ((await res.json()) as { keys: Jwk[] }).keys;
  await d.store.setSetting("oidc_jwks", JSON.stringify({ at: Date.now(), keys }));
  return keys.find((k) => k.kid === kid);
}

// RS256 against GitHub's published keys, then the claims that pin it to this repo's ticket workflow on main.
export async function verifyOidc(d: Deps, jwt: string, cfg: OidcConfig, now = Date.now() / 1000) {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg: string; kid: string };
  let claims: Claims;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    return null;
  }
  if (header.alg !== "RS256") return null;
  const jwk = await findKey(d, cfg.jwksUrl ?? `${ISSUER}/.well-known/jwks`, header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlBytes(sig),
    enc.encode(`${h}.${p}`),
  );
  if (!ok) return null;

  const workflow = `${cfg.repo}/.github/workflows/${cfg.workflow}@${cfg.ref}`;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const checks = [
    claims.iss === ISSUER,
    aud.includes(cfg.audience),
    claims.exp > now,
    (claims.nbf ?? 0) <= now + 60,
    claims.repository === cfg.repo,
    claims.ref === cfg.ref,
    claims.workflow_ref === workflow,
    (claims.job_workflow_ref ?? workflow) === workflow,
    (cfg.events ?? ["repository_dispatch", "workflow_dispatch"]).includes(claims.event_name),
    !!claims.run_id,
    (claims.runner_environment ?? "github-hosted") === "github-hosted",
  ];
  return checks.every(Boolean) ? claims : null;
}

// $ per million tokens. Unknown models get the most expensive rate. Cache writes are the 1 hour kind.
const PRICES: Record<string, [input: number, output: number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};
const TOP: [number, number] = [8, 40];
export const priceOf = (model: string | undefined) => (model && PRICES[model]) || TOP;

type Usage = { input: number; output: number; cacheWrite: number; cacheRead: number };
const FIELDS: [keyof Usage, RegExp][] = [
  ["input", /"input_tokens":\s*(\d+)/g],
  ["output", /"output_tokens":\s*(\d+)/g],
  ["cacheWrite", /"cache_creation_input_tokens":\s*(\d+)/g],
  ["cacheRead", /"cache_read_input_tokens":\s*(\d+)/g],
];
export const usageCost = (u: Usage, model?: string) => {
  const [inp, out] = priceOf(model);
  return (u.input * inp + u.output * out + u.cacheWrite * inp * 2 + u.cacheRead * inp * 0.05) / 1e6;
};

function readUsage(text: string, u: Usage) {
  for (const [k, re] of FIELDS)
    for (const m of text.matchAll(re)) u[k] = Math.max(u[k], Number(m[1]));
}

// Passes the bytes through untouched. Reads the opening chunks until message_start (model and input
// usage), keeps only the last ~2 KB after that, and parses the final usage once at the end. Whatever
// way the stream ends (done, cancelled, errored) it settles exactly once.
export function metered(body: ReadableStream<Uint8Array>, done: (cost: number | null) => void) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let head = "";
  let headDone = false;
  const tail: Uint8Array[] = [];
  let tailBytes = 0;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    const end = new Uint8Array(tailBytes);
    let at = 0;
    for (const c of tail) {
      end.set(c, at);
      at += c.length;
    }
    const tailText = new TextDecoder().decode(end);
    const u: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
    readUsage(head, u);
    readUsage(tailText, u);
    const model = head.match(/"model":\s*"([^"]+)"/)?.[1];
    // No final usage block (a dropped stream): the caller keeps the whole reservation.
    // message_start's stop_reason is null, so only the final one is a string.
    const final = /"stop_reason":\s*"/.test(tailText);
    done(final ? usageCost(u, model) : null);
  };
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          finish();
          ctl.close();
          return;
        }
        ctl.enqueue(value);
        if (!headDone) {
          head += dec.decode(value, { stream: true });
          headDone = head.includes("message_start")
            ? /"input_tokens"/.test(head)
            : head.length > 8192;
        }
        tail.push(value);
        tailBytes += value.length;
        while (tail.length > 1 && tailBytes - (tail[0]?.length ?? 0) >= 2048)
          tailBytes -= tail.shift()?.length ?? 0;
      } catch (e) {
        finish();
        ctl.error(e);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
}

const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];
const SLACK_FILE_HOSTS =
  /^https:\/\/(files\.slack\.com|[a-z0-9-]+\.slack-edge\.com|slack-files\.com)\//;
type Body = {
  model?: unknown;
  max_tokens?: unknown;
  tools?: { type?: unknown }[];
  mcp_servers?: unknown;
  messages?: unknown;
  speed?: unknown;
  inference_geo?: unknown;
  fallbacks?: unknown;
  thread?: unknown;
};

// The most one image costs on the proxy's models (Opus 5.5's high-res tier caps at 4784), rounded up.
const IMAGE_TOKENS = 5000;

// Base64 screenshots, counted and sized so the reservation can price them apart from their length.
function imageBlocks(v: unknown, depth = 0): { count: number; chars: number } {
  const sum = { count: 0, chars: 0 };
  if (!v || typeof v !== "object" || depth > 8) return sum;
  const b = v as {
    type?: unknown;
    source?: { type?: unknown; data?: unknown } | null;
    content?: unknown;
  };
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = imageBlocks(x, depth + 1);
      sum.count += r.count;
      sum.chars += r.chars;
    }
    return sum;
  }
  if (b.type === "image" && b.source?.type === "base64" && typeof b.source.data === "string") {
    return { count: 1, chars: b.source.data.length };
  }
  return imageBlocks(b.content, depth + 1);
}

export function grantRoutes(app: Hono, d: Deps, fetcher: typeof fetch) {
  const lookup = async (token: string | undefined): Promise<{ g: Grant; t: Ticket } | null> => {
    if (!token || !/^[0-9a-f]{48}$/.test(token)) return null;
    const g = await d.store.getGrant(await sha256(token));
    if (!g || g.revoked || g.expires < Date.now()) return null;
    const t = await d.store.getTicket(g.ticket);
    return t?.state === "running" && t.run_id === g.run_id ? { g, t } : null;
  };
  const bearer = (h: string | undefined) => h?.match(/^Bearer (\S+)$/)?.[1];

  app.post("/oidc/exchange", async (c) => {
    const jwt = bearer(c.req.header("authorization"));
    const claims = jwt ? await verifyOidc(d, jwt, d.oidc) : null;
    if (!claims) return c.text("unauthorized", 401);
    const { ticket_id } = await c.req.json<{ ticket_id?: string }>();
    const t = ticket_id ? await d.store.getTicket(ticket_id) : null;
    if (t?.state !== "running" || !t.inputs) return c.text("ticket isn't prepared", 409);
    // A re-run attempt only gets in once the last attempt's grant is revoked or expired.
    if (await d.store.liveGrants(t.id, Date.now()))
      return c.text("this ticket already has a grant", 409);
    if (!(await d.store.bindRun(String(claims.run_id), t.id)))
      return c.text("this run or ticket is taken", 409);
    const target = d.targets.find((x) => x.id === t.target);
    const token = hex(crypto.getRandomValues(new Uint8Array(24)));
    const grant: Grant = {
      hash: await sha256(token),
      ticket: t.id,
      run_id: String(claims.run_id),
      run_attempt: String(claims.run_attempt ?? "1"),
      expires: Date.now() + GRANT_MS,
      cap: target?.budgets.per_job_usd ?? 3,
      spent: 0,
      uploads_left: 12,
      revoked: 0,
      inflight: 0,
    };
    if (!(await d.store.createGrant(grant)))
      return c.text("this run attempt already has a grant", 409);
    return c.json({ token, expires: grant.expires, cap: grant.cap });
  });

  app.get("/grant/inputs", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    return c.json({ inputs: JSON.parse(x.t.inputs ?? "{}"), spent: x.g.spent, cap: x.g.cap });
  });

  // Only files the prepare job listed, only from Slack, with the bot token the VM never sees.
  // Redirects are followed by hand, only to Slack's file hosts, and never with the token.
  app.get("/grant/files/:n", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const files =
      (JSON.parse(x.t.inputs ?? "{}") as { files?: { url?: string; source?: string }[] }).files ??
      [];
    const f = files[Number(c.req.param("n"))];
    if (f?.source !== "slack" || !f.url || !SLACK_FILE_HOSTS.test(f.url)) return c.notFound();
    let res = await fetcher(f.url, {
      headers: { authorization: `Bearer ${d.secrets.slackToken}` },
      redirect: "manual",
    });
    for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 3; hops++) {
      const next = res.headers.get("location");
      if (!next || !SLACK_FILE_HOSTS.test(next)) return c.text("slack file", 502);
      res = await fetcher(next, { redirect: "manual" });
    }
    if (!res.ok) return c.text("slack file", 502);
    return new Response(res.body, {
      headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
    });
  });

  app.post("/grant/upload/file", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x?.t.channel || !x.t.thread_ts) return c.text("unauthorized", 401);
    if (Number(c.req.header("content-length")) > 8_000_000)
      return c.text("one PNG up to 8 MB", 400);
    const png = new Uint8Array(await c.req.arrayBuffer());
    if (png.length > 8_000_000 || !PNG_MAGIC.every((b, i) => png[i] === b))
      return c.text("one PNG up to 8 MB", 400);
    if (!(await d.store.useUpload(x.g.hash))) return c.text("no uploads left", 429);
    const { upload_url, file_id } = await d.slack.call<{ upload_url: string; file_id: string }>(
      "files.getUploadURLExternal",
      { filename: `shot-${x.g.uploads_left}.png`, length: String(png.length) },
    );
    const res = await fetcher(upload_url, { method: "POST", body: png });
    return res.ok ? c.json({ file_id }) : c.text("upload failed", 502);
  });

  app.post("/grant/upload/complete", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x?.t.channel || !x.t.thread_ts) return c.text("unauthorized", 401);
    const b = await c.req.json<{ files?: { id: string; title: string }[]; comment?: string }>();
    const files = (b.files ?? []).filter((f) => /^F[A-Z0-9]{6,}$/.test(f.id)).slice(0, 6);
    if (!files.length) return c.text("no files", 400);
    // A run posts its shots once, so a grant can't keep posting to the thread.
    if (!(await d.store.lease(`posted:${x.g.hash}`, x.g.expires, Date.now())))
      return c.text("this run already posted its shots", 429);
    await d.slack.call("files.completeUploadExternal", {
      files: files.map((f) => ({ id: f.id, title: slackText(String(f.title)).slice(0, 80) })),
      channel_id: x.t.channel,
      thread_ts: x.t.thread_ts,
      initial_comment: slackText(String(b.comment ?? "")).slice(0, 300),
    });
    return c.body(null, 204);
  });

  // The fix job's hand-off to publish. publish validates it; this only caps the size.
  app.put("/grant/result", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const body = await c.req.text();
    if (body.length > 256 * 1024) return c.text("result over 256 KB", 413);
    await d.store.putResult(x.t.id, body);
    return c.body(null, 204);
  });

  // The GitHub read token prepare minted for a private target. One read, then it's gone.
  app.get("/grant/read-token", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const key = `read_token:${x.t.id}`;
    const token = await d.store.getSetting(key);
    if (!token) return c.notFound();
    await d.store.deleteSetting(key);
    return c.json({ token });
  });

  // The owner's own Claude token, for a run on their plan. The run has to have claimed a press of
  // theirs, which only their click in Slack makes, so nothing else that reaches here gets it. Once per
  // run, for good: a re-run in Actions would be a second run on one press.
  app.get("/grant/plan-token", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const by = await d.store.pressBy(x.t.id, x.g.run_id);
    if (!d.secrets.plan || !by || by !== d.planOwner) return c.text("no press for this run", 403);
    if (!(await d.store.lease(`plan_token:${x.g.run_id}`, Number.MAX_SAFE_INTEGER, Date.now())))
      return c.text("this run already took it", 429);
    return c.json({ token: d.secrets.plan });
  });

  // Where the fix job leaves its re-recorded e2e baselines for publish. KV, capped by count and size.
  app.put("/grant/baselines/*", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const stack = d.targets.find((t) => t.id === x.t.target)?.stack;
    if (!stack) return c.notFound();
    let path: string;
    try {
      const raw = new URL(c.req.url).pathname.slice("/grant/baselines/".length);
      path = decodeURIComponent(raw);
    } catch {
      return c.text("bad path", 400);
    }
    if (!baselinePathOk(path, stack.e2e.baselines)) return c.text("bad baseline path", 400);
    if (Number(c.req.header("content-length")) > BASELINE_MAX_BYTES)
      return c.text("baseline over 10 MiB", 413);
    const png = new Uint8Array(await c.req.arrayBuffer());
    if (png.length > BASELINE_MAX_BYTES) return c.text("baseline over 10 MiB", 413);
    if (!PNG_MAGIC.every((b, i) => png[i] === b)) return c.text("not a PNG", 400);
    // shortcut: read then write, so parallel uploads can overshoot the cap by a few, tighten if it matters.
    const key = `baselines:${x.g.hash}`;
    const count = Number(await d.store.getSetting(key)) || 0;
    if (count >= BASELINE_MAX_FILES) return c.text("too many baselines", 429);
    await d.store.setSetting(key, String(count + 1));
    await d.blobs.put(baselineKey(x.t.id, x.g.run_id, path), png, BASELINE_TTL_S);
    return c.body(null, 204);
  });

  // ANTHROPIC_BASE_URL for the agent. The real key stays here; spend is reserved, then settled.
  app.post("/anthropic/*", async (c) => {
    const url = new URL(c.req.url);
    const path = url.pathname.replace(/^\/anthropic/, "");
    if (path !== "/v1/messages" && path !== "/v1/messages/count_tokens") return c.notFound();
    const x = await lookup(c.req.header("x-api-key") ?? bearer(c.req.header("authorization")));
    const error = (status: 400 | 401 | 403, message: string) =>
      c.json(
        {
          type: "error",
          error: {
            type:
              status === 401
                ? "authentication_error"
                : status === 400
                  ? "invalid_request_error"
                  : "permission_error",
            message,
          },
        },
        status,
      );
    if (!x) return error(401, "no valid hotfix grant");
    // A plan run calls Anthropic with its owner's own token, never through here.
    if (x.t.auth === "subscription") return error(403, "plan runs don't use the club's key");
    const target = d.targets.find((t) => t.id === x.t.target);
    if (!x.t.force && (await d.store.getSetting(`paused:${x.t.target}`)) === "1")
      return error(403, "the bot is paused");

    const text = await c.req.text();
    let body: Body;
    try {
      body = JSON.parse(text) as Body;
    } catch {
      return error(400, "body isn't JSON");
    }
    if (typeof body.model !== "string" || !d.proxy.models.includes(body.model))
      return error(400, "model not allowed");
    // Only the agent's own tools: no server-side web search, code execution or MCP on the club's key.
    if (
      body.mcp_servers ||
      (body.tools ?? []).some((t) => t.type !== undefined && t.type !== "custom")
    ) {
      return error(400, "server tools aren't allowed");
    }
    // Priced past what the reservation sees: fast mode bills 2x and US-only inference 1.1x,
    // fallbacks rerun on other models with their own max_tokens, and a thread sends only the new
    // messages while the whole conversation is billed.
    if (
      (body.speed ?? "standard") !== "standard" ||
      (body.inference_geo ?? "global") !== "global" ||
      body.fallbacks !== undefined ||
      body.thread !== undefined
    ) {
      return error(400, "fields that change the price aren't allowed");
    }
    // A negative one would make the reservation negative and lower the grant's spend.
    if (
      body.max_tokens !== undefined &&
      !(Number.isInteger(body.max_tokens) && Number(body.max_tokens) > 0)
    ) {
      return error(400, "max_tokens must be a positive integer");
    }
    let forward = text;
    let maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : d.proxy.maxTokens;
    if (maxTokens > d.proxy.maxTokens) {
      maxTokens = d.proxy.maxTokens;
      forward = JSON.stringify({ ...body, max_tokens: maxTokens });
    }

    const headers: Record<string, string> = { "x-api-key": d.secrets.anthropic };
    for (const h of ["content-type", "anthropic-version", "anthropic-beta", "accept"]) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const send = () =>
      fetcher(`https://api.anthropic.com${path}${url.search}`, {
        method: "POST",
        headers,
        body: forward,
      });
    if (path !== "/v1/messages") return passThrough(await send());

    const [inp, out] = priceOf(body.model);
    const img = imageBlocks(body.messages);
    const reserved =
      (maxTokens * out + ((forward.length - img.chars) / 3 + img.count * IMAGE_TOKENS) * inp) / 1e6;
    if (
      target &&
      (await d.store.spentToday(target.id)) + reserved > target.budgets.per_day_usd &&
      !x.t.force
    ) {
      return error(403, "today's budget is used up");
    }
    if (!(await d.store.reserve(x.g.hash, reserved)))
      return error(
        403,
        `this job's budget ($${x.g.cap}) is used up, or two calls are already running`,
      );
    // In today's spend from now, so the calls in flight can't all check against the same total.
    await d.store.addCost(x.t.id, x.t.target, reserved);
    let upstream: Response;
    try {
      upstream = await send();
    } catch {
      await d.store.settle(x.g.hash, reserved, 0);
      await d.store.addCost(x.t.id, x.t.target, -reserved);
      // Overloaded, not a bad request: Claude Code waits and retries a 529, and gives up on a 400.
      return Response.json(
        { type: "error", error: { type: "overloaded_error", message: "couldn't reach Anthropic" } },
        { status: 529 },
      );
    }
    // Anthropic doesn't bill errors, so those give the whole reservation back.
    if (!upstream.body || !upstream.ok) {
      await d.store.settle(x.g.hash, reserved, 0);
      await d.store.addCost(x.t.id, x.t.target, -reserved);
      return passThrough(upstream);
    }
    let settle: (cost: number | null) => void = () => {};
    d.defer(
      new Promise<number | null>((r) => {
        settle = r;
      }).then(async (cost) => {
        const charged = cost ?? reserved;
        await d.store.settle(x.g.hash, reserved, charged);
        if (charged !== reserved) await d.store.addCost(x.t.id, x.t.target, charged - reserved);
      }),
    );
    return passThrough(
      upstream,
      metered(upstream.body, (cost) => settle(cost)),
    );
  });
}

function passThrough(upstream: Response, body: ReadableStream | null = upstream.body) {
  const out = new Headers();
  for (const h of ["content-type", "request-id", "retry-after"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(body, { status: upstream.status, headers: out });
}
