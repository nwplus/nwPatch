import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clonePrivate, gitAuthEnv } from "../src/checkout.ts";
import { fetchInputs } from "../src/fix.ts";
import { mergeBase } from "../src/gate.ts";
import { apiTarget, CHILD_ENV } from "./fixtures.ts";

const TOKEN = `ghs_${"a".repeat(36)}`;
const FIX = new URL("../src/fix.ts", import.meta.url).pathname;

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
    cwd,
    encoding: "utf8",
  }).trim();

// main and hotfix/x, two commits each, behind a file:// remote. Same clone as from GitHub minus the
// network; the extraheader is only for github.com, so it just goes unused here.
function remote() {
  const d = mkdtempSync(join(tmpdir(), "private-"));
  const seed = join(d, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  const commit = (n: string) => {
    writeFileSync(join(seed, "a.txt"), `${n}\n`);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", n);
  };
  commit("one");
  commit("two");
  git(seed, "checkout", "-qb", "hotfix/x");
  commit("three");
  commit("four");
  const bare = join(d, "remote.git");
  git(d, "init", "-q", "--bare", bare);
  git(seed, "push", "-q", bare, "main", "hotfix/x");
  return {
    url: `file://${bare}`,
    dir: join(d, "target"),
    tip: (ref: string) => git(bare, "rev-parse", ref),
  };
}

it("checks out the ref with the token in git's env, never in .git/config", () => {
  const r = remote();
  clonePrivate({ remote: r.url, ref: "main", base: "main", dir: r.dir, token: TOKEN });
  expect(git(r.dir, "rev-parse", "HEAD")).toBe(r.tip("main"));
  expect(git(r.dir, "rev-parse", "refs/remotes/origin/main")).toBe(r.tip("main"));
  const config = readFileSync(join(r.dir, ".git/config"), "utf8");
  expect(config).not.toMatch(/extraheader/i);
  expect(config).not.toContain(TOKEN);
});

it("fetches the PR's branch too for a redo", () => {
  const r = remote();
  clonePrivate({
    remote: r.url,
    ref: "main",
    base: "main",
    branch: "hotfix/x",
    dir: r.dir,
    token: TOKEN,
  });
  expect(git(r.dir, "rev-parse", "refs/remotes/origin/hotfix/x")).toBe(r.tip("hotfix/x"));
  expect(git(r.dir, "rev-parse", "HEAD")).toBe(r.tip("main"));
});

// The token's revoked right after the clone, so a merge base past its depth has to come with it.
it("fetches back to where an old PR left the base, however far main has moved since", () => {
  const r = remote();
  const bare = r.url.slice("file://".length);
  const fork = git(bare, "merge-base", "main", "hotfix/x");
  const commits = Array.from(
    { length: 1300 },
    (_, i) =>
      `commit refs/heads/main\ncommitter t <t@t> ${1_700_000_000 + i} +0000\ndata 1\nx\n${i ? "" : "from refs/heads/main^0\n"}`,
  );
  execFileSync("git", ["fast-import", "--quiet"], { cwd: bare, input: commits.join("\n") });
  clonePrivate({
    remote: r.url,
    ref: "main",
    base: "main",
    branch: "hotfix/x",
    dir: r.dir,
    token: TOKEN,
  });
  git(r.dir, "remote", "set-url", "origin", join(r.dir, "gone"));
  expect(mergeBase(r.dir, "origin/hotfix/x")).toBe(fork);
});

it("fails with one fixed line and nothing from git", () => {
  const r = remote();
  const error = (() => {
    try {
      clonePrivate({ remote: r.url, ref: "nope", base: "main", dir: r.dir, token: TOKEN });
    } catch (e) {
      return e;
    }
  })();
  expect((error as Error).message).toBe("the private checkout failed");
  // inspect would show a cause or git's stderr too, if either came along.
  expect(inspect(error)).not.toMatch(/ghs_|fatal|refs\/heads/);
});

it("puts the token in git's env as a base64 header, never as itself", () => {
  const env = gitAuthEnv("ghs_abc");
  expect(env).toEqual({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-access-token:ghs_abc").toString("base64")}`,
    GIT_TERMINAL_PROMPT: "0",
  });
  expect(JSON.stringify(env)).not.toContain("ghs_abc");
});

it("keeps a private target's install output in the report folder, out of the public log", () => {
  const install = (target: string, area: string) => {
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    const co = mkdtempSync(join(tmpdir(), "co-"));
    writeFileSync(join(dir, "job.json"), JSON.stringify({ mode: "fix", ticket: { target, area } }));
    // Not JSON, so the install fails straight away.
    writeFileSync(join(co, "package.json"), "{ not json");
    const r = spawnSync(process.execPath, [FIX, "install", dir, co], {
      encoding: "utf8",
      env: CHILD_ENV,
      timeout: 60_000,
    });
    return { out: r.stdout, log: readFileSync(join(dir, "install.log"), "utf8") };
  };
  const hidden = install("platform", "api");
  expect(hidden.out).toBe("install failed\n");
  expect(hidden.log).not.toBe("");
  const shown = install(apiTarget.id, "site");
  expect(shown.out).toBe(`install failed: ${shown.log.slice(-400)}\n`);
});

// Past the clone's depth the merge base needs a deeper fetch, which can't work once the token is
// revoked, and git's own error would put the repo and its refs in the public log.
it("stops a follow-up or a redo with one fixed line when its base is out of reach", () => {
  const agent = (mode: string, head: string, target: string, area: string) => {
    const r = remote();
    mkdirSync(r.dir);
    git(r.dir, "init", "-q");
    git(r.dir, "remote", "add", "origin", r.url);
    const refs = ["main", "hotfix/x"].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`);
    git(r.dir, "fetch", "-q", "--depth=1", "origin", ...refs);
    git(r.dir, "checkout", "-q", `origin/${head}`);
    git(r.dir, "remote", "set-url", "origin", join(r.dir, "gone"));
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    const job = { mode, ticket: { target, area }, base: "main", branch: "hotfix/x", thread: [] };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    const run = spawnSync(process.execPath, ["--no-warnings", FIX, "agent", dir, r.dir], {
      encoding: "utf8",
      env: CHILD_ENV,
      timeout: 60_000,
    });
    return [run.status, run.stdout, run.stderr];
  };
  const stopped = [1, "", "couldn't find where the branch left its base\n"];
  expect(agent("followup", "hotfix/x", "platform", "api")).toEqual(stopped);
  expect(agent("redo", "main", "platform", "api")).toEqual(stopped);
  // A public target's redo fetches first, and that fails here too.
  expect(agent("redo", "main", apiTarget.id, "site")).toEqual(stopped);
  // Three clones and three runs of fix.ts take 3 to 6 seconds, over vitest's default 5.
}, 15_000);

// A PNG's signature and IHDR's length, whose zeros make git call it binary, then a tag.
const png = (tag: string) =>
  Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from(tag)]);

// A seed repo on main with the platform's folders, and a way to commit files to it.
function seedRepo() {
  const seed = join(mkdtempSync(join(tmpdir(), "platform-")), "seed");
  mkdirSync(join(seed, "apps/api/src"), { recursive: true });
  mkdirSync(join(seed, "e2e/baselines"), { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  const put = (files: Record<string, string | Buffer>, message: string) => {
    for (const [path, body] of Object.entries(files)) writeFileSync(join(seed, path), body);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", message);
  };
  return { seed, put };
}

// The seed's main and hotfix/x behind a file:// remote, cloned as fetch clones a private target.
function cloneOf(seed: string, o: { ref: string; branch?: string }) {
  const bare = join(seed, "../remote.git");
  git(seed, "init", "-q", "--bare", bare);
  git(seed, "push", "-q", bare, "main", "hotfix/x");
  const co = join(seed, "../target");
  clonePrivate({ remote: `file://${bare}`, base: "main", dir: co, token: TOKEN, ...o });
  return co;
}

// The real agent command on a hotfix/x job, with a stand-in claude that only answers.
function agentOn(co: string, mode: string, target = "platform", area = "api") {
  const report = mkdtempSync(join(tmpdir(), "report-"));
  const ticket = { id: "abc123", target, area, kind: "site-bug", summary: "x", force: 0 };
  const job = { mode, ticket, base: "main", branch: "hotfix/x", text: "x", thread: [] };
  writeFileSync(join(report, "job.json"), JSON.stringify({ ...job, images: [] }));
  const bin = mkdtempSync(join(tmpdir(), "claude-"));
  const done = '{"type":"result","subtype":"success","is_error":false,"num_turns":1}';
  const claude = `#!/bin/sh\ncat > /dev/null\necho '${done}'\n`;
  writeFileSync(join(bin, "claude"), claude, { mode: 0o755 });
  const run = spawnSync(process.execPath, ["--no-warnings", FIX, "agent", report, co], {
    encoding: "utf8",
    env: { ...CHILD_ENV, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: report },
    timeout: 60_000,
  });
  const prompt = join(report, "prompt.md");
  return {
    log: [run.status, run.stdout, run.stderr],
    prompt: existsSync(prompt) ? readFileSync(prompt, "utf8") : "",
  };
}

// The PR's branch holds the bot's baselines from its first run. A redo puts the folder back to
// the base's before the agent starts, so e2e records them again on the merged code.
it("redoes a private stack target on its clone with the baselines folder back at the base's", () => {
  const { seed, put } = seedRepo();
  const base = { home: png("home"), teams: png("teams") };
  put({ "apps/api/src/a.ts": "one\n", "e2e/baselines/home.png": base.home }, "base");
  put({ "e2e/baselines/teams.png": base.teams }, "teams");
  git(seed, "checkout", "-qb", "hotfix/x");
  put(
    {
      "apps/api/src/a.ts": "two\n",
      "e2e/baselines/home.png": png("home, the bot's"),
      "e2e/baselines/teams.png": png("teams, the bot's"),
      "e2e/baselines/new.png": png("new"),
    },
    "fix",
  );
  git(seed, "checkout", "-q", "main");
  const home = png("home, main's");
  put({ "apps/api/src/a.ts": "uno\n", "e2e/baselines/home.png": home }, "someone else's change");
  const co = cloneOf(seed, { ref: "main", branch: "hotfix/x" });

  const run = agentOn(co, "redo");
  expect(run.log).toEqual([0, "agent finished in 1 turns\n", ""]);
  expect(git(co, "status", "--porcelain", "--", "e2e/baselines/")).toBe("");
  expect(readFileSync(join(co, "e2e/baselines/home.png"))).toEqual(home);
  expect(readFileSync(join(co, "e2e/baselines/teams.png"))).toEqual(base.teams);
  expect(existsSync(join(co, "e2e/baselines/new.png"))).toBe(false);
  // The fix came over, and the agent hears only of the conflict it can resolve.
  expect(readFileSync(join(co, "apps/api/src/a.ts"), "utf8")).toContain("<<<<<<<");
  expect(run.prompt).toContain("Files with conflict markers: `apps/api/src/a.ts`.");
});

// A follow-up's prompt shows the branch's diff against its base, which holds the bot's baselines
// from its first run: binary noise that could push the code out of the 20,000 characters it gets.
it("leaves the bot's baselines out of a stack target's follow-up diff", () => {
  const { seed, put } = seedRepo();
  put({ "apps/api/src/a.ts": "one\n", "e2e/baselines/home.png": png("home") }, "base");
  git(seed, "checkout", "-qb", "hotfix/x");
  put({ "apps/api/src/a.ts": "two\n", "e2e/baselines/home.png": png("home, the bot's") }, "fix");
  const co = cloneOf(seed, { ref: "hotfix/x" });
  const diff = (prompt: string) => prompt.match(/<diff>\n([\s\S]*)\n<\/diff>/)?.[1] ?? "";

  const run = agentOn(co, "followup");
  expect(run.log).toEqual([0, "agent finished in 1 turns\n", ""]);
  expect(diff(run.prompt)).toContain("diff --git a/apps/api/src/a.ts b/apps/api/src/a.ts");
  expect(diff(run.prompt)).toContain("\n-one\n+two\n");
  expect(diff(run.prompt)).not.toMatch(/e2e\/baselines|GIT binary patch/);
});

describe("fetch for a private target", () => {
  const inputs = {
    mode: "fix",
    ticket: { id: "abc123", target: "platform", section: null, auth: "api" },
    base: "main",
    branch: "hotfix/x-abc123",
    repo: "nwplus/platform",
    text: "",
    thread: [],
    files: [],
    images: [],
    hashes: [],
    private: true,
  };
  let calls: string[] = [];
  let readToken: () => Response;
  let planToken: () => Response;

  beforeEach(() => {
    calls = [];
    readToken = () => Response.json({ token: TOKEN });
    planToken = () => Response.json({ token: "sk-ant-oat01-fake" });
    inputs.ticket.auth = "api";
    vi.stubEnv("WORKER_URL", "https://worker.test");
    vi.stubEnv("RUNNER_TEMP", mkdtempSync(join(tmpdir(), "temp-")));
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://oidc.test/token?api-version=2.0");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "request-token");
    // git refuses https before it connects, so the clone fails here without the network.
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push(
        `${init.method ?? "GET"} ${url} ${new Headers(init.headers).get("authorization")}`,
      );
      if (url.startsWith("https://oidc.test/")) return Response.json({ value: "jwt" });
      if (url.endsWith("/oidc/exchange")) return Response.json({ token: "grant" });
      if (url.endsWith("/grant/inputs")) return Response.json({ inputs });
      if (url.endsWith("/grant/read-token")) return readToken();
      if (url.endsWith("/grant/plan-token")) return planToken();
      return new Response(null, { status: 204 });
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("revokes the read token even when the clone fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    const checkout = join(mkdtempSync(join(tmpdir(), "co-")), "target");
    await expect(fetchInputs("abc123", dir, checkout)).rejects.toThrow(
      /^the private checkout failed$/,
    );
    expect(calls.slice(-2)).toEqual([
      "GET https://worker.test/grant/read-token Bearer grant",
      `DELETE https://api.github.com/installation/token Bearer ${TOKEN}`,
    ]);
    expect(readFileSync(join(checkout, ".git/config"), "utf8")).not.toContain(TOKEN);
  });

  // send runs after a failed step too, and with the job and a reason it hands publish a result that
  // says the clone failed, rather than none at all.
  it("leaves the job and a fixed reason for send when the clone fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    const checkout = join(mkdtempSync(join(tmpdir(), "co-")), "target");
    await expect(fetchInputs("abc123", dir, checkout)).rejects.toThrow();
    const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
    expect(read(join(dir, "job.json")).ticket.id).toBe("abc123");
    expect(read(join(String(process.env.RUNNER_TEMP), "hotfix-job.json")).ticket.id).toBe("abc123");
    expect(read(join(dir, "agent.json"))).toEqual({
      ok: false,
      error: "the target couldn't be cloned",
    });
  });

  const credential = () =>
    readFileSync(join(String(process.env.RUNNER_TEMP), "hotfix-credential"), "utf8");
  const fetchIt = async () => {
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    // The clone fails here (no network), after the credential's in place.
    await expect(fetchInputs("abc123", dir, join(dir, "target"))).rejects.toThrow();
    return dir;
  };

  it("leaves an API run its grant to sign in with, and never asks for the plan token", async () => {
    await fetchIt();
    expect(credential()).toBe("grant");
    expect(calls.filter((c) => c.includes("plan-token"))).toEqual([]);
  });

  it("leaves a plan run the owner's token, for the runner alone, and has GitHub hide it", async () => {
    inputs.ticket.auth = "subscription";
    vi.stubEnv("GITHUB_ACTIONS", "true");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await fetchIt();
    expect(credential()).toBe("sk-ant-oat01-fake");
    const file = join(String(process.env.RUNNER_TEMP), "hotfix-credential");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(log.mock.calls).toEqual([["::add-mask::sk-ant-oat01-fake"]]);
    log.mockRestore();
  });

  it("stops with a reason for the thread when the Worker won't hand the plan token over", async () => {
    inputs.ticket.auth = "subscription";
    planToken = () => new Response("no press for this run", { status: 403 });
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    await expect(fetchInputs("abc123", dir, join(dir, "target"))).rejects.toThrow(
      "the Worker didn't hand over the plan token (403)",
    );
    expect(JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"))).toEqual({
      ok: false,
      error: "the Worker didn't hand over the plan token",
    });
    // It stops there, before the read token and the clone.
    expect(calls.filter((c) => c.includes("read-token"))).toEqual([]);
  });

  it("stops with a fixed line without a folder to clone into, or without a token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "report-"));
    await expect(fetchInputs("abc123", dir)).rejects.toThrow(
      /^the private checkout needs a folder$/,
    );
    readToken = () => new Response("gone", { status: 404 });
    await expect(fetchInputs("abc123", dir, join(dir, "target"))).rejects.toThrow(
      /^no read token$/,
    );
    // The folder check comes before the token is taken, and there's nothing to revoke after a 404.
    expect(calls.filter((c) => /read-token|DELETE/.test(c))).toEqual([
      "GET https://worker.test/grant/read-token Bearer grant",
    ]);
  });
});
