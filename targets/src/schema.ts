import { z } from "zod";

export const KINDS = [
  "site-bug",
  "design",
  "content",
  "opinion",
  "small-change",
  "question",
] as const;
export const PHASES = ["prelaunch", "live", "promote", "frozen"] as const;

// Placeholders like CHANNEL_ID_TBD are fine until setup fills them in.
const tbd = (pattern: RegExp) => z.string().regex(new RegExp(`^(?:${pattern.source}|[A-Z_]*TBD)$`));
const slackId = tbd(/[CGUW][A-Z0-9]{6,}/);
// These end up in URLs, git refs and API paths, so they're held to plain characters.
const branch = z.string().regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/);
const https = z.url().refine((u) => u.startsWith("https://"), "must be https");
const name = z.string().regex(/^[a-z0-9-]+$/);
// Digest-pinned so a moved tag can't change what the stack runs.
const image = z.string().regex(/^[a-z0-9][a-z0-9./_-]*(?::[\w.-]+)?@sha256:[0-9a-f]{64}$/);
const pgName = z.string().regex(/^[a-z][a-z0-9_]*$/);

const stack = z.strictObject({
  postgres: z.strictObject({
    image,
    port: z.int().min(1024).max(65535),
    user: pgName,
    password: pgName,
    db: pgName,
  }),
  setup: z.array(z.string().min(1)).default([]),
  serve: z.string().min(1),
  // App name to the local URL that says it's up.
  ready: z
    .record(name, z.string().regex(/^http:\/\/localhost:\d{2,5}(?:\/[\w./-]*)?$/))
    .refine((r) => Object.keys(r).length > 0, "needs at least one app"),
  // Files a generator writes: they count as in-area for the gate, never as hand edits.
  generated: z.array(z.string().min(1)).default([]),
  e2e: z.strictObject({
    image,
    db: pgName,
    update: z.string().min(1),
    verify: z.string().min(1),
    baselines: z.string().regex(/^(?!.*\.\.)(?:[\w-][\w.-]*\/)+$/),
    max_baselines: z.int().min(1).max(120),
  }),
});

const area = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  paths: z.array(z.string().min(1)).min(1),
  // Section ids as the DOM names them (#faq), so triage, frames and screenshots agree.
  sections: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
  // Repo facts the agent should know, added to its prompt (the repo's own CLAUDE.md still loads).
  notes: z.string().default(""),
  risk: z.enum(["auto", "ask", "never"]),
  kinds: z.array(z.enum(KINDS)).min(1),
  urls: z.strictObject({ staging: https, prod: https }),
  // site: the Hosting site whose channel URLs count as this area's previews.
  preview: z.strictObject({ adapter: z.enum(["firebase-pr-comment"]), site: name }).optional(),
  deployed_screenshots: z.enum(["never", "live-check-only", "preview-and-live"]),
  verify: z.enum(["screenshots"]),
  deploy_workflow: z
    .string()
    .regex(/^[\w.-]+\.ya?ml$/)
    .optional(),
  build: z.strictObject({
    install: z.string(),
    build: z.string().optional(),
    out: z.string().optional(),
    checks: z.array(z.string()).default([]),
    env: z.string().optional(),
  }),
  max_diff: z.strictObject({ files: z.int().positive(), lines: z.int().positive() }),
  // Binary files the gate lets through (none by default), each up to binary_max_kb. 48 at most:
  // git writes binaries in base85, so a bigger one won't fit the gate's 64 KB patch limit anyway.
  binary_paths: z.array(z.string().min(1)).default([]),
  binary_max_kb: z.int().positive().max(48).default(48),
  // Hosts the agent's build and screenshots need on a run on the owner's plan, where the agent's
  // traffic is limited to an allowlist. Anthropic, the Worker, npm, GitHub and the site's own
  // URLs are always on it. Each entry covers its subdomains too (github.com allows api.github.com).
  egress: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).default([]),
  content: z
    .strictObject({
      cms: z.string(),
      code_fallbacks: z.array(z.string()).default([]),
      owner: slackId,
    })
    .optional(),
  design: z
    .strictObject({
      frame_pack: z.strictObject({
        slack_thread: tbd(/\d+\.\d+/),
        labels: z.record(z.string(), z.string()).default({}),
        // Who besides the bot may add frames to the pack (designers, by Slack id).
        uploaders: z.array(slackId).default([]),
      }),
      figma: z
        .strictObject({
          file: z.string().regex(/^[A-Za-z0-9_]+$/),
          page: z.string().regex(/^[A-Za-z0-9_:-]+$/),
        })
        .optional(),
    })
    .optional(),
});

export const targetSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
  runner: z.enum(["actions-public"]),
  branches: z.strictObject({ staging: branch, prod: branch }),
  phase: z.enum(PHASES),
  // none: push the hotfix branch and let a lead open the PR after reading the diff, because the
  // target's PR workflows run its code with deploy secrets. environment: open the draft PR, once
  // the target gates those workflows behind a GitHub environment (docs/target-repo-changes.md).
  // template: open the draft PR from the repo's own template (a private repo, run on a lead's plan).
  pr_gate: z.enum(["none", "environment", "template"]).default("none"),
  // Private targets run only on a lead's own plan press, never the API path.
  private: z.boolean().default(false),
  stack: stack.optional(),
  slack: z.strictObject({ channels: z.array(slackId).min(1), leads: z.array(slackId) }),
  budgets: z.strictObject({
    per_job_usd: z.number().positive(),
    per_day_usd: z.number().positive(),
  }),
  areas: z.array(area).min(1),
});

export type Target = z.infer<typeof targetSchema>;
export type Stack = NonNullable<Target["stack"]>;
export type Area = Target["areas"][number];
export type Kind = (typeof KINDS)[number];

export function parseTargets(raw: unknown[]): Target[] {
  const targets = raw.map((r) => targetSchema.parse(r));
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.id)) throw new Error(`duplicate target id ${t.id}`);
    seen.add(t.id);
    const areas = new Set(t.areas.map((a) => a.id));
    if (areas.size !== t.areas.length) throw new Error(`${t.id}: duplicate area ids`);
    for (const a of t.areas)
      if (!t.stack && (!a.build.build || !a.build.out))
        throw new Error(`${t.id}/${a.id}: build.build and build.out are needed without a stack`);
  }
  const channels = targets.flatMap((t) => t.slack.channels.filter((c) => !c.endsWith("TBD")));
  if (new Set(channels).size !== channels.length)
    throw new Error("a channel belongs to two targets");
  return targets;
}
