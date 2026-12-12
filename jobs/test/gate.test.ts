import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";
import { gatePaths } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { ticketBlocks, ticketNumber } from "@nwplus/hotfix-targets/shared";
import { describe, expect, it } from "vitest";
import { agentEnv } from "../src/agent.ts";
import { gateStep, shotPairs } from "../src/fix.ts";
import { type Change, fileSha256, gate, inspect, mergeBase } from "../src/gate.ts";
import { prBody, prText, prTitle } from "../src/publish.ts";
import { imageRefs, startState } from "../src/report.ts";

const FIX = new URL("../src/fix.ts", import.meta.url).pathname;

const area = {
  paths: ["src/**", "public/**"],
  max_diff: { files: 3, lines: 20 },
  binary_paths: [],
  binary_max_kb: 200,
};
const change = (over: Partial<Change>): Change => ({
  path: "src/a.tsx",
  status: "M",
  oldMode: "100644",
  newMode: "100644",
  added: 1,
  deleted: 0,
  binary: false,
  size: 10,
  sha256: null,
  ...over,
});

// A throwaway repo with one commit on main.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "src/a.ts"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
  return {
    dir,
    git,
    check: () => gate(inspect(dir, "main").changes, area, { patch: inspect(dir, "main").patch }),
  };
}

const BASELINES_CHANGED = "the agent changed e2e baselines, which only the bot re-records";
// The signature and IHDR's length, whose zeros make git call it binary, then random bytes that
// deflate can't shrink, so a big one is over the patch limit the way a real PNG is.
const png = (size = 16) =>
  Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), randomBytes(size)]);

// The platform's main with a baseline, and the bot's PR on top: a fix and the baseline re-recorded.
function platformPr() {
  const dir = mkdtempSync(join(tmpdir(), "gate-pr-"));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
  mkdirSync(join(dir, "apps/api/src"), { recursive: true });
  mkdirSync(join(dir, "e2e/baselines"), { recursive: true });
  writeFileSync(join(dir, "apps/api/src/a.ts"), "one\n");
  writeFileSync(join(dir, "e2e/baselines/home.png"), png());
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-qb", "hotfix/x");
  writeFileSync(join(dir, "apps/api/src/a.ts"), "two\n");
  writeFileSync(join(dir, "e2e/baselines/home.png"), png(80 * 1024));
  git("commit", "-qam", "the fix and its baseline");
  return dir;
}

describe("gate", () => {
  it("lets a generated file through only with gatePaths", () => {
    const platform = getTarget("platform");
    const portal = platform.areas.find((a) => a.id === "portal") as Area;
    const changes = [change({ path: "apps/api/openapi.json" })];
    const wide = { ...area, paths: gatePaths(platform, portal) };
    expect(gate(changes, wide).ok).toBe(true);
    expect(gate(changes, { ...area, paths: portal.paths }).reasons[0]).toContain("outside");
  });

  it("passes a small change inside the area and fails empty, outside or oversized ones", () => {
    expect(gate([change({ added: 2, deleted: 1 })], area)).toMatchObject({
      ok: true,
      files: 1,
      lines: 3,
    });
    expect(gate([], area).reasons).toEqual(["the agent changed nothing"]);
    expect(gate([change({ path: "package.json" })], area).reasons[0]).toContain("outside");
    const many = ["a", "b", "c", "d"].map((p) => change({ path: `src/${p}.ts` }));
    expect(gate(many, area).reasons).toEqual(["4 files changed, the limit is 3"]);
    expect(gate([change({ added: 15, deleted: 6 })], area).reasons).toEqual([
      "21 lines changed, the limit is 20",
    ]);
  });

  it("refuses a patch that leaves merge conflict markers, and not a line that only looks close", () => {
    const left = "+++ b/src/a.ts\n+<<<<<<< HEAD\n+uno\n+=======\n+two\n+>>>>>>> hotfix/x\n";
    expect(gate([change({})], area, { patch: left }).reasons).toEqual([
      "it leaves merge conflict markers",
    ]);
    expect(gate([change({})], area, { patch: "+++ b/src/a.ts\n+// <<<<<<< not one\n" }).ok).toBe(
      true,
    );
  });

  it("refuses a symlink, even under public/", () => {
    const r = repo();
    symlinkSync("../../../../etc/passwd", join(r.dir, "public/leak.txt"));
    expect(r.check().reasons).toContain("public/leak.txt is a symlink");
  });

  it("refuses a gitlink (a nested repo)", () => {
    const r = repo();
    const inner = join(r.dir, "src/sub");
    mkdirSync(inner);
    execFileSync("git", ["init", "-q"], { cwd: inner });
    writeFileSync(join(inner, "x"), "x");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: inner });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], {
      cwd: inner,
    });
    expect(r.check().reasons).toContain("src/sub is a submodule");
  });

  // git names the agent's folders when it warns or fails, and the gate step's log is public.
  it("keeps git's own words out of the gate step's log", () => {
    const step = (commit: boolean) => {
      const r = repo();
      r.git("update-ref", "refs/remotes/origin/main", "HEAD");
      const inner = join(r.dir, "src/note-from-the-agent");
      mkdirSync(inner);
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: inner });
      git("init", "-q");
      writeFileSync(join(inner, "x"), "x");
      if (commit) {
        git("add", ".");
        git("commit", "-qm", "x");
      }
      const report = mkdtempSync(join(tmpdir(), "report-"));
      const job = { ticket: { target: "nwhacks-2027", area: "site" }, base: "main" };
      writeFileSync(join(report, "job.json"), JSON.stringify(job));
      const out = spawnSync(process.execPath, [FIX, "gate", report, r.dir], { encoding: "utf8" });
      return { status: out.status, log: out.stdout + out.stderr };
    };
    // A nested repo makes git warn with its path, and one with no commit makes git fail with it.
    const warned = step(true);
    expect(warned.status).toBe(0);
    expect(warned.log).not.toContain("note-from-the-agent");
    const failed = step(false);
    expect(failed.status).toBe(1);
    expect(failed.log).not.toContain("note-from-the-agent");
  });

  it("refuses chmod +x and executable new files", () => {
    const r = repo();
    chmodSync(join(r.dir, "src/a.ts"), 0o755);
    writeFileSync(join(r.dir, "src/run.sh"), "echo hi\n", { mode: 0o755 });
    const reasons = r.check().reasons;
    expect(reasons).toContain("src/a.ts changes file mode");
    expect(reasons).toContain("src/run.sh changes file mode");
  });

  it("refuses binaries outside binary_paths, and over the size cap inside them", () => {
    const r = repo();
    writeFileSync(join(r.dir, "public/blob.png"), Buffer.from([0, 1, 2, 0, 255]));
    expect(r.check().reasons).toContain("public/blob.png is a binary file");
    const allowed = { ...area, binary_paths: ["public/**"], binary_max_kb: 1 };
    writeFileSync(join(r.dir, "public/big.png"), Buffer.alloc(4096, 0));
    const { changes } = inspect(r.dir, "main");
    expect(gate(changes, allowed).reasons).toEqual(["public/big.png is over 1 KB"]);
  });

  it("refuses dot paths, whatever the globs say", () => {
    const r = repo();
    mkdirSync(join(r.dir, "src/.cache"));
    writeFileSync(join(r.dir, "src/.cache/x.ts"), "x\n");
    writeFileSync(join(r.dir, "public/.htaccess"), "x\n");
    const reasons = r.check().reasons;
    expect(reasons).toContain("src/.cache/x.ts is a dot path");
    expect(reasons).toContain("public/.htaccess is a dot path");
  });

  it("refuses long added lines and big patches", () => {
    const r = repo();
    writeFileSync(join(r.dir, "src/a.ts"), `${"x".repeat(501)}\n`);
    expect(r.check().reasons).toContain("an added line is over 500 characters");
    expect(gate([change({})], area, { patch: "x".repeat(70 * 1024) }).reasons).toContain(
      "the patch is over 64 KB",
    );
  });

  it("refuses added lines that look like a key or token, but not a Firebase web key", () => {
    const patch = (line: string) =>
      `diff --git a/src/a.tsx b/src/a.tsx\n--- a/src/a.tsx\n+++ b/src/a.tsx\n@@ -1 +1 @@\n-x\n+${line}\n`;
    for (const secret of [
      "// sk-ant-oat01-abc",
      "const t = 'xoxb-123-456'",
      "ghp_0123456789abcdef",
      "github_pat_11ABCDEF",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    ]) {
      expect(gate([change({})], area, { patch: patch(secret) }).reasons, secret).toContain(
        "an added line looks like a key or token",
      );
    }
    expect(gate([change({})], area, { patch: patch("apiKey: 'AIzaSyD-public-web-key'") }).ok).toBe(
      true,
    );
  });

  // The diff shows an added line that starts with ++ as +++, like the file's header.
  it("checks added lines that start with ++", () => {
    const r = repo();
    writeFileSync(join(r.dir, "src/a.ts"), `++sk-ant-api03-${"x".repeat(600)}\n`);
    const reasons = r.check().reasons;
    expect(reasons).toContain("an added line is over 500 characters");
    expect(reasons).toContain("an added line looks like a key or token");
  });

  it("refuses a file that copies one of the ticket's images", () => {
    const r = repo();
    const shot = Buffer.from([137, 80, 78, 71, 0, 9, 9, 9]);
    writeFileSync(join(r.dir, "public/shot.png"), shot);
    const { changes } = inspect(r.dir, "main");
    const allowed = { ...area, binary_paths: ["public/**"] };
    expect(gate(changes, allowed, { forbidden: new Set([fileSha256(shot)]) }).reasons).toEqual([
      "public/shot.png copies one of the ticket's screenshots or frames",
    ]);
  });

  it("diffs a follow-up against where the branch left the base, after the base moves on", () => {
    const r = repo();
    r.git("checkout", "-qb", "hotfix/x");
    writeFileSync(join(r.dir, "src/a.ts"), "two\n");
    r.git("commit", "-qam", "fix");
    r.git("checkout", "-q", "main");
    writeFileSync(join(r.dir, "src/b.ts"), "new on main\n");
    r.git("add", ".");
    r.git("commit", "-qm", "main moved");
    r.git("checkout", "-q", "hotfix/x");
    writeFileSync(join(r.dir, "src/a.ts"), "three\n");
    const { changes } = inspect(r.dir, mergeBase(r.dir, "main"));
    expect(changes.map((c) => c.path)).toEqual(["src/a.ts"]);
    // Against the base's tip, main's new file would show up as a deletion.
    expect(
      inspect(r.dir, "main")
        .changes.map((c) => c.path)
        .sort(),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("leaves an excluded folder out of the changes and the patch, and nothing else", () => {
    const dir = platformPr();
    writeFileSync(join(dir, "apps/api/src/a.ts"), "three\n");
    const all = inspect(dir, "origin/main");
    expect(all.changes.map((c) => c.path)).toEqual(["apps/api/src/a.ts", "e2e/baselines/home.png"]);
    const left = inspect(dir, "origin/main", ["e2e/baselines/"]);
    expect(left.changes.map((c) => c.path)).toEqual(["apps/api/src/a.ts"]);
    expect(left.patch).toBe(all.patch.slice(0, all.patch.indexOf("diff --git a/e2e/")));
  });

  // A follow-up's whole-branch diff holds the bot's own re-recorded baselines: outside the area,
  // binary, and over the patch limit.
  it("lets a follow-up through the gate step when its PR already has the bot's baselines", () => {
    const dir = platformPr();
    writeFileSync(join(dir, "apps/api/src/a.ts"), "three\n");
    const platform = getTarget("platform");
    const api = platform.areas.find((a) => a.id === "api") as Area;
    const step = (exclude?: string[]) =>
      gateStep({
        area: { ...api, paths: gatePaths(platform, api), build: { ...api.build, checks: [] } },
        cwd: dir,
        base: "origin/main",
        reportDir: mkdtempSync(join(tmpdir(), "report-")),
        exclude,
      }).gate;
    expect(step(["e2e/baselines/"])).toMatchObject({ ok: true, reasons: [], files: 1, lines: 2 });
    expect(step().reasons).toEqual([
      expect.stringMatching(/^e2e\/baselines\/home\.png is outside /),
      "e2e/baselines/home.png is a binary file",
      "the patch is over 64 KB",
    ]);
  });

  // A pipe's 1 MiB buffer used to hold each check's output, and a longer one failed the check.
  it("keeps every check's output in the report folder's log, however long it is", () => {
    const r = repo();
    writeFileSync(join(r.dir, "src/a.ts"), "two\n");
    const site = getTarget("nwhacks-2027").areas[0] as Area;
    const big = "yes x | head -c 2097152";
    const failing = "echo nope >&2; exit 3";
    const reportDir = mkdtempSync(join(tmpdir(), "report-"));
    const { failedChecks } = gateStep({
      area: { ...site, paths: ["src/**"], build: { ...site.build, checks: [big, failing] } },
      cwd: r.dir,
      base: "main",
      reportDir,
    });
    expect(failedChecks).toEqual([failing]);
    expect(readFileSync(join(reportDir, "checks.log"), "utf8")).toBe(
      `$ ${big}\n${"x\n".repeat(1024 * 1024)}$ ${failing}\nnope\n`,
    );
  });

  it("refuses a baseline the run changed itself, on a stack target only", () => {
    const gateOn = (target: string, area: string) => {
      const dir = platformPr();
      writeFileSync(join(dir, "apps/api/src/a.ts"), "three\n");
      writeFileSync(join(dir, "e2e/baselines/home.png"), png());
      const report = mkdtempSync(join(tmpdir(), "report-"));
      const job = { ticket: { target, area }, base: "main" };
      writeFileSync(join(report, "job.json"), JSON.stringify(job));
      const out = spawnSync(process.execPath, ["--no-warnings", FIX, "gate", report, dir], {
        encoding: "utf8",
      });
      const { reasons } = JSON.parse(readFileSync(join(report, "gate.json"), "utf8"));
      return { log: [out.status, out.stdout, out.stderr], reasons };
    };
    const platform = gateOn("platform", "api");
    expect(platform.log).toEqual([0, "gate failed: 1 files, 2 lines\n", ""]);
    expect(platform.reasons).toEqual([BASELINES_CHANGED]);
    // Without a stack the folder is gated like any other path.
    const site = gateOn("nwhacks-2027", "site");
    expect(site.reasons).toContain("e2e/baselines/home.png is a binary file");
    expect(site.reasons).not.toContain(BASELINES_CHANGED);
  });
});

describe("job plumbing", () => {
  it("only starts an auto, unpaused, in-budget site bug", () => {
    const s = { paused: false, spent_today: 1, per_day_usd: 40 };
    const a = { risk: "auto" } as never;
    expect(startState("site-bug", a, s).state).toBe("queued");
    expect(startState("site-bug", a, { ...s, paused: true }).state).toBe("triaged");
    expect(startState("site-bug", a, { ...s, spent_today: 40 }).state).toBe("routed");
    expect(startState("site-bug", { risk: "ask" } as never, s).state).toBe("routed");
    expect(startState("opinion", a, s).state).toBe("routed");
    expect(startState("needs_info", a, s).state).toBe("needs_info");
  });

  it("gives the agent the area's build env and nothing secret", () => {
    const base = {
      PATH: "/bin",
      HOME: "/home/x",
      SLACK_BOT_TOKEN: "xoxb-secret",
      HOTFIX_API_SECRET: "s",
      GH_TOKEN: "g",
      FIGMA_TOKEN: "f",
      ANTHROPIC_API_KEY: "sk-ant-real",
      SITE_ENV: [
        'NEXT_PUBLIC_FIREBASE_PROJECT_ID="demo"',
        "PATH=/evil",
        "ANTHROPIC_BASE_URL=https://evil.test",
        "HTTPS_PROXY=http://evil.test:8080",
        "NODE_TLS_REJECT_UNAUTHORIZED=0",
        "NODE_EXTRA_CA_CERTS=/tmp/evil.pem",
        "LD_PRELOAD=/tmp/evil.so",
        "BASH_ENV=/tmp/evil.sh",
      ].join("\n"),
    };
    expect(agentEnv(base, "", "SITE_ENV")).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      HOTFIX_AGENT_SHELL: "1",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo",
    });
    // In Actions the value arrives as HOTFIX_BUILD_ENV, and the agent talks to the Worker with its grant.
    const ci = agentEnv(
      {
        PATH: "/bin",
        HOTFIX_BUILD_ENV: "NEXT_PUBLIC_A=1",
        ANTHROPIC_BASE_URL: "https://bot.test/anthropic",
      },
      "g".repeat(48),
      "SITE_ENV",
    );
    expect(ci).toMatchObject({
      NEXT_PUBLIC_A: "1",
      ANTHROPIC_API_KEY: "g".repeat(48),
      ANTHROPIC_BASE_URL: "https://bot.test/anthropic",
    });
    // JSON keys don't go through the dotenv pattern, so lowercase ones get this far.
    const json = JSON.stringify({
      VITE_B: "2",
      PUBLIC_C: "3",
      https_proxy: "http://evil.test:8080",
      LD_PRELOAD: "/tmp/evil.so",
    });
    expect(agentEnv({ PATH: "/bin", HOTFIX_BUILD_ENV: json }, "")).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      HOTFIX_AGENT_SHELL: "1",
      VITE_B: "2",
      PUBLIC_C: "3",
    });
  });

  it("runs on the owner's plan with their token straight to Anthropic, and never leaks it into API mode", () => {
    const base = {
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "https://bot.test/anthropic",
      ANTHROPIC_API_KEY: "sk-ant-real",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-dummy",
    };
    const plan = agentEnv({ ...base, HOTFIX_AUTH: "subscription" }, "g".repeat(48));
    expect(plan.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(plan.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe("3");
    expect(plan.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(plan.ANTHROPIC_API_KEY).toBeUndefined();
    expect(plan.ANTHROPIC_BASE_URL).toBeUndefined();
    const api = agentEnv(base, "g".repeat(48));
    expect(api.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(api.ANTHROPIC_API_KEY).toBe("g".repeat(48));
  });

  it("writes PR titles and bodies without names, links, mentions or the GIF", () => {
    expect(prTitle("faq, hero", "On phones the FAQ title is cut off; also the subline")).toBe(
      "fix(faq): on phones the FAQ title is cut off",
    );
    expect(prTitle("faq", "see https://evil.test @octocat")).not.toMatch(/evil|@o/);
    const template =
      "<!--- Add a GIF that describes how you feel about this PR (or just a cool one) -->\n![](https://media.giphy.com/media/x/giphy.gif)\n\n## Description\n<!--- Describe your changes! -->\n\n## Other considerations\n<!--- Workarounds -->\n";
    const body = prBody(
      template,
      "Centred it. $& and $1 stay as typed. www.evil.test //evil.test ``` @here — done",
      { id: "k3f9qz" },
      { files: 1, lines: 2 },
    );
    expect(body).not.toMatch(/giphy|GIF|evil|—/);
    expect(body).toContain("$& and $1 stay as typed");
    expect(body).toContain("```text\nCentred it.");
    expect(body.match(/```/g)).toHaveLength(2);
    expect(body).toContain("ticket `k3f9qz`");
    expect(body).toContain("Lint and tests ran in the bot's sandbox; see this PR's CI.");
  });

  it("strips links and mentions from the agent's text for GitHub", () => {
    expect(prText("see https://evil.test, www.x.test and //y.test, ping @octocat")).toBe(
      "see (link removed) (link removed) and (link removed) ping @​octocat",
    );
  });

  it("points a ticket at its Slack screenshots, recording stills included", () => {
    const files = [
      { name: "no.pdf" },
      { path: "/r/0.png", url: "https://files.slack.com/a.png", name: "a.png" },
      { path: "/r/1.png", name: "rec.mov (still)", url: "https://files.slack.com/rec-thumb.png" },
    ];
    expect(imageRefs({ files }, [0, 1, 9])).toEqual([
      { name: "a.png", url: "https://files.slack.com/a.png" },
      { name: "rec.mov (still)", url: "https://files.slack.com/rec-thumb.png" },
    ]);
  });

  it("numbers the header only when given a number", () => {
    const t = {
      id: "abc123",
      kind: "site-bug",
      section: "faq",
      device: "phone",
      viewport: "393x852",
      summary: "x",
      state: "routed" as const,
    };
    const header = (n?: number) =>
      (ticketBlocks(t, [], null, false, true, true, n)[0] as { text: { text: string } }).text.text;
    expect(header(3).startsWith("*3.* ")).toBe(true);
    expect(header().startsWith("*3.*")).toBe(false);
    expect(header()).toBe(header(undefined));
  });

  it("numbers a ticket by its place in a thread of two or more", () => {
    const thread = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(ticketNumber(thread, "b")).toBe(2);
    expect(ticketNumber(thread, "z")).toBeNull();
    expect(ticketNumber([{ id: "a" }], "a")).toBeNull();
  });

  it("adds the plan button only when an owner is set", () => {
    const t = {
      id: "abc123",
      kind: "site-bug",
      section: "faq",
      device: "phone",
      viewport: "393x852",
      summary: "x",
      state: "routed" as const,
    };
    expect(JSON.stringify(ticketBlocks(t, [], null))).not.toContain("fix_subscription");
    const withPlan = JSON.stringify(ticketBlocks(t, [], null, true));
    expect(withPlan).toContain("fix_subscription");
    expect(withPlan).toContain("Fix with my Claude plan");
    expect(
      JSON.stringify(ticketBlocks({ ...t, state: "pr_open" as const }, [], null, true)),
    ).not.toContain("fix_subscription");
  });

  it("offers only Not a bug when the area's fixes are off", () => {
    const t = {
      id: "abc123",
      kind: "site-bug",
      section: "faq",
      device: "phone",
      viewport: "393x852",
      summary: "x",
      state: "routed" as const,
    };
    const off = JSON.stringify(ticketBlocks(t, [], null, true, false));
    expect(off).toContain("not_a_bug");
    expect(off).not.toContain("fix_anyway");
    expect(off).not.toContain("fix_subscription");
    const failed = JSON.stringify(
      ticketBlocks({ ...t, state: "failed" as const }, [], null, true, false),
    );
    expect(failed).not.toContain("retry");
    expect(failed).not.toContain("fix_subscription");
  });

  it("leaves out Fix it anyway and Retry without the Worker's key, and keeps Not a bug and the plan button", () => {
    const t = {
      id: "abc123",
      kind: "site-bug",
      section: "faq",
      device: "phone",
      viewport: "393x852",
      summary: "x",
      state: "routed" as const,
    };
    const routed = JSON.stringify(ticketBlocks(t, [], null, true, true, false));
    expect(routed).toContain("not_a_bug");
    expect(routed).toContain("fix_subscription");
    expect(routed).not.toContain("fix_anyway");
    const failed = JSON.stringify(
      ticketBlocks({ ...t, state: "failed" as const }, [], null, true, true, false),
    );
    expect(failed).toContain("fix_subscription");
    expect(failed).not.toContain("retry");
  });

  it("pairs before and after shots with the report's size first", () => {
    const pairs = shotPairs(
      [
        "/s/after-1440x900.png",
        "/s/before-1440x900.png",
        "/s/after-393x852.png",
        "/s/before-393x852.png",
      ],
      "393x852",
    );
    expect(pairs.map((p) => p.size)).toEqual(["393x852", "1440x900"]);
    expect(pairs[0]).toEqual({
      size: "393x852",
      before: "/s/before-393x852.png",
      after: "/s/after-393x852.png",
    });
  });
});
