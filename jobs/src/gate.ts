import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { matchesGlob } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";

export type Change = {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
  added: number;
  deleted: number;
  binary: boolean;
  size: number;
  sha256: string | null;
};
export type GateResult = {
  ok: boolean;
  reasons: string[];
  files: number;
  lines: number;
  changes: Change[];
};
export type GateArea = Pick<Area, "paths" | "max_diff" | "binary_paths" | "binary_max_kb">;

const MAX_PATCH = 64 * 1024;
const MAX_LINE = 500;
// The shapes of the keys and tokens a run could reach: Anthropic, Slack, GitHub, a private key.
// Not Firebase web keys, which ship in the site's JS by design. An encoded token still gets past.
export const CREDENTIAL = /sk-ant-|xox[bpa]-|ghp_|github_pat_|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const LINK = "120000";
const GITLINK = "160000";
const FILE = "100644";

export function gate(
  changes: Change[],
  area: GateArea,
  o: { patch?: string; forbidden?: Set<string> } = {},
): GateResult {
  const reasons: string[] = [];
  if (!changes.length) reasons.push("the agent changed nothing");
  for (const c of changes) {
    // Explicit, rather than trusting a glob's dotfile default: no .github, .env, .npmrc and the like.
    if (c.path.split("/").some((part) => part.startsWith(".")))
      reasons.push(`${c.path} is a dot path`);
    else if (!area.paths.some((p) => matchesGlob(c.path, p)))
      reasons.push(`${c.path} is outside ${area.paths.join(", ")}`);
    if ([c.oldMode, c.newMode].includes(LINK)) reasons.push(`${c.path} is a symlink`);
    else if ([c.oldMode, c.newMode].includes(GITLINK)) reasons.push(`${c.path} is a submodule`);
    else if (c.status === "A" ? c.newMode !== FILE : c.status === "M" && c.oldMode !== c.newMode) {
      reasons.push(`${c.path} changes file mode`);
    }
    if (c.binary) {
      if (!area.binary_paths.some((p) => matchesGlob(c.path, p)))
        reasons.push(`${c.path} is a binary file`);
      else if (c.size > area.binary_max_kb * 1024)
        reasons.push(`${c.path} is over ${area.binary_max_kb} KB`);
    }
    if (c.sha256 && o.forbidden?.has(c.sha256))
      reasons.push(`${c.path} copies one of the ticket's screenshots or frames`);
  }
  const lines = changes.reduce((n, c) => n + c.added + c.deleted, 0);
  if (changes.length > area.max_diff.files)
    reasons.push(`${changes.length} files changed, the limit is ${area.max_diff.files}`);
  if (lines > area.max_diff.lines)
    reasons.push(`${lines} lines changed, the limit is ${area.max_diff.lines}`);
  if (o.patch !== undefined) {
    if (Buffer.byteLength(o.patch) > MAX_PATCH)
      reasons.push(`the patch is over ${MAX_PATCH / 1024} KB`);
    // +++ b/<path> headers count too: an added line that starts with ++ looks the same.
    const added = o.patch.split("\n").filter((l) => l.startsWith("+"));
    if (added.some((l) => l.length - 1 > MAX_LINE))
      reasons.push(`an added line is over ${MAX_LINE} characters`);
    if (added.some((l) => CREDENTIAL.test(l)))
      reasons.push("an added line looks like a key or token");
    if (added.some((l) => /^\+(<{7}|>{7})( |$)/.test(l)))
      reasons.push("it leaves merge conflict markers");
  }
  return { ok: reasons.length === 0, reasons, files: changes.length, lines, changes };
}

// stderr captured, not inherited: git names the agent's folders in it, and the gate's log is public.
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });

// Where the branch left the base. A follow-up diffs against this, not the base's tip, so commits
// that landed on the base since don't show up as reverts. Shallow clones get deepened until it resolves.
export function mergeBase(cwd: string, base: string) {
  for (let i = 0; ; i++) {
    try {
      return git(cwd, ["merge-base", base, "HEAD"]).trim();
    } catch (e) {
      if (i >= 5 || git(cwd, ["rev-parse", "--is-shallow-repository"]).trim() !== "true") throw e;
      git(cwd, ["fetch", "--quiet", "--deepen=200", "origin"]);
    }
  }
}

// Everything in the working tree against `base`, staged so modes, blob ids and sizes are real.
export function inspect(cwd: string, base: string) {
  git(cwd, ["add", "--all"]);
  const raw = git(cwd, ["diff", "--cached", "--raw", "-z", "--no-renames", base]).split("\0");
  const stats = new Map<string, [string, string]>();
  for (const entry of git(cwd, ["diff", "--cached", "--numstat", "-z", "--no-renames", base]).split(
    "\0",
  )) {
    const [a, d, ...p] = entry.split("\t");
    if (p.length) stats.set(p.join("\t"), [a ?? "0", d ?? "0"]);
  }
  const changes: Change[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const meta = raw[i]?.replace(/^:/, "").split(" ");
    const path = raw[i + 1] as string;
    if (!meta || meta.length < 5) continue;
    const [oldMode, newMode, , blob, status] = meta as [string, string, string, string, string];
    const [a, d] = stats.get(path) ?? ["0", "0"];
    const binary = a === "-";
    const live = status !== "D" && !/^0+$/.test(blob) && newMode !== GITLINK;
    const size = live ? Number(git(cwd, ["cat-file", "-s", blob]).trim()) : 0;
    const sha256 =
      live && binary
        ? createHash("sha256")
            .update(
              execFileSync("git", ["cat-file", "blob", blob], {
                cwd,
                stdio: "pipe",
                maxBuffer: 64 * 1024 * 1024,
              }),
            )
            .digest("hex")
        : null;
    changes.push({
      path,
      status,
      oldMode,
      newMode,
      added: binary ? 0 : Number(a),
      deleted: binary ? 0 : Number(d),
      binary,
      size,
      sha256,
    });
  }
  return { changes, patch: git(cwd, ["diff", "--cached", "--binary", "--no-renames", base]) };
}

export const diffSince = (cwd: string, base: string) => inspect(cwd, base).patch;

export const fileSha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// The area's checks (lint, tests) run here too, so a pass doesn't rest on the agent's word.
export function runChecks(cwd: string, checks: string[]) {
  const failed: string[] = [];
  for (const c of checks) {
    try {
      execFileSync("sh", ["-c", c], { cwd, stdio: "pipe", timeout: 15 * 60_000 });
    } catch {
      failed.push(c);
    }
  }
  return failed;
}
