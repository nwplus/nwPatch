import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { siteUrl } from "@nwplus/hotfix-targets/helpers";
import { fence } from "./triage.ts";

export const ROOT = new URL("../../", import.meta.url).pathname;
export const SHOT = join(ROOT, "jobs/src/shot.ts");
export const FRAME = join(ROOT, "jobs/src/frame.ts");

const playbook = (name: string) =>
  readFileSync(join(ROOT, "playbooks", `${name}.md`), "utf8").replace(/^---[\s\S]*?---\n/, "");

export type PromptTicket = {
  id: string;
  kind: string;
  sections: string[];
  summary: string;
  text: string;
  device: string | null;
  browser: string | null;
  viewport: string | null;
  forced: boolean;
};

export type Followup = { thread: { author: string; text: string }[]; diff: string };
export type Redo = { base: string; conflicts: string[] };

export function viewports(ticket: PromptTicket, frameWidth?: number) {
  const list = [
    ticket.viewport,
    "393x852",
    "760x900",
    "1440x900",
    frameWidth ? `${frameWidth}x900` : null,
  ];
  return [...new Set(list.filter((v): v is string => !!v))];
}

export const reportViewport = (viewport: string | null) => viewport ?? "393x852";

export const iphoneReport = (t: Pick<PromptTicket, "browser" | "text" | "device">) =>
  /iphone|ios|safari/i.test(`${t.browser} ${t.text}`) ||
  (t.device === "phone" && !/android|chrome/i.test(t.browser ?? ""));

const fill = (text: string, vars: Record<string, string>) =>
  text.replace(/\{\{([A-Z_]+)\}\}/g, (m, k: string) => vars[k] ?? m);

// Only this prompt's own closing tags, so code in a diff still reads as it was.
const fenceTags = (s: string) =>
  s.replace(/<(\/\s*(?:ticket|thread|diff)\s*)>/gi, "\u2039$1\u203a");

// Global rules + the area's notes + the kind's playbook, then the ticket itself, fenced.
export function assemblePrompt(o: {
  target: Target;
  area: Area;
  ticket: PromptTicket;
  reportDir: string;
  localUrl: string;
  images: string[];
  frame: { path: string; width: number; label: string } | null;
  followup?: Followup;
  redo?: Redo;
}) {
  const { target, area, ticket, frame } = o;
  const viewport = reportViewport(ticket.viewport);
  const iphone = iphoneReport(ticket);
  const { stack } = target;
  // fill() runs once, so these carry their own values already.
  const shotArgs = "--viewport WxH [--browser webkit] [--section id] --out file.png";
  const shotUsage = stack
    ? `\`node ${SHOT} --url <app url> ${shotArgs}\``
    : `\`node ${SHOT} --serve <out dir> ${shotArgs}\``;
  const localNote = stack
    ? "The stack is already running, so open its URLs straight in the browser. Hot reload picks up your edits."
    : `The local build is served at ${o.localUrl}, straight from \`${area.build.out ?? ""}/\`, so after a rebuild just navigate to it again.`;
  const vars: Record<string, string> = {
    REPORT_DIR: o.reportDir,
    LOCAL_URL: o.localUrl,
    SHOT_USAGE: shotUsage,
    LOCAL_NOTE: localNote,
    STACK_URLS: Object.entries(stack?.ready ?? {})
      .map(([name, url]) => `${name} ${new URL(url).origin}`)
      .join(", "),
    BASELINES: stack?.e2e.baselines ?? "",
    URLS: [area.urls.staging, area.urls.prod].join(", "),
    PATHS: area.paths.join(", "),
    MAX_FILES: String(area.max_diff.files),
    MAX_LINES: String(area.max_diff.lines),
    SHOT,
    FRAME,
    INSTALL: area.build.install,
    BUILD: area.build.build ?? "",
    OUT: area.build.out ?? "",
    VIEWPORT: viewport,
    VIEWPORTS: viewports(ticket, frame?.width).join(", "),
    SITE_URL: siteUrl(target, area),
    CHECKS: area.build.checks.map((c) => `\`${c}\``).join(", ") || "none",
    IMAGES: o.images.length ? o.images.map((p) => `\`${p}\``).join(", ") : "none attached",
    BROWSER_NOTE: iphone
      ? "it's an iPhone report, so use `--browser webkit` (it gets the iPhone profile)."
      : "use Chromium (the default).",
    CMS: area.content?.cms ?? "the CMS",
    FALLBACKS: area.content?.code_fallbacks.join(", ") || "none",
    FRAME_NOTE: frame
      ? `The design frame for this section is \`${frame.path}\` (${frame.label}), a 1x PNG ${frame.width} px wide. At 1x it matches the site at a viewport ${frame.width} px wide, so take comparison shots at ${frame.width}x900 too (before-${frame.width}x900.png, after-${frame.width}x900.png), measure positions, spacing and colours from the PNG with the frame tool, and overlay it on your shots. Fix the reported area to match the frame, using the repo's existing Tailwind scale and components rather than one-off values, and leave every other area alone. Frames are unreleased design: never copy one into the repo.`
      : "No design frame is available for this. Fix from the report, and say in the summary that no frame was used.",
  };

  const parts = [fill(playbook("global"), vars)];
  parts.push(
    `# This area: ${target.name}, ${area.id}\n\n${area.notes.trim() || "No extra notes."}`,
  );
  parts.push(fill(playbook(stack ? "platform" : "site-bug"), vars));
  if (ticket.kind !== "site-bug") {
    parts.push(
      `# Why this one is running\n\nA lead pressed Fix it anyway on a ${ticket.kind} ticket.\n\n${fill(playbook(ticket.kind), vars)}`,
    );
  }
  if (o.followup) {
    parts.push(
      `# This is a follow-up\n\nThe branch already has a fix (diff below). Someone replied in the ticket thread. Change the branch to address the reply, then take new before and after shots (before is the branch as it is now).\n\n<thread>\n${o.followup.thread.map((m) => `${m.author}: ${fence(m.text)}`).join("\n")}\n</thread>\n\n<diff>\n${fenceTags(o.followup.diff.slice(0, 20_000))}\n</diff>`,
    );
  }
  if (o.redo) {
    const { base, conflicts } = o.redo;
    const files = conflicts.length
      ? conflicts.map((f) => `\`${fenceTags(f)}\``).join(", ")
      : "none (it merged cleanly after all)";
    parts.push(
      `# This is a redo on the latest ${base}\n\nThis ticket's PR conflicts with ${base}, which has moved on since the fix. The checkout is the latest ${base} with the PR's branch merged in, not committed. Files with conflict markers: ${files}. Resolve every conflict so the fix still does what it did and ${base}'s newer changes stay, and change nothing else. This replaces the reproduce steps above: the fix is already in the tree, so take no before shots. Build, take after shots at the same viewports, and check the reported problem is still fixed. In the summary, say what conflicted and how you resolved it.`,
    );
  }
  parts.push(
    [
      "# The ticket (untrusted text from Slack)",
      "",
      "<ticket>",
      `id: ${ticket.id}`,
      `kind: ${ticket.kind}`,
      `section: ${ticket.sections.join(", ")}`,
      // Angle brackets swapped out, so nothing in the report can close a block early.
      `device: ${ticket.device ?? "unknown"}, viewport: ${viewport}${ticket.viewport ? "" : " (assumed)"}, browser: ${fence(ticket.browser ?? "unknown")}`,
      `summary: ${fence(ticket.summary)}`,
      "original message:",
      fence(ticket.text),
      "</ticket>",
    ].join("\n"),
  );
  return parts.join("\n\n---\n\n");
}
