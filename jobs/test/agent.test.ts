import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentEnv, tokenPipe } from "../src/agent.ts";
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
