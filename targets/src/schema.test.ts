import { describe, expect, it } from "vitest";
import { baseBranch } from "./helpers.ts";
import { loadTargets } from "./load.ts";
import { parseTargets, targetSchema } from "./schema.ts";

const nwhacks = () =>
  structuredClone(loadTargets()[0]) as Record<string, unknown> &
    ReturnType<typeof loadTargets>[number];

describe("targets registry", () => {
  it("loads the shipped targets", () => {
    const ts = loadTargets();
    expect(ts.map((t) => t.id)).toContain("nwhacks-2027");
    expect(ts[0]?.areas[0]?.build.checks).toEqual(["pnpm run lint", "pnpm run test"]);
  });

  it("rejects unknown keys, bad enums and bad repos", () => {
    expect(targetSchema.safeParse({ ...nwhacks(), surprise: 1 }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), phase: "beta" }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), repo: "not a repo" }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), runner: "actions-private" }).success).toBe(false);
  });

  it("allows TBD placeholders but not junk ids", () => {
    const t = nwhacks();
    t.slack = { channels: ["C0123ABCD"], leads: ["U0123ABCD", "SLACK_IDS_TBD"] };
    expect(targetSchema.safeParse(t).success).toBe(true);
    t.slack = { channels: ["#hotfix"], leads: [] };
    expect(targetSchema.safeParse(t).success).toBe(false);
  });

  it("keeps strings that end up in URLs and paths plain", () => {
    const bad = [
      { branches: { staging: "a..b", prod: "main" } },
      { branches: { staging: "-x", prod: "main" } },
      { repo: "nwplus/x;rm" },
    ];
    for (const over of bad)
      expect(targetSchema.safeParse({ ...nwhacks(), ...over }).success).toBe(false);
    const t = nwhacks();
    const area = { ...t.areas[0], preview: { adapter: "firebase-pr-comment", site: "Dev Root" } };
    expect(targetSchema.safeParse({ ...t, areas: [area] }).success).toBe(false);
    const http = { ...t.areas[0], urls: { staging: "http://x.test", prod: "https://x.test" } };
    expect(targetSchema.safeParse({ ...t, areas: [http] }).success).toBe(false);
    const wf = { ...t.areas[0], deploy_workflow: "../x.yml" };
    expect(targetSchema.safeParse({ ...t, areas: [wf] }).success).toBe(false);
  });

  it("defaults to no PR gate and no binaries", () => {
    const t = targetSchema.parse(nwhacks());
    expect(t.pr_gate).toBe("none");
    expect(t.areas[0]?.binary_paths).toEqual([]);
  });

  // git writes a binary in base85, about 1.3x, and the whole patch has to stay under the gate's 64 KB.
  it("keeps binaries under what fits in the gate's patch limit", () => {
    const t = nwhacks();
    expect(targetSchema.parse(t).areas[0]?.binary_max_kb).toBe(48);
    const big = { ...t.areas[0], binary_max_kb: 49 };
    expect(targetSchema.safeParse({ ...t, areas: [big] }).success).toBe(false);
  });

  it("rejects duplicate ids and shared channels", () => {
    const a = { ...nwhacks(), slack: { channels: ["C0123ABCD"], leads: [] } };
    expect(() => parseTargets([a, a])).toThrow(/duplicate/);
    expect(() => parseTargets([a, { ...a, id: "other" }])).toThrow(/channel/);
  });

  it("picks the base branch from the phase", () => {
    const t = targetSchema.parse(nwhacks());
    expect(baseBranch(t)).toBe("nwhacks2027_dev");
    expect(baseBranch({ ...t, phase: "live" })).toBe("nwhacks2027_main");
  });
});
