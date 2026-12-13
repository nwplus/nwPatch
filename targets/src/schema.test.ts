import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { baseBranch, gatePaths, siteUrl } from "./helpers.ts";
import { getTarget, loadTargets } from "./load.ts";
import { type Area, parseTargets, type Stack, type Target, targetSchema } from "./schema.ts";

// A public target with a stack (raw, before schema defaults) for the generic schema checks. Ids
// and channels are made up.
const RAW = {
  id: "api-site",
  name: "nwHacks 2027",
  repo: "nwplus/external-templates",
  runner: "actions-public",
  branches: { staging: "nwhacks2027_dev", prod: "nwhacks2027_main" },
  phase: "promote",
  stack: {
    postgres: {
      image:
        "postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67",
      port: 55432,
      user: "seplus",
      password: "seplus",
      db: "seplus",
    },
    serve: "pnpm turbo dev",
    ready: { api: "http://localhost:4000/ready" },
    e2e: {
      image:
        "mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe",
      db: "seplus_e2e",
      update: "just e2e-run --update-snapshots=changed",
      verify: "just e2e-run",
      baselines: "e2e/baselines/",
      max_baselines: 10,
    },
  },
  slack: { channels: ["C0APISITE1", "C0APISITE2"], leads: ["U0LEAD0001", "U0LEAD0002"] },
  budgets: { per_job_usd: 3, per_day_usd: 40 },
  areas: [
    {
      id: "site",
      paths: ["src/**", "public/**"],
      risk: "ask",
      kinds: ["site-bug", "design", "content", "opinion"],
      urls: { staging: "https://dev.api-site.example", prod: "https://api-site.example" },
      deploy_workflow: "deploy.yml",
      build: {
        install: "pnpm install --frozen-lockfile",
        checks: ["pnpm run lint", "pnpm run test"],
      },
      max_diff: { files: 8, lines: 200 },
      egress: ["api.example.com", "fonts.googleapis.com", "fonts.gstatic.com"],
      content: {
        cms: "the platform admin: FAQs, sponsors and the application deadline",
        code_fallbacks: ["src/constants/faq.ts"],
        owner: "U0LEAD0001",
      },
    },
  ],
};
const fixture = () => structuredClone(RAW) as unknown as Record<string, unknown> & Target;

describe("targets registry", () => {
  it("loads the shipped targets", () => {
    const ts = loadTargets();
    expect(ts.map((t) => t.id)).toContain("platform");
    expect(ts.find((t) => t.id === "platform")?.areas[0]?.build.checks).toContain("just lint");
  });

  it("rejects unknown keys, bad enums and bad repos", () => {
    expect(targetSchema.safeParse({ ...fixture(), surprise: 1 }).success).toBe(false);
    expect(targetSchema.safeParse({ ...fixture(), phase: "beta" }).success).toBe(false);
    expect(targetSchema.safeParse({ ...fixture(), repo: "not a repo" }).success).toBe(false);
    const runner = { ...fixture(), runner: "actions-private" };
    expect(targetSchema.safeParse(runner).success).toBe(false);
  });

  it("allows TBD placeholders but not junk ids", () => {
    const t = fixture();
    t.slack = { channels: ["C0123ABCD"], leads: ["U0123ABCD", "SLACK_IDS_TBD"] };
    expect(targetSchema.safeParse(t).success).toBe(true);
    t.slack = { channels: ["#hotfix"], leads: [] };
    expect(targetSchema.safeParse(t).success).toBe(false);
  });

  it("takes a Slack user group's handle for its leads, not a mention", () => {
    const t = fixture();
    t.slack = { channels: ["C0123ABCD"], leads: [], lead_group: "dev" };
    expect(targetSchema.safeParse(t).success).toBe(true);
    t.slack = { channels: ["C0123ABCD"], leads: [], lead_group: "@dev" };
    expect(targetSchema.safeParse(t).success).toBe(false);
  });

  it("keeps strings that end up in URLs and paths plain", () => {
    const bad = [
      { branches: { staging: "a..b", prod: "main" } },
      { branches: { staging: "-x", prod: "main" } },
      { repo: "nwplus/x;rm" },
    ];
    for (const over of bad)
      expect(targetSchema.safeParse({ ...fixture(), ...over }).success).toBe(false);
    const t = fixture();
    const http = { ...t.areas[0], urls: { staging: "http://x.test", prod: "https://x.test" } };
    expect(targetSchema.safeParse({ ...t, areas: [http] }).success).toBe(false);
    const wf = { ...t.areas[0], deploy_workflow: "../x.yml" };
    expect(targetSchema.safeParse({ ...t, areas: [wf] }).success).toBe(false);
  });

  it("has no PR gate to set", () => {
    expect(targetSchema.safeParse(fixture()).success).toBe(true);
    expect(targetSchema.safeParse({ ...fixture(), pr_gate: "template" }).success).toBe(false);
  });

  // The static-site path is gone, and the schema is strict, so its fields are refused.
  it("refuses a static site's fields, its phases, and a target without a stack", () => {
    expect(targetSchema.safeParse(fixture()).success).toBe(true);
    const withArea = (over: Record<string, unknown>) => {
      const t = fixture();
      return { ...t, areas: [{ ...t.areas[0], ...over }] };
    };
    for (const over of [
      { preview: { adapter: "pr-comment", site: "dev-root" } },
      { deployed_screenshots: "never" },
      { verify: "screenshots" },
      { binary_paths: ["public/**"] },
      { binary_max_kb: 48 },
      { sections: ["faq"] },
    ])
      expect(targetSchema.safeParse(withArea(over)).success, Object.keys(over)[0]).toBe(false);
    const area = fixture().areas[0] as Area;
    for (const over of [{ build: "pnpm run build" }, { out: "out" }, { env: "SITE_ENV" }])
      expect(
        targetSchema.safeParse(withArea({ build: { ...area.build, ...over } })).success,
        Object.keys(over)[0],
      ).toBe(false);
    for (const phase of ["prelaunch", "live"])
      expect(targetSchema.safeParse({ ...fixture(), phase }).success, phase).toBe(false);
    const { stack: _, ...noStack } = fixture();
    expect(targetSchema.safeParse(noStack).success).toBe(false);
  });

  it("rejects duplicate ids and shared channels", () => {
    const a = { ...fixture(), slack: { channels: ["C0123ABCD"], leads: [] } };
    expect(() => parseTargets([a, a])).toThrow(/duplicate/);
    expect(() => parseTargets([a, { ...a, id: "other" }])).toThrow(/channel/);
  });

  it("works on staging: the base branch and the site's URL", () => {
    const t = targetSchema.parse(fixture());
    expect(baseBranch(t)).toBe("nwhacks2027_dev");
    expect(siteUrl(t.areas[0] as Area)).toBe("https://dev.api-site.example");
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
      branches: { staging: "main", prod: "prod" },
    });
    expect(t.slack.channels).toEqual(["C0CRWNBB2M8"]);
    expect(t.stack?.e2e.max_baselines).toBe(10);
    expect(t.stack?.ready.api).toBe("http://localhost:4000/ready");
    for (const a of t.areas)
      for (const k of ["deployed_screenshots", "verify", "binary_paths", "sections"])
        expect(a, `${a.id} ${k}`).not.toHaveProperty(k);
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

  it("gates on the area's paths plus the generated files", () => {
    const t = getTarget("platform");
    expect(gatePaths(t, areaOf("portal"))).toContain("apps/api/openapi.json");
    const n = targetSchema.parse(fixture());
    const site = n.areas[0] as Area;
    expect(gatePaths(n, site)).toEqual(site.paths);
  });
});
