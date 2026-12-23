import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { slackDecode } from "@nwplus/hotfix-targets/shared";
import { api, leadsOf, slack, slackDownload, writeJson } from "./lib.ts";
import type { Report } from "./triage.ts";

export type SlackFile = {
  id: string;
  name?: string;
  mimetype?: string;
  original_w?: number;
  original_h?: number;
  size?: number;
  url_private_download?: string;
  thumb_video?: string;
  thumb_video_w?: number;
  thumb_video_h?: number;
} & Record<string, unknown>;
type SlackMsg = { ts: string; user?: string; bot_id?: string; text?: string; files?: SlackFile[] };
export type Loaded = Report & {
  message_id: string;
  channel: string;
  ts: string;
  thread_ts: string | null;
  user: string;
  target: string;
  // qa_thread, channel or shortcut.
  source: string;
  // The needs_info ticket this message answers, if it does.
  ticket: string | null;
};

const MAX_IMAGES = 6;
// Anthropic's limits for one image.
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 8000;
const THUMBS = [1024, 960, 800, 720, 480, 360];

// People often edit within two minutes, so triage waits until the message is that old.
async function settle(ts: string, ms = 120_000) {
  const wait = Number(ts) * 1000 + ms - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function fetchThread(channel: string, parent: string) {
  const out: SlackMsg[] = [];
  let cursor: string | undefined;
  do {
    const r = await slack<{ messages: SlackMsg[]; response_metadata?: { next_cursor?: string } }>(
      "conversations.replies",
      {
        channel,
        ts: parent,
        limit: 1000,
        cursor,
      },
    );
    out.push(...r.messages);
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return out;
}

// What to download for one attachment: the original if the model can take it, else the largest
// thumbnail that fits, and a recording's own still (no video decoding in a job that holds secrets).
export function pickSource(f: SlackFile): { url: string; still: boolean } | null {
  if (f.mimetype?.startsWith("video/"))
    return typeof f.thumb_video === "string" ? { url: f.thumb_video, still: true } : null;
  if (!f.mimetype || !/^image\/(png|jpe?g|gif|webp)$/.test(f.mimetype)) return null;
  const fits =
    (f.size ?? 0) <= MAX_BYTES &&
    (f.original_w ?? 0) <= MAX_SIDE &&
    (f.original_h ?? 0) <= MAX_SIDE;
  if (fits && f.url_private_download) return { url: f.url_private_download, still: false };
  for (const n of THUMBS) {
    const url = f[`thumb_${n}`];
    if (typeof url === "string") return { url, still: false };
  }
  return null;
}

// The bytes have to be an image the model reads, whatever the file claimed to be.
export function imageKind(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (
    b
      .subarray(0, 6)
      .toString("latin1")
      .match(/^GIF8[79]a$/)
  )
    return "gif";
  if (
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "webp";
  return null;
}

const unreadable = (e: unknown) => /not_in_channel|channel_not_found|missing_scope/.test(String(e));

// untriaged: null for a message an earlier triage run already finished.
export async function loadMessage(
  messageId: string,
  dir: string,
  opts: { wait?: boolean; download?: boolean; untriaged?: boolean } = {},
): Promise<Loaded | null> {
  const row = await api<{
    channel: string;
    ts: string;
    thread_ts: string | null;
    user: string;
    target: string;
    source: string;
    ticket: string | null;
    triaged_at: string | null;
  } | null>(`/messages/${encodeURIComponent(messageId)}`);
  if (!row || (opts.untriaged && row.triaged_at)) return null;
  if (opts.wait !== false) await settle(row.ts);
  const target = getTarget(row.target);

  // Re-read it: the stored copy is from before any edit. A channel the bot left can't be read.
  let msg: SlackMsg | undefined;
  let before: SlackMsg[] = [];
  try {
    if (row.thread_ts) {
      const thread = await fetchThread(row.channel, row.thread_ts);
      const i = thread.findIndex((m) => m.ts === row.ts);
      msg = thread[i];
      before = thread.slice(Math.max(0, i - 10), Math.max(0, i));
    } else {
      const r = await slack<{ messages: SlackMsg[] }>("conversations.history", {
        channel: row.channel,
        latest: row.ts,
        inclusive: true,
        limit: 1,
      });
      msg = r.messages.find((m) => m.ts === row.ts);
    }
  } catch (e) {
    if (unreadable(e)) return null;
    throw e;
  }
  if (!msg) return null;

  // Names stay in Slack; the model sees roles.
  const leads = await leadsOf(target);
  const names = new Map<string, string>();
  const who = (u?: string, bot?: string) => {
    if (bot || !u) return "the bot";
    if (!names.has(u)) names.set(u, `${leads.includes(u) ? "lead" : "member"}-${names.size + 1}`);
    return names.get(u) as string;
  };

  mkdirSync(join(dir, "images"), { recursive: true });
  const files: Report["files"] = [];
  for (const [i, f] of (msg.files ?? []).entries()) {
    const source = files.filter((x) => x.url).length < MAX_IMAGES ? pickSource(f) : null;
    const plainName = f.name === undefined ? undefined : slackDecode(f.name);
    const name = source?.still ? `${plainName ?? "recording"} (still)` : plainName;
    // Size for viewport inference always comes from the original, never the thumbnail.
    const size = { w: f.original_w ?? null, h: f.original_h ?? null };
    if (!source) {
      files.push({ name, mimetype: f.mimetype, ...size });
      continue;
    }
    if (opts.download === false) {
      files.push({ url: source.url, name, mimetype: f.mimetype, ...size });
      continue;
    }
    const data = await slackDownload(source.url);
    const kind = imageKind(data);
    if (!kind) {
      files.push({
        name: `${name ?? "file"} (not an image the bot can read)`,
        mimetype: f.mimetype,
      });
      continue;
    }
    const path = join(dir, "images", `${i}.${kind}`);
    writeFileSync(path, data);
    files.push({
      path,
      url: source.url,
      name,
      mimetype: `image/${kind === "jpg" ? "jpeg" : kind}`,
      ...(source.still ? {} : size),
    });
  }

  const loaded: Loaded = {
    id: messageId,
    message_id: messageId,
    channel: row.channel,
    ts: row.ts,
    thread_ts: row.thread_ts,
    user: row.user,
    target: row.target,
    source: row.source,
    ticket: row.ticket ?? null,
    text: slackDecode(msg.text ?? ""),
    author: who(row.user),
    is_lead: leads.includes(row.user),
    files,
    context: before.map((m) => ({
      author: who(m.user, m.bot_id),
      text: slackDecode(m.text ?? ""),
    })),
  };
  writeJson(join(dir, "report.json"), loaded);
  return loaded;
}

// The triage job's first step. A resent message that an earlier run finished stops here, and one
// that's gone or unreadable is marked triaged, so the cron doesn't send it again for nothing.
export async function load(messageId: string, dir: string) {
  const r = await loadMessage(messageId, dir, { untriaged: true });
  if (!r) {
    await api(`/messages/${encodeURIComponent(messageId)}/triaged`, { method: "POST" });
    return null;
  }
  const open = await api<
    {
      id: string;
      kind: string;
      state: string;
      section: string | null;
      summary: string;
      message_id: string;
    }[]
  >(`/tickets?target=${r.target}&open=1`);
  // A reply is most often about the ticket the post it replies to made.
  const parent = r.thread_ts ? `${r.channel}-${r.thread_ts}` : null;
  writeJson(
    join(dir, "open.json"),
    open.map(({ id, kind, state, section, summary, message_id }) => ({
      id,
      kind,
      state,
      section,
      summary,
      ...(message_id === parent ? { parent: true } : {}),
    })),
  );
  return r;
}

if (import.meta.main) {
  const [messageId, dir] = process.argv.slice(2);
  if (!messageId || !dir) throw new Error("usage: load.ts <message_id> <dir>");
  const r = await load(messageId, dir);
  console.log(
    r
      ? `loaded ${r.files.length} attachments, ${r.context.length} messages of context`
      : "message is gone, already triaged, or the bot can't read its channel",
  );
}
