import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Stack } from "@nwplus/hotfix-targets";
import { readPlain, writeJson } from "./lib.ts";

// A stack target's fix job: Postgres in a container the runner starts, the dev servers as the
// agent user, and after the gate the e2e baselines, re-recorded in the Playwright image.

export const PG_CONTAINER = "hotfix-pg";

// On the host network, so the agent's traffic to it stays on lo whatever Docker's proxy does.
// 70 is the alpine image's postgres user, which the workflow holds to loopback with no DNS.
export function postgresArgs(pg: Stack["postgres"]) {
  return [
    "run",
    "-d",
    "--name",
    PG_CONTAINER,
    "--network",
    "host",
    "--user",
    "70:70",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "-e",
    `POSTGRES_USER=${pg.user}`,
    "-e",
    `POSTGRES_PASSWORD=${pg.password}`,
    "-e",
    `POSTGRES_DB=${pg.db}`,
    pg.image,
    "-c",
    "listen_addresses=127.0.0.1",
    "-c",
    `port=${pg.port}`,
  ];
}

// Over TCP, since the server's socket is named after its port.
export function recreateDbArgs(pg: Stack["postgres"], db: string) {
  return [
    "exec",
    PG_CONTAINER,
    "psql",
    "-h",
    "127.0.0.1",
    "-p",
    String(pg.port),
    "-U",
    pg.user,
    "-d",
    "postgres",
    "-q",
    "-c",
    `drop database if exists ${db} with (force)`,
    "-c",
    `create database ${db} owner ${pg.user}`,
  ];
}

// Host networking as the agent's uid, so the image's traffic stays on the agent's allowlist and it
// writes only what the agent could. No new privileges and no capabilities, so nothing setuid in
// the image gets root, which would slip past those uid rules. Chromium needs more /dev/shm than
// Docker's 64 MB for full-page shots. Node and just come from the runner, read-only.
export function e2eArgs(o: {
  image: string;
  uid: number;
  gid: number;
  checkout: string;
  nodeDir: string;
  just: string;
  databaseUrl: string;
  command: string;
}) {
  return [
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
    `${o.uid}:${o.gid}`,
    "-v",
    `${o.checkout}:/work`,
    "-w",
    "/work",
    "-v",
    `${o.nodeDir}:/opt/node:ro`,
    "-v",
    `${o.just}:/usr/local/bin/just:ro`,
    "-e",
    "PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin",
    "-e",
    "HOME=/tmp/e2e-home",
    "-e",
    "CI=1",
    "-e",
    `DATABASE_URL=${o.databaseUrl}`,
    o.image,
    "sh",
    "-c",
    o.command,
  ];
}

// Any answer below 500 means it's up, even a redirect to a sign-in page somewhere off the allowlist.
const answers = (url: string) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) }).then(
    (r) => r.status < 500,
    () => false,
  );

// As the agent user, before the agent: setup, then the dev servers left running for it.
export async function startStack(o: {
  stack: Stack;
  checkout: string;
  reportDir: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; failed: string[]; pid: number | null }> {
  const log = openSync(join(o.reportDir, "stack.log"), "a");
  const done = (r: { ok: boolean; failed: string[]; pid: number | null }) => {
    writeJson(join(o.reportDir, "stack.json"), r);
    return r;
  };
  try {
    for (const [i, command] of o.stack.setup.entries()) {
      try {
        execFileSync("sh", ["-c", command], {
          cwd: o.checkout,
          stdio: ["ignore", log, log],
          timeout: 10 * 60_000,
        });
      } catch {
        return done({ ok: false, failed: [`setup ${i + 1}`], pid: null });
      }
    }
    // Its own group, writing to the log file rather than a pipe, so this process can exit under it.
    const serve = spawn("sh", ["-c", o.stack.serve], {
      cwd: o.checkout,
      detached: true,
      stdio: ["ignore", log, log],
    });
    serve.unref();
    const deadline = Date.now() + (o.timeoutMs ?? 5 * 60_000);
    let waiting = Object.values(o.stack.ready);
    while (waiting.length) {
      const up = await Promise.all(waiting.map(answers));
      waiting = waiting.filter((_, i) => !up[i]);
      if (!waiting.length || Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return done({ ok: !waiting.length, failed: waiting, pid: serve.pid ?? null });
  } finally {
    closeSync(log);
  }
}

// Each run's output goes to its own log. SIGKILL when its time is up: docker run hands a SIGTERM on to
// the container, whose first process may ignore it, and keeps waiting.
function runDocker(args: string[], log: string, timeout: number) {
  const fd = openSync(log, "a");
  try {
    execFileSync("docker", args, {
      stdio: ["ignore", fd, fd],
      timeout,
      killSignal: "SIGKILL",
    });
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

// As the runner, after the gate: update the baselines, then a second run proves they're stable.
// Everything it writes goes to outDir, the runner's own: the agent user owns the report folder, so
// code it planted for the next step's git could swap a result left there.
export function runE2e(
  o: {
    stack: Stack;
    checkout: string;
    reportDir: string;
    outDir: string;
    uid: number;
    gid: number;
    // When the job runs out of time, in ms. No run goes past it, so the steps after it still get to say
    // what happened, and a second try starts only if it should end before then.
    deadline?: number;
  },
  docker: (args: string[], log: string, timeout: number) => boolean = runDocker,
): { ok: boolean; reason: string | null } {
  mkdirSync(o.outDir, { recursive: true });
  const done = (ok: boolean, reason: string | null) => {
    writeJson(join(o.outDir, "e2e.json"), { ok, reason });
    return { ok, reason };
  };
  const gatePassed = (() => {
    try {
      return JSON.parse(String(readPlain(join(o.reportDir, "gate.json")))).ok === true;
    } catch {
      return false;
    }
  })();
  if (!gatePassed) {
    console.log("e2e skipped: the gate failed");
    return done(false, "skipped: the gate failed");
  }
  const { postgres: pg, e2e } = o.stack;
  const base = {
    image: e2e.image,
    uid: o.uid,
    gid: o.gid,
    checkout: o.checkout,
    nodeDir: dirname(dirname(process.execPath)),
    just: spawnSync("sh", ["-c", "command -v just"], { encoding: "utf8" }).stdout.trim(),
    databaseUrl: `postgres://${pg.user}:${pg.password}@127.0.0.1:${pg.port}/${e2e.db}`,
  };
  // A new database for each run, the way just e2e starts.
  const deadline = o.deadline ?? Number.POSITIVE_INFINITY;
  const run = (name: "update" | "verify") => {
    const log = join(o.outDir, `e2e-${name}.log`);
    // 30 minutes at most. execFileSync reads 0 as no limit.
    const left = () => Math.max(1, Math.min(30 * 60_000, deadline - Date.now()));
    const ok =
      docker(recreateDbArgs(pg, e2e.db), log, left()) &&
      docker(e2eArgs({ ...base, command: e2e[name] }), log, left());
    console.log(`e2e ${name} ${ok ? "passed" : "failed"}`);
    return ok;
  };
  // The thread gets the failing flows, cut to the 300 characters publish takes for a reason.
  const failed = (name: "update" | "verify", reason: string) => {
    if (Date.now() >= deadline) return "the job ran out of time before the e2e flows finished";
    const flows = failedFlows(readFileSync(join(o.outDir, `e2e-${name}.log`), "utf8"));
    const named = flows.length ? `${reason}: ${flows.join("; ")}` : reason;
    return named.length > 300 ? `${named.slice(0, 299)}…` : named;
  };
  const tryOnce = () => {
    if (!run("update")) return failed("update", "the e2e flows failed with the fix");
    if (!run("verify"))
      return failed("verify", "the e2e baselines didn't settle: the second run failed");
    return null;
  };
  // A flaky frame or a slow page here throws away the whole agent run, so a failed try gets one
  // more, which takes about as long. Its update re-records whatever the first one got wrong.
  // shortcut: a frame re-recorded that way can differ in bytes from the base's copy and ride along
  // in the PR. Put the baselines back before the second try if bot PRs show that.
  const started = Date.now();
  let reason = tryOnce();
  const took = Date.now() - started;
  if (reason && Date.now() + took < deadline) {
    console.log("e2e again: the first try failed");
    reason = tryOnce();
  } else if (reason) {
    console.log("e2e not tried again: the job is near its time limit");
  }
  return done(!reason, reason);
}

// What Playwright's summary lists under "N failed", from the last run in the log.
export function failedFlows(log: string) {
  const lines = log.split("\n");
  const start = lines.findLastIndex((l) => /^\s+\d+ failed\s*$/.test(l));
  const flows: string[] = [];
  for (const l of start < 0 ? [] : lines.slice(start + 1)) {
    const m = /^\s+(?:\[[^\]]+\] › )?(\S+\.spec\.[jt]s):(\d+):\d+ › (.+?)[\s─]*$/.exec(l);
    if (!m) break;
    flows.push(`${m[1]}:${m[2]} › ${m[3]}`);
  }
  return flows;
}

// The PNGs under the baselines folder that the e2e update changed or added (deletions aren't sent).
export function changedBaselines(checkout: string, prefix: string) {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", prefix];
  const fields = execFileSync("git", ["-C", checkout, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).split("\0");
  const paths: string[] = [];
  while (fields.length) {
    const entry = fields.shift() ?? "";
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    // A rename or a copy names where it came from next.
    if (/[RC]/.test(xy)) fields.shift();
    if (!xy.includes("D") && path.endsWith(".png") && path.startsWith(prefix)) paths.push(path);
  }
  return paths.sort();
}
