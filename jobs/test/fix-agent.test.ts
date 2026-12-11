import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { expect, it, vi } from "vitest";
import { runAgentStep, shotPairs } from "../src/fix.ts";
import { type PromptTicket, reportViewport } from "../src/prompt.ts";

const seen = vi.hoisted(() => ({ prompt: "", iphone: undefined as boolean | undefined, page: "" }));
vi.mock("../src/agent.ts", async (real) => ({
  ...(await real<typeof import("../src/agent.ts")>()),
  runAgent: async (o: { prompt: string; iphone?: boolean }) => {
    seen.prompt = o.prompt;
    seen.iphone = o.iphone;
    const url = o.prompt.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    seen.page = url ? await (await fetch(`${url}/`)).text() : "";
    return { ok: true, cost: 0, turns: 1, error: null };
  },
}));

const target = getTarget("nwhacks-2027");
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
  const cwd = mkdtempSync(join(tmpdir(), "checkout-"));
  mkdirSync(join(cwd, "out"));
  writeFileSync(join(cwd, "out", "index.html"), "built");
  const reportDir = mkdtempSync(join(tmpdir(), "report-"));
  return runAgentStep({
    target,
    area: target.areas[0] as Area,
    ticket: t,
    cwd,
    reportDir,
    images: [],
    frame: null,
    transcript: join(reportDir, "t.json"),
  });
};

it("serves the build folder to the browser for the whole run, and says where", async () => {
  await step(ticket());
  expect(seen.page).toBe("built");
  expect(seen.prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  const url = seen.prompt.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  expect(
    await fetch(`${url}/`).then(
      () => "open",
      () => "closed",
    ),
  ).toBe("closed");
});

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
