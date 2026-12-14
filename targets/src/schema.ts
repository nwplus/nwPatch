import { z } from "zod";

export const KINDS = [
  "site-bug",
  "design",
  "content",
  "opinion",
  "small-change",
  "question",
] as const;
export const PHASES = ["promote", "frozen"] as const;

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
  // Repo facts the agent should know, added to its prompt (the repo's own CLAUDE.md still loads).
  notes: z.string().default(""),
  risk: z.enum(["auto", "ask", "never"]),
  kinds: z.array(z.enum(KINDS)).min(1),
  urls: z.strictObject({ staging: https, prod: https }),
  deploy_workflow: z
    .string()
    .regex(/^[\w.-]+\.ya?ml$/)
    .optional(),
  build: z.strictObject({
    install: z.string(),
    checks: z.array(z.string()).default([]),
  }),
  max_diff: z.strictObject({ files: z.int().positive(), lines: z.int().positive() }),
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
});

export const targetSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
  runner: z.enum(["actions-public"]),
  branches: z.strictObject({ staging: branch, prod: branch }),
  phase: z.enum(PHASES),
  // Private targets run only on a lead's own plan press, never the API path.
  private: z.boolean().default(false),
  stack,
  slack: z.strictObject({
    channels: z.array(slackId).min(1),
    leads: z.array(slackId),
    // A Slack user group's handle (dev for @dev). Everyone in it leads too, on top of leads.
    lead_group: z
      .string()
      .regex(/^[a-z0-9._-]{1,21}$/)
      .optional(),
  }),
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
  }
  const channels = targets.flatMap((t) => t.slack.channels.filter((c) => !c.endsWith("TBD")));
  if (new Set(channels).size !== channels.length)
    throw new Error("a channel belongs to two targets");
  return targets;
}
