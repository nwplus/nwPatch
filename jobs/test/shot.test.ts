import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { measure, serve, shot } from "../src/shot.ts";

// Every launch, as Playwright would get it. No real browser starts here.
const launches = vi.hoisted(() => [] as { env?: Record<string, string> }[]);
vi.mock("playwright", () => {
  const page = { goto: async () => null, waitForTimeout: async () => {}, evaluate: async () => 0 };
  const engine = {
    launch: async (o: { env?: Record<string, string> }) => {
      launches.push(o);
      return { newContext: async () => ({ newPage: async () => page }), close: async () => {} };
    },
  };
  return { chromium: engine, webkit: engine, devices: { "iPhone 15": {} } };
});

describe("screenshot browsers", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("start with only what a browser needs, never the job's secrets", async () => {
    const secrets = [
      "SLACK_BOT_TOKEN",
      "HOTFIX_API_SECRET",
      "GH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ];
    for (const k of secrets) vi.stubEnv(k, "secret");
    const viewport = { width: 393, height: 852 };
    await shot({ url: "https://x.test", viewport, browser: "webkit" });
    await measure({ url: "https://x.test", viewport });
    expect(launches).toHaveLength(2);
    for (const { env } of launches) {
      expect(env?.PATH).toBe(process.env.PATH);
      expect(Object.keys(env ?? {}).filter((k) => secrets.includes(k))).toEqual([]);
    }
  });

  // The watcher shoots PR previews, which run agent-written code, so only the agent's own shell
  // (already inside Claude Code's sandbox) may turn Chromium's sandbox off.
  it("keep Chromium's sandbox everywhere but the agent's shell", async () => {
    const viewport = { width: 1440, height: 900 };
    launches.length = 0;
    await measure({ url: "https://x.test", viewport });
    vi.stubEnv("HOTFIX_AGENT_SHELL", "1");
    await measure({ url: "https://x.test", viewport });
    expect(launches.map((o) => (o as { chromiumSandbox?: boolean }).chromiumSandbox)).toEqual([
      true,
      false,
    ]);
  });
});

describe("the build server", () => {
  let close = () => {};
  afterEach(() => close());
  const site = () => {
    const root = mkdtempSync(join(tmpdir(), "serve-"));
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "index.html"), "home");
    writeFileSync(join(root, "secret.txt"), "secret");
    return root;
  };
  const startServer = async (dir: string) => {
    const s = await serve(dir);
    close = () => s.server.close();
    return s;
  };
  const start = async (dir: string) => (await startServer(dir)).url;
  const status = (url: string) =>
    fetch(url).then(
      (r) => r.status,
      () => 0,
    );

  it("serves the build folder, clean URLs included", async () => {
    const url = await start(join(site(), "out"));
    expect(await (await fetch(`${url}/`)).text()).toBe("home");
    expect(await status(`${url}/index`)).toBe(200);
  });

  it("refuses a symlink that leads out of the build folder", async () => {
    const root = site();
    symlinkSync(join(root, "secret.txt"), join(root, "out", "leak.txt"));
    expect(await status(`${await start(join(root, "out"))}/leak.txt`)).toBe(404);
  });

  it("refuses everything when the build folder itself is a symlink out", async () => {
    const root = site();
    renameSync(join(root, "out"), join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "out"));
    expect(await status(`${await start(join(root, "out"))}/index.html`)).toBe(404);
  });

  it("answers 400 to a path it can't decode and keeps serving", async () => {
    const url = await start(join(site(), "out"));
    expect(await status(`${url}/%E0%A4%A`)).toBe(400);
    expect(await status(`${url}/`)).toBe(200);
  });

  it.skipIf(process.getuid?.() === 0)("keeps serving after a file it can't read", async () => {
    const root = site();
    writeFileSync(join(root, "out", "locked.html"), "x");
    chmodSync(join(root, "out", "locked.html"), 0);
    const url = await start(join(root, "out"));
    expect(await status(`${url}/locked.html`)).not.toBe(200);
    expect(await status(`${url}/`)).toBe(200);
  });

  it("serves a build folder that only appears after it starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-"));
    const url = await start(join(root, "out"));
    expect(await status(`${url}/`)).toBe(404);
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "index.html"), "built");
    expect(await status(`${url}/`)).toBe(200);
  });

  // The swap runs right after serve's own handler and before the stream opens on the next tick.
  it.runIf(process.platform === "linux")(
    "doesn't send a file whose folder becomes a symlink out after the check",
    async () => {
      const root = site();
      const out = join(root, "out");
      mkdirSync(join(out, "d"));
      writeFileSync(join(out, "d", "x.txt"), "inside");
      mkdirSync(join(root, "secret"));
      writeFileSync(join(root, "secret", "x.txt"), "MARKER");
      const s = await startServer(out);
      s.server.on("request", () => {
        renameSync(join(out, "d"), join(root, "moved"));
        symlinkSync(join(root, "secret"), join(out, "d"));
      });
      const res = await fetch(`${s.url}/d/x.txt`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("MARKER");
    },
  );

  // A FIFO with no writer would block the open, and the request with it.
  it("answers 404 to a file swapped for a FIFO after the check, and keeps serving", async (ctx) => {
    const root = site();
    const out = join(root, "out");
    writeFileSync(join(out, "x.txt"), "inside");
    if (spawnSync("mkfifo", [join(root, "fifo")]).status !== 0) ctx.skip();
    const s = await startServer(out);
    s.server.once("request", () => renameSync(join(root, "fifo"), join(out, "x.txt")));
    const res = await fetch(`${s.url}/x.txt`, { signal: AbortSignal.timeout(2000) });
    expect(res.status).toBe(404);
    expect(await status(`${s.url}/`)).toBe(200);
  });

  it("serves a nested build folder whose parent doesn't exist yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-"));
    const dir = join(root, ".output", "public");
    const url = await start(dir);
    expect(await status(`${url}/`)).toBe(404);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "nested");
    const res = await fetch(`${url}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("nested");
  });
});
