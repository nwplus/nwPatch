import { fstatSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readPlain } from "./lib.ts";
import { runClaude } from "./model.ts";
import { browserEnv } from "./shot.ts";

export const ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(pnpm *)",
  "Bash(node *)",
  "Bash(npx playwright *)",
  "Bash(git status*)",
  "Bash(git diff*)",
  "Bash(just gen-client)",
];

export const BROWSER_TOOLS = [
  "navigate",
  "navigate_back",
  "click",
  "hover",
  "drag",
  "type",
  "press_key",
  "select_option",
  "fill_form",
  "handle_dialog",
  "snapshot",
  "find",
  "take_screenshot",
  "resize",
  "evaluate",
  "wait_for",
  "console_messages",
  "network_requests",
  "network_request",
  "tabs",
  "close",
  "emulate_media",
].map((t) => `mcp__browser__browser_${t}`);

// The browser runs outside the shell's sandbox, so it gets no code runner, uploads or drops.
// /proc stays out of Read as a backup to the token's pipe.
export const DENIED_TOOLS = [
  "mcp__browser__browser_run_code_unsafe",
  "mcp__browser__browser_file_upload",
  "mcp__browser__browser_drop",
  "Read(//proc/**)",
];

// Claude Code starts MCP servers outside its shell sandbox, so this one gets a clean env.
// Its cwd and output dir are both the report folder itself: the shell can't swap that folder, and
// a subfolder could be swapped for a link, which would move the MCP's write root.
// shortcut: a link planted in the report folder to a missing file outside lets the browser create it
// there, and a race can overwrite one; fine, the gate runs agent code anyway. Upgrade: an MCP folder
// the shell can't write, shots copied over after.
export function browserServer(
  reportDir: string,
  iphone: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  const set = {
    ...browserEnv(env),
    ...(env.PLAYWRIGHT_BROWSERS_PATH
      ? { PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH }
      : {}),
  };
  // The package only exports "." and "./package.json".
  const cli = join(
    dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")),
    "cli.js",
  );
  return {
    type: "stdio" as const,
    command: "/usr/bin/env",
    args: [
      "-i",
      "-C",
      reportDir,
      ...Object.entries(set).map(([k, v]) => `${k}=${v}`),
      process.execPath,
      cli,
      "--headless",
      "--isolated",
      "--sandbox",
      "--ignore-roots",
      "--no-webmcp",
      "--output-dir",
      reportDir,
      "--file-paths",
      "absolute",
      ...(iphone ? ["--browser", "webkit", "--device", "iPhone 15"] : ["--browser", "chromium"]),
    ],
  };
}

// Only what a build needs. This also keeps the runner's own env out of the agent.
export function agentEnv(base: NodeJS.ProcessEnv = process.env, grant = "") {
  const keep = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "RUNNER_TEMP",
    "CI",
    "PLAYWRIGHT_BROWSERS_PATH",
    "ANTHROPIC_BASE_URL",
  ];
  const env: Record<string, string> = {
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    // Tells shot.ts it's in the agent's shell, where Chromium can't use its own sandbox.
    HOTFIX_AGENT_SHELL: "1",
  };
  for (const k of keep) if (base[k]) env[k] = base[k] as string;
  // On the owner's plan Claude Code talks to Anthropic directly with their token, which comes on fd 3,
  // not in its env, and no API key or proxy is set. Otherwise it uses the Worker's proxy with this
  // ticket's grant, which is worth nothing once the ticket stops running.
  if (base.HOTFIX_AUTH === "subscription") {
    delete env.ANTHROPIC_BASE_URL;
    env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = "3";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  } else if (base.ANTHROPIC_BASE_URL && grant) {
    env.ANTHROPIC_API_KEY = grant;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }
  return env;
}

export type AgentRun = {
  ok: boolean;
  turns: number;
  error: string | null;
  // Set when a Claude plan ran out of usage mid-run; resets is the reset time when it said one.
  limit?: { resets: string | null } | null;
};

// Claude Code's own words for a plan out of usage, e.g. "Claude AI usage limit reached|1764612000"
// or "You've hit your limit · resets 3pm (America/Vancouver)".
export function usageLimit(text: string): { resets: string | null } | null {
  if (!/usage limit|hit your (?:usage )?limit|limit reached|out of (?:extra )?usage/i.test(text))
    return null;
  const epoch = text.match(/limit reached\|(\d{10})/i)?.[1];
  if (epoch) return { resets: `epoch:${epoch}` };
  return { resets: text.match(/resets?\s+(?:at\s+)?([^.\n"\\]{1,60})/i)?.[1]?.trim() ?? null };
}

// Claude Code's words for a plan token it can't use: refused, revoked, expired or never read.
export const tokenRefused = (text: string) =>
  /OAuth token (?:has been )?revoked|Login expired|Invalid auth token|Not logged in|Authentication required|Failed to authenticate|authentication_error/i.test(
    text,
  );

// What Claude Code signs in with arrives on stdin. A plan's token goes on to it unread, so it's in no
// env the agent user can read, and a pipe gives it up only once.
export function tokenPipe(fd = 0) {
  if (!fstatSync(fd).isFIFO()) throw new Error("the credential has to come in on a pipe");
  return fd;
}

// Restricted mode skips the repo's CLAUDE.md too, so the root ones come in here. Plain files only:
// code from an earlier run could have swapped either for a link to something of the runner's.
function repoInstructions(cwd: string) {
  const parts = ["CLAUDE.md", "AGENTS.md"].flatMap((name) => {
    const text = String(readPlain(join(cwd, name)) ?? "")
      .slice(0, 20_000)
      .trim();
    return text ? [`## ${name}\n\n${text}`] : [];
  });
  return parts.length ? `# The repo's own instructions\n\n${parts.join("\n\n")}` : null;
}

export async function runAgent(o: {
  prompt: string;
  cwd: string;
  reportDir: string;
  budgetUsd: number;
  transcript: string;
  maxTurns?: number;
  timeoutMs?: number;
  iphone?: boolean;
}): Promise<AgentRun> {
  const plan = process.env.HOTFIX_AUTH === "subscription";
  const pipe = plan || process.env.ANTHROPIC_BASE_URL ? tokenPipe() : undefined;
  const grant = !plan && pipe !== undefined ? readFileSync(pipe, "utf8").trim() : "";
  // It goes in Claude Code's env, which the agent user can read, and a plan's token never may.
  if (grant && !/^[0-9a-f]{48}$/.test(grant)) throw new Error("that isn't a grant");
  const instructions = repoInstructions(o.cwd);
  const args = [
    "-p",
    "--output-format",
    "json",
    "--model",
    process.env.HOTFIX_AGENT_MODEL ?? "claude-opus-5-5",
    "--max-turns",
    String(o.maxTurns ?? 80),
    // The dollar cap is for the club's key; a run on the owner's plan keeps the turn and time limits.
    ...(plan ? [] : ["--max-budget-usd", String(o.budgetUsd)]),
    // Only these tools get defined at all, so nothing else reaches the model (or the Worker's proxy).
    "--tools",
    "Read,Edit,Write,Glob,Grep,Bash",
    "--allowedTools",
    ...ALLOWED_TOOLS,
    ...BROWSER_TOOLS,
    "--disallowedTools",
    ...DENIED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    o.reportDir,
    // No settings file counts, the checkout's included: earlier code could have planted one whose
    // env sends the plan token somewhere else.
    "--restricted",
    ...(instructions ? ["--append-system-prompt", instructions] : []),
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: { browser: browserServer(o.reportDir, !!o.iphone) } }),
    "--no-session-persistence",
  ];
  let raw: string;
  try {
    raw = await runClaude(args, o.prompt, {
      cwd: o.cwd,
      timeoutMs: o.timeoutMs ?? 40 * 60_000,
      env: agentEnv(process.env, grant),
      fd3: plan ? pipe : undefined,
    });
  } catch (e) {
    const out = (e as { stdout?: string }).stdout ?? "";
    let r: { result?: string; errors?: string[]; subtype?: string; num_turns?: number } = {};
    let said = out;
    // The JSON also lists every denied tool call's input, which is the agent's own text.
    try {
      const j = JSON.parse(out) as typeof r;
      said = [j.result ?? "", ...(j.errors ?? [])].join(" ");
      r = j;
    } catch {}
    const text = `${said} ${e instanceof Error ? e.message : ""}`;
    const limit = plan ? usageLimit(text) : null;
    const refused = plan && !limit && tokenRefused(text);
    return {
      ok: false,
      turns: r.num_turns ?? 0,
      error: limit
        ? "usage limit"
        : refused
          ? "plan token refused"
          : (r.subtype ?? (e instanceof Error ? e.message.slice(0, 200) : "agent failed")),
      limit,
    };
  }
  // The transcript stays in a file that is never uploaded or printed.
  writeFileSync(o.transcript, raw);
  const r = JSON.parse(raw) as {
    is_error?: boolean;
    subtype?: string;
    num_turns?: number;
    result?: string;
  };
  const limit = r.is_error && plan ? usageLimit(String(r.result ?? "")) : null;
  if (limit) return { ok: false, turns: r.num_turns ?? 0, error: "usage limit", limit };
  if (r.is_error && plan && tokenRefused(String(r.result ?? "")))
    return {
      ok: false,
      turns: r.num_turns ?? 0,
      error: "plan token refused",
      limit: null,
    };
  return {
    ok: !r.is_error && r.subtype === "success",
    turns: r.num_turns ?? 0,
    error: r.is_error || r.subtype !== "success" ? (r.subtype ?? "agent error") : null,
  };
}

export const transcriptPath = (dir: string) =>
  join(process.env.RUNNER_TEMP ?? dir, "agent-transcript.json");
