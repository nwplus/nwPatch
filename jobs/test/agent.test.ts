import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_TOOLS,
  agentEnv,
  BROWSER_TOOLS,
  browserServer,
  DENIED_TOOLS,
  runAgent,
  tokenPipe,
  tokenRefused,
} from "../src/agent.ts";
import { runClaude } from "../src/model.ts";

const AGENT = new URL("../src/agent.ts", import.meta.url).pathname;
// A stand-in claude on PATH, in a folder of its own.
const fakeClaude = (script: string) => {
  const bin = mkdtempSync(join(tmpdir(), "claude-"));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
};

describe("what Claude Code signs in with", () => {
  it("knows Claude Code's words for a token it can't use", () => {
    for (const t of [
      "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
      "Not logged in · Please run /login",
      "OAuth token revoked · Please run /login",
    ])
      expect(tokenRefused(t)).toBe(true);
    expect(tokenRefused("Claude AI usage limit reached|1764612000")).toBe(false);
    expect(tokenRefused("TypeError: cannot read property of undefined")).toBe(false);
  });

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

  it("stops a Claude Code that ignores being asked to", async () => {
    const bin = fakeClaude("trap '' TERM; while :; do sleep 0.1; done");
    const started = Date.now();
    const env = { PATH: `${bin}:${process.env.PATH}` };
    await expect(runClaude([], "", { env, timeoutMs: 100, graceMs: 100 })).rejects.toThrow(
      "claude exited null",
    );
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("hands back Claude Code's exit when it quits before reading the whole prompt", async () => {
    const bin = fakeClaude("echo nope >&2; exit 1");
    // Bigger than a pipe's buffer, so the write is still going when it exits.
    const prompt = "x".repeat(1 << 20);
    await expect(
      runClaude([], prompt, { env: { PATH: `${bin}:${process.env.PATH}` } }),
    ).rejects.toThrow("claude exited 1: nope");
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
    expect(String(r.stderr)).toMatch(/the credential has to come in on a pipe/);
    expect(existsSync(mark)).toBe(false);
  });

  // An API run, with this on the pipe where its grant goes.
  const runApi = (credential: string) => {
    const dir = mkdtempSync(join(tmpdir(), "run-"));
    const saw = join(dir, "saw");
    const bin = fakeClaude(
      `printf '%s %s' "$ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL" > ${saw}\necho '{"subtype":"success","is_error":false,"num_turns":1}'`,
    );
    const run = `const { runAgent } = await import(${JSON.stringify(AGENT)});
      const r = await runAgent({ prompt: "x", cwd: ${JSON.stringify(dir)}, reportDir: ${JSON.stringify(dir)},
        budgetUsd: 1, transcript: ${JSON.stringify(join(dir, "t.json"))} });
      console.log(r.ok);`;
    // A shell's pipe, as in the workflow: node's own stdio pipes are sockets.
    const pipe = 'printf "$2" | "$0" --input-type=module -e "$1"';
    const r = spawnSync("sh", ["-c", pipe, process.execPath, run, credential], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOTFIX_AUTH: "api",
        ANTHROPIC_BASE_URL: "https://w.test/anthropic",
      },
    });
    return { r, saw: existsSync(saw) ? readFileSync(saw, "utf8") : null };
  };

  it("becomes Claude Code's API key for the Worker's proxy on an API run", () => {
    const grant = "0a".repeat(24);
    const { r, saw } = runApi(grant);
    expect(r.stdout, r.stderr).toBe("true\n");
    expect(saw).toBe(`${grant} https://w.test/anthropic`);
  });

  // An API run's credential goes in Claude Code's env, where the agent user can read it.
  it("never puts a plan's token there, whatever mode the run thinks it's in", () => {
    const { r, saw } = runApi("sk-ant-oat01-fake");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("that isn't a grant");
    expect(r.stderr).not.toContain("sk-ant-oat01-fake");
    expect(saw).toBeNull();
  });

  // Runs runAgent in its own node so tokenPipe reads a fifo, not vitest's stdin.
  const runPlan = (result: string | object, exit: number, plan = true) => {
    const dir = mkdtempSync(join(tmpdir(), "run-"));
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    const out = JSON.stringify(
      typeof result === "string"
        ? { type: "result", is_error: true, subtype: "success", result, num_turns: 1 }
        : result,
    );
    const bin = fakeClaude(`cat <<'EOF'\n${out}\nEOF\nexit ${exit}`);
    const run = `const { runAgent } = await import(${JSON.stringify(AGENT)});
      const r = await runAgent({ prompt: "x", cwd: ${JSON.stringify(dir)}, reportDir: ${JSON.stringify(dir)},
        budgetUsd: 1, transcript: ${JSON.stringify(join(dir, "t.json"))} });
      console.log(JSON.stringify(r));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", run], {
      stdio: [openSync(fifo, "r+"), "pipe", "pipe"],
      env: { PATH: `${bin}:${process.env.PATH}`, ...(plan ? { HOTFIX_AUTH: "subscription" } : {}) },
    });
    return JSON.parse(String(r.stdout));
  };
  const refused = { ok: false, error: "plan token refused", limit: null };

  it("calls a refused plan token that, whether Claude Code exits 0 or 1", () => {
    expect(runPlan("Not logged in · Please run /login", 0)).toMatchObject({ ...refused, turns: 1 });
    expect(runPlan("Not logged in · Please run /login", 1)).toMatchObject({ ...refused, turns: 1 });
  });

  // 2.1.321 exits 1 on every error result, and that JSON lists the input of each denied call too.
  it("doesn't take the agent's own denied command for a refused token", () => {
    const maxTurns = {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      num_turns: 80,
      total_cost_usd: 0,
      errors: ["Reached maximum number of turns (80)"],
      permission_denials: [
        {
          tool_name: "Bash",
          tool_use_id: "t1",
          tool_input: { command: 'grep -rn "Not logged in" src/components' },
        },
      ],
    };
    expect(runPlan(maxTurns, 1)).toMatchObject({
      ok: false,
      error: "error_max_turns",
      turns: 80,
      limit: null,
    });
  });

  it("lets a usage limit win over a refused token, whether Claude Code exits 0 or 1", () => {
    for (const exit of [0, 1]) {
      const r = runPlan("Not logged in. Claude AI usage limit reached|1764612000", exit);
      expect(r).toMatchObject({ error: "usage limit", limit: { resets: "epoch:1764612000" } });
    }
  });

  it("leaves an API run's auth error as it was", () => {
    expect(runPlan("Not logged in · Please run /login", 0, false).error).toBe("success");
    expect(runPlan("Not logged in · Please run /login", 1, false).error).not.toBe(
      "plan token refused",
    );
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
    // Prefixes, so --caps=vision counts too.
    const banned = [
      "--no-sandbox",
      "--caps",
      "--allow-unrestricted-file-access",
      "--allowed-origins",
      "--config",
      "--init-",
      "--secrets",
      "--output-max-size",
    ];
    expect(s.args.filter((a) => banned.some((b) => a.startsWith(b)))).toEqual([]);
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
    expect(args).toContain("--strict-mcp-config");
    const allowed = args.indexOf("--allowedTools");
    const next = args.findIndex((a, i) => i > allowed && a.startsWith("--"));
    expect(args.slice(allowed + 1, next)).toEqual(expect.arrayContaining(BROWSER_TOOLS));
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

describe("allowed tools", () => {
  it("lets the agent regenerate the client", () => {
    expect(ALLOWED_TOOLS).toContain("Bash(just gen-client)");
  });
});

// Code from an earlier run can plant .claude/settings.json in the checkout, and under
// --setting-sources project its env reached Claude Code, plan token and all.
describe("the repo's own settings and instructions", () => {
  // NUL-separated, since the appended prompt has newlines in it.
  const argsIn = async (checkout: string) => {
    const argv = join(mkdtempSync(join(tmpdir(), "argv-")), "argv");
    const bin = fakeClaude(
      `printf '%s\\0' "$@" > ${argv}\necho '{"subtype":"success","is_error":false,"num_turns":1,"total_cost_usd":0}'`,
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const report = mkdtempSync(join(tmpdir(), "report-"));
      await runAgent({
        prompt: "x",
        cwd: checkout,
        reportDir: report,
        budgetUsd: 1,
        transcript: join(report, "t.json"),
      });
    } finally {
      process.env.PATH = path;
    }
    return readFileSync(argv, "utf8").split("\0").slice(0, -1);
  };
  const flag = "--append-system-prompt";

  it("runs Claude Code restricted, with Bash still named, and nothing appended without the files", async () => {
    const args = await argsIn(mkdtempSync(join(tmpdir(), "co-")));
    expect(args).toContain("--restricted");
    expect(args).not.toContain("--setting-sources");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Edit,Write,Glob,Grep,Bash");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--mcp-config");
    expect(args).not.toContain(flag);
  });

  it("appends the root CLAUDE.md and AGENTS.md, each cut at 20,000 characters", async () => {
    const co = mkdtempSync(join(tmpdir(), "co-"));
    writeFileSync(join(co, "CLAUDE.md"), "Use pnpm.\n");
    writeFileSync(join(co, "AGENTS.md"), `${"a".repeat(20_000)}b`);
    const args = await argsIn(co);
    expect(args.filter((a) => a === flag)).toHaveLength(1);
    expect(args[args.indexOf(flag) + 1]).toBe(
      `# The repo's own instructions\n\n## CLAUDE.md\n\nUse pnpm.\n\n## AGENTS.md\n\n${"a".repeat(20_000)}`,
    );
  });

  it("skips one that's a link, and never reads where it points", async () => {
    const co = mkdtempSync(join(tmpdir(), "co-"));
    const secret = join(mkdtempSync(join(tmpdir(), "secret-")), "secret");
    writeFileSync(secret, "the runner's secret");
    symlinkSync(secret, join(co, "CLAUDE.md"));
    writeFileSync(join(co, "AGENTS.md"), "Run the tests.");
    const args = await argsIn(co);
    expect(args[args.indexOf(flag) + 1]).toBe(
      "# The repo's own instructions\n\n## AGENTS.md\n\nRun the tests.",
    );
    expect(args.join("\n")).not.toContain("the runner's secret");
    rmSync(join(co, "AGENTS.md"));
    expect(await argsIn(co)).not.toContain(flag);
  });
});
