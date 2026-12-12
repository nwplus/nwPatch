import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clonePrivate, gitAuthEnv } from "../src/checkout.ts";
import { fetchInputs } from "../src/fix.ts";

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
      timeout: 60_000,
    });
    return { out: r.stdout, log: readFileSync(join(dir, "install.log"), "utf8") };
  };
  const hidden = install("platform", "api");
  expect(hidden.out).toBe("install failed\n");
  expect(hidden.log).not.toBe("");
  const shown = install("nwhacks-2027", "site");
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
      timeout: 60_000,
    });
    return [run.status, run.stdout, run.stderr];
  };
  const stopped = [1, "", "couldn't find where the branch left its base\n"];
  expect(agent("followup", "hotfix/x", "platform", "api")).toEqual(stopped);
  expect(agent("redo", "main", "platform", "api")).toEqual(stopped);
  // A public target's redo fetches first, and that fails here too.
  expect(agent("redo", "main", "nwhacks-2027", "site")).toEqual(stopped);
});

describe("fetch for a private target", () => {
  const inputs = {
    mode: "fix",
    ticket: { id: "abc123", target: "platform", section: null },
    base: "main",
    branch: "hotfix/x-abc123",
    repo: "nwplus/platform",
    site_url: "https://portal.test",
    text: "",
    thread: [],
    files: [],
    images: [],
    frame: null,
    hashes: [],
    private: true,
  };
  let calls: string[] = [];
  let readToken: () => Response;

  beforeEach(() => {
    calls = [];
    readToken = () => Response.json({ token: TOKEN });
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
