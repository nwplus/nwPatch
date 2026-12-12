import type { Target } from "@nwplus/hotfix-targets";

// A public target with a stack, for the API path, which the private platform never takes. Ids and
// channels are made up.
export const apiTarget: Target = {
  id: "api-site",
  name: "nwHacks 2027",
  repo: "nwplus/external-templates",
  runner: "actions-public",
  branches: { staging: "nwhacks2027_dev", prod: "nwhacks2027_main" },
  phase: "promote",
  private: false,
  stack: {
    postgres: {
      image:
        "postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67",
      port: 55432,
      user: "seplus",
      password: "seplus",
      db: "seplus",
    },
    setup: ["just migrate"],
    serve: "pnpm turbo dev",
    ready: { api: "http://localhost:4000/ready" },
    generated: [],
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
      notes:
        "Styling is Tailwind; use the existing scale and components rather than one-off values.\n",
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

// Child processes that read targets (spawned fix.ts and publish.ts runs) need the same fixture.
export const CHILD_ENV = {
  ...process.env,
  NODE_OPTIONS: `--import ${new URL("./api-target.mjs", import.meta.url).href}`,
};

type Load = {
  getTarget(id: string, dir?: string): Target;
  loadTargets(dir?: string): Target[];
};

// The real loader plus apiTarget, for vi.mock factories and the child-process stub.
export const withApi = <M extends Load>(mod: M): M => ({
  ...mod,
  getTarget: (id, dir) => (id === apiTarget.id ? apiTarget : mod.getTarget(id, dir)),
  loadTargets: (dir) => [...mod.loadTargets(dir), apiTarget],
});
