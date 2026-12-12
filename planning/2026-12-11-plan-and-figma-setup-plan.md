# Plan and Figma setup from Slack: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A lead connects their Claude plan with `/hotfix connect`, and Figma is set up with `/hotfix figma <link>`, with no YAML, toml or redeploy, and the Worker only ever reading GitHub.

**Architecture:** Plan owners move from `PLAN_OWNERS` in `wrangler.toml` to a D1 table, loaded per request and kept to current leads. The Worker reads GitHub (environments, and secrets' names and dates) to check a lead's setup and to time reminders; people set secrets themselves with the `gh` lines the bot gives. Figma's file, page and frames thread live in the settings table under `design:<target>:<area>`, read by the Worker and the jobs before the target file.

**Tech Stack:** Cloudflare Worker (Hono, D1), Slack slash commands and block actions, GitHub REST API (GET only), Node 24 jobs, Vitest (workers pool for `worker/`), Biome, tsgo.

**Spec:** `planning/2026-12-11-plan-and-figma-setup-design.md`

## Global Constraints

- A token is never in Slack, the Worker, D1 or a log. People set it with `gh` (or GitHub's settings page).
- For this feature the Worker only reads GitHub: environments, and secrets' names and dates. No PUT, POST or DELETE to secrets, variables or environments.
- A run on a plan still only starts from its owner's own press; each plan token stays in `claude-plan-<id>`, limited to `main`.
- Connect and the Figma commands are for leads. Plan owners are global across targets and count only while they're a lead of a target that isn't frozen.
- Figma settings key: `design:<target>:<area>`, holding `{ file?: string; page?: string; thread?: string }`. Saved values win over the target file; `TBD` in the target file counts as unset.
- Match the file you're in. Comments are rare, short, casual, and say why. No em dashes anywhere. No AI attribution.
- No commits, staging or other git state changes (Mackenzie commits). Don't run a formatter over whole files; check with `pnpm exec biome check <files>`.
- Replies and posts are plain drafts; Mackenzie rewords user-facing copy later.
- No deploy and no `db:migrate` without Mackenzie's go.

## Review Focus

1. A Figma link's file key keeps its case, though `command()` lowercases the words it matches on: `AbC123` saves as `AbC123` (Task 4).
2. A Figma link with no `node-id` (a file, not a page), or a link that isn't Figma's: refused with a hint, nothing saved (Task 4).
3. GitHub erroring during `/hotfix connect` or Check: a "couldn't reach GitHub, try again" reply, nothing recorded, no crash (Task 3).
4. A former lead whose row is still there: left out of the plan owners, so prepare's existing claim check refuses their press (Task 1), and they can still disconnect themselves (Task 3).
5. Check pressed twice: one row, one channel post (Task 3).

---

### Task 1: Plan owners in the database

**Files:**
- Create: `worker/migrations/0007_plan_owners.sql`
- Modify: `worker/src/store.ts` (the `Store` interface and `D1Store`)
- Modify: `targets/src/helpers.ts`
- Modify: `worker/src/app.ts` (`Deps`, the not-connected reply in `onPlanButton` around line 536)
- Modify: `worker/src/index.ts`, `worker/wrangler.toml` (line 20), `worker/test/helpers.ts` (`makeDeps`)
- Test: `worker/test/worker.test.ts`

**Interfaces:**
- Produces: `activeLead(targets: Target[], user: string): boolean` in `targets/src/helpers.ts` (a lead of any target whose phase isn't `frozen`).
- Produces on `Store`: `planOwnerRows(): Promise<{ user: string; connected_at: string }[]>`, `addPlanOwner(user: string, connectedAt: string): Promise<boolean>` (true when the row is new; an existing row only gets its `connected_at` updated), `removePlanOwner(user: string): Promise<boolean>` (true when a row went).
- Produces: `loadPlanOwners(store: Store, targets: Target[]): Promise<string[]>`, exported from `worker/src/app.ts`: the rows' users that pass `activeLead`.
- `Deps.planDocs` goes; `Deps.planOwners: string[]` stays and `index.ts` fills it from `loadPlanOwners`.

- [ ] **Step 1: Write the failing tests**

```ts
it("keeps plan owners in the database, counting only leads of targets that aren't frozen", async () => {
  const s = store();
  expect(await s.addPlanOwner(LEAD, "2026-12-11T00:00:00Z")).toBe(true);
  expect(await s.addPlanOwner(LEAD, "2026-12-12T00:00:00Z")).toBe(false);
  await s.addPlanOwner(MEMBER, "2026-12-11T00:00:00Z"); // not a lead anywhere
  expect(await loadPlanOwners(s, [target])).toEqual([LEAD]);
  expect(await loadPlanOwners(s, [{ ...target, phase: "frozen" }])).toEqual([]);
  expect((await s.planOwnerRows()).find((r) => r.user === LEAD)?.connected_at).toBe("2026-12-12T00:00:00Z");
  expect(await s.removePlanOwner(LEAD)).toBe(true);
  expect(await s.removePlanOwner(LEAD)).toBe(false);
});

it("points someone who hasn't connected a plan to /hotfix connect", async () => {
  // deps.planOwners = [OWNER]; LEAD presses fix_subscription on a routed ticket
  expect(replies).toEqual([expect.stringContaining("/hotfix connect")]);
});
```

A former lead's press is refused by prepare's claim already ("never falls back to another connected plan when the presser's is gone"), once the first test shows `loadPlanOwners` leaves them out.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./worker exec vitest run -t "plan owners in the database|hasn't connected a plan"`
Expected: FAIL (`addPlanOwner` and `loadPlanOwners` don't exist; the reply still links the docs).

- [ ] **Step 3: Write the migration, the store methods, `activeLead` and `loadPlanOwners`**

```sql
-- Leads who connected their own Claude plan with /hotfix connect, and when its token last changed.
create table plan_owners (
  user text primary key,
  connected_at text not null
);
```

`addPlanOwner` is one `insert ... on conflict (user) do update set connected_at = excluded.connected_at` that reports whether the row is new (compare `changes`, or select first). The not-connected reply becomes: ``Connect your Claude plan first: run `/hotfix connect`.``

- [ ] **Step 4: Load owners per request and drop the old variable**

In `index.ts`: `deps()` becomes `async`, sets `planOwners: await loadPlanOwners(store, targets as Target[])`, and drops `planOwners`'s env parsing, `PLAN_OWNERS` in `Env`, and `planDocs`. `fetch` awaits it (`createApp(await deps(env, ctx)).fetch(req)`), and `scheduled` runs `ctx.waitUntil(deps(env, ctx).then(tick))`. Delete `PLAN_OWNERS` and its comment from `wrangler.toml`, and `planDocs` from `makeDeps`.

- [ ] **Step 5: Run the Worker tests and typecheck**

Run: `pnpm --filter ./worker exec vitest run && pnpm --filter ./worker typecheck`
Expected: PASS, including every existing plan test.

- [ ] **Step 6: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 2: Read-only GitHub checks

**Files:**
- Modify: `worker/src/github.ts`
- Modify: `worker/src/app.ts` (`Deps`), `worker/src/index.ts`, `worker/test/helpers.ts`
- Test: `worker/test/worker.test.ts`

**Interfaces:**
- Produces in `github.ts`:
  - `export type EnvironmentState = "missing" | "open" | "main-only";`
  - `export type GithubReads = { environment(name: string): Promise<EnvironmentState>; secretUpdatedAt(secret: string, environment?: string): Promise<string | null> };`
  - `export function githubReads(env: GithubEnv, store: Store, fetcher: typeof fetch = fetch): GithubReads`, using the existing `token()` and `gh()`.
- Produces: `Deps.github: GithubReads`, set in `index.ts` with `githubReads(env, store)`.
- Produces in `makeDeps`: a returned `github` handle, `{ envs: Record<string, EnvironmentState>; secrets: Record<string, string>; fail: boolean }`, behind a fake `deps.github`: `environment(n)` gives `envs[n] ?? "missing"`, `secretUpdatedAt(s, e)` gives `secrets[e ? `${e}/${s}` : s] ?? null`, and both throw when `fail` is true.

- [ ] **Step 1: Write the failing tests**

```ts
it("reads whether a plan's environment exists and is limited to main", async () => {
  // fake fetcher: /environments/claude-plan-A -> 404;
  // claude-plan-B -> { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }
  //   and /environments/claude-plan-B/deployment-branch-policies -> { branch_policies: [{ name: "main", type: "branch" }] };
  // claude-plan-C -> { deployment_branch_policy: null }
  expect(await reads.environment("claude-plan-A")).toBe("missing");
  expect(await reads.environment("claude-plan-B")).toBe("main-only");
  expect(await reads.environment("claude-plan-C")).toBe("open");
});

it("reads when a secret last changed, and never asks for more than a GET", async () => {
  expect(await reads.secretUpdatedAt("CLAUDE_CODE_OAUTH_TOKEN", "claude-plan-B")).toBe("2026-12-01T00:00:00Z");
  expect(await reads.secretUpdatedAt("FIGMA_TOKEN")).toBe("2026-11-01T00:00:00Z");
  expect(await reads.secretUpdatedAt("FIGMA_TOKEN", "claude-plan-A")).toBeNull(); // 404
  expect(requests.every((r) => r.method === "GET")).toBe(true);
});
```

Paths: `/repos/{BOT_REPO}/environments/{name}`, `/repos/{BOT_REPO}/environments/{name}/deployment-branch-policies`, `/repos/{BOT_REPO}/environments/{env}/secrets/{secret}`, `/repos/{BOT_REPO}/actions/secrets/{secret}`. Build `reads` with `githubReads({ BOT_REPO: "nwplus/nwPatch", GITHUB_DISPATCH_TOKEN: "t" }, store(), fakeFetch)`.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./worker exec vitest run -t "environment exists and is limited to main|secret last changed"`
Expected: FAIL (`githubReads` isn't defined).

- [ ] **Step 3: Implement `githubReads`**

`main-only` means custom branch policies are on and the list is exactly one `branch` policy named `main`. A 404 is `missing` (or `null` for a secret); any other non-OK answer throws.

- [ ] **Step 4: Wire `Deps.github` and the fake, then run the Worker tests and typecheck**

Run: `pnpm --filter ./worker exec vitest run && pnpm --filter ./worker typecheck`
Expected: PASS

- [ ] **Step 5: Find the fine-grained permission names** the PAT (or App) needs for those four GETs on GitHub's permissions docs, and add one line with them under "Plan and Figma setup" in `planning/NEXT.md`. Read-only names only.

- [ ] **Step 6: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 3: `/hotfix connect`, Check and `/hotfix disconnect`

**Files:**
- Modify: `worker/src/app.ts` (`command`, the `/slack/commands` route, `onButton`, the help line)
- Modify: `slack-manifest.yml` (`usage_hint`)
- Test: `worker/test/worker.test.ts`

**Interfaces:**
- Consumes: `activeLead`, the store's plan owner methods (Task 1); `Deps.github` and the `github` test handle (Task 2).
- Produces: `type Reply = { text: string; blocks?: unknown[] }`; `command()` returns `Promise<string | Reply>`, and the route sends `{ response_type: "ephemeral", ...(typeof r === "string" ? { text: r } : r) }`.
- Produces: button `action_id`s `plan_check` (value: the presser's id) and `plan_disconnect` (value: the owner's id), routed in `onButton` before its `getTicket`, the way the plan buttons go to `onPlanButton`.

The commands use `repo = d.oidc.repo` and `env = claude-plan-<id>`, exactly:

- Step 2, shown only when the environment isn't `main-only`, and marked as an admin's step:
  `gh api -X PUT repos/${repo}/environments/${env} -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"`
  `gh api -X POST repos/${repo}/environments/${env}/deployment-branch-policies -f name=main -f type=branch`
- Step 3: `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env ${env} --repo ${repo}`
- Disconnect: `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env ${env} --repo ${repo}`

- [ ] **Step 1: Write the failing tests**

```ts
it("gives a lead the commands to connect their plan, with the environment step only when it's needed", async () => {
  // /hotfix connect as LEAD in OUTSIDE (any channel works); github.envs is empty
  expect(body.text + JSON.stringify(body.blocks)).toContain("claude setup-token");
  expect(JSON.stringify(body.blocks)).toContain(`gh api -X PUT repos/${OIDC.repo}/environments/claude-plan-${LEAD}`);
  expect(JSON.stringify(body.blocks)).toContain(`gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-${LEAD} --repo ${OIDC.repo}`);
  expect(JSON.stringify(body.blocks)).toContain('"action_id":"plan_check"');
  // with github.envs[`claude-plan-${LEAD}`] = "main-only", no gh api line
});

it("only lets leads connect a plan", async () => {
  // /hotfix connect as MEMBER
  expect(text).toContain("Only leads");
});

it("records a plan on Check once the environment and the token are there, and says so once in the hotfix channel", async () => {
  // envs main-only, secrets[`claude-plan-${LEAD}/CLAUDE_CODE_OAUTH_TOKEN`] = "2026-12-11T00:00:00Z"; press plan_check twice
  expect(await s.planOwnerRows()).toEqual([{ user: LEAD, connected_at: "2026-12-11T00:00:00Z" }]);
  const posts = calls.filter(
    (c) => c.method === "chat.postMessage" && String(c.args.text).includes(`<@${LEAD}> connected their Claude plan`),
  );
  expect(posts.map((c) => c.args.channel)).toEqual([HOTFIX]);
});

it("says which step is missing on Check, and records nothing", async () => {
  // env missing -> mentions step 2; env "open" -> step 2; env main-only but no secret -> step 3
  expect(await s.planOwnerRows()).toEqual([]);
});

it("says to try again when GitHub doesn't answer, and records nothing", async () => {
  // github.fail = true: /hotfix connect and Check both reply with "try again"
  expect(await s.planOwnerRows()).toEqual([]);
});

it("lets a lead disconnect any plan and anyone else only their own, with the gh line to delete the token", async () => {
  // rows for LEAD and MEMBER (a former lead). /hotfix disconnect as LEAD lists both; as MEMBER, only MEMBER.
  // MEMBER presses plan_disconnect for LEAD: refused. For themselves: row gone, reply has
  expect(reply).toContain(`gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-${MEMBER} --repo ${OIDC.repo}`);
});
```

The disconnect list is the command's reply: one section and one Disconnect button per plan the person may disconnect. This stands in for the design's `/hotfix disconnect @someone`, since `/hotfix` is set to `should_escape: false` and gets no user ids.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./worker exec vitest run -t "connect their plan|only lets leads connect|on Check|which step is missing|GitHub doesn't answer|disconnect any plan"`
Expected: FAIL

- [ ] **Step 3: Implement `connect` and `disconnect` in `command()`, `plan_check` and `plan_disconnect` in `onButton`**

On Check, `addPlanOwner(user, updatedAt)` with the secret's date, and post in the hotfix channel (the first of `slack.channels`) of the first target that isn't frozen and lists them as a lead, only when `addPlanOwner` returns true. Wrap the GitHub reads in a try/catch that gives the "try again" reply. Add `connect`, `disconnect` and `figma` to the help line, and the same three to the manifest's `usage_hint`.

- [ ] **Step 4: Run the Worker tests, typecheck and lint**

Run: `pnpm --filter ./worker exec vitest run && pnpm --filter ./worker typecheck && pnpm exec biome check worker slack-manifest.yml`
Expected: PASS

- [ ] **Step 5: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 4: Figma settings from Slack

**Files:**
- Modify: `targets/src/shared.ts` (gets `parseFigmaLink` and `FigmaLink`, moved from `jobs/src/frames.ts:79-96`)
- Modify: `jobs/src/frames.ts` (drop them there), `jobs/test/frames.test.ts` (import from `@nwplus/hotfix-targets/shared`)
- Modify: `worker/src/app.ts` (`SETTINGS`, the frames-thread check around line 396, the `/frames/refresh` route, `command()`)
- Test: `worker/test/worker.test.ts`

**Interfaces:**
- Consumes: `Deps.github.secretUpdatedAt` (Task 2), `Reply` (Task 3).
- Produces: `type Design = { file: string | null; page: string | null; thread: string | null }` and `export async function designOf(d: Deps, t: Target, area: Area): Promise<Design>` in `app.ts`: `design:<t.id>:<area.id>` over the target file (`frame_pack.slack_thread`, `figma.file`, `figma.page`), with `TBD` values as `null`.
- Produces: `async function requestRefresh(d: Deps, t: Target): Promise<boolean>`: the hourly `frames_dispatch:<t.id>` lease plus `dispatch("frames", { target, force: false })`, now used by both `POST /api/frames/refresh` and the Figma command.
- Produces: `SETTINGS` also matches `design:[a-z0-9-]+:[a-z0-9-]+`.

- [ ] **Step 1: Write the failing tests**

Use `target` (area `site`) with `frame_pack.slack_thread: "TBD"` unless a test says otherwise. The link is `https://www.figma.com/design/AbC123/Site?node-id=12-34`.

```ts
it("saves the Figma file and page from a link, keeping the key's case", async () => {
  expect(JSON.parse((await s.getSetting(`design:${target.id}:site`)) ?? "{}")).toMatchObject({ file: "AbC123", page: "12:34" });
});

it("refuses a link that isn't to a Figma page, and saves nothing", async () => {
  // https://www.figma.com/design/AbC123/Site (no node-id), and https://example.com/x
  expect(await s.getSetting(`design:${target.id}:site`)).toBeNull();
});

it("makes the frames thread once, and not at all when the target file has one", async () => {
  // two saves: one "Frame pack" chat.postMessage to HOTFIX, its ts saved as thread
  // with the shipped thread ("1796176525.099519"): no post
});

it("asks for FIGMA_TOKEN when it isn't set, and starts one refresh when it is", async () => {
  expect(text).toContain(`gh secret set FIGMA_TOKEN --repo ${OIDC.repo}`);
  // github.secrets.FIGMA_TOKEN set; two saves in a row:
  expect(dispatched.filter((x) => x.type === "frames")).toEqual([{ type: "frames", payload: { target: target.id, force: false } }]);
});

it("shows what's saved, and when FIGMA_TOKEN last changed, for /hotfix figma with no link", async () => {
  // design:<id>:site = { file: "AbC123", page: "12:34", thread: "111.222" }; github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z"
  for (const part of ["AbC123", "12:34", "2026-11-01"]) expect(text).toContain(part);
});

it("needs the area when a target has more than one design area", async () => {
  // a target with areas site and app, both with design: the reply lists "site" and "app";
  // /hotfix figma app <link> saves under design:<id>:app
});

it("only lets leads set up Figma, in a target's channel", async () => {
  // as MEMBER in HOTFIX -> "Only leads"; as LEAD in OUTSIDE -> "Run this in a target's hotfix channel."
  expect(await s.getSetting(`design:${target.id}:site`)).toBeNull();
});

it("doesn't take a reply in the saved frames thread in as a report", async () => {
  // design:<id>:site has thread "111.222"; a reply in HOTFIX with thread_ts "111.222" stores no message
});

it("lets the jobs read and write design keys, and nothing else new", async () => {
  // extend "only reads and writes the settings jobs need"
  expect((await app.fetch(api(`/settings/design:${target.id}:site`, { method: "PUT", body: "{}" }))).status).toBe(204);
  expect((await app.fetch(api("/settings/designer:x", { method: "PUT", body: "{}" }))).status).toBe(403);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./worker exec vitest run -t "Figma|frames thread|FIGMA_TOKEN|design area|design keys"`
Expected: FAIL

- [ ] **Step 3: Move `parseFigmaLink`, then add `designOf`, `requestRefresh`, the `design:` key and the `figma` subcommand**

`command()` lowercases `words` for matching, so the `figma` branch takes its area and link from the original text's words. A link only counts when `parseFigmaLink` gives a `node`. The "Frame pack" post asks the lead to pin it (the app has no `pins:write`). The frames-thread check at line 396 compares against `designOf(...).thread` for each area.

- [ ] **Step 4: Run the Worker and jobs tests, both typechecks**

Run: `pnpm --filter ./worker exec vitest run && pnpm --filter ./jobs exec vitest run test/frames.test.ts && pnpm --filter ./worker typecheck && pnpm --filter ./jobs typecheck && pnpm --filter ./targets typecheck`
Expected: PASS

- [ ] **Step 5: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 5: The jobs read the Figma settings

**Files:**
- Modify: `jobs/src/frames.ts` (`packConfig` and its four callers: `loadPack`, `refreshPack`, `ensureFrames`, the `refresh` CLI branch)
- Test: `jobs/test/frames.test.ts`

**Interfaces:**
- Consumes: the `design:<target>:<area>` key through `api()` (Task 4).
- Produces: `export async function packConfig(target: Target, area: Area): Promise<PackConfig>`, with `type PackConfig = { ready: boolean; channel: string; thread: string; labels: Record<string, string>; uploaders: string[]; figma: { file: string; page: string } | null }`.
- Produces: `export function staleNote(stale: string, repo: string): string`, the frames thread's message when a refresh comes back stale.

- [ ] **Step 1: Write the failing tests**

```ts
it("takes the Figma file, page and thread saved in the Worker over the target file", async () => {
  // GET /api/settings/design:<id>:<area> -> { file: "F1", page: "1:2", thread: "111.222" }
  expect(await packConfig(t, area)).toMatchObject({ ready: true, thread: "111.222", figma: { file: "F1", page: "1:2" } });
});

it("falls back to the target file when nothing's saved, with TBD as unset", async () => {
  // 404 from the Worker; target file thread "TBD" and figma file "FIGMA_FILE_KEY_TBD"
  expect(await packConfig(t, area)).toMatchObject({ ready: false, figma: null });
});

it("says the Figma token stopped working on a 401 or 403, with the gh line", () => {
  expect(staleNote("figma 403", "nwplus/nwPatch")).toContain("gh secret set FIGMA_TOKEN --repo nwplus/nwPatch");
  expect(staleNote("figma 401", "nwplus/nwPatch")).toContain("stopped working");
  expect(staleNote("figma rate limit", "nwplus/nwPatch")).toContain("may be stale");
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./jobs exec vitest run test/frames.test.ts`
Expected: FAIL (`packConfig` isn't async yet; `staleNote` doesn't exist)

- [ ] **Step 3: Make `packConfig` async, update its callers, add `staleNote`**

The CLI's stale post uses `staleNote(stale, process.env.GITHUB_REPOSITORY ?? "")`. The rate-limit text stays as it is today: "Couldn't refresh from Figma (…), so the pack may be stale. A designer can paste the frames here as 1x PNGs."

- [ ] **Step 4: Run the jobs tests and typecheck**

Run: `pnpm --filter ./jobs exec vitest run && pnpm --filter ./jobs typecheck`
Expected: PASS

- [ ] **Step 5: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 6: Reminders from GitHub's dates

**Files:**
- Modify: `worker/src/digest.ts` (the `token_expires` block at lines 52-65)
- Modify: `targets/src/schema.ts` (drop `token_expires` from `figma`), `targets/nwhacks-2027.yaml` (drop `token_expires: TBD`)
- Test: `worker/test/worker.test.ts`

**Interfaces:**
- Consumes: `Deps.github.secretUpdatedAt` (Task 2), `designOf` (Task 4), `activeLead` and `Deps.planOwners` (Task 1).

Days since the secret last changed, by `Math.floor((now - updated) / DAY)`: a plan token at 351, 358 and 364 (a year is 365); `FIGMA_TOKEN` at 76, 83 and 89 (90 at most).

- [ ] **Step 1: Write the failing tests**

```ts
it("reminds a plan owner 14, 7 and 1 days before their token is a year old, in one hotfix channel", async () => {
  // deps.planOwners = [LEAD]; secrets[`claude-plan-${LEAD}/CLAUDE_CODE_OAUTH_TOKEN`] = now - 351 days
  expect(posts).toEqual([{ channel: HOTFIX, text: expect.stringContaining(`<@${LEAD}>`) }]);
  // 350 days: no post; 358 and 364: one each
});

it("reminds the leads before FIGMA_TOKEN is 90 days old, for targets with Figma set", async () => {
  // secrets.FIGMA_TOKEN = now - 76 days; design:<id>:site has a file -> one post mentioning the leads
  // no file saved and none in the target file -> no post; 75 days -> no post
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm --filter ./worker exec vitest run -t "a year old|90 days old"`
Expected: FAIL

- [ ] **Step 3: Replace the `token_expires` reminder with both date-based ones, and drop `token_expires` from the schema and the target file**

Both reminders say what to run (`/hotfix connect` again, or the `gh secret set FIGMA_TOKEN` line). The plan reminder posts once, in the hotfix channel of the first target that isn't frozen and lists them as a lead.

- [ ] **Step 4: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS

- [ ] **Step 5: Leave it uncommitted for the controller's tree snapshot.**

---

### Task 7: Doc suggestions

**Files:**
- Create: `planning/2026-12-11-plan-and-figma-setup-doc-suggestions.md`

Nothing in `docs/` changes: Mackenzie rewords these and edits the docs.

- [ ] **Step 1: Read `~/Hermes/corpus/voice/voice-profile.md`.**
- [ ] **Step 2: Draft replacements, each as "replace X with Y"**, for: setup.md step 3 (Figma token: make it, then `/hotfix figma <link>` and the `gh secret set` line), step 7's `figma` and `frame_pack.slack_thread` lines, step 9 (the bot makes the frames thread), step 12's "Connect a lead's plan" and "Disconnect a plan" (`/hotfix connect` and its reply; `/hotfix disconnect`; offboarding by taking someone off `leads`), the runbook's Figma and plan-token rotation lines, and add-a-target.md's `design` bullet (no `token_expires`; Figma is set from Slack).
- [ ] **Step 3: Score every piece of 60 words or more once** with `python3 ~/Hermes/scripts/detector_check.py <file>` and put the scores at the top of the file. One pass, no rewrite loop (the voice profile's 2026-11-27 note).

---

## Hand-off (controller)

- Run `pnpm lint && pnpm typecheck && pnpm test` on the final tree and report the counts.
- Deploy waits for Mackenzie's go. At the switch: `pnpm --filter @nwplus/hotfix-worker run db:migrate`, the deploy, and the read-only permissions from Task 2 Step 5 on the Worker's GitHub token.
- First real check, after the deploy: Mackenzie runs `/hotfix connect`, sets the token with the `gh` line, presses Check, and their next plan press runs. Then `/hotfix figma <link>` and `gh secret set FIGMA_TOKEN` give a frame pack rendered from Figma.
