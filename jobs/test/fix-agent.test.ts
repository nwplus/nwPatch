import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";
import { expect, it, vi } from "vitest";
import { runAgentStep, shotPairs } from "../src/fix.ts";
import { type PromptTicket, reportViewport } from "../src/prompt.ts";
import { apiTarget } from "./fixtures.ts";

const seen = vi.hoisted(() => ({ iphone: undefined as boolean | undefined }));
vi.mock("../src/agent.ts", async (real) => ({
  ...(await real<typeof import("../src/agent.ts")>()),
  runAgent: async (o: { iphone?: boolean }) => {
    seen.iphone = o.iphone;
    return { ok: true, cost: 0, turns: 1, error: null };
  },
}));

const target = apiTarget;
const ticket = (o: Partial<PromptTicket> = {}): PromptTicket => ({
  id: "abc123",
  kind: "site-bug",
  sections: ["faq"],
  summary: "faq cut off",
  text: "faq is cut off",
  device: null,
  browser: null,
  viewport: null,
  forced: false,
  ...o,
});
const step = (t: PromptTicket) => {
  const reportDir = mkdtempSync(join(tmpdir(), "report-"));
  return runAgentStep({
    target,
    area: target.areas[0] as Area,
    ticket: t,
    cwd: mkdtempSync(join(tmpdir(), "checkout-")),
    reportDir,
    images: [],
    transcript: join(reportDir, "t.json"),
  });
};

it("starts WebKit for an iPhone report even when only the text says Safari", async () => {
  await step(ticket({ text: "the faq is cut off on safari" }));
  expect(seen.iphone).toBe(true);
  await step(ticket());
  expect(seen.iphone).toBe(false);
});

it("posts the pair at the viewport the agent was told, 393x852 when the report gave none", () => {
  const shots = ["1440x900", "393x852"].flatMap((v) => [
    `/r/shots/before-${v}.png`,
    `/r/shots/after-${v}.png`,
  ]);
  expect(shotPairs(shots, reportViewport(null))[0]?.size).toBe("393x852");
  expect(shotPairs(shots, reportViewport("1440x900"))[0]?.size).toBe("1440x900");
});
