import { afterEach, describe, expect, it, vi } from "vitest";
import { measure, shot } from "../src/shot.ts";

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

  // The page runs agent-written code, so only the agent's own shell (already inside Claude Code's
  // sandbox) may turn Chromium's sandbox off.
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
