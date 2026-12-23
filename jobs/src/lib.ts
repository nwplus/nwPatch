import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import type { Target } from "@nwplus/hotfix-targets";
import {
  hasPlanButton,
  numbered,
  pingOwner,
  type Ticket,
  ticketNumber,
} from "@nwplus/hotfix-targets/shared";

export function need(name: string) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

// This run's GitHub OIDC token, which the Worker trades for what a job with no secrets may have.
export async function oidcToken() {
  const res = await fetch(`${need("ACTIONS_ID_TOKEN_REQUEST_URL")}&audience=hotfix-bot`, {
    headers: { authorization: `Bearer ${need("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` },
  });
  if (!res.ok) throw new Error(`oidc ${res.status}`);
  return ((await res.json()) as { value: string }).value;
}

// On a plan run the agent user owns the report folder and send reads it as the runner, so no
// following links and no waiting on a pipe: anything but a plain file reads as missing.
export function readPlain(path: string) {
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
export const writeJson = (path: string, data: unknown) =>
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);

// Step outputs for the workflow; a no-op outside Actions.
export function output(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

export const slug = (s: string, max = 32) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "") || "x";

export type { Ticket } from "@nwplus/hotfix-targets/shared";

export async function api<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
) {
  const res = await fetch(`${need("WORKER_URL")}/api${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${need("HOTFIX_API_SECRET")}`,
      "content-type": "application/json",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (res.status === 404) return null as T;
  if (!res.ok) throw new Error(`api ${init.method ?? "GET"} ${path.split("?")[0]}: ${res.status}`);
  return (res.status === 204 || res.status === 202 ? null : await res.json()) as T;
}

export async function apiText(path: string) {
  const res = await fetch(`${need("WORKER_URL")}/api${path}`, {
    headers: { authorization: `Bearer ${need("HOTFIX_API_SECRET")}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`api GET ${path}: ${res.status}`);
  return res.text();
}

// No path in the error: publish's log is public, and a baseline's path names a platform file.
export async function apiBytes(path: string) {
  const res = await fetch(`${need("WORKER_URL")}/api${path}`, {
    headers: { authorization: `Bearer ${need("HOTFIX_API_SECRET")}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`api GET bytes: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Posts and updates don't unfurl unless the call asks: only a ticket's post does, so its hidden
// source link shows the reporter's message as a preview card.
const QUIET = { unfurl_links: false, unfurl_media: false };

export async function slack<T = Record<string, unknown>>(
  method: string,
  args: Record<string, unknown>,
) {
  const body = new URLSearchParams();
  const all =
    method === "chat.postMessage" || method === "chat.update" ? { ...QUIET, ...args } : args;
  for (const [k, v] of Object.entries(all)) {
    if (v !== undefined) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
  }
  const send = () =>
    fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${need("SLACK_BOT_TOKEN")}` },
      body,
    });
  let res = await send();
  // Slack takes about one post a second in a channel, and a report of sixteen things makes sixteen.
  for (let tries = 0; res.status === 429 && tries < 5; tries++) {
    const wait = Number(res.headers.get("retry-after")) || 1;
    await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
    res = await send();
  }
  const json = (await res.json()) as { ok: boolean; error?: string };
  if (!json.ok) throw new Error(`slack ${method}: ${json.error}`);
  return json as T;
}

// The target's leads plus its Slack lead group, as the Worker last saved it. If the Worker can't
// say, just the list, so nobody gets a lead's say by accident.
export async function leadsOf(target: Target) {
  if (!target.slack.lead_group) return target.slack.leads;
  const leads = await api<string[] | null>(`/leads/${target.id}`).catch(() => null);
  return leads ?? target.slack.leads;
}

export async function slackDownload(url: string) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${need("SLACK_BOT_TOKEN")}` } });
  if (!res.ok) throw new Error(`slack file: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function github<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
) {
  const res = await fetch(`https://api.github.com${path}`, {
    method: init.method ?? "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${need("GH_TOKEN")}`,
      "user-agent": "nwPatch",
      "x-github-api-version": "2022-11-28",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok)
    throw new Error(`github ${init.method ?? "GET"} ${path.split("?")[0]}: ${res.status}`);
  return (res.status === 204 ? null : await res.json()) as T;
}

export async function post(
  channel: string,
  thread: string | null,
  text: string,
  blocks?: unknown[],
  extra: Record<string, unknown> = {},
) {
  // A failed lookup only skips the ping, never the post.
  const owner = hasPlanButton(blocks)
    ? ((await api<{ owner?: string | null }>("/plans").catch(() => null))?.owner ?? null)
    : null;
  return slack<{ ts: string }>("chat.postMessage", {
    channel,
    thread_ts: thread ?? undefined,
    ...pingOwner(text, blocks, owner),
    ...extra,
  });
}

// A post in a ticket's thread, numbered when the thread holds several tickets. A failed lookup only
// costs the number, never the post.
export async function threadPost(
  t: Ticket,
  text: string,
  blocks?: unknown[],
  extra: Record<string, unknown> = {},
) {
  if (!t.channel || !t.thread_ts) return null;
  const all = await api<Ticket[]>(`/tickets?message_id=${encodeURIComponent(t.message_id)}`).catch(
    () => null,
  );
  const thread = (all ?? []).filter((x) => x.channel === t.channel && x.thread_ts === t.thread_ts);
  const line = numbered(ticketNumber(thread, t.id), text, blocks);
  return post(t.channel, t.thread_ts, line.text, line.blocks, extra);
}

export async function react(channel: string, ts: string, name: string) {
  try {
    await slack("reactions.add", { channel, timestamp: ts, name });
  } catch (e) {
    if (!/already_reacted/.test(String(e))) throw e;
  }
}
