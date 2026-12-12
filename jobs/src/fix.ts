import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { baseBranch, gatePaths, siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { planButton, slackDecode } from "@nwplus/hotfix-targets/shared";
import { assertRunner } from "./adapters.ts";
import { runAgent, transcriptPath } from "./agent.ts";
import { clonePrivate, revokeToken } from "./checkout.ts";
import { readPng } from "./frame.ts";
import { cutBand, deviceBucket, fileUrl, loadPack, pickFrame } from "./frames.ts";
import { fileSha256, gate, inspect, mergeBase, runChecks } from "./gate.ts";
import {
  api,
  need,
  output,
  post,
  slack,
  slackDownload,
  slug,
  type Ticket,
  writeJson,
} from "./lib.ts";
import { loadMessage } from "./load.ts";
import {
  assemblePrompt,
  type Followup,
  iphoneReport,
  type PromptTicket,
  type Redo,
  reportViewport,
} from "./prompt.ts";
import { plansOn } from "./report.ts";

// A Slack user id, checked before it goes into an environment name.
export const PLAN_OWNER_ID = /^U[A-Z0-9]{8,12}$/;

import { measure, serve } from "./shot.ts";

export const branchName = (section: string, summary: string, id: string) =>
  `hotfix/${slug(section, 20)}-${slug(summary, 28)}-${id}`;

export async function runAgentStep(o: {
  target: Target;
  area: Area;
  ticket: PromptTicket;
  cwd: string;
  reportDir: string;
  images: string[];
  frame: { path: string; width: number; label: string } | null;
  followup?: Followup;
  redo?: Redo;
  transcript: string;
}) {
  mkdirSync(join(o.reportDir, "shots"), { recursive: true });
  // A stack target runs its own dev servers, so there's no folder to serve.
  const served = o.target.stack ? null : await serve(join(o.cwd, o.area.build.out ?? "."));
  try {
    const prompt = assemblePrompt({ ...o, reportDir: o.reportDir, localUrl: served?.url ?? "" });
    writeFileSync(join(o.reportDir, "prompt.md"), prompt);
    return await runAgent({
      prompt,
      cwd: o.cwd,
      reportDir: o.reportDir,
      budgetUsd: o.target.budgets.per_job_usd,
      transcript: o.transcript,
      buildEnv: o.area.build.env,
      iphone: iphoneReport(o.ticket),
    });
  } finally {
    served?.server.close();
    // chromium keeps its sockets open
    served?.server.closeAllConnections();
  }
}

// Hashes of every image the ticket came with, so the gate can refuse a fix that copies one in.
export function inputHashes(reportDir: string) {
  const files: string[] = [];
  for (const dir of [join(reportDir, "images"), reportDir]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir))
      if (/\.(png|jpe?g|gif|webp)$/i.test(f)) files.push(join(dir, f));
  }
  return new Set(files.map((f) => fileSha256(readFileSync(f))));
}

export function gateStep(o: {
  area: Area;
  cwd: string;
  base: string;
  reportDir: string;
  forbidden?: Set<string>;
}) {
  const { changes, patch } = inspect(o.cwd, mergeBase(o.cwd, o.base));
  const result = gate(changes, o.area, {
    patch,
    forbidden: o.forbidden ?? inputHashes(o.reportDir),
  });
  const failedChecks = result.ok ? runChecks(o.cwd, o.area.build.checks) : [];
  if (failedChecks.length) result.reasons.push(`checks failed: ${failedChecks.join(", ")}`);
  result.ok = result.ok && failedChecks.length === 0;
  writeFileSync(join(o.reportDir, "diff.patch"), patch);
  writeFileSync(
    join(o.reportDir, "gate.json"),
    JSON.stringify({ ...result, failedChecks }, null, 2),
  );
  return { gate: result, failedChecks, patch };
}

// On a plan run the agent user owns the report folder and send reads it as the runner, so no
// following links and no waiting on a pipe: anything but a plain file reads as missing.
function readPlain(path: string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      return fstatSync(fd).isFile() ? readFileSync(fd) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function collect(reportDir: string) {
  const dir = join(reportDir, "shots");
  const shots = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".png"))
        .sort()
    : [];
  const summary = String(readPlain(join(reportDir, "summary.md")) ?? "").trim();
  return { shots: shots.map((f) => join(dir, f)), summary };
}

// before/after pairs for Slack, the report's viewport first.
export function shotPairs(shots: string[], viewport: string | null) {
  const name = (p: string) => p.split("/").pop() ?? "";
  const sizes = [
    ...new Set(
      shots.map((p) => name(p).match(/^(?:before|after)-(\d+x\d+)\.png$/)?.[1]).filter(Boolean),
    ),
  ] as string[];
  sizes.sort((a, b) => (a === viewport ? -1 : b === viewport ? 1 : 0));
  return sizes.map((size) => ({
    size,
    before: shots.find((p) => name(p) === `before-${size}.png`),
    after: shots.find((p) => name(p) === `after-${size}.png`),
  }));
}

// redo: the PR conflicts with its base, so the fix is made again on the latest base.
type Job = {
  mode: "fix" | "followup" | "redo";
  ticket: Ticket;
  base: string;
  branch: string;
  images: string[];
  frame: { path: string; width: number; label: string } | null;
  thread: { author: string; text: string }[];
  text: string;
};

// What the prepare job leaves in the Worker for the fix job: data and Slack file links, no bytes.
// hashes lets publish refuse a patch that copies one of these files in.
export type Inputs = {
  mode: Job["mode"];
  ticket: Ticket;
  base: string;
  branch: string;
  repo: string;
  site_url: string;
  text: string;
  thread: Job["thread"];
  files: { name: string; source: "slack"; url: string }[];
  images: number[];
  frame: { file: number; label: string; page: boolean; width: number } | null;
  hashes: string[];
  // Private targets only ever run on a plan, and later steps keep their code out of public logs.
  private: boolean;
  // A redo: the PR head the watcher saw conflicting. Push to the PR only replaces that head.
  head?: string;
};

type ThreadMessage = {
  user?: string;
  bot_id?: string;
  text?: string;
  files?: {
    id?: string;
    mimetype?: string;
    url_private_download?: string;
    original_w?: number;
    name?: string;
  }[];
};

// The prepare job: its own VM, never runs the agent or the target's code, so it can hold the
// Slack, Figma and API secrets. The fix job gets only what this stores. A blocked ticket is
// marked failed with the reason, and the Worker posts it with a Retry button.
// auth subscription: a run on the plan owner's Claude plan. It only goes ahead if the Worker has an
// unused press of the owner's button for this ticket, so a hand-made dispatch can't use the token.
// A crash leaves a fix where Retry reaches it, and a follow-up or redo back on its open PR.
export async function prepare(ticketId: string, followupTs?: string, auth = "api", redo = false) {
  try {
    return await prepareRun(ticketId, followupTs, auth, redo);
  } catch (e) {
    await api(`/tickets/${ticketId}`, {
      method: "PATCH",
      body: { state: followupTs || redo ? "pr_open" : "failed", error: "prepare failed" },
    }).catch(() => null);
    throw e;
  }
}

async function prepareRun(
  ticketId: string,
  followupTs?: string,
  auth = "api",
  redo = false,
): Promise<(Inputs & { plan_owner: string | null }) | null> {
  const ticket = await api<Ticket>(`/tickets/${ticketId}`);
  if (!ticket) return null;
  const target = getTarget(ticket.target);
  assertRunner(target);
  const area = target.areas.find((a) => a.id === ticket.area) ?? (target.areas[0] as Area);
  const mode = redo ? "redo" : followupTs ? "followup" : "fix";
  // Fixes are off here (risk never): nothing runs, whatever the force flag or press, and a ticket
  // that got queued anyway goes back to the leads.
  if (area.risk === "never") {
    if (mode === "fix" && ticket.state === "queued")
      await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "routed" } });
    return null;
  }
  const fail = (error: string) =>
    api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "failed", error } });
  // Whose plan: only ever the presser, as the Worker confirms from the unused press it holds.
  // Nothing in the dispatch names an owner, and nothing falls back to anyone else's plan.
  const plan = auth === "subscription";
  // A private repo never runs on the club's key, so an API run goes back to the plan button.
  if (target.private && !plan) {
    const pressed = mode === "fix" && ticket.state === "queued";
    if (pressed) await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "routed" } });
    const text = "This repo is private, so its fixes only run on a lead's Claude plan.";
    if (ticket.channel && ticket.thread_ts)
      await post(
        ticket.channel,
        ticket.thread_ts,
        text,
        pressed
          ? [
              { type: "section", text: { type: "mrkdwn", text } },
              { type: "actions", elements: [planButton(ticket.id)] },
            ]
          : undefined,
      );
    return null;
  }
  let planOwner: string | null = null;
  if (plan) {
    const claimed =
      ticket.auth === "subscription"
        ? await api<{ owner?: string }>(`/tickets/${ticket.id}/claim-press`, {
            method: "POST",
            body: { run_id: need("GITHUB_RUN_ID"), kind: mode },
          }).catch(() => null)
        : null;
    planOwner = claimed?.owner && PLAN_OWNER_ID.test(claimed.owner) ? claimed.owner : null;
    if (!planOwner) {
      // A refused press goes back to routed with the button, like the budget check below.
      const pressed = mode === "fix" && ticket.auth === "subscription" && ticket.state === "queued";
      if (pressed)
        await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "routed" } });
      const text =
        "A run on a Claude plan was asked for without a connected lead's press, so it didn't start.";
      if (ticket.channel && ticket.thread_ts)
        await post(
          ticket.channel,
          ticket.thread_ts,
          text,
          pressed
            ? [
                { type: "section", text: { type: "mrkdwn", text } },
                { type: "actions", elements: [planButton(ticket.id)] },
              ]
            : undefined,
        );
      return null;
    }
  }

  if (mode === "fix") {
    if (ticket.state !== "queued") return null;
    // Never a second PR for the same ticket: previews are capped at 50 channels per site. Saying so
    // (rather than returning quietly) also ends a Retry on one that already has a PR.
    if (ticket.pr_number) {
      await fail(`it already has a PR, ${ticket.pr_url ?? `#${ticket.pr_number}`}`);
      return null;
    }
    // The press counts like Fix it anyway, and the dollar caps don't apply to someone's own plan.
    const forced = ticket.force === 1 || plan;
    const s = await api<{ paused: boolean; spent_today: number; per_day_usd: number }>(
      `/state/${target.id}`,
    );
    const blocked =
      (!forced && ticket.kind !== "site-bug" && `it's a ${ticket.kind} ticket`) ||
      (!forced && area.risk !== "auto" && `this area is set to ${area.risk}`) ||
      (!forced && s.paused && "the bot is paused") ||
      (!forced && s.spent_today >= s.per_day_usd && "today's budget is used up") ||
      (target.phase === "frozen" && "the site is archived");
    if (blocked === "today's budget is used up" && (await plansOn()).on) {
      // With plans connected, a ticket the API budget can't cover waits for someone's button.
      await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "routed" } });
      const text = `Not starting on the API: ${blocked}.`;
      if (ticket.channel && ticket.thread_ts) {
        await post(ticket.channel, ticket.thread_ts, text, [
          { type: "section", text: { type: "mrkdwn", text } },
          { type: "actions", elements: [planButton(ticket.id)] },
        ]);
      }
      return null;
    }
    if (blocked) {
      await fail(blocked);
      return null;
    }
  } else if (ticket.state !== "pr_open" || !ticket.branch) {
    return null;
  }
  const conflict =
    mode === "redo" ? await api<{ head?: string }>(`/settings/conflict:${ticket.id}`) : null;
  if (mode === "redo" && !/^[0-9a-f]{40}$/.test(conflict?.head ?? "")) return null;

  await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "running" } });
  const tmp = mkdtempSync(join(tmpdir(), "prepare-"));
  const loaded = await loadMessage(ticket.message_id, tmp, { wait: false, download: false });
  const item = JSON.parse(ticket.item || "{}") as {
    image_files?: { name: string; url: string }[];
    state?: string | null;
    same_cause?: string | null;
  };
  const files: Inputs["files"] = [];
  const add = (name: string, url: string) => files.push({ name, source: "slack", url }) - 1;
  // The ticket's own screenshots, then any from reports folded into it as duplicates.
  const also = (
    JSON.parse(ticket.also || "[]") as { files: { name: string; url: string }[] }[]
  ).flatMap((a) => a.files);
  const images = [...(item.image_files ?? []), ...also].slice(0, 8).map((f) => add(f.name, f.url));

  const { pack } = await loadPack(target, area);
  const frameWidths = new Set([...pack.values()].map((f) => f.width));
  const designers = new Set([...target.slack.leads, ...(area.design?.frame_pack.uploaders ?? [])]);
  const thread: Job["thread"] = [];
  let frame: Inputs["frame"] = null;
  // The thread's text only goes to a follow-up; a designer's frame in it counts either way.
  if (ticket.channel && ticket.thread_ts) {
    const r = await slack<{ messages: ThreadMessage[] }>("conversations.replies", {
      channel: ticket.channel,
      ts: ticket.thread_ts,
      limit: 200,
    });
    for (const m of r.messages) {
      const author = m.bot_id
        ? "the bot"
        : target.slack.leads.includes(m.user ?? "")
          ? "lead"
          : "member";
      if (mode === "followup") thread.push({ author, text: slackDecode(m.text ?? "") });
      if (mode !== "followup" && !designers.has(m.user ?? "")) continue;
      for (const f of m.files ?? []) {
        if (m.bot_id || f.mimetype !== "image/png" || !f.url_private_download) continue;
        // A frame only when a lead or designer posted it at a frame's width; otherwise it's a screenshot.
        // With no pack to compare against, a designer's PNG is taken as the frame.
        const isFrame =
          designers.has(m.user ?? "") && (!frameWidths.size || frameWidths.has(f.original_w ?? 0));
        if (!isFrame && mode !== "followup") continue;
        const n = add(slackDecode(f.name ?? "image.png"), f.url_private_download);
        if (isFrame)
          frame = {
            file: n,
            label: "frame from the thread",
            page: false,
            width: f.original_w ?? 0,
          };
        else images.push(n);
      }
    }
  }
  if (!frame && ticket.section) {
    const section = ticket.section.split(", ")[0] as string;
    const picked = pickFrame(pack, section, deviceBucket(ticket.device), item.state);
    const url = picked && (await fileUrl(picked.file));
    if (picked && url)
      frame = {
        file: add(picked.file.name, url),
        label: picked.label,
        page: picked.page,
        width: picked.file.width,
      };
  }

  const hashes: string[] = [];
  for (const f of files) hashes.push(fileSha256(await slackDownload(f.url)));

  const branch =
    ticket.branch ??
    branchName(item.same_cause ?? ticket.section ?? "site", ticket.summary, ticket.id);
  // Settled here, before the agent runs: publish trusts the ticket, not the agent's VM.
  if (!ticket.branch) await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { branch } });
  const inputs: Inputs = {
    mode,
    // Without its old inputs, which would otherwise nest one run deeper (and double) every time.
    ticket: { ...ticket, inputs: null, branch },
    base: baseBranch(target),
    branch,
    repo: target.repo,
    site_url: siteUrl(target, area),
    text: loaded?.text ?? ticket.summary,
    thread,
    files,
    images,
    frame,
    hashes,
    private: !!target.private,
    head: conflict?.head,
  };
  await api(`/tickets/${ticket.id}/inputs`, { method: "PUT", body: inputs });
  return { ...inputs, plan_owner: planOwner };
}

// prepare's read token for a private target, for the fix job to take once. Not through api(),
// which reads a 404 as nothing there: here that would mean the token went nowhere.
export async function handOverReadToken(ticketId: string, token: string) {
  const res = await fetch(`${need("WORKER_URL")}/api/tickets/${ticketId}/read-token`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${need("HOTFIX_API_SECRET")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ token }),
  });
  if (res.status !== 204) throw new Error(`the Worker didn't take the read token (${res.status})`);
}

// A redo's starting point: the PR's branch merged into the latest base, uncommitted, with conflict
// markers left for the agent. Returns the files that conflict. A private target's clone already
// has both sides, and its token is revoked by now, so that one skips the fetch.
export function mergeForRedo(cwd: string, branch: string, base: string, fetch = true) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  const ref = `refs/remotes/origin/${branch}`;
  // Both sides as deep, so the merge finds where the branch left the base (deepened from there).
  const refs = [`+refs/heads/${branch}:${ref}`, `+refs/heads/${base}:refs/remotes/origin/${base}`];
  if (fetch) git("fetch", "--quiet", "--no-tags", "--depth=200", "origin", ...refs);
  mergeBase(cwd, ref);
  const unmerged = () => git("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
  try {
    git(
      "-c",
      "user.name=nwPatch",
      "-c",
      "user.email=nwpatch@localhost",
      "merge",
      "--quiet",
      "--no-commit",
      "--no-ff",
      ref,
    );
  } catch (e) {
    // A conflict fails the merge, which is the point. Anything else leaves nothing unmerged.
    if (!unmerged().length) throw e;
  }
  return unmerged();
}

const grantFile = () => join(need("RUNNER_TEMP"), "hotfix-grant");
const grantAuth = () => ({ authorization: `Bearer ${readFileSync(grantFile(), "utf8").trim()}` });

// The fix job, which holds no secrets: trade the run's OIDC token for this ticket's grant, then
// pull the inputs and files through the Worker and cut the frame's band locally. A private target
// is cloned here too, with a read token taken once from the Worker and revoked straight after.
export async function fetchInputs(ticketId: string, dir: string, checkout?: string) {
  const worker = need("WORKER_URL");
  const oidc = await fetch(`${need("ACTIONS_ID_TOKEN_REQUEST_URL")}&audience=hotfix-bot`, {
    headers: { authorization: `Bearer ${need("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` },
  });
  if (!oidc.ok) throw new Error(`oidc ${oidc.status}`);
  const { value } = (await oidc.json()) as { value: string };
  const ex = await fetch(`${worker}/oidc/exchange`, {
    method: "POST",
    headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
    body: JSON.stringify({ ticket_id: ticketId }),
  });
  if (!ex.ok) throw new Error(`exchange ${ex.status}`);
  const { token } = (await ex.json()) as { token: string };
  writeFileSync(grantFile(), token, { mode: 0o600 });

  const { inputs } = (await (
    await fetch(`${worker}/grant/inputs`, { headers: grantAuth() })
  ).json()) as { inputs: Inputs };
  if (inputs.private) {
    if (!checkout) throw new Error("the private checkout needs a folder");
    const res = await fetch(`${worker}/grant/read-token`, { headers: grantAuth() });
    if (!res.ok) throw new Error("no read token");
    const { token } = (await res.json()) as { token: string };
    try {
      clonePrivate({
        remote: `https://github.com/${inputs.repo}.git`,
        ref: inputs.mode === "followup" ? inputs.branch : inputs.base,
        base: inputs.base,
        branch: inputs.mode === "redo" ? inputs.branch : undefined,
        dir: checkout,
        token,
      });
    } finally {
      await revokeToken(token);
    }
  }
  mkdirSync(join(dir, "images"), { recursive: true });
  const paths: string[] = [];
  for (const [n, f] of inputs.files.entries()) {
    const res = await fetch(`${worker}/grant/files/${n}`, { headers: grantAuth() });
    const path = join(dir, "images", `${n}-${basename(f.name).replace(/[^\w.-]/g, "_")}`);
    if (res.ok) writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    paths.push(res.ok ? path : "");
  }
  let frame: Job["frame"] = null;
  const fp = inputs.frame ? paths[inputs.frame.file] : "";
  if (inputs.frame && fp) {
    const width = inputs.frame.width || readPng(fp).width;
    const section = (inputs.ticket.section ?? "").split(", ")[0];
    const bounds = inputs.frame.page
      ? await measure({ url: inputs.site_url, viewport: { width, height: 900 }, section })
      : null;
    cutBand(fp, inputs.frame.page, bounds?.found ? bounds : null, join(dir, "frame.png"));
    frame = { path: join(dir, "frame.png"), width, label: inputs.frame.label };
  }
  const job: Job = {
    mode: inputs.mode,
    ticket: inputs.ticket,
    base: inputs.base,
    branch: inputs.branch,
    images: inputs.images.map((n) => paths[n] ?? "").filter(Boolean),
    frame,
    thread: inputs.thread,
    text: inputs.text,
  };
  writeJson(join(dir, "job.json"), job);
  return job;
}

const toPrompt = (j: Job): PromptTicket => ({
  id: j.ticket.id,
  kind: j.ticket.kind,
  sections: (j.ticket.section ?? "site").split(", "),
  summary: j.ticket.summary,
  text: j.text,
  device: j.ticket.device,
  browser: j.ticket.browser,
  viewport: j.ticket.viewport,
  forced: j.ticket.force === 1,
});

// Screenshots go to the ticket thread through the Worker's relay, since this VM has no Slack token.
export async function sendShots(dir: string, job: Job) {
  const url = need("WORKER_URL");
  const { shots } = collect(dir);
  const [main] = shotPairs(shots, reportViewport(job.ticket.viewport));
  // The frame from where fetch cut it, not the path in job.json, which the agent user can change.
  const set = [
    ...(job.frame ? [{ path: join(dir, "frame.png"), title: `Design (${job.frame.label})` }] : []),
    ...(main?.before ? [{ path: main.before, title: `Before ${main.size}` }] : []),
    ...(main?.after ? [{ path: main.after, title: `After ${main.size}` }] : []),
  ];
  const files: { id: string; title: string }[] = [];
  for (const f of set) {
    const body = readPlain(f.path);
    if (!body) continue;
    const res = await fetch(`${url}/grant/upload/file`, {
      method: "POST",
      headers: {
        ...grantAuth(),
        "content-type": "image/png",
        "content-length": String(body.length),
      },
      body,
    });
    if (res.ok)
      files.push({ id: ((await res.json()) as { file_id: string }).file_id, title: f.title });
  }
  if (!files.length) return;
  await fetch(`${url}/grant/upload/complete`, {
    method: "POST",
    headers: { ...grantAuth(), "content-type": "application/json" },
    body: JSON.stringify({
      files,
      comment: `${job.frame ? "Design / " : ""}Before / After at ${main?.size ?? "the report's size"}`,
    }),
  });
}

// The hand-off to publish goes through the Worker (never a job output, which shows in public logs).
export function fixResult(dir: string) {
  const json = <T>(name: string) => {
    const raw = readPlain(join(dir, name));
    return raw ? (JSON.parse(String(raw)) as T) : null;
  };
  const agent = json<{
    ok: boolean;
    error: string | null;
    limit?: { resets: string | null } | null;
  }>("agent.json") ?? { ok: false, error: "the agent didn't run", limit: null };
  const gate = json<{ ok: boolean; reasons: string[] }>("gate.json") ?? {
    ok: false,
    reasons: ["the gate didn't run"],
  };
  const patch = String(readPlain(join(dir, "change.patch")) ?? "");
  const result = {
    patch,
    summary: collect(dir).summary.slice(0, 1500),
    agent_ok: agent.ok,
    agent_error: agent.error,
    agent_limit: agent.limit ?? null,
    gate_ok: gate.ok,
    gate_reasons: gate.reasons,
  };
  // The Worker takes up to 256 KB; a patch near that is far past the 64 KB gate anyway.
  return JSON.stringify(result).length < 250_000
    ? result
    : { ...result, patch: "", gate_ok: false, gate_reasons: ["the patch is too big"] };
}

if (import.meta.main) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "prepare" && a) {
    const auth = process.env.HOTFIX_AUTH === "subscription" ? "subscription" : "api";
    const inputs = await prepare(a, b, auth, process.env.HOTFIX_REDO === "true");
    output("go", inputs ? "true" : "false");
    if (inputs) {
      const area = getTarget(inputs.ticket.target).areas.find((x) => x.id === inputs.ticket.area);
      output("repo", inputs.repo);
      output("repo_name", inputs.repo.split("/")[1] as string);
      output("ref", inputs.mode === "followup" ? inputs.branch : inputs.base);
      output("base", inputs.base);
      output("build_env", area?.build.env ?? "");
      const t = getTarget(inputs.ticket.target);
      output("private", String(!!t.private));
      output("stack", String(!!t.stack));
      output("auth", auth);
      // The only source of the plan environment's name: the presser, as the Worker confirmed.
      if (inputs.plan_owner && PLAN_OWNER_ID.test(inputs.plan_owner))
        output("plan_owner", inputs.plan_owner);
    }
  } else if (cmd === "read-token" && a) {
    await handOverReadToken(a, need("READ_TOKEN"));
    console.log("read token handed over");
  } else if (cmd === "fetch" && a && b) {
    const job = await fetchInputs(a, b, c);
    const frame = job.frame ? ` and the ${job.frame.label} frame` : "";
    const cloned = getTarget(job.ticket.target).private ? ", and cloned the target" : "";
    console.log(`fetched ${job.images.length} images${frame}${cloned}`);
  } else if (
    ["agent", "gate", "send", "install"].includes(cmd ?? "") &&
    a &&
    (b || cmd === "send")
  ) {
    const dir = a;
    const { job, target } = (() => {
      try {
        const job = JSON.parse(String(readPlain(join(dir, "job.json")))) as Job;
        return { job, target: getTarget(job.ticket.target) };
      } catch {
        // The agent user can rewrite job.json, and an error quoting it would land in this public log.
        throw new Error("job.json isn't a plain file the bot wrote");
      }
    })();
    const area = target.areas.find((x) => x.id === job.ticket.area) ?? (target.areas[0] as Area);
    if (cmd === "install") {
      // Before the agent, outside Claude Code's sandbox: in there the agent's home is read-only,
      // so pnpm can't make its store or fetch the version the target pins. A failed install
      // still lets the agent run and say so. Its output stays in the report folder, and only a
      // public target's tail makes it into this public log.
      const log = join(dir, "install.log");
      const fd = openSync(log, "w");
      try {
        execFileSync("sh", ["-c", area.build.install], {
          cwd: b as string,
          stdio: ["ignore", fd, fd],
          timeout: 15 * 60_000,
        });
        console.log("installed");
      } catch {
        const tail = target.private ? "" : `: ${String(readPlain(log) ?? "").slice(-400)}`;
        console.log(`install failed${tail}`);
      } finally {
        closeSync(fd);
      }
    } else if (cmd === "agent") {
      const cwd = b as string;
      let followup: Followup | undefined;
      let redo: Redo | undefined;
      // A fixed line, since git's error names the repo and its refs and this log is public.
      // Past the clone's depth the merge base needs a deeper fetch, which a revoked token can't do.
      try {
        if (job.mode === "followup") {
          const diff = inspect(cwd, mergeBase(cwd, `origin/${job.base}`)).patch;
          followup = { thread: job.thread, diff };
        } else if (job.mode === "redo") {
          const conflicts = mergeForRedo(cwd, job.branch, job.base, !target.private);
          redo = { base: job.base, conflicts };
        }
      } catch {
        console.error("couldn't find where the branch left its base");
        process.exit(1);
      }
      const run = await runAgentStep({
        target,
        area,
        ticket: toPrompt(job),
        cwd,
        reportDir: dir,
        images: job.images,
        frame: job.frame,
        followup,
        redo,
        transcript: transcriptPath(dir),
      });
      writeJson(join(dir, "agent.json"), run);
      console.log(`agent ${run.ok ? "finished" : "failed"} in ${run.turns} turns`);
    } else if (cmd === "gate") {
      const cwd = b as string;
      // A failed git call's error carries git's own text, so this public log gets a fixed line.
      try {
        const { gate } = gateStep({
          area: { ...area, paths: gatePaths(target, area) },
          cwd,
          base: `origin/${job.base}`,
          reportDir: dir,
        });
        // Only this run's change; a follow-up's earlier commits are already on the branch.
        writeFileSync(
          join(dir, "change.patch"),
          execFileSync("git", ["diff", "--cached", "--binary", "HEAD"], {
            cwd,
            encoding: "utf8",
            stdio: "pipe",
          }),
        );
        console.log(
          `gate ${gate.ok ? "passed" : "failed"}: ${gate.files} files, ${gate.lines} lines`,
        );
      } catch {
        console.error("the gate couldn't finish reading the checkout");
        process.exit(1);
      }
    } else {
      await sendShots(dir, job).catch(() => null);
      const res = await fetch(`${need("WORKER_URL")}/grant/result`, {
        method: "PUT",
        headers: { ...grantAuth(), "content-type": "application/json" },
        body: JSON.stringify(fixResult(dir)),
      });
      if (!res.ok) throw new Error(`result ${res.status}`);
    }
  } else {
    console.error(
      "usage: fix.ts prepare <ticket> [followup ts] | read-token <ticket> | fetch <ticket> <dir> [checkout] | agent <dir> <checkout> | gate <dir> <checkout> | send <dir>",
    );
    process.exit(1);
  }
}
