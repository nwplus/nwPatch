import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseBranch } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { transcriptPath } from "./agent.ts";
import { type DesignResult, designCheck } from "./design-check.ts";
import { branchName, collect, gateStep, runAgentStep } from "./fix.ts";
import { readPng } from "./frame.ts";
import { frameFor, loadPack } from "./frames.ts";
import { readJson, slug, writeJson } from "./lib.ts";
import { ROOT } from "./prompt.ts";
import { serve } from "./shot.ts";
import { type Report, triage } from "./triage.ts";

// pnpm local <ticket.json> [images...]: load (from files), triage, design check, fix and gate on
// a scratch clone. No Slack, no push, no Worker. Everything lands in screenshots/<run>/.
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    clone: { type: "string" },
    base: { type: "string" },
    frames: { type: "string" },
    max: { type: "string", default: "1" },
    "no-fix": { type: "boolean", default: false },
    "skip-build": { type: "boolean", default: false },
    // Test aid: re-kind every triaged item (say, to put a report through the design check).
    as: { type: "string" },
  },
});
const [ticketPath, ...imagePaths] = positionals;
if (!ticketPath) {
  console.error(
    "usage: pnpm local <ticket.json> [images...] [--clone dir] [--base ref] [--frames dir] [--max n] [--no-fix] [--skip-build] [--as kind]",
  );
  process.exit(1);
}

type LocalTicket = {
  text: string;
  target?: string;
  author?: string;
  lead?: boolean;
  context?: { author: string; text: string }[];
};
const input = readJson<LocalTicket>(resolve(ticketPath));
const target = getTarget(input.target ?? "nwhacks-2027");
const area = target.areas[0];
if (!area) throw new Error("target has no areas");
const clone = resolve(
  opt.clone ??
    join(
      process.env.HOTFIX_SCRATCH ?? join(tmpdir(), "hotfix-bot-runs"),
      target.repo.split("/")[1] ?? "target",
    ),
);
const base = opt.base ?? baseBranch(target);
if (resolve(clone).startsWith(ROOT)) throw new Error("the clone must live outside the bot repo");
// The harness runs checkout -f and clean -fd, so it only touches a clone it made itself. The
// marker sits inside .git, where clean never looks.
const MARKER = join(clone, ".git", "hotfix-bot-scratch");
if (!existsSync(clone)) {
  execFileSync(
    "git",
    [
      "clone",
      "--quiet",
      "--branch",
      baseBranch(target),
      "--depth",
      "50",
      `https://github.com/${target.repo}`,
      clone,
    ],
    { stdio: "inherit" },
  );
  writeFileSync(MARKER, "made by pnpm local\n");
} else if (!existsSync(MARKER)) {
  throw new Error(
    `${clone} wasn't made by pnpm local, so it won't reset it. Pass a new --clone path and it'll make one.`,
  );
}

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const run = join(ROOT, "screenshots", `${stamp}-${slug(basename(ticketPath, ".json"), 24)}`);
mkdirSync(join(run, "images"), { recursive: true });
const log = (s: string) => console.log(`[local] ${s}`);

// load, from files
const report: Report = {
  id: `local-${stamp}`,
  text: input.text,
  author: input.author ?? "reporter",
  is_lead: input.lead ?? false,
  context: input.context ?? [],
  files: imagePaths.map((p, i) => {
    const dest = join(run, "images", `${i}-${basename(p)}`);
    copyFileSync(p, dest);
    const png = p.toLowerCase().endsWith(".png") ? readPng(dest) : null;
    return { path: dest, name: basename(p), w: png?.width ?? null, h: png?.height ?? null };
  }),
};
writeJson(join(run, "report.json"), report);

log("triage");
const t = await triage(target, report, []);
if (opt.as) for (const it of t.items) it.kind = opt.as as typeof it.kind;
writeJson(join(run, "triage.json"), t);
for (const it of t.items)
  log(`  ${it.kind} ${it.sections.join("+")} ${it.viewport ?? ""} ${it.summary}`);

const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, encoding: "utf8" });
const sh = (cmd: string) => execFileSync("sh", ["-c", cmd], { cwd: clone, stdio: "inherit" });

if (!area.build.build || !area.build.out) throw new Error("local.ts runs static sites only");
git("checkout", "-q", "-f", base);
git("clean", "-q", "-fd");
if (!opt["skip-build"]) {
  log(`build ${base}`);
  sh(`${area.build.install} && ${area.build.build}`);
}
const site = await serve(join(clone, area.build.out));
const { pack } = await loadPack(target, area, { dir: opt.frames });
log(`site at ${site.url}, ${pack.size} frames: ${[...pack.keys()].join(", ") || "none"}`);

const designs: (DesignResult & { item: number })[] = [];
try {
  for (const [n, it] of t.items.entries()) {
    if (it.kind !== "design") continue;
    log(`design check ${n}: ${it.summary}`);
    const images = it.images.map((i) => report.files.filter((f) => f.path)[i]?.path as string);
    const { frame, reason } = await frameFor(pack, it, site.url, join(run, `frame-${n}.png`));
    const r = await designCheck({
      item: it,
      images,
      frame,
      noFrameReason: reason,
      siteUrl: site.url,
      work: run,
      n,
    });
    designs.push({ ...r, item: n });
    log(`  -> ${r.kind}${r.needs_art ? " (needs art)" : ""}: ${r.reason}`);
    it.kind = r.kind === "design" ? "design" : r.kind;
  }
  writeJson(join(run, "design.json"), designs);

  const fixable = t.items.filter((it) => it.kind === "site-bug").slice(0, Number(opt.max));
  if (opt["no-fix"] || !fixable.length) {
    log(fixable.length ? "skipping the fix (--no-fix)" : "nothing to fix");
  }
  for (const [n, it] of (opt["no-fix"] ? [] : fixable).entries()) {
    const id = `local${n}`;
    const dir = n === 0 ? run : join(run, `ticket-${n}`);
    mkdirSync(dir, { recursive: true });
    const branch = branchName(it.same_cause ?? it.section, it.summary, id);
    git("checkout", "-q", "-f", "-B", branch, base);

    // Same frame lookup as a design item, so site bugs get a reference too.
    const { frame } = await frameFor(pack, it, site.url, join(dir, "frame.png"));
    log(`fix ${id} on ${branch}${frame ? ` with frame ${frame.label}` : ", no frame"}`);
    const images = it.images.map((i) => report.files.filter((f) => f.path)[i]?.path as string);
    const agent = await runAgentStep({
      target,
      area,
      ticket: {
        id,
        kind: it.kind,
        sections: it.sections,
        summary: it.summary,
        text: report.text,
        device: it.device,
        browser: it.browser,
        viewport: it.viewport,
        forced: false,
      },
      cwd: clone,
      reportDir: dir,
      images,
      frame,
      transcript: transcriptPath(dir),
    });
    writeJson(join(dir, "agent.json"), agent);
    log(
      `  agent ${agent.ok ? "finished" : `failed: ${agent.error}`}, $${agent.cost.toFixed(2)}, ${agent.turns} turns`,
    );
    const { gate } = gateStep({ area, cwd: clone, base, reportDir: dir });
    log(
      `  gate ${gate.ok ? "passed" : `failed: ${gate.reasons.join("; ")}`} (${gate.files} files, ${gate.lines} lines)`,
    );
    const { shots, summary } = collect(dir);
    log(`  ${shots.length} screenshots`);
    if (summary) writeFileSync(join(dir, "summary.md"), `${summary}\n`);
    log(`  summary: ${summary.replace(/\n/g, " / ") || "(none)"}`);
  }
} finally {
  site.server.close();
  git("checkout", "-q", "-f", base);
  git("clean", "-q", "-fd");
}
log(`run saved in ${run}`);
if (!existsSync(join(run, "summary.md"))) log("no summary written");
