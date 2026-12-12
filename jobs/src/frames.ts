import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { firstSet, slackDecode } from "@nwplus/hotfix-targets/shared";
import { PNG } from "pngjs";
import { bandRows, crop, readPng, writePng } from "./frame.ts";
import { api, readJson, slack, slackDownload, slackUpload, slug, writeJson } from "./lib.ts";
import { measure } from "./shot.ts";

export type PackFile = {
  name: string;
  created: number;
  width: number;
  height: number;
  path?: string;
  url?: string;
  id?: string;
};
export type Bucket = "phone" | "tablet" | "desktop";

const STATE_WORDS = /hover|expanded|open|state|active|pressed|selected|clicked/i;
// Frames this big are a mistake or an attack; skipped before they're downloaded or decoded.
const MAX_PIXELS = 40_000_000;

export const bucketFor = (width: number): Bucket =>
  width <= 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
export const deviceBucket = (device: string | null | undefined): Bucket =>
  device === "phone" ? "phone" : device === "tablet" ? "tablet" : "desktop";

// desktop-page, phone-page, tablet-page, or a state like navbar-hover-desktop. Club handoff pages
// hold one tall frame per device; state frames are small and named after what they show.
export function labelFor(name: string, width: number, height: number) {
  const device = bucketFor(width);
  const base = name.replace(/\.png$/i, "");
  if (height >= 2.5 * width && !STATE_WORDS.test(base)) return `${device}-page`;
  const words = slug(
    base.replace(/\b(desktop|mobile|phone|tablet|ipad|iphone[\s\d-]*|web)\b/gi, ""),
    40,
  );
  return `${words}-${device}`;
}

// The newest file per name, then the newest per label. An override names a file's label outright.
export function indexPack(files: PackFile[], overrides: Record<string, string> = {}) {
  const byName = new Map<string, PackFile>();
  for (const f of [...files].sort((a, b) => a.created - b.created)) byName.set(f.name, f);
  const pack = new Map<string, PackFile>();
  for (const f of [...byName.values()].sort((a, b) => a.created - b.created)) {
    pack.set(overrides[f.name] ?? labelFor(f.name, f.width, f.height), f);
  }
  return pack;
}

// Which frame answers a report: a state frame for hover or expanded reports, a frame exported for
// just that section, else the device's page.
export function pickFrame(
  pack: Map<string, PackFile>,
  section: string,
  bucket: Bucket,
  state?: string | null,
) {
  if (state) {
    const s = slug(state);
    for (const [label, f] of pack) {
      if (label.endsWith(`-${bucket}`) && label.includes(slug(section)) && label.includes(s)) {
        return { label, file: f, page: false };
      }
    }
  }
  const own = pack.get(`${slug(section)}-${bucket}`);
  if (own) return { label: `${slug(section)}-${bucket}`, file: own, page: false };
  const page = pack.get(`${bucket}-page`);
  return page ? { label: `${bucket}-page`, file: page, page: true } : null;
}

type FigmaState = {
  rendered_version?: string;
  checked_at?: number;
  frames?: { id: string; name: string }[];
};
export type Store = { get(): Promise<FigmaState | null>; put(s: FigmaState): Promise<void> };
export type Publish = (files: { name: string; data: Buffer }[], note: string) => Promise<void>;

const HOUR = 3_600_000;

// The whole pack is one nodes call and one images call. File meta is Tier 3, so change checks
// don't touch the monthly Tier 1 cap, and an unchanged file costs no Tier 1 call at all.
// A 429 waits out Retry-After (up to a minute) and tries twice more before giving up.
export async function refresh(opts: {
  token: string;
  file: string;
  page: string;
  store: Store;
  publish: Publish;
  force?: boolean;
  fetcher?: typeof fetch;
  now?: number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const f = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now();
  const state = (await opts.store.get()) ?? {};
  if (!opts.force && state.checked_at !== undefined && now - state.checked_at < HOUR)
    return { status: "checked-recently" as const };

  const figma = async <T>(path: string) => {
    for (let attempt = 0; ; attempt++) {
      const res = await f(`https://api.figma.com/v1${path}`, {
        headers: { "x-figma-token": opts.token },
      });
      if (res.ok) return (await res.json()) as T;
      if (res.status !== 429 || attempt >= 2)
        throw new Error(res.status === 429 ? "figma rate limit" : `figma ${res.status}`);
      await sleep(Math.min(Number(res.headers.get("retry-after")) || 30, 60) * 1000);
    }
  };

  try {
    const meta = await figma<{ file: { version: string } }>(`/files/${opts.file}/meta`);
    if (!opts.force && meta.file.version === state.rendered_version) {
      await opts.store.put({ ...state, checked_at: now });
      return { status: "unchanged" as const };
    }
    const page = opts.page.replace(/-/g, ":");
    const nodes = await figma<{
      nodes: Record<
        string,
        { document: { children?: { id: string; name: string; type: string }[] } }
      >;
    }>(`/files/${opts.file}/nodes?ids=${encodeURIComponent(page)}&depth=1`);
    const frames = (nodes.nodes[page]?.document.children ?? [])
      .filter((c) => ["FRAME", "COMPONENT", "SECTION"].includes(c.type))
      .map(({ id, name }) => ({ id, name }));
    if (!frames.length) throw new Error("no frames on that page");
    const images = await figma<{ images: Record<string, string | null> }>(
      `/images/${opts.file}?ids=${encodeURIComponent(frames.map((x) => x.id).join(","))}&format=png&scale=1`,
    );
    const files: { name: string; data: Buffer }[] = [];
    for (const fr of frames) {
      const url = images.images[fr.id];
      if (!url) continue;
      const res = await f(url);
      if (res.ok)
        files.push({ name: `${fr.name}.png`, data: Buffer.from(await res.arrayBuffer()) });
    }
    if (!files.length) throw new Error("figma rendered nothing");
    const before = new Set((state.frames ?? []).map((x) => x.name));
    const added = frames.filter((x) => !before.has(x.name)).map((x) => x.name);
    const note = `Refreshed ${files.length} frames from Figma${added.length && state.frames ? `, new: ${added.join(", ")}` : ""}.`;
    await opts.publish(files, note);
    await opts.store.put({ rendered_version: meta.file.version, checked_at: now, frames });
    return { status: "rendered" as const, count: files.length };
  } catch (e) {
    // Keep the last pack; the caller says it may be stale and asks a designer for a PNG.
    return { status: "stale" as const, error: e instanceof Error ? e.message : String(e) };
  }
}

type SlackFile = {
  id?: string;
  name: string;
  user?: string;
  created: number;
  original_w?: number;
  original_h?: number;
  url_private_download?: string;
  mimetype?: string;
};

// The pack lives in one pinned Slack thread. Only the bot's uploads and the listed designers' count.
export async function slackPack(
  channel: string,
  thread: string,
  uploaders: string[],
): Promise<PackFile[]> {
  const { user_id } = await slack<{ user_id: string }>("auth.test", {});
  const allowed = new Set([user_id, ...uploaders]);
  const res = await slack<{ messages: { files?: SlackFile[] }[] }>("conversations.replies", {
    channel,
    ts: thread,
    limit: 1000,
  });
  return res.messages.flatMap((m) =>
    (m.files ?? [])
      .filter(
        (x) =>
          x.mimetype === "image/png" && x.original_w && x.original_h && allowed.has(x.user ?? ""),
      )
      .filter((x) => (x.original_w as number) * (x.original_h as number) <= MAX_PIXELS)
      .map((x) => ({
        id: x.id,
        name: slackDecode(x.name),
        created: x.created,
        width: x.original_w as number,
        height: x.original_h as number,
        url: x.url_private_download,
      })),
  );
}

export function dirPack(dir: string): PackFile[] {
  return readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith(".png"))
    .map((n) => {
      const path = join(dir, n);
      const p = readPng(path);
      return { name: n, created: statSync(path).mtimeMs, width: p.width, height: p.height, path };
    });
}

// A file just uploaded has an id but no download link yet in what the bot built from the upload.
export async function fileUrl(f: PackFile) {
  if (f.url) return f.url;
  if (!f.id) return null;
  const { file } = await slack<{ file: { url_private_download?: string } }>("files.info", {
    file: f.id,
  });
  return file.url_private_download ?? null;
}

export async function fetchFrame(f: PackFile, out: string) {
  if (f.path) writeFileSync(out, PNG.sync.write(readPng(f.path)));
  else {
    const url = await fileUrl(f);
    if (!url) throw new Error(`no download link for ${f.name}`);
    writeFileSync(out, await slackDownload(url));
  }
  return out;
}

// A PNG's size from its header, without decoding it.
export const pngSize = (b: Buffer) => ({ width: b.readUInt32BE(16), height: b.readUInt32BE(20) });

export type PackConfig = {
  ready: boolean;
  channel: string;
  thread: string;
  labels: Record<string, string>;
  uploaders: string[];
  figma: { file: string; page: string } | null;
};

// What a lead saved from Slack wins over the target file, and TBD there means not set up yet.
export async function packConfig(target: Target, area: Area): Promise<PackConfig> {
  const design = area.design;
  // A Worker that can't answer (say it's mid-deploy) shouldn't fail the job: use the target file.
  type Saved = { file?: string; page?: string; thread?: string };
  const saved: Saved = await api<Saved>(`/settings/design:${target.id}:${area.id}`)
    .then((v) => v ?? {})
    .catch((e: unknown) => {
      console.error("design settings:", e instanceof Error ? e.message : "error");
      return {};
    });
  const channel = target.slack.channels[0] ?? "";
  const thread = firstSet(saved.thread, design?.frame_pack.slack_thread) ?? "";
  const file = firstSet(saved.file, design?.figma?.file) ?? "";
  const page = firstSet(saved.page, design?.figma?.page) ?? "";
  return {
    ready: !!(channel && thread && !channel.endsWith("TBD")),
    channel,
    thread,
    labels: design?.frame_pack.labels ?? {},
    uploaders: design?.frame_pack.uploaders ?? [],
    figma: file ? { file, page } : null,
  };
}

export function staleNote(stale: string, repo: string) {
  if (/figma 40[13]/.test(stale))
    return `The Figma token stopped working (${stale}), so the pack may be stale. Someone with access can set a new one: gh secret set FIGMA_TOKEN --repo ${repo}`;
  return `Couldn't refresh from Figma (${stale}), so the pack may be stale. A designer can paste the frames here as 1x PNGs.`;
}

async function saveLabels(target: Target, pack: Map<string, PackFile>) {
  const labels = Object.fromEntries(
    [...pack].map(([l, f]) => [l, { name: f.name, width: f.width, height: f.height }]),
  );
  await api(`/settings/frames:${target.id}`, {
    method: "PUT",
    body: { refreshed_at: new Date().toISOString(), labels },
  });
}

// The pack as it is in Slack (or a local folder). Never calls Figma: only frames.yml renders.
export async function loadPack(target: Target, area: Area, opts: { dir?: string } = {}) {
  if (opts.dir) return { pack: indexPack(dirPack(opts.dir), area.design?.frame_pack.labels) };
  const cfg = await packConfig(target, area);
  if (!cfg.ready) return { pack: new Map<string, PackFile>() };
  return { pack: indexPack(await slackPack(cfg.channel, cfg.thread, cfg.uploaders), cfg.labels) };
}

// frames.yml: render from Figma when the file changed (or forced), under the Worker's lease so two
// renders can't overlap, then post the PNGs in the pinned thread and index what was just uploaded.
export async function refreshPack(target: Target, area: Area, force: boolean) {
  const cfg = await packConfig(target, area);
  const token = process.env.FIGMA_TOKEN;
  if (!cfg.ready) return { pack: new Map<string, PackFile>(), stale: null as string | null };
  const current = await slackPack(cfg.channel, cfg.thread, cfg.uploaders);
  if (!token || !cfg.figma) return { pack: indexPack(current, cfg.labels), stale: null };
  const lease = `figma-render:${target.id}`;
  try {
    await api(`/leases/${lease}`, { method: "POST", body: { seconds: 900 } });
  } catch {
    return { pack: indexPack(current, cfg.labels), stale: "another refresh is running" };
  }
  const uploaded: PackFile[] = [];
  try {
    const key = `figma:${target.id}:${area.id}`;
    const r = await refresh({
      token,
      file: cfg.figma.file,
      page: cfg.figma.page,
      force,
      store: {
        get: () => api<FigmaState>(`/settings/${key}`),
        put: (s) => api(`/settings/${key}`, { method: "PUT", body: s }),
      },
      publish: async (files, note) => {
        const dir = mkdtempSync(join(tmpdir(), "frames-"));
        const paths = files.map((x, i) => {
          const path = join(dir, `${i}.png`);
          writeFileSync(path, x.data);
          return { path, title: x.name.replace(/\.png$/, ""), name: x.name };
        });
        const ids = await slackUpload(cfg.channel, cfg.thread, paths, note);
        const at = Date.now() / 1000;
        ids.forEach((u, i) => {
          const f = files[i];
          if (f) uploaded.push({ id: u.id, name: f.name, created: at, ...pngSize(f.data) });
        });
      },
    });
    const pack = indexPack([...current, ...uploaded], cfg.labels);
    await saveLabels(target, pack);
    return { pack, stale: r.status === "stale" ? r.error : null };
  } finally {
    await api(`/leases/${lease}`, { method: "DELETE" }).catch(() => null);
  }
}

// The section's band of a page frame, or a state frame as is. Writes out and returns its width.
export function cutBand(
  framePath: string,
  page: boolean,
  bounds: { top?: number; bottom?: number; pageHeight: number } | null,
  out: string,
) {
  const png = readPng(framePath);
  if (!page || bounds?.top === undefined || bounds.bottom === undefined) {
    // Whole page frames are far past the 8,000 px the model accepts, so never send one uncut.
    writePng(out, png.height > 7900 ? crop(png, 0, 0, png.width, 7900) : png);
    return { width: png.width, cropped: false };
  }
  const { y, height } = bandRows(png.height, {
    top: bounds.top,
    bottom: bounds.bottom,
    pageHeight: bounds.pageHeight,
  });
  writePng(out, crop(png, 0, y, png.width, height));
  return { width: png.width, cropped: true, y, height };
}

export type Frame = { label: string; path: string; width: number };

// Pick the frame for an item and cut its section's band, measured on `siteUrl` at the frame's width.
export async function frameFor(
  pack: Map<string, PackFile>,
  item: { section: string; device: string; state?: string | null },
  siteUrl: string,
  out: string,
): Promise<{ frame: Frame | null; reason: string }> {
  const bucket = deviceBucket(item.device);
  const picked = pickFrame(pack, item.section, bucket, item.state);
  if (!picked) return { frame: null, reason: `no ${bucket} frame for ${item.section}` };
  const full = await fetchFrame(picked.file, out.replace(/\.png$/, "-full.png"));
  const bounds = picked.page
    ? await measure({
        url: siteUrl,
        viewport: { width: picked.file.width, height: 900 },
        section: item.section,
      })
    : null;
  if (picked.page && !bounds?.found)
    return { frame: null, reason: `couldn't find ${item.section} on the page to crop its frame` };
  const cut = cutBand(full, picked.page, bounds, out);
  return { frame: { label: picked.label, path: out, width: cut.width }, reason: picked.label };
}

// The triage job's frames.json, for the design check.
export async function ensureFrames(dir: string) {
  if (!existsSync(join(dir, "items.json"))) return;
  const report = readJson<{ target: string }>(join(dir, "report.json"));
  const target = getTarget(report.target);
  const { items } = readJson<{
    items: {
      kind: string;
      area: string | null;
      section: string;
      device: string;
      state: string | null;
    }[];
  }>(join(dir, "items.json"));
  const out: Record<number, { frame: Frame | null; reason: string }> = {};
  const packs = new Map<string, Map<string, PackFile>>();
  let wantsRefresh = false;
  for (const [n, it] of items.entries()) {
    // Only the design check reads these, and only for design items. The fix job finds its own.
    if (it.kind !== "design") continue;
    const area = target.areas.find((a) => a.id === it.area) ?? target.areas[0];
    if (!area) continue;
    if (!packs.has(area.id)) packs.set(area.id, (await loadPack(target, area)).pack);
    if ((await packConfig(target, area)).figma) wantsRefresh = true;
    out[n] = await frameFor(
      packs.get(area.id) as Map<string, PackFile>,
      it,
      siteUrl(target, area),
      join(dir, `frame-${n}.png`),
    );
  }
  // The Worker starts at most one frames.yml an hour, which renders only if the Figma file changed.
  if (wantsRefresh)
    await api("/frames/refresh", { method: "POST", body: { target: target.id } }).catch(() => null);
  writeJson(join(dir, "frames.json"), out);
}

// ensure <dir>: frames for the triaged items that can use one. refresh <target> [--force]: frames.yml.
if (import.meta.main) {
  const [cmd, arg, flag] = process.argv.slice(2);
  if (cmd === "refresh" && arg) {
    const target = getTarget(arg);
    for (const area of target.areas) {
      const { pack, stale } = await refreshPack(target, area, flag === "--force");
      const cfg = await packConfig(target, area);
      if (stale && cfg.ready) {
        await slack("chat.postMessage", {
          channel: cfg.channel,
          thread_ts: cfg.thread,
          text: staleNote(stale, process.env.GITHUB_REPOSITORY ?? ""),
        });
      }
      console.log(`${area.id}: ${pack.size} frames${stale ? ", stale" : ""}`);
    }
  } else if (cmd === "ensure" && arg) {
    await ensureFrames(arg);
  } else {
    console.error("usage: frames.ts ensure <dir> | refresh <target> [--force]");
    process.exit(1);
  }
}
