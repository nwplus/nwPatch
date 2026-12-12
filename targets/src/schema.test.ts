import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { baseBranch, gatePaths } from "./helpers.ts";
import { getTarget, loadTargets } from "./load.ts";
import { type Area, parseTargets, type Stack, targetSchema } from "./schema.ts";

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

describe("the platform target", () => {
  const platform = () => structuredClone(getTarget("platform")) as ReturnType<typeof getTarget>;
  const areaOf = (id: string) => getTarget("platform").areas.find((a) => a.id === id) as Area;

  it("loads the platform target", () => {
    const t = getTarget("platform");
    expect(t).toMatchObject({
      private: true,
      phase: "promote",
      pr_gate: "template",
      branches: { staging: "main", prod: "prod" },
    });
    expect(t.slack.channels).toEqual(["C0CRWNBB2M8"]);
    expect(t.stack?.e2e.max_baselines).toBe(10);
    expect(t.stack?.ready.api).toBe("http://localhost:4000/ready");
  });

  it("keeps the platform's own files out of every area", () => {
    const own = [
      ".github/workflows/ci.yml",
      "infra/compose.local.yml",
      "scripts/preview.sh",
      "justfile",
      "package.json",
      "apps/portal/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "turbo.json",
      "biome.json",
      "packages/db/src/schema.ts",
      "packages/db/migrations/0001_init.sql",
      "e2e/baselines/hacker-journey/home.png",
      "packages/api-client/src/index.ts",
      "apps/api/openapi.json",
    ];
    for (const a of getTarget("platform").areas)
      for (const f of own)
        expect(
          a.paths.some((p) => matchesGlob(f, p)),
          `${a.id} matches ${f}`,
        ).toBe(false);
  });

  it("lets e2e flows in", () => {
    expect(
      areaOf("portal").paths.some((p) => matchesGlob("e2e/flows/hacker-journey.spec.ts", p)),
    ).toBe(true);
  });

  it("freezes nwHacks", () => {
    expect(getTarget("nwhacks-2027").phase).toBe("frozen");
  });

  it("refuses an image without a digest", () => {
    const t = platform();
    (t.stack as Stack).postgres.image = "postgres:17-alpine";
    expect(() => parseTargets([t])).toThrow();
  });

  it("refuses a ready URL that isn't local", () => {
    const t = platform();
    (t.stack as Stack).ready.api = "https://api.nwplus.io/ready";
    expect(() => parseTargets([t])).toThrow();
  });

  it("refuses a static area without a build", () => {
    const t = nwhacks();
    delete (t.areas[0] as Area).build.out;
    expect(() => parseTargets([t])).toThrow(
      /build\.build and build\.out are needed without a stack/,
    );
  });

  it("gates on the area's paths plus the generated files", () => {
    const t = getTarget("platform");
    expect(gatePaths(t, areaOf("portal"))).toContain("apps/api/openapi.json");
    const n = getTarget("nwhacks-2027");
    const site = n.areas[0] as Area;
    expect(gatePaths(n, site)).toEqual(site.paths);
  });
});
