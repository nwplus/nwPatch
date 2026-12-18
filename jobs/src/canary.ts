import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";
import { baseBranch } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { clonePrivate, revokeToken } from "./checkout.ts";
import { e2eFolder, handOverReadToken, jobCopy, plainJson } from "./fix.ts";
import { runChecks } from "./gate.ts";
import { need, oidcToken, writeJson } from "./lib.ts";
import { failedFlows } from "./stack.ts";

// The canary: the fix job's steps on a target's base branch, with no ticket and no agent, so a host
// missing from egress, a flaky flow or a baseline that drifts turns up before a ticket runs into it.
// This log is public, so it prints counts, and the names go to the target's channel via the Worker.

// The clone's commit, in the runner's temp folder where the agent user can't write, read before any
// target code ran.
const CANARY_FILE = "hotfix-canary.json";

async function worker(path: string, body: unknown) {
  return fetch(`${need("WORKER_URL")}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${await oidcToken()}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function start(id: string, dir: string, checkout: string) {
  const target = getTarget(id);
  const base = baseBranch(target);
  const res = await worker("/canary/token", {});
  if (!res.ok) throw new Error(`the Worker gave no read token (${res.status})`);
  const { token } = (await res.json()) as { token: string };
  try {
    clonePrivate({
      remote: `https://github.com/${target.repo}.git`,
      ref: base,
      base,
      dir: checkout,
      token,
    });
  } finally {
    await revokeToken(token);
  }
  const sha = execFileSync("git", ["-C", checkout, "rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
  }).trim();
  // All fix.ts's steps read: the target, and no area, so they take its first.
  const job = {
    mode: "fix",
    ticket: { id: "canary", target: id, area: null },
    base,
    branch: base,
    images: [],
    thread: [],
    text: "",
  };
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, "job.json"), job);
  writeJson(jobCopy(), job);
  writeJson(join(need("RUNNER_TEMP"), CANARY_FILE), { sha });
  console.log(`cloned ${id}'s ${base}`);
}

export function checks(id: string, dir: string, checkout: string) {
  const { checks } = (getTarget(id).areas[0] as Area).build;
  const failed = runChecks(checkout, checks, join(dir, "checks.log"));
  writeJson(join(dir, "checks.json"), { failed });
  // Nothing to gate on the base branch, so e2e runs whatever the checks said.
  writeJson(join(dir, "gate.json"), { ok: true, reasons: [] });
  console.log(`checks: ${checks.length - failed.length} of ${checks.length} passed`);
}

export type Run = {
  label: string;
  passed: number;
  failed: number;
  notRun: number;
  flows: string[];
  finished: boolean;
};

// Each Playwright run in a log the e2e step appended to, a second try included.
export function e2eRuns(log: string, label: string): Run[] {
  const runs = log.split(/^(?=Running \d+ tests? using)/m).filter((c) => c.startsWith("Running "));
  return runs.map((chunk, i) => {
    const count = (word: string) =>
      Number(chunk.match(new RegExp(`^\\s+(\\d+) ${word}\\b`, "m"))?.[1] ?? 0);
    return {
      label: runs.length > 1 ? `${label}, try ${i + 1}` : label,
      passed: count("passed"),
      failed: count("failed"),
      notRun: count("did not run"),
      flows: failedFlows(chunk),
      finished: /^\s+\d+ (passed|failed)\b/m.test(chunk),
    };
  });
}

// What the sandbox's DNS turned away, less its own self-check (scripts/agent-sandbox.sh). The runner
// retries a name it couldn't find with its search domain on the end, so those copies go too.
export function blockedHosts(log: string) {
  const names = [...log.matchAll(/ config (\S+) is NXDOMAIN$/gm)].map((m) => m[1] as string);
  return [...new Set(names)]
    .filter((n) => n !== "example.com" && !names.some((m) => n.startsWith(`${m}.`)))
    .sort();
}

export type Facts = {
  target: string;
  base: string;
  sha: string | null;
  install: { ok?: unknown } | null;
  stack: { ok?: unknown; failed?: unknown } | null;
  ready: Record<string, string>;
  checks: { failed?: unknown } | null;
  e2e: { ok?: unknown; reason?: unknown } | null;
  runs: Run[];
  baselines: { paths?: unknown } | null;
  blocked: string[];
};

// The agent user wrote most of these files, so a list that isn't one reads as empty.
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

const runLine = (r: Run) => {
  const counts = [
    r.failed && `${r.failed} failed`,
    r.notRun && `${r.notRun} didn't run`,
    `${r.passed} passed`,
  ].filter(Boolean);
  const flows = r.flows.length ? `. Failed: ${r.flows.join("; ")}` : "";
  return `${r.label}: ${r.finished ? counts.join(", ") : "didn't finish"}${flows}.`;
};

export function canaryReport(f: Facts) {
  const problems: string[] = [];
  if (f.install && f.install.ok !== true) problems.push("Install failed.");
  if (f.stack && f.stack.ok !== true) {
    const failed = list(f.stack.failed);
    const step = failed.map((x) => x.match(/^setup (\d+)$/)?.[1]).find(Boolean);
    const apps = Object.keys(f.ready).filter((app) => failed.includes(f.ready[app] as string));
    problems.push(
      step ? `Stack setup step ${step} failed.` : `Apps that didn't answer: ${apps.join(", ")}.`,
    );
  }
  const checksFailed = list(f.checks?.failed);
  if (checksFailed.length) problems.push(`Checks that failed: ${checksFailed.join(", ")}.`);
  const bad = f.runs.filter((r) => r.failed || !r.finished);
  problems.push(...bad.map(runLine));
  if (f.e2e && f.e2e.ok !== true && !bad.length)
    problems.push(`e2e: ${typeof f.e2e.reason === "string" ? f.e2e.reason : "it failed"}.`);
  const drifted = list(f.baselines?.paths);
  if (drifted.length)
    problems.push(`Screenshots that changed with no change to the code: ${drifted.join(", ")}.`);
  const steps: [string, unknown][] = [
    ["the clone", f.sha],
    ["install", f.install],
    ["the stack", f.stack],
    ["the checks", f.checks],
    ["e2e", f.e2e],
    ["the baselines", f.baselines],
  ];
  const stopped = steps.find(([, v]) => v == null)?.[0];
  if (stopped) problems.push(`It stopped before ${stopped} finished; the run shows where.`);

  const n = problems.length;
  const found = n ? `found ${n} ${n === 1 ? "problem" : "problems"}` : "found nothing wrong";
  const lines = [
    ...problems,
    ...f.runs.filter((r) => !bad.includes(r)).map(runLine),
    ...(f.blocked.length ? [`Hosts the sandbox blocked: ${f.blocked.join(", ")}.`] : []),
  ];
  const head = `The canary on ${f.target}'s ${f.base}${f.sha ? ` (${f.sha})` : ""} ${found}.`;
  return { problems: n, text: [head, ...lines.map((l) => `• ${l}`)].join("\n") };
}

// As the runner, last: posts when something broke, or always when started by hand.
export async function report(id: string, dir: string, dnsLog: string) {
  const target = getTarget(id);
  const log = (name: string) => {
    const path = join(e2eFolder(), `e2e-${name}.log`);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const facts: Facts = {
    target: id,
    base: baseBranch(target),
    sha: plainJson<{ sha?: string }>(need("RUNNER_TEMP"), CANARY_FILE)?.sha ?? null,
    install: plainJson(dir, "install.json"),
    stack: plainJson(dir, "stack.json"),
    ready: target.stack.ready,
    checks: plainJson(dir, "checks.json"),
    e2e: plainJson(e2eFolder(), "e2e.json"),
    runs: [...e2eRuns(log("update"), "e2e update"), ...e2eRuns(log("verify"), "e2e verify")],
    baselines: plainJson(dir, "baselines.json"),
    blocked: blockedHosts(existsSync(dnsLog) ? readFileSync(dnsLog, "utf8") : ""),
  };
  const { problems, text } = canaryReport(facts);
  console.log(`canary: ${problems} problems, ${facts.blocked.length} hosts blocked`);
  if (problems || process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    const res = await worker("/canary/report", { target: id, text });
    if (!res.ok) throw new Error(`the report didn't post (${res.status})`);
  }
  if (problems) process.exit(1);
}

if (import.meta.main) {
  const [cmd, id, a, b] = process.argv.slice(2);
  // The token job's: the read token it minted with the jobs App, left in the Worker for this run.
  if (cmd === "hand-over")
    await handOverReadToken(`/canary/${need("GITHUB_RUN_ID")}`, need("READ_TOKEN"));
  else if (cmd === "start" && id && a && b) await start(id, a, b);
  else if (cmd === "checks" && id && a && b) checks(id, a, b);
  else if (cmd === "report" && id && a && b) await report(id, a, b);
  else {
    console.error(
      "usage: canary.ts hand-over | start|checks <target> <report dir> <checkout> | report <target> <report dir> <dns log>",
    );
    process.exit(1);
  }
}
