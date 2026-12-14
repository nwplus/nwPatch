import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { need } from "./lib.ts";

export type Ask = {
  system: string;
  prompt: string;
  images?: string[];
  schema: Record<string, unknown>;
  model?: "small";
};
export type Answer<T> = { data: T; cost: number };

const MODELS = {
  small: process.env.HOTFIX_SMALL_MODEL ?? "claude-haiku-5-5",
};
// $ per million tokens, input then output.
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-opus-5-5": [4, 20],
};
const MEDIA: Record<string, "image/png" | "image/jpeg" | "image/gif" | "image/webp"> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// Workload identity federation (docs/setup.md step 9) once all four are set, the key until then.
const FEDERATION = [
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
];

// Actions has the triage key or federation; this Mac has the logged-in claude CLI instead.
export async function ask<T>(a: Ask): Promise<Answer<T>> {
  if (FEDERATION.every((k) => process.env[k])) return viaSdk<T>(a, await federatedClient());
  if (process.env.ANTHROPIC_API_KEY) return viaSdk<T>(a, new Anthropic());
  if (!process.env.GITHUB_ACTIONS) return viaCli<T>(a);
  const missing = FEDERATION.filter((k) => !process.env[k]).join(", ");
  throw new Error(
    `No Anthropic access in this job: set the ANTHROPIC_API_KEY repo secret (docs/setup.md step 7), or all four federation variables (missing ${missing}; step 9).`,
  );
}

// GitHub's OIDC tokens last about 5 minutes and each can be exchanged only once, so every call
// writes a fresh one to the file the SDK reads when it exchanges.
async function federatedClient() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const request = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !request) throw new Error("Anthropic federation needs id-token: write on this job.");
  const res = await fetch(`${url}&audience=${encodeURIComponent("https://api.anthropic.com")}`, {
    headers: { authorization: `Bearer ${request}` },
  });
  if (!res.ok) throw new Error(`github oidc ${res.status}`);
  const file =
    process.env.ANTHROPIC_IDENTITY_TOKEN_FILE ||
    join(need("RUNNER_TEMP"), "anthropic-identity-token");
  writeFileSync(file, ((await res.json()) as { value: string }).value, { mode: 0o600 });
  process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = file;
  // null leaves ANTHROPIC_API_KEY unread, so the key never goes out alongside federation.
  return new Anthropic({ apiKey: null, authToken: null });
}

async function viaSdk<T>(a: Ask, client: Anthropic): Promise<Answer<T>> {
  const model = MODELS[a.model ?? "small"];
  const images = (a.images ?? []).map((p) => ({
    type: "image" as const,
    source: {
      type: "base64" as const,
      media_type: MEDIA[extname(p).toLowerCase()] ?? "image/png",
      data: readFileSync(p).toString("base64"),
    },
  }));
  const res = await client.messages.create({
    model,
    max_tokens: 16000,
    system: a.system,
    messages: [{ role: "user", content: [...images, { type: "text", text: a.prompt }] }],
    output_config: { format: { type: "json_schema", schema: a.schema } },
  });
  if (res.stop_reason === "refusal") throw new Error("model refused");
  const text = res.content.find((b) => b.type === "text");
  if (text?.type !== "text") throw new Error("model returned no text");
  const [inp, out] = PRICES[model] ?? [4, 20];
  const cost = (res.usage.input_tokens * inp + res.usage.output_tokens * out) / 1e6;
  return { data: JSON.parse(text.text) as T, cost };
}

export function runClaude(
  args: string[],
  input: string,
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string>; fd3?: number } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: opts.fd3 === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", opts.fd3],
    }) as ChildProcessWithoutNullStreams;
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 300_000);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      // stdout rides along: Claude Code prints its JSON result (a usage limit, say) even when it fails.
      else
        reject(
          Object.assign(new Error(`claude exited ${code}: ${err.slice(0, 300)}`), { stdout: out }),
        );
    });
    // If claude exits before reading all of this, the write fails with EPIPE. Its exit code above
    // already says why, and without a listener the EPIPE would crash the whole job.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function viaCli<T>(a: Ask): Promise<Answer<T>> {
  const images = a.images ?? [];
  const dirs = [...new Set(images.map((p) => dirname(p)))];
  const prompt = images.length
    ? `${a.prompt}\n\nImages, in order (read each one with the Read tool before answering):\n${images.map((p, i) => `${i}: ${p}`).join("\n")}`
    : a.prompt;
  const args = [
    "-p",
    "--safe-mode",
    "--no-session-persistence",
    "--model",
    MODELS[a.model ?? "small"],
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(a.schema),
    "--system-prompt",
    a.system,
    "--tools",
    images.length ? "Read" : "",
    ...(images.length ? ["--allowedTools", "Read", "--add-dir", ...dirs] : []),
  ];
  const raw = JSON.parse(await runClaude(args, prompt)) as {
    is_error: boolean;
    structured_output?: T;
    result?: string;
    total_cost_usd?: number;
  };
  if (raw.is_error || raw.structured_output === undefined) {
    throw new Error(`claude: ${raw.result?.slice(0, 200) ?? "no structured output"}`);
  }
  return { data: raw.structured_output, cost: raw.total_cost_usd ?? 0 };
}
