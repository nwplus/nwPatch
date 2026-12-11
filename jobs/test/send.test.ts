import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { collect, sendShots } from "../src/fix.ts";

const FIX = new URL("../src/fix.ts", import.meta.url).pathname;

// On a plan run the agent user owns the report folder, and send reads it as the runner.
const report = () => {
  const dir = mkdtempSync(join(tmpdir(), "report-"));
  const runner = join(mkdtempSync(join(tmpdir(), "runner-")), "secret");
  writeFileSync(runner, "the runner's own file");
  return { dir, runner };
};

// Its own node with a timeout, since a plain read of a FIFO waits for a writer forever.
const node = (args: string[]) =>
  spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20_000 });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("skips a FIFO or a symlink in the report folder instead of reading it", () => {
  const { dir, runner } = report();
  symlinkSync(runner, join(dir, "summary.md"));
  symlinkSync(runner, join(dir, "agent.json"));
  execFileSync("mkfifo", [join(dir, "gate.json")]);
  execFileSync("mkfifo", [join(dir, "change.patch")]);
  const run = `const { fixResult } = await import(${JSON.stringify(FIX)});
    console.log(JSON.stringify(fixResult(${JSON.stringify(dir)})));`;
  const r = node(["--input-type=module", "-e", run]);
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({
    patch: "",
    summary: "",
    agent_ok: false,
    agent_error: "the agent didn't run",
    agent_limit: null,
    gate_ok: false,
    gate_reasons: ["the gate didn't run"],
  });
  // job.json too: send stops rather than waiting on it.
  const other = report().dir;
  execFileSync("mkfifo", [join(other, "job.json")]);
  expect(node([FIX, "send", other]).status).toBe(1);
});

it("keeps the text of a job.json the agent rewrote out of the public log", () => {
  const planted = "PRINTED-BY-THE-AGENT";
  for (const body of [`not json ${planted}`, JSON.stringify({ ticket: { target: planted } })]) {
    const { dir } = report();
    writeFileSync(join(dir, "job.json"), body);
    const r = node([FIX, "send", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain(planted);
  }
});

it("uploads the frame fetch cut and the plain shots, never a file a link or job.json points at", async () => {
  const { dir, runner } = report();
  mkdirSync(join(dir, "shots"));
  symlinkSync(runner, join(dir, "shots/before-393x852.png"));
  writeFileSync(join(dir, "shots/after-393x852.png"), "after");
  writeFileSync(join(dir, "frame.png"), "frame");
  const temp = mkdtempSync(join(tmpdir(), "temp-"));
  writeFileSync(join(temp, "hotfix-grant"), "grant");
  vi.stubEnv("WORKER_URL", "https://worker.test");
  vi.stubEnv("RUNNER_TEMP", temp);
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { body?: unknown }) => {
    if (!url.endsWith("/grant/upload/file")) return new Response(null, { status: 204 });
    sent.push(String(init.body));
    return Response.json({ file_id: `F${sent.length}` });
  });
  const job = { ticket: { viewport: "393x852" }, frame: { path: runner, width: 393, label: "x" } };
  await sendShots(dir, job as never);
  expect(sent).toEqual(["frame", "after"]);
  // A shots folder that's a link lists nothing.
  const linked = report().dir;
  symlinkSync(join(dir, "shots"), join(linked, "shots"));
  expect(collect(linked).shots).toEqual([]);
});
