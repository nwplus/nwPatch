import { devChannel } from "@nwplus/hotfix-targets/helpers";
import { slackText } from "@nwplus/hotfix-targets/shared";
import type { Hono } from "hono";
import type { Deps } from "./app.ts";
import { INSTALLATION_TOKEN } from "./github.ts";
import { verifyOidc } from "./grants.ts";

// canary.yml runs the fix job's steps on a target's base branch, with no ticket and no agent. Its
// token job mints a read token with the jobs App and leaves it here, like prepare. Its canary job
// holds no secrets: its OIDC token takes that token once, and what broke goes to the target's dev
// channel from here, since the run's log is public.
export function canaryRoutes(app: Hono, api: Hono, d: Deps) {
  const run = async (h: string | undefined) => {
    const jwt = h?.match(/^Bearer (\S+)$/)?.[1];
    const cfg = { ...d.oidc, workflow: "canary.yml", events: ["workflow_dispatch", "schedule"] };
    return jwt ? verifyOidc(d, jwt, cfg) : null;
  };
  const key = (id: string) => `canary_read_token:${id}`;

  api.put("/canary/:run/read-token", async (c) => {
    const id = c.req.param("run");
    const { token } = await c.req.json<{ token?: string }>().catch(() => ({ token: undefined }));
    if (!/^\d{1,20}$/.test(id) || typeof token !== "string" || !INSTALLATION_TOKEN.test(token))
      return c.text("not a run id and an installation token", 400);
    await d.store.setSetting(key(id), token);
    return c.body(null, 204);
  });

  // One read, then it's gone.
  app.post("/canary/token", async (c) => {
    const claims = await run(c.req.header("authorization"));
    if (!claims) return c.text("unauthorized", 401);
    const token = await d.store.getSetting(key(claims.run_id));
    if (!token) return c.notFound();
    await d.store.deleteSetting(key(claims.run_id));
    return c.json({ token });
  });

  app.post("/canary/report", async (c) => {
    const claims = await run(c.req.header("authorization"));
    if (!claims) return c.text("unauthorized", 401);
    const b = await c.req.json<{ target?: string; text?: string }>();
    const target = d.targets.find((t) => t.id === b.target);
    if (!target) return c.notFound();
    // Once per run attempt, for longer than the job can run.
    const once = `canary_report:${claims.run_id}:${claims.run_attempt ?? "1"}`;
    if (!(await d.store.lease(once, Date.now() + 3 * 3_600_000, Date.now())))
      return c.text("this run already posted", 429);
    const link = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}`;
    await d.slack.call("chat.postMessage", {
      channel: devChannel(target),
      text: `${slackText(String(b.text ?? "")).slice(0, 3000)}\n<${link}|The run>`,
      unfurl_links: false,
      unfurl_media: false,
    });
    return c.body(null, 204);
  });
}
