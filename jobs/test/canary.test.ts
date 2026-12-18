import { describe, expect, it } from "vitest";
import { blockedHosts, canaryReport, e2eRuns, type Facts } from "../src/canary.ts";

// Two tries appended to one log, the way the e2e step writes them, then a run cut off mid-way.
const UPDATE = `drop database
Running 45 tests using 1 worker
  ✓  1 flows/a.spec.ts:3:1 › a flow (2.1s)

  2 failed
    [chromium] › flows/check-in-day.spec.ts:160:3 › a scan that hits a server error says so ────
    flows/hacker-journey.spec.ts:209:1 › an organizer checks them in at /scan ──────────────────
  3 did not run
  40 passed (6.2m)
error: recipe \`e2e-run\` failed with exit code 1
drop database
Running 45 tests using 1 worker
  45 passed (6.0m)
`;

const ok = (label: string) => ({
  label,
  passed: 45,
  failed: 0,
  notRun: 0,
  flows: [],
  finished: true,
});

const clean: Facts = {
  target: "platform",
  base: "main",
  sha: "1a2b3c4",
  install: { ok: true },
  stack: { ok: true, failed: [] },
  ready: { api: "http://localhost:4000/ready", portal: "http://localhost:5173" },
  checks: { failed: [] },
  e2e: { ok: true, reason: null },
  runs: [ok("e2e update"), ok("e2e verify")],
  baselines: { paths: [] },
  blocked: [],
};

describe("the canary", () => {
  it("splits the e2e log into its runs, with each one's counts and failing flows", () => {
    expect(e2eRuns(UPDATE, "e2e update")).toEqual([
      {
        label: "e2e update, try 1",
        passed: 40,
        failed: 2,
        notRun: 3,
        flows: [
          "flows/check-in-day.spec.ts:160 › a scan that hits a server error says so",
          "flows/hacker-journey.spec.ts:209 › an organizer checks them in at /scan",
        ],
        finished: true,
      },
      ok("e2e update, try 2"),
    ]);
    const cut = e2eRuns("Running 45 tests using 1 worker\n  ✓  1 flows/a.spec.ts:3:1 › a\n", "x");
    expect(cut).toEqual([
      { label: "x", passed: 0, failed: 0, notRun: 0, flows: [], finished: false },
    ]);
    expect(e2eRuns("", "x")).toEqual([]);
  });

  it("lists the names the sandbox's DNS turned away, without its own self-check or the search-domain copies", () => {
    const log = [
      "Dec 17 20:02:14 dnsmasq[417]: query[A] fastly.jsdelivr.net from 127.0.0.1",
      "Dec 17 20:02:14 dnsmasq[417]: config fastly.jsdelivr.net is NXDOMAIN",
      "Dec 17 20:02:14 dnsmasq[417]: config example.com is NXDOMAIN",
      "Dec 17 20:02:14 dnsmasq[417]: config example.com.abc.ex.internal.cloudapp.net is NXDOMAIN",
      "Dec 17 20:02:14 dnsmasq[417]: config cmd-f.nwplus.io is NXDOMAIN",
      "Dec 17 20:02:14 dnsmasq[417]: config cmd-f.nwplus.io.abc.ex.internal.cloudapp.net is NXDOMAIN",
      "Dec 17 20:02:14 dnsmasq[417]: config registry.npmjs.org is NODATA-IPv6",
      "Dec 17 20:02:15 dnsmasq[417]: config fastly.jsdelivr.net is NXDOMAIN",
    ].join("\n");
    expect(blockedHosts(log)).toEqual(["cmd-f.nwplus.io", "fastly.jsdelivr.net"]);
  });

  it("says nothing's wrong on a clean run, with the runs and any blocked hosts", () => {
    expect(canaryReport({ ...clean, blocked: ["telemetry.example"] })).toEqual({
      problems: 0,
      text: [
        "The canary on platform's main (1a2b3c4) found nothing wrong.",
        "• e2e update: 45 passed.",
        "• e2e verify: 45 passed.",
        "• Hosts the sandbox blocked: telemetry.example.",
      ].join("\n"),
    });
  });

  it("names everything that broke, a flaky try and drifted screenshots included", () => {
    const { problems, text } = canaryReport({
      ...clean,
      install: { ok: false },
      stack: { ok: false, failed: ["http://localhost:5173"] },
      checks: { failed: ["just lint", "just test"] },
      runs: [...e2eRuns(UPDATE, "e2e update"), ok("e2e verify")],
      baselines: { paths: ["e2e/baselines/judging-repo-check.spec.ts/08-notes.png"] },
      blocked: ["cmd-f.nwplus.io"],
    });
    expect(problems).toBe(5);
    expect(text.split("\n")).toEqual([
      "The canary on platform's main (1a2b3c4) found 5 problems.",
      "• Install failed.",
      "• Apps that didn't answer: portal.",
      "• Checks that failed: just lint, just test.",
      "• e2e update, try 1: 2 failed, 3 didn't run, 40 passed. Failed: flows/check-in-day.spec.ts:160 › a scan that hits a server error says so; flows/hacker-journey.spec.ts:209 › an organizer checks them in at /scan.",
      "• Screenshots that changed with no change to the code: e2e/baselines/judging-repo-check.spec.ts/08-notes.png.",
      "• e2e update, try 2: 45 passed.",
      "• e2e verify: 45 passed.",
      "• Hosts the sandbox blocked: cmd-f.nwplus.io.",
    ]);
  });

  it("says where a run stopped, and reads a setup failure or a skipped e2e", () => {
    const early = canaryReport({
      ...clean,
      stack: { ok: false, failed: ["setup 2"] },
      checks: null,
      e2e: null,
      runs: [],
      baselines: null,
    });
    expect(early.text.split("\n").slice(1)).toEqual([
      "• Stack setup step 2 failed.",
      "• It stopped before the checks finished; the run shows where.",
    ]);
    const skipped = canaryReport({
      ...clean,
      e2e: { ok: false, reason: "skipped: the gate failed" },
      runs: [],
    });
    expect(skipped.text.split("\n")[1]).toBe("• e2e: skipped: the gate failed.");
    const none = { install: null, stack: null, checks: null, e2e: null, runs: [], baselines: null };
    expect(canaryReport({ ...clean, ...none, sha: null }).text.split("\n")).toEqual([
      "The canary on platform's main found 1 problem.",
      "• It stopped before the clone finished; the run shows where.",
    ]);
  });
});
