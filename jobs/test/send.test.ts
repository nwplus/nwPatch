import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Stack } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { BASELINE_MAX_BYTES } from "@nwplus/hotfix-targets/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collect, fixResult, sendBaselines, sendShots } from "../src/fix.ts";
import { BASELINES_CHANGED } from "../src/gate.ts";
import { resultSchema } from "../src/publish.ts";

const FIX = new URL("../src/fix.ts", import.meta.url).pathname;

// On a plan run the agent user owns the report folder, and send reads it as the runner.
const report = () => {
  const dir = mkdtempSync(join(tmpdir(), "report-"));
  const runner = join(mkdtempSync(join(tmpdir(), "runner-")), "secret");
  writeFileSync(runner, "the runner's own file");
  return { dir, runner };
};

// Its own node with a timeout, since a plain read of a FIFO waits for a writer forever.
const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, ...env },
  });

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
    shots: 0,
    baselines: [],
    baselines_ok: true,
    baselines_reason: null,
  });
  // The job too: send reads the runner's copy the same way, and stops rather than waiting on it.
  const temp = mkdtempSync(join(tmpdir(), "temp-"));
  execFileSync("mkfifo", [join(temp, "hotfix-job.json")]);
  expect(node([FIX, "send", report().dir], { RUNNER_TEMP: temp }).status).toBe(1);
});

// Baseline PNGs the agent changed make a patch far past what the Worker takes, and the lead still
// hears why the gate refused it rather than that it was big.
it("keeps the gate's reasons when a refused patch is too big to hand over", () => {
  const { dir } = report();
  writeFileSync(
    join(dir, "gate.json"),
    JSON.stringify({ ok: false, reasons: [BASELINES_CHANGED] }),
  );
  writeFileSync(join(dir, "change.patch"), "x".repeat(300_000));
  const r = fixResult(dir);
  expect(r.patch).toBe("");
  expect(r.gate_ok).toBe(false);
  expect(r.gate_reasons).toEqual([BASELINES_CHANGED]);
});

it("fits many refused files and a long path into what publish takes", () => {
  const { dir } = report();
  const long = `apps/www/${"x".repeat(400)}.ts is outside the area`;
  const reasons = [long, ...Array.from({ length: 39 }, (_, i) => `src/${i}.ts is outside src/**`)];
  writeFileSync(join(dir, "gate.json"), JSON.stringify({ ok: false, reasons }));
  const r = fixResult(dir);
  expect(resultSchema.safeParse(r).success).toBe(true);
  expect(r.gate_reasons).toHaveLength(30);
  expect(r.gate_reasons[0]).toBe(long.slice(0, 300));
  expect(r.gate_reasons.at(-1)).toBe("and 11 more");
});

// The commands run as the agent user still read the report folder's job.json.
it("keeps the text of a job.json the agent rewrote out of the public log", () => {
  const planted = "PRINTED-BY-THE-AGENT";
  for (const body of [`not json ${planted}`, JSON.stringify({ ticket: { target: planted } })]) {
    const { dir } = report();
    writeFileSync(join(dir, "job.json"), body);
    const r = node([FIX, "gate", dir, dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain(planted);
  }
});

it("uploads the plain shots and no Design shot, never a file a link or job.json points at", async () => {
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
  let comment = "";
  vi.stubGlobal("fetch", async (url: string, init: { body?: unknown }) => {
    if (url.endsWith("/grant/upload/complete")) comment = JSON.parse(String(init.body)).comment;
    if (!url.endsWith("/grant/upload/file")) return new Response(null, { status: 204 });
    sent.push(String(init.body));
    return Response.json({ file_id: `F${sent.length}` });
  });
  // A job.json from before frames went still names one.
  const job = { ticket: { viewport: "393x852" }, frame: { path: runner, width: 393, label: "x" } };
  expect(await sendShots(dir, job as never)).toBe(1);
  expect(sent).toEqual(["after"]);
  expect(comment).toBe("Before / After at 393x852");
  // A shots folder that's a link lists nothing.
  const linked = report().dir;
  symlinkSync(join(dir, "shots"), join(linked, "shots"));
  expect(collect(linked).shots).toEqual([]);
});

describe("sendBaselines", () => {
  const stack = getTarget("platform").stack as Stack;
  const png = (n: number) =>
    Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(`image ${n}`)]);
  const refused = {
    baselines: [],
    baselines_ok: false,
    baselines_reason: "a baseline file wasn't a plain PNG",
  };

  // The report folder after the baselines step, the e2e result in the runner's own folder, and a
  // Worker that takes every upload until told not to.
  function setup(paths: unknown[], e2e: unknown = { ok: true, reason: null }) {
    const { dir, runner } = report();
    writeFileSync(join(dir, "baselines.json"), JSON.stringify({ paths }));
    const temp = mkdtempSync(join(tmpdir(), "temp-"));
    writeFileSync(join(temp, "hotfix-grant"), "grant");
    const e2eDir = join(temp, "hotfix-e2e");
    mkdirSync(e2eDir);
    if (e2e) writeFileSync(join(e2eDir, "e2e.json"), JSON.stringify(e2e));
    vi.stubEnv("WORKER_URL", "https://worker.test");
    vi.stubEnv("RUNNER_TEMP", temp);
    const puts: { url: string; auth: string | null; body: Buffer }[] = [];
    let status = 204;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get("authorization");
      puts.push({ url, auth, body: Buffer.from(init.body as Buffer) });
      return new Response(null, { status });
    });
    const add = (path: string, body: Buffer) => {
      mkdirSync(dirname(join(dir, "baselines", path)), { recursive: true });
      writeFileSync(join(dir, "baselines", path), body);
    };
    const refuse = () => {
      status = 413;
    };
    return { dir, e2eDir, runner, puts, add, refuse };
  }
  const send = (s: ReturnType<typeof setup>) => sendBaselines(s.dir, stack, s.e2eDir);

  it("uploads each changed PNG through the grant and lists its sha256", async () => {
    const paths = ["e2e/baselines/a.png", "e2e/baselines/b/c.png"];
    const s = setup(paths);
    for (const [i, p] of paths.entries()) s.add(p, png(i));
    expect(await send(s)).toEqual({
      baselines: paths.map((path, i) => ({
        path,
        sha256: createHash("sha256").update(png(i)).digest("hex"),
      })),
      baselines_ok: true,
      baselines_reason: null,
    });
    expect(s.puts).toEqual(
      paths.map((p, i) => ({
        url: `https://worker.test/grant/baselines/${p}`,
        auth: "Bearer grant",
        body: png(i),
      })),
    );
  });

  // The list comes from the agent's report folder, so a path can show up twice.
  it("refuses a baseline listed twice, uploading nothing", async () => {
    const s = setup(["e2e/baselines/a.png", "e2e/baselines/a.png"]);
    s.add("e2e/baselines/a.png", png(1));
    expect(await send(s)).toEqual({ ...refused, baselines_reason: "a baseline was listed twice" });
    expect(s.puts).toEqual([]);
  });

  it("refuses a link in place of a baseline, uploading nothing", async () => {
    // The link points at a PNG the agent user couldn't read itself.
    const s = setup(["e2e/baselines/a.png", "e2e/baselines/b.png"]);
    s.add("e2e/baselines/a.png", png(1));
    writeFileSync(s.runner, png(2));
    symlinkSync(s.runner, join(s.dir, "baselines/e2e/baselines/b.png"));
    expect(await send(s)).toEqual(refused);
    expect(s.puts).toEqual([]);
    // A linked folder on the way there counts too.
    const folder = setup(["e2e/baselines/x/a.png"]);
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    writeFileSync(join(elsewhere, "a.png"), png(3));
    folder.add("e2e/baselines/other.png", png(4));
    symlinkSync(elsewhere, join(folder.dir, "baselines/e2e/baselines/x"));
    expect(await send(folder)).toEqual(refused);
    expect(folder.puts).toEqual([]);
  });

  it("refuses other bytes under a PNG name, one over 10 MiB, and paths outside the baselines", async () => {
    const notPng = setup(["e2e/baselines/a.png"]);
    notPng.add("e2e/baselines/a.png", Buffer.from("not a png"));
    const big = setup(["e2e/baselines/a.png"]);
    big.add("e2e/baselines/a.png", Buffer.concat([png(1), Buffer.alloc(BASELINE_MAX_BYTES)]));
    const runs = [notPng, big];
    for (const path of ["e2e/baselines/../a.png", "apps/a.png", "/e2e/baselines/a.png", 7]) {
      const s = setup([path]);
      if (typeof path === "string") s.add(path.replace(/^\//, ""), png(2));
      runs.push(s);
    }
    for (const s of runs) {
      expect(await send(s)).toEqual(refused);
      expect(s.puts).toEqual([]);
    }
  });

  it("refuses more baselines than a bot PR may change, before any upload", async () => {
    const paths = Array.from({ length: 11 }, (_, i) => `e2e/baselines/${i}.png`);
    const s = setup(paths);
    for (const [i, p] of paths.entries()) s.add(p, png(i));
    expect(await send(s)).toEqual({
      baselines: [],
      baselines_ok: false,
      baselines_reason: "it changes 11 e2e baselines, more than the 10 a bot PR may",
    });
    expect(s.puts).toEqual([]);
  });

  it("says why when the e2e run didn't finish or failed, or the Worker refused an upload", async () => {
    const reason = async (s: ReturnType<typeof setup>) => (await send(s)).baselines_reason;
    // The agent user owns the report folder, so an e2e.json there doesn't count.
    const forged = setup([], null);
    writeFileSync(join(forged.dir, "e2e.json"), JSON.stringify({ ok: true, reason: null }));
    expect(await reason(forged)).toBe("the e2e run didn't finish");
    const failed = { ok: false, reason: "the e2e flows failed with the fix" };
    expect(await reason(setup([], failed))).toBe("the e2e flows failed with the fix");
    const refusing = setup(["e2e/baselines/a.png"]);
    refusing.add("e2e/baselines/a.png", png(1));
    refusing.refuse();
    expect(await reason(refusing)).toBe("the baselines didn't upload");
  });
});

// The result goes to publish through the Worker, which this stands in for.
it("sends a stack target's baselines with the result, going by the runner's copies of the job and e2e.json", async () => {
  const results: Record<string, unknown>[] = [];
  const worker = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.url === "/grant/result") results.push(JSON.parse(body));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(worker.address() as { port: number }).port}`;
  const settle = "the e2e baselines didn't settle: the second run failed";
  const platform = { target: "platform", area: "api" };
  const forged = { target: "no-such-target", area: "site" };
  // The agent user owns the report folder, so its job.json and e2e.json say whatever the agent
  // likes: here a target that isn't there, and a passing run.
  const send = async (ticket: object, e2e?: unknown) => {
    const { dir } = report();
    const temp = mkdtempSync(join(tmpdir(), "temp-"));
    writeFileSync(join(temp, "hotfix-job.json"), JSON.stringify({ ticket }));
    writeFileSync(join(dir, "job.json"), JSON.stringify({ ticket: forged }));
    writeFileSync(join(dir, "e2e.json"), JSON.stringify({ ok: true, reason: null }));
    writeFileSync(join(dir, "baselines.json"), JSON.stringify({ paths: [] }));
    writeFileSync(join(temp, "hotfix-grant"), "grant");
    if (e2e) {
      mkdirSync(join(temp, "hotfix-e2e"));
      writeFileSync(join(temp, "hotfix-e2e", "e2e.json"), JSON.stringify(e2e));
    }
    const env = { ...process.env, WORKER_URL: url, RUNNER_TEMP: temp };
    await promisify(execFile)(process.execPath, [FIX, "send", dir], { env, timeout: 20_000 });
  };
  try {
    await send(platform);
    await send(platform, { ok: false, reason: settle });
  } finally {
    worker.close();
  }
  expect(results.map((r) => [r.baselines, r.baselines_ok, r.baselines_reason])).toEqual([
    [[], false, "the e2e run didn't finish"],
    [[], false, settle],
  ]);
});
