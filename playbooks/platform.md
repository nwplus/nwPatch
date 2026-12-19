---
kind: site-bug
opens_pr: true
gate: auto
---

# Platform bug

Something in the platform is broken: a page, a form, an endpoint, a layout at some size.

## 1. The stack

The stack is already running with seeded fake data, with hot reload: {{STACK_URLS}}.

## 2. Reproduce first

Use the browser at {{VIEWPORT}} and get to the state the report describes. Take before shots at each of {{VIEWPORTS}} and compare them with the reporter's images: {{IMAGES}}. Save them as `{{REPORT_DIR}}/shots/before-<W>x<H>.png`.

Pages behind a sign-in take a magic link. Sign in through the app's sign-in page in the browser as a seeded user with the role the report needs (`e2e/helpers/env.ts` and the flows in `e2e/flows/` show which emails). The stack writes every mail it sends as a JSON file in `e2e/.tmp/outbox/`, the way `e2e/helpers/outbox.ts` reads them. The folder is gitignored, so list it with node. Open the link from the newest mail to that email. A link lasts 15 minutes.

If it doesn't reproduce on `main`, change nothing. Say in the summary that the fix is already on `main` and goes out with the next promote. Trying {{SITE_URL}} once is fine.

## 3. Rules for a small fix

- Never edit generated files by hand: `apps/api/openapi.json`, `packages/api-client/src` and `apps/portal/src/route-tree.gen.ts`. After a route change, run `just gen-client`. The route tree regenerates while the portal's dev server runs.
- No schema changes or migrations. Stop and say so in the summary.
- No staging or prod domain outside `.env.example` and `docs/`.
- Keep the package boundaries.
- A new or changed endpoint gets a test.
- No product or UX change beyond the reported bug. Stop and say what a lead should decide.

## 4. Fix

Make the smallest change that matches the code around it.

## 5. The flow

A fix a user can see adds or extends its flow in `e2e/flows/`. Never touch `{{BASELINES}}`: the bot re-records them in the Playwright image after the gate, and checks them with a second run.

## 6. Verify

Take after shots at the same viewports, as `{{REPORT_DIR}}/shots/after-<W>x<H>.png`, and look at each one. Then run the checks you can with pnpm, like `pnpm biome check .`, `pnpm turbo typecheck` and `pnpm turbo test`. The gate runs the full list after you ({{CHECKS}}), and they must pass.
