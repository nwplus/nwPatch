import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentEnv,
  BROWSER_TOOLS,
  browserServer,
  DENIED_TOOLS,
  runAgent,
  tokenPipe,
} from "../src/agent.ts";
import { runClaude } from "../src/model.ts";

const AGENT = new URL("../src/agent.ts", import.meta.url).pathname;
// A stand-in claude on PATH, in a folder of its own.
const fakeClaude = (script: string) => {
  const bin = mkdtempSync(join(tmpdir(), "claude-"));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
};

describe("the plan token", () => {
  it("never goes in the agent's env, only the descriptor Claude Code reads it from", () => {
    const env = agentEnv(
      { PATH: "/bin", HOTFIX_AUTH: "subscription", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret" },
      "",
    );
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe("3");
    expect(JSON.stringify(env)).not.toContain("sk-ant-oat01-secret");
    const api = agentEnv({ PATH: "/bin", ANTHROPIC_BASE_URL: "https://w.test/anthropic" }, "grant");
    expect(api).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
  });

  it("only comes in on a pipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "pipe-"));
    expect(() => tokenPipe(openSync(join(dir, "plain"), "w"))).toThrow(/pipe/);
    execFileSync("mkfifo", [join(dir, "fifo")]);
    // Read-write, so opening it doesn't wait for a writer.
    const fifo = openSync(join(dir, "fifo"), "r+");
    expect(tokenPipe(fifo)).toBe(fifo);
  });

  it("reaches Claude Code as fd 3", async () => {
    const bin = fakeClaude("cat /dev/fd/3");
    writeFileSync(join(bin, "token"), "tok-123");
    const out = await runClaude([], "", {
      env: { PATH: `${bin}:${process.env.PATH}` },
      fd3: openSync(join(bin, "token"), "r"),
    });
    expect(out).toBe("tok-123");
  });

  it("stops a plan run whose stdin isn't a pipe before Claude Code starts", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-"));
    const mark = join(dir, "claude-ran");
    const bin = fakeClaude(`touch ${mark}`);
    writeFileSync(join(dir, "plain"), "");
    const run = `const { runAgent } = await import(${JSON.stringify(AGENT)});
      await runAgent({ prompt: "x", cwd: ${JSON.stringify(dir)}, reportDir: ${JSON.stringify(dir)},
        budgetUsd: 1, transcript: ${JSON.stringify(join(dir, "t.json"))} });`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", run], {
      stdio: [openSync(join(dir, "plain"), "r"), "pipe", "pipe"],
      env: { PATH: `${bin}:${process.env.PATH}`, HOTFIX_AUTH: "subscription" },
    });
    expect(r.status).not.toBe(0);
    expect(String(r.stderr)).toMatch(/has to come in on a pipe/);
    expect(existsSync(mark)).toBe(false);
  });
});

describe("the agent's browser", () => {
  const secrets = {
    ANTHROPIC_API_KEY: "sk-ant-api03-x",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x",
    GH_TOKEN: "ghs_x",
    HOTFIX_BUILD_ENV: "NEXT_PUBLIC_X=1",
  };
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/a",
    LANG: "C.UTF-8",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
    ...secrets,
  };

  it("starts with a clean env, in the report folder, with Chromium's sandbox on", () => {
    const s = browserServer("/r", false, env);
    expect(s.command).toBe("/usr/bin/env");
    expect(s.args.slice(0, 3)).toEqual(["-i", "-C", "/r"]);
    const set = s.args.filter((a) => /^[A-Z_]+=/.test(a)).map((a) => a.split("=")[0]);
    expect(set).toEqual(["PATH", "HOME", "LANG", "PLAYWRIGHT_BROWSERS_PATH"]);
    for (const v of Object.values(secrets)) expect(JSON.stringify(s)).not.toContain(v);
    expect(s.args).toEqual(
      expect.arrayContaining([
        "--headless",
        "--isolated",
        "--sandbox",
        "--ignore-roots",
        "--no-webmcp",
      ]),
    );
    expect(s.args[s.args.indexOf("--output-dir") + 1]).toBe("/r");
    expect(s.args[s.args.indexOf("--output-dir") + 1]).toBe(s.args[s.args.indexOf("-C") + 1]);
    for (const f of [
      "--no-sandbox",
      "--caps",
      "--allow-unrestricted-file-access",
      "--allowed-origins",
      "--config",
    ])
      expect(s.args).not.toContain(f);
    expect(s.args.slice(-2)).toEqual(["--browser", "chromium"]);
  });

  it("uses WebKit with the iPhone profile for iPhone reports", () => {
    expect(browserServer("/r", true, env).args.slice(-4)).toEqual([
      "--browser",
      "webkit",
      "--device",
      "iPhone 15",
    ]);
  });

  it("hands Claude Code the browser inline and the denied tools as their own list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inline-"));
    const argv = join(dir, "argv");
    const bin = fakeClaude(
      `printf '%s\\n' "$@" > ${argv}\necho '{"subtype":"success","is_error":false,"num_turns":1,"total_cost_usd":0}'`,
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const browser = browserServer(dir, false);
    try {
      const r = await runAgent({
        prompt: "x",
        cwd: dir,
        reportDir: dir,
        budgetUsd: 1,
        transcript: join(dir, "t.json"),
      });
      expect(r.ok).toBe(true);
    } finally {
      process.env.PATH = path;
    }
    const args = readFileSync(argv, "utf8").trimEnd().split("\n");
    const denied = args.indexOf("--disallowedTools");
    expect(args.slice(denied + 1, denied + 1 + DENIED_TOOLS.length)).toEqual(DENIED_TOOLS);
    expect(args[denied + 1 + DENIED_TOOLS.length]).toMatch(/^--/);
    const mcp = args.indexOf("--mcp-config");
    expect(JSON.parse(args[mcp + 1] as string)).toEqual({
      mcpServers: { browser },
    });
    expect(args[mcp + 2]).toMatch(/^--/);
    expect(existsSync(join(dir, "mcp.json"))).toBe(false);
  });

  it("allows the browser's core tools and keeps the risky ones from the model", () => {
    expect(BROWSER_TOOLS).toHaveLength(22);
    for (const t of BROWSER_TOOLS) expect(t).toMatch(/^mcp__browser__browser_[a-z_]+$/);
    expect(DENIED_TOOLS).toEqual([
      "mcp__browser__browser_run_code_unsafe",
      "mcp__browser__browser_file_upload",
      "mcp__browser__browser_drop",
      "Read(//proc/**)",
    ]);
    expect(BROWSER_TOOLS.filter((t) => DENIED_TOOLS.includes(t))).toEqual([]);
  });
});
