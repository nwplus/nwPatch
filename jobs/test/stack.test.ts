import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stack } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changedBaselines,
  e2eArgs,
  failedFlows,
  postgresArgs,
  recreateDbArgs,
  runE2e,
  startStack,
} from "../src/stack.ts";

const FIX = new URL("../src/fix.ts", import.meta.url).pathname;
const stack = getTarget("platform").stack as Stack;
const folder = (name: string) => mkdtempSync(join(tmpdir(), `${name}-`));

it("starts the platform's Postgres and its e2e image with exactly these arguments", () => {
  expect(postgresArgs(stack.postgres)).toEqual([
    "run",
    "-d",
    "--name",
    "hotfix-pg",
    "--network",
    "host",
    "--user",
    "70:70",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "-e",
    "POSTGRES_USER=seplus",
    "-e",
    "POSTGRES_PASSWORD=seplus",
    "-e",
    "POSTGRES_DB=seplus",
    stack.postgres.image,
    "-c",
    "listen_addresses=127.0.0.1",
    "-c",
    "port=55432",
  ]);
  expect(recreateDbArgs(stack.postgres, "seplus_e2e")).toEqual([
    "exec",
    "hotfix-pg",
    "psql",
    "-h",
    "127.0.0.1",
    "-p",
    "55432",
    "-U",
    "seplus",
    "-d",
    "postgres",
    "-q",
    "-c",
    "drop database if exists seplus_e2e with (force)",
    "-c",
    "create database seplus_e2e owner seplus",
  ]);
  const args = e2eArgs({
    image: stack.e2e.image,
    uid: 1001,
    gid: 1002,
    checkout: "/w/target",
    nodeDir: "/opt/node-24",
    just: "/opt/just/just",
    databaseUrl: "postgres://seplus:seplus@127.0.0.1:55432/seplus_e2e",
    command: "just e2e-run",
  });
  expect(args).toEqual([
    "run",
    "--rm",
    "--network",
    "host",
    "--security-opt",
    "no-new-privileges",
    "--cap-drop",
    "ALL",
    "--shm-size",
    "2g",
    "--user",
    "1001:1002",
    "-v",
    "/w/target:/work",
    "-w",
    "/work",
    "-v",
    "/opt/node-24:/opt/node:ro",
    "-v",
    "/opt/just/just:/usr/local/bin/just:ro",
    "-e",
    "PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin",
    "-e",
    "HOME=/tmp/e2e-home",
    "-e",
    "CI=1",
    "-e",
    "DATABASE_URL=postgres://seplus:seplus@127.0.0.1:55432/seplus_e2e",
    stack.e2e.image,
    "sh",
    "-c",
    "just e2e-run",
  ]);
  // Root in the container, or Docker's own socket, would hand the agent's code the runner.
  expect(args.join(" ")).not.toMatch(/--privileged|docker\.sock/);
});

// A docker that only notes what it was asked, so the db command runs here without Docker.
it("starts Postgres for the job the runner fetched, and waits until it answers on TCP", () => {
  const bin = folder("bin");
  const calls = join(bin, "calls");
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
  const temp = folder("temp");
  const job = (target: string, area: string) => JSON.stringify({ ticket: { target, area } });
  writeFileSync(join(temp, "hotfix-job.json"), job("platform", "api"));
  // The agent user owns the report folder, so a job.json there naming another target changes
  // nothing.
  const report = folder("report");
  writeFileSync(join(report, "job.json"), job("no-such-target", "site"));
  const r = spawnSync(process.execPath, ["--no-warnings", FIX, "db", report], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp },
    timeout: 20_000,
  });
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "postgres ready\n", ""]);
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
    postgresArgs(stack.postgres).join(" "),
    "exec hotfix-pg pg_isready -h 127.0.0.1 -p 55432 -U seplus -d seplus",
  ]);
});

describe("startStack", () => {
  let pid: number | null = null;
  afterEach(() => {
    // serve runs detached, so its whole group goes.
    if (pid) process.kill(-pid, "SIGKILL");
    pid = null;
  });

  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer().listen(0, () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });

  it("runs setup, leaves serve running, and waits until it answers", async () => {
    const port = await freePort();
    const reportDir = folder("report");
    const checkout = folder("co");
    const server = `require('http').createServer((q, s) => s.end()).listen(${port})`;
    const r = await startStack({
      stack: {
        ...stack,
        setup: ["echo set up > one.txt", "echo setup ran"],
        serve: `"${process.execPath}" -e "${server}"`,
        ready: { app: `http://localhost:${port}/ready` },
      },
      checkout,
      reportDir,
      timeoutMs: 20_000,
    });
    pid = r.pid;
    expect(r).toMatchObject({ ok: true, failed: [] });
    expect(r.pid).toBeGreaterThan(0);
    expect(readFileSync(join(checkout, "one.txt"), "utf8")).toBe("set up\n");
    expect(readFileSync(join(reportDir, "stack.log"), "utf8")).toContain("setup ran");
    expect(JSON.parse(readFileSync(join(reportDir, "stack.json"), "utf8"))).toEqual(r);
  }, 30_000);

  // Past its deadline startStack can still wait out one request (5 s) and a pause (1 s), and on a
  // busy machine that alone used to beat vitest's 5 s default.
  it("lists the URLs that never answered", async () => {
    const url = `http://localhost:${await freePort()}/ready`;
    const r = await startStack({
      stack: { ...stack, setup: [], serve: "exit 0", ready: { app: url } },
      checkout: folder("co"),
      reportDir: folder("report"),
      timeoutMs: 1500,
    });
    expect(r).toMatchObject({ ok: false, failed: [url] });
  }, 15_000);

  it("stops at the first setup step that fails, before serve", async () => {
    const reportDir = folder("report");
    const r = await startStack({
      stack: { ...stack, setup: ["echo first; exit 3", "echo second"], serve: "sleep 30" },
      checkout: folder("co"),
      reportDir,
      timeoutMs: 1500,
    });
    expect(r).toEqual({ ok: false, failed: ["setup 1"], pid: null });
    expect(readFileSync(join(reportDir, "stack.log"), "utf8")).toBe("first\n");
    expect(JSON.parse(readFileSync(join(reportDir, "stack.json"), "utf8"))).toEqual(r);
  });
});

it("lists the changed and new PNGs under the baselines folder, nothing else", () => {
  const co = folder("co");
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: co });
  git("init", "-q");
  mkdirSync(join(co, "e2e/baselines/b"), { recursive: true });
  mkdirSync(join(co, "apps"));
  for (const f of ["a.png", "gone.png", "old.png"]) writeFileSync(join(co, "e2e/baselines", f), f);
  git("add", ".");
  git("commit", "-qm", "baselines");
  writeFileSync(join(co, "e2e/baselines/a.png"), "changed");
  writeFileSync(join(co, "e2e/baselines/b/c.png"), "new");
  writeFileSync(join(co, "e2e/baselines/notes.txt"), "not a png");
  writeFileSync(join(co, "apps/x.png"), "elsewhere");
  rmSync(join(co, "e2e/baselines/gone.png"));
  // A staged rename names where it came from too, which isn't a path of its own.
  git("mv", "e2e/baselines/old.png", "e2e/baselines/moved.png");
  expect(changedBaselines(co, "e2e/baselines/")).toEqual([
    "e2e/baselines/a.png",
    "e2e/baselines/b/c.png",
    "e2e/baselines/moved.png",
  ]);
});

// Exit 0 so send still runs, and finds no list: an unfinished e2e run.
it("prints one fixed line and exits 0 when it can't list the changed baselines", () => {
  const report = folder("report");
  writeFileSync(join(report, "job.json"), JSON.stringify({ ticket: { target: "platform" } }));
  const missing = join(folder("co"), "gone");
  const r = spawnSync(process.execPath, ["--no-warnings", FIX, "baselines", report, missing], {
    encoding: "utf8",
    timeout: 20_000,
  });
  const line = "couldn't collect the changed baselines\n";
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "", line]);
  expect(readdirSync(report)).toEqual(["job.json"]);
});

describe("runE2e", () => {
  const printed = () => vi.spyOn(console, "log").mockImplementation(() => undefined);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // A report folder whose gate.json says this, a folder of the runner's own for the results (not
  // made yet), and a docker that logs what the platform would print, failing the run named (the
  // first `times` times it's called).
  function setup(
    gate: unknown,
    fail?: "update" | "verify",
    {
      times = Number.POSITIVE_INFINITY,
      deadline,
      output = "PLATFORM OUTPUT\n",
      each = 0,
    }: { times?: number; deadline?: number; output?: string; each?: number } = {},
  ) {
    const reportDir = folder("report");
    if (gate !== undefined) writeFileSync(join(reportDir, "gate.json"), JSON.stringify(gate));
    const outDir = join(folder("temp"), "hotfix-e2e");
    const calls: { args: string[]; log: string }[] = [];
    const timeouts: number[] = [];
    let failed = 0;
    const docker = (args: string[], log: string, timeout: number) => {
      // Each call takes this long, on a clock of its own.
      if (each) vi.setSystemTime(Date.now() + each);
      calls.push({ args, log });
      timeouts.push(timeout);
      appendFileSync(log, output);
      const fails = fail !== undefined && args.at(-1) === stack.e2e[fail] && failed < times;
      if (fails) failed++;
      return !fails;
    };
    const o = { stack, checkout: "/w/target", reportDir, outDir, uid: 1001, gid: 1002, deadline };
    const run = () => runE2e(o, docker);
    const e2e = () => JSON.parse(readFileSync(join(outDir, "e2e.json"), "utf8"));
    return { reportDir, outDir, calls, timeouts, run, e2e };
  }

  it("skips without calling docker unless the gate passed in a plain file", () => {
    const log = printed();
    const skipped = { ok: false, reason: "skipped: the gate failed" };
    for (const gate of [{ ok: false }, undefined, "not an object"]) {
      const s = setup(gate);
      expect(s.run()).toEqual(skipped);
      expect(s.e2e()).toEqual(skipped);
      expect(s.calls).toEqual([]);
    }
    const linked = setup(undefined);
    const passing = join(folder("runner"), "gate.json");
    writeFileSync(passing, JSON.stringify({ ok: true }));
    symlinkSync(passing, join(linked.reportDir, "gate.json"));
    expect(linked.run()).toEqual(skipped);
    expect(linked.calls).toEqual([]);
    expect(log.mock.calls.flat()).toEqual(Array(4).fill("e2e skipped: the gate failed"));
  });

  it("recreates the database before each run, then updates and verifies", () => {
    const log = printed();
    const s = setup({ ok: true });
    expect(s.run()).toEqual({ ok: true, reason: null });
    expect(s.e2e()).toEqual({ ok: true, reason: null });
    // gate.json is read from the report folder, and everything is written to the runner's own.
    expect(readdirSync(s.reportDir)).toEqual(["gate.json"]);
    expect(readdirSync(s.outDir).sort()).toEqual(["e2e-update.log", "e2e-verify.log", "e2e.json"]);
    const recreate = recreateDbArgs(stack.postgres, "seplus_e2e");
    const update = join(s.outDir, "e2e-update.log");
    const verify = join(s.outDir, "e2e-verify.log");
    expect(s.calls.map((c) => [c.args[0] === "exec" ? c.args : c.args.at(-1), c.log])).toEqual([
      [recreate, update],
      [stack.e2e.update, update],
      [recreate, verify],
      [stack.e2e.verify, verify],
    ]);
    const run = s.calls[1]?.args ?? [];
    expect(run.slice(0, 4)).toEqual(["run", "--rm", "--network", "host"]);
    expect(run.join(" ")).toContain("--user 1001:1002");
    expect(run).toContain("DATABASE_URL=postgres://seplus:seplus@127.0.0.1:55432/seplus_e2e");
    expect(run).toContain(stack.e2e.image);
    // The platform's output stays in the logs; this public log gets fixed lines.
    expect(readFileSync(update, "utf8")).toContain("PLATFORM OUTPUT");
    expect(log.mock.calls.flat()).toEqual(["e2e update passed", "e2e verify passed"]);
  });

  it("tries once more, then fails with the update's reason or the settle reason", () => {
    const log = printed();
    const update = setup({ ok: true }, "update");
    expect(update.run()).toEqual({ ok: false, reason: "the e2e flows failed with the fix" });
    expect(update.calls).toHaveLength(4);
    const verify = setup({ ok: true }, "verify");
    const settle = "the e2e baselines didn't settle: the second run failed";
    expect(verify.run()).toEqual({ ok: false, reason: settle });
    expect(verify.e2e()).toEqual({ ok: false, reason: settle });
    expect(verify.calls).toHaveLength(8);
    const again = "e2e again: the first try failed";
    expect(log.mock.calls.flat()).toEqual([
      "e2e update failed",
      again,
      "e2e update failed",
      "e2e update passed",
      "e2e verify failed",
      again,
      "e2e update passed",
      "e2e verify failed",
    ]);
  });

  it("passes when the second try settles, updating again on a new database", () => {
    const log = printed();
    const s = setup({ ok: true }, "verify", { times: 1 });
    expect(s.run()).toEqual({ ok: true, reason: null });
    expect(s.e2e()).toEqual({ ok: true, reason: null });
    const pair = ["recreate", stack.e2e.update, "recreate", stack.e2e.verify];
    expect(s.calls.map((c) => (c.args[0] === "exec" ? "recreate" : c.args.at(-1)))).toEqual([
      ...pair,
      ...pair,
    ]);
    expect(log.mock.calls.flat()).toEqual([
      "e2e update passed",
      "e2e verify failed",
      "e2e again: the first try failed",
      "e2e update passed",
      "e2e verify passed",
    ]);
  });

  it("doesn't try again when the second try would end past the deadline", () => {
    const log = printed();
    vi.useFakeTimers();
    const deadline = Date.now() + 50_000;
    const s = setup({ ok: true }, "verify", { times: 1, deadline, each: 10_000 });
    const settle = "the e2e baselines didn't settle: the second run failed";
    expect(s.run()).toEqual({ ok: false, reason: settle });
    expect(s.calls).toHaveLength(4);
    expect(log.mock.calls.flat()).toEqual([
      "e2e update passed",
      "e2e verify failed",
      "e2e not tried again: the job is near its time limit",
    ]);
  });

  // Stopped at the deadline, a run says nothing about the fix.
  it("says it ran out of time instead of blaming the fix", () => {
    printed();
    vi.useFakeTimers();
    const deadline = Date.now() + 15_000;
    const s = setup({ ok: true }, "update", { deadline, each: 10_000 });
    const reason = "the job ran out of time before the e2e flows finished";
    expect(s.run()).toEqual({ ok: false, reason });
  });

  // Past the job's own limit GitHub kills it, and the thread only hears that no result came back.
  it("gives no run longer than the job has left, or than 30 minutes", () => {
    printed();
    const late = setup({ ok: true }, undefined, { deadline: Date.now() + 60_000 });
    late.run();
    expect(late.timeouts).toHaveLength(4);
    expect(late.timeouts.every((t) => t > 0 && t <= 60_000)).toBe(true);
    const past = setup({ ok: true }, undefined, { deadline: Date.now() - 1 });
    past.run();
    // 0 would mean no limit at all.
    expect(new Set(past.timeouts)).toEqual(new Set([1]));
    const local = setup({ ok: true });
    local.run();
    expect(new Set(local.timeouts)).toEqual(new Set([30 * 60_000]));
  });

  // The flows go to the thread through the result, never to this public log.
  it("names the flows that failed, in the 300 characters a reason may hold", () => {
    const log = printed();
    const summary = (n: number) =>
      `  ${n} failed\n${Array.from({ length: n }, (_, i) => `    flows/f${i}.spec.ts:${i + 1}:1 › flow ${i} ───\n`).join("")}  40 passed (7.3m)\n`;
    const one = setup({ ok: true }, "update", { output: summary(1) });
    expect(one.run().reason).toBe("the e2e flows failed with the fix: flows/f0.spec.ts:1 › flow 0");
    const many = setup({ ok: true }, "verify", { output: summary(30) });
    const reason = many.run().reason ?? "";
    expect(reason).toMatch(/^the e2e baselines didn't settle: the second run failed: flows\/f0/);
    expect(reason).toHaveLength(300);
    expect(reason.endsWith("…")).toBe(true);
    expect(log.mock.calls.flat().join("\n")).not.toContain("flows/");
  });
});

describe("failedFlows", () => {
  it("lists the last run's failed flows, without the column or the padding", () => {
    const run = (title: string) =>
      [
        `  ✘   1 flows/a.spec.ts:62:1 › ${title} (9.6s)`,
        "  1 failed",
        `    flows/a.spec.ts:62:1 › ${title} ───────────`,
        "  6 did not run",
        "  42 passed (7.3m)",
      ].join("\n");
    expect(failedFlows(`${run("first try")}\n${run("a hacker applies")}\n`)).toEqual([
      "flows/a.spec.ts:62 › a hacker applies",
    ]);
    expect(failedFlows("  42 passed (7.3m)\n")).toEqual([]);
  });
});
