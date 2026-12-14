import type { Target } from "@nwplus/hotfix-targets";
import type { Deps } from "../src/app.ts";
import { memoryBlobs } from "../src/blobs.ts";
import { type EnvironmentState, GithubError } from "../src/github.ts";
import type { Slack } from "../src/slack.ts";
import type { NewTicket, Store } from "../src/store.ts";

export const LEAD = "U0LEAD0001";
export const MEMBER = "U0MEMBER01";
export const GUEST = "U0GUEST001";
export const HOTFIX = "C0HOTFIX01";
export const QA = "C0GENERAL1";
export const OUTSIDE = "C0NOTIN001";
export const DESIGNER = "U0DESIGN01";
export const OWNER = "U0OWNER001";
export const OWNER2 = "U0OWNER002";

// Public with a stack, for the API path (Retry, Fix it anyway), which private targets never take.
// Ids are made up, and risk is auto so the tests cover the fix path. noFixes is the same target
// with every area on risk never (tickets only).
export const apiTarget: Target = {
  id: "api-site",
  name: "nwHacks 2027",
  repo: "nwplus/external-templates",
  runner: "actions-public",
  branches: { staging: "nwhacks2027_dev", prod: "nwhacks2027_main" },
  phase: "promote",
  private: false,
  stack: {
    postgres: {
      image:
        "postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67",
      port: 55432,
      user: "seplus",
      password: "seplus",
      db: "seplus",
    },
    setup: ["just migrate"],
    serve: "pnpm turbo dev",
    ready: { api: "http://localhost:4000/ready" },
    generated: [],
    e2e: {
      image:
        "mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe",
      db: "seplus_e2e",
      update: "just e2e-run --update-snapshots=changed",
      verify: "just e2e-run",
      baselines: "e2e/baselines/",
      max_baselines: 10,
    },
  },
  slack: { channels: [HOTFIX], leads: [LEAD] },
  budgets: { per_job_usd: 3, per_day_usd: 40 },
  areas: [
    {
      id: "site",
      paths: ["src/**", "public/**"],
      notes:
        "Styling is Tailwind; use the existing scale and components rather than one-off values.\n",
      risk: "auto",
      kinds: ["site-bug", "design", "content", "opinion"],
      urls: { staging: "https://dev.api-site.example", prod: "https://api-site.example" },
      deploy_workflow: "deploy.yml",
      build: {
        install: "pnpm install --frozen-lockfile",
        checks: ["pnpm run lint", "pnpm run test"],
      },
      max_diff: { files: 8, lines: 200 },
      egress: ["api.example.com", "fonts.googleapis.com", "fonts.gstatic.com"],
      content: {
        cms: "the platform admin: FAQs, sponsors and the application deadline",
        code_fallbacks: ["src/constants/faq.ts"],
        owner: OWNER,
      },
    },
  ],
};
export const target: Target = apiTarget;
export const noFixes: Target = {
  ...target,
  areas: target.areas.map((a) => ({ ...a, risk: "never" as const })),
};

export const newTicket = async (s: Store, t: NewTicket) => (await s.createTicket(t)).ticket;

// A private target with a stack, copied from platform.yaml, for the read token and baselines.
export const privateTarget: Target = { ...apiTarget, id: "platform", private: true };

export type Call = { method: string; args: Record<string, unknown> };

export function fakeSlack(opts: { slowMs?: number } = {}) {
  const calls: Call[] = [];
  const slack: Slack = {
    async call(method, args) {
      calls.push({ method, args });
      if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
      if (method === "users.info") {
        const id = args.user as string;
        return {
          user: { id, is_restricted: id === GUEST, profile: { display_name: `name-${id}` } },
        } as never;
      }
      if (method === "conversations.replies" && args.channel === OUTSIDE)
        throw new Error("slack conversations.replies: not_in_channel");
      if (method === "chat.getPermalink") {
        const p = String(args.message_ts).replace(".", "");
        return { permalink: `https://slack.test/archives/${args.channel}/p${p}` } as never;
      }
      return { ok: true, ts: "1790000000.000100" } as never;
    },
  };
  return { slack, calls };
}

export function makeDeps(store: Store, opts: { slowMs?: number } = {}) {
  const { slack, calls } = fakeSlack(opts);
  const dispatched: { type: string; payload: Record<string, unknown> }[] = [];
  const github = {
    envs: {} as Record<string, EnvironmentState>,
    secrets: {} as Record<string, string>,
    fail: false,
    // Set to make reads throw a GithubError with this status (secretStatus: secret reads only).
    status: 0,
    secretStatus: 0,
  };
  const guard = (secret = false) => {
    const status = github.status || (secret ? github.secretStatus : 0);
    if (status) throw new GithubError(status, `github: ${status}`);
    if (github.fail) throw new Error("github down");
  };
  const pending: Promise<unknown>[] = [];
  const deps: Deps = {
    store,
    slack,
    dispatch: async (type, payload) => {
      dispatched.push({ type, payload });
    },
    github: {
      environment: async (n) => {
        guard();
        return github.envs[n] ?? "missing";
      },
      secretUpdatedAt: async (s, e) => {
        guard(true);
        return github.secrets[e ? `${e}/${s}` : s] ?? null;
      },
    },
    targets: [target],
    secrets: {
      slackSigning: "test-signing",
      api: "test-api",
      githubWebhook: "test-gh",
      slackToken: "xoxb-test",
      anthropic: "sk-ant-real",
    },
    oidc: OIDC,
    proxy: { models: ["claude-opus-5-5", "claude-haiku-5-5"], maxTokens: 32000 },
    planOwners: [],
    blobs: memoryBlobs(),
    defer: (p) => pending.push(p),
    fetcher: async () => new Response("ok"),
  };
  // Deferred work can defer more, so wait until nothing new turns up.
  const settle = async () => {
    for (let seen = -1; seen !== pending.length; ) {
      seen = pending.length;
      await Promise.all(pending);
    }
  };
  return { deps, calls, dispatched, github, settle };
}

const enc = new TextEncoder();
async function hex(secret: string, data: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function slackRequest(path: string, body: string, secret = "test-signing") {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://bot.test${path}`, {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hex(secret, `v0:${ts}:${body}`)}`,
    },
    body,
  });
}

export async function githubRequest(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  return new Request("https://bot.test/github/webhooks", {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await hex("test-gh", body)}`,
    },
    body,
  });
}

export const api = (path: string, init: RequestInit = {}, token = "test-api") =>
  new Request(`https://bot.test/api${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });

export const OIDC = {
  audience: "hotfix-bot",
  repo: "nwplus/hotfix-bot",
  ref: "refs/heads/main",
  workflow: "ticket.yml",
  jwksUrl: "https://jwks.test/keys",
};

const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...b))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

// A stand-in for GitHub's OIDC issuer: its own RSA key, its JWKS, and tokens signed with it.
export async function oidcKit() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = {
    ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey),
    kid: "k1",
  };
  const sign = async (over: Record<string, unknown> = {}, kid = "k1") => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: "https://token.actions.githubusercontent.com",
      aud: "hotfix-bot",
      exp: now + 300,
      nbf: now - 5,
      repository: "nwplus/hotfix-bot",
      ref: "refs/heads/main",
      workflow_ref: "nwplus/hotfix-bot/.github/workflows/ticket.yml@refs/heads/main",
      job_workflow_ref: "nwplus/hotfix-bot/.github/workflows/ticket.yml@refs/heads/main",
      event_name: "workflow_dispatch",
      run_id: "1001",
      run_attempt: "1",
      runner_environment: "github-hosted",
      ...over,
    };
    const head = `${b64url(JSON.stringify({ alg: "RS256", kid }))}.${b64url(JSON.stringify(claims))}`;
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(head),
    );
    return `${head}.${b64url(new Uint8Array(sig))}`;
  };
  return { jwks: { keys: [jwk] }, sign };
}

export const event = (e: Record<string, unknown>) =>
  JSON.stringify({ type: "event_callback", team_id: "T0NWPLUS", event: e });
export const interaction = (p: Record<string, unknown>) =>
  `payload=${encodeURIComponent(JSON.stringify(p))}`;
