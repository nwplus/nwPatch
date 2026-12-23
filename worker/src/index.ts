import type { Target } from "@nwplus/hotfix-targets";
import { activeLead } from "@nwplus/hotfix-targets/helpers";
import targets from "../gen/targets.gen.json";
import { createApp, type Deps, tick, withGroupLeads } from "./app.ts";
import { kvBlobs } from "./blobs.ts";
import { dispatcher } from "./github.ts";
import { slackClient } from "./slack.ts";
import { D1Store } from "./store.ts";

// Everything Workers-specific lives in this file, so the app can move to @hono/node-server later.
type Env = {
  DB: D1Database;
  BASELINES: KVNamespace;
  BOT_REPO: string;
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  HOTFIX_API_SECRET: string;
  GITHUB_WEBHOOK_SECRET: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  // The bot owner's own Claude plan (docs/setup.md step 8): their Slack id, and their token.
  PLAN_OWNER: string;
  CLAUDE_PLAN_TOKEN?: string;
  BOT_REF: string;
  OIDC_AUDIENCE: string;
  // Local runs only (.dev.vars), to stand in for GitHub's issuer. Never set in production.
  OIDC_JWKS_URL?: string;
  PROXY_MODELS: string;
  PROXY_MAX_TOKENS: string;
};

async function deps(env: Env, ctx: ExecutionContext): Promise<Deps> {
  const store = new D1Store(env.DB);
  const all = await withGroupLeads(store, targets as Target[]);
  return {
    store,
    slack: slackClient(env.SLACK_BOT_TOKEN),
    dispatch: dispatcher(env, store),
    blobs: kvBlobs(env.BASELINES),
    targets: all,
    secrets: {
      slackSigning: env.SLACK_SIGNING_SECRET,
      api: env.HOTFIX_API_SECRET,
      githubWebhook: env.GITHUB_WEBHOOK_SECRET,
      slackToken: env.SLACK_BOT_TOKEN,
      anthropic: env.ANTHROPIC_API_KEY ?? "",
      plan: env.CLAUDE_PLAN_TOKEN ?? "",
    },
    oidc: {
      audience: env.OIDC_AUDIENCE,
      repo: env.BOT_REPO,
      ref: env.BOT_REF,
      workflow: "ticket.yml",
      jwksUrl: env.OIDC_JWKS_URL,
    },
    // Off without a token, or once its owner leads nothing here anymore.
    planOwner: env.CLAUDE_PLAN_TOKEN && activeLead(all, env.PLAN_OWNER) ? env.PLAN_OWNER : null,
    proxy: { models: env.PROXY_MODELS.split(","), maxTokens: Number(env.PROXY_MAX_TOKENS) },
    defer: (p) =>
      ctx.waitUntil(
        p.catch((e: unknown) =>
          console.error("deferred:", e instanceof Error ? e.message : "error"),
        ),
      ),
  };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    return createApp(await deps(env, ctx)).fetch(req);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(deps(env, ctx).then(tick));
  },
} satisfies ExportedHandler<Env>;
