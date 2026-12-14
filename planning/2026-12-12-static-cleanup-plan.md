# Static-site and Figma Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the nwHacks target, everything only static-site targets used, and the Figma frame pack with its design check, so the platform-style target is the only kind nwPatch supports. Fix the watcher's blocked `staged:` setting on the way.

**Architecture:** This is deletion in dependency order:
1. Fix the one live bug.
2. Move the tests off the shipped nwHacks YAML.
3. Take out each subsystem with its tests: Figma, then the old PR gates, then the static-site path.
4. Finish with doc suggestions.

Every task leaves `pnpm lint && pnpm typecheck && pnpm test` green. Nothing on the platform path changes behaviour.

**Tech Stack:** TypeScript on Node 24.22.2, zod, Hono on Cloudflare Workers (D1, KV), vitest, GitHub Actions.

**Spec:** `planning/2026-12-12-static-cleanup-design.md`. Its "What stays" list is binding, and its inventory gives file:line pointers that drift as tasks land.

## Global Constraints

**Process**
- Mackenzie commits. Never commit, stage, stash or rewrite history. Leave the work uncommitted.
- Never run `biome check --write` or `pnpm lint:fix`, not even on one file. Fix lines you wrote by hand.
- Every task is done when `pnpm lint && pnpm typecheck && pnpm test` pass with clean output.
- Never run Docker or anything from the platform repo.

**What must not change**
- **The platform path behaves exactly as before:** stack targets, private clone, e2e baselines, the gate (including R20's baseline handling), publish with the template and `previewOff`, the promote watcher, and plan runs.
- **Kept but dormant:** the dormant API-key path, tracked QA threads, the `frozen` phase, and triage with all its kinds.
- **Never delete or edit D1 migrations.** Unused columns stay.
- **`planning/` history files stay as they are.** Only NEXT.md changes, in Task 6.

**Style and copy**
- Comments are rare, short and casual, and say why. Match the file. No em dashes anywhere.
- New or changed Slack and playbook copy is a draft: list every changed string in your report.

**Public repo**
- Nothing from the platform repo goes into this public one.

## Review Focus

1. **Design tickets with no design check.** A triaged `design` item stays `design`, not "Design check unavailable" turned into `opinion`. It routes to the leads with the usual buttons and shows in the daily digest (Task 3).
2. **The platform path is untouched.** The plan-run tests for prepare, fix, gate, e2e, publish and the promote watcher keep passing, with only fixture renames (every task).
3. **Binaries are refused.** With `binary_paths` gone, the gate still refuses every binary file. Committed bot baselines are still left out, and an agent's own baseline edit is still refused (Task 5).
4. **The settings allowlist.**
   - `staged:<id>` works end to end.
   - The removed keys (`push`, `pr`, `frames`, `design`, `figma`) answer 403.
   - Every kept key still works: `pr_closed`, `conflict`, `followup_*`, `paused`, the plan and pick keys, `read_token` and the baselines counter (Tasks 1, 3, 4).
5. **Follow-up thread images.** A member's PNG reply on a follow-up still reaches the agent as an image after frames are gone. A PNG in the thread on a fix run is ignored without error (Task 3).

---

### Task 1: The watcher's `staged:` setting

**Files:** Modify `worker/src/app.ts` (the `SETTINGS` regex, near the settings routes). Test `worker/test/worker.test.ts`.

- [ ] **Step 1: Write the failing test.** Using the API secret:
  - PUT `/api/settings/staged:<ticket id>` with a body, then GET returns it, then DELETE answers 204 (or whatever the other allowed keys answer), then GET returns null.
  - A key outside the allowlist still answers 403.
- [ ] **Step 2: Run it** with `pnpm --filter @nwplus/hotfix-worker test`. It fails with 403.
- [ ] **Step 3: Add `staged`** to the allowlist the way `conflict` is listed.
- [ ] **Step 4: Run the full suite.** It's green.

### Task 2: Tests off the shipped nwHacks target, then delete it

**Files:**
- Delete:
  - `targets/nwhacks-2027.yaml`, `jobs/src/triage-fixture.ts`;
  - the root `package.json` `triage:fixture` script.
- Modify:
  - every test that reads the nwHacks target through `getTarget("nwhacks-2027")`, `loadTargets()` or `shipped[0]`: `jobs/test/*.test.ts`, `worker/test/helpers.ts`, `worker/test/worker.test.ts`, `worker/test/cpu.node.test.ts`;
  - `targets/src/schema.test.ts`;
  - `jobs/test/workflows.test.ts`, the repo-list test.

**Interfaces:**
- Produces: hand-written `Target` fixtures that later tasks keep using and trimming. Name and place them where the suites already build fixtures, for example `worker/test/helpers.ts` and a small `jobs/test/fixtures.ts`:
  - `staticTarget`: today's nwHacks shape (public, phase `prelaunch`, `pr_gate: none`, preview, build `out`, design section). It exists only so the static-path and Figma tests keep running until Tasks 3 to 5 delete those paths and trim it.
  - `apiTarget`: public, with a stack. For the Worker's API-path tests (Retry, Fix it anyway), which need `private: false`.
  - The real `platform` target stays loaded from YAML wherever a test is about the platform.

- [ ] **Step 1: Point every generic test at a hand-written fixture.** Keep each test's assertions as they are. Platform-specific tests keep using `getTarget("platform")`. Run the suites: still green, still reading the YAML for nothing generic.
- [ ] **Step 2: Fix the repo-list test.** `workflows.test.ts`'s check that the repo list leaves out frozen targets can't use the shipped targets once only the platform is left. Make it build its own target list, one frozen and one not, against the same filter expression.
- [ ] **Step 3: Delete the YAML and the fixture script.** Delete `targets/nwhacks-2027.yaml`, `jobs/src/triage-fixture.ts` and the `triage:fixture` script. If a test or the Worker build reads the generated JSON, regenerate it with `pnpm --filter @nwplus/hotfix-targets json` (it's git-ignored).
- [ ] **Step 4: Run the full suite.** It's green. `grep -rn "nwhacks-2027" jobs worker targets --include=*.ts` finds only the platform's `sites` URL and fixture data, not a lookup of the target.

### Task 3: Remove the Figma frame pack and the design check

**Files:**
- Delete: `jobs/src/frames.ts`, `jobs/src/frame.ts`, `jobs/src/design-check.ts`, `.github/workflows/frames.yml`, `worker/src/design.ts` and `jobs/test/frames.test.ts`.
- Modify (spec inventory, "Figma" items):
  - `worker/src/app.ts`, `worker/src/digest.ts`, `worker/src/github.ts`, `worker/src/store.ts`;
  - `targets/src/schema.ts` (area `design`) and `targets/src/shared.ts` (`FigmaLink`, `parseFigmaLink`, `firstSet`, `needs_art`);
  - `jobs/src/fix.ts`, `jobs/src/prompt.ts`, `jobs/src/report.ts`, `jobs/src/triage.ts`, `jobs/src/model.ts`, `jobs/src/lib.ts`, if it holds Figma helpers;
  - `.github/workflows/ticket.yml` (the `recheck` job and dispatch type; triage's "Browsers for the frame crop", "Frames" and "Design check" steps);
  - `jobs/package.json` and `pnpm-lock.yaml` (`pngjs`, `@types/pngjs`), `slack-manifest.yml` (the description and `usage_hint`);
  - `playbooks/global.md` (the `Frames:` bullet), `playbooks/design.md` (rewrite), `playbooks/opinion.md` (the site-bug reference);
  - the tests that cover these;
  - `staticTarget` loses its `design` section.

**Behaviour to pin:**
- **Triage and report.**
  - A triaged `design` item is stored and posted as `design` (label "Design") and routes to the leads like an opinion.
  - No "Design check unavailable" line, and no `needs_art` line.
  - The daily digest lists routed `design` tickets alongside opinions.
- **Prepare.**
  - On a fix run, thread files are ignored. On a follow-up, every member's PNG in the thread becomes an image for the agent (non-bot, `image/png`), as before minus the frame branch.
  - `Inputs.frame` and `Job.frame` are gone, and nothing uploads a "Design" shot.
- **Prompt.** No `{{FRAME}}` or `{{FRAME_NOTE}}`, and `viewports()` takes no frame width. `assemblePrompt` leaves no `{{` unfilled.
- **Worker.**
  - `/hotfix figma` and `/hotfix frames` fall through to the help text.
  - The designer-PNG recheck dispatch and the frames-thread skip in `onMessage` are gone.
  - The settings allowlist drops `frames`, `design` and `figma`. The `/leases/:key` and `/frames/refresh` routes are gone.
  - The daily cron has no Figma reminder. Plan-token reminders keep working (`secretAge`, `planReminders`).
- **`playbooks/design.md` stays as a file**, because `prompt.ts` loads `playbook(kind)` for any kind a lead forces. Rewrite it as a short draft: how to handle a design ticket with no frame (fix what the report shows, matching the existing components and scale, and say in the summary that no design frame was used). Keep its frontmatter keys apart from `gate`, which can't name the removed check.

- [ ] **Step 1: Write failing tests for the behaviour above.**
  - The design item kept as `design` with no rewrite.
  - The digest including `design`.
  - Prepare ignoring thread PNGs on a fix and using them as images on a follow-up.
  - `/hotfix figma` getting help.
  - `figma:` settings answering 403.
  - The prompt having no frame vars.

  Run them and keep the RED output.
- [ ] **Step 2: Delete the files and edit the rest per the spec inventory.** Delete the tests of the removed features: frames, the recheck, Figma settings, leases, the frame pack thread and FIGMA_TOKEN reminders.
- [ ] **Step 3: Remove the jobs package's `pngjs` deps** with `pnpm --filter @nwplus/hotfix-jobs remove pngjs @types/pngjs`. Confirm nothing else imports `pngjs`.
- [ ] **Step 4: Run the full suite.** It's green. `grep -rni "figma\|frame_pack\|design-check\|recheck" jobs/src worker/src targets/src .github` finds nothing but deliberate leftovers, which you list in your report.

### Task 4: Remove `pr_gate` none and environment

**Files:**
- Delete: `jobs/src/open.ts` and `jobs/src/push.ts`.
- Modify:
  - `jobs/src/publish.ts`: remove `prBody`, the side branches, the Push to the PR and Open the PR posts, the `pr_gate` conditionals and `gateNote`. Keep `button`, `planLimit`, `previewOff`, `templateBody` and `PREVIEW_OFF`.
  - `jobs/src/cleanup.ts` (the `push:` and `pr:` handling), `jobs/src/watch.ts` (`linkPr` and `due()`'s `pr_open && branch && !pr_number` clause).
  - `.github/workflows/ticket.yml`: remove the `push-followup` and `open-pr` jobs and the `push_followup` and `open_pr` dispatch types.
  - `worker/src/app.ts`: remove the `push_followup` and `open_pr` handlers, `COMMIT` and `OLDER_POST`, the `issue_comment` webhook branch and the `ticketByBranch` fallback. Drop `push` and `pr` from the settings allowlist.
  - `worker/src/github.ts` (dispatch types), `worker/src/store.ts` (`ticketByBranch`).
  - `targets/src/schema.ts`: the `pr_gate` field goes, and `targets/platform.yaml` drops its `pr_gate` line.
  - The tests; `staticTarget` loses `pr_gate`.

**Behaviour to pin:**
- **Every publish takes the template path:**
  - a fix opens the draft PR with `templateBody`;
  - a follow-up pushes straight to the PR branch;
  - a redo force-pushes with a lease on `inputs.head`.
- **A follow-up or redo whose PR isn't open anymore** still fails with "the PR isn't open anymore". A follow-up with no PR number and no open PR fails the same way, instead of posting nothing.
- **The removed buttons and keys:**
  - `push_followup` and `open_pr` presses, from an old post, reply that the button is no longer used, or nothing at all. They never dispatch.
  - The `push:` and `pr:` settings answer 403.
- **PR numbers** come only from publish and the `pull_request` webhook. An `issue_comment` webhook is acknowledged and ignored.

- [ ] **Step 1: Write failing tests for the behaviour above.** Run them and keep the RED output.
- [ ] **Step 2: Delete and edit as listed.** Delete the tests of the removed flows: side branches, Open the PR, Push to the PR, the lead-opened PR via `ticketByBranch` and `linkPr`, and the issue-comment previews.
- [ ] **Step 3: Run the full suite.** It's green. `grep -rn "pr_gate\|push_followup\|open_pr\|side branch" jobs/src worker/src targets .github` finds nothing but deliberate leftovers, which you list.

### Task 5: Remove the static-site path

**Files:**
- Delete: `jobs/src/local.ts`, `playbooks/site-bug.md`, `fixtures/planted-faq.json`, `fixtures/planted-faq-design.json`, `fixtures/opinion-faq.json`, `fixtures/injection-faq.json`, `fixtures/README.md`, and the root `package.json` `local` script.
- Modify:
  - `targets/src/schema.ts`:
    - `PHASES` becomes `["promote", "frozen"]`;
    - remove area `preview`, `deployed_screenshots`, `verify`, `build.build`/`out`/`env`, `binary_paths`/`binary_max_kb` and `sections`;
    - `stack` becomes required, and the build check goes.
  - `targets/src/helpers.ts`: `baseBranch` returns `branches.staging`, and `siteUrl` returns `urls.staging`.
  - `targets/platform.yaml`: remove the `deployed_screenshots` and `verify` lines.
  - `jobs/src/watch.ts`:
    - remove `PREVIEW_GRACE`, `DEPLOY_FAILED`, `ensureBrowsers`, `screenshot` and `syncPr`;
    - remove the preview block and the non-promote tail;
    - an open PR returns right after its conflict check.
  - `jobs/src/adapters.ts`: remove `previews`, keeping `RUNNERS` and `assertRunner`.
  - `jobs/src/shot.ts`: remove `serve`, `TYPES`, `--serve` and `--path`. Keep `--url`, `--section`, `--measure`, `--full`, `measure`, `shot` and `browserEnv`.
  - `jobs/src/prompt.ts`:
    - remove the static vars, `localUrl`, the non-stack branches of `SHOT_USAGE`/`LOCAL_NOTE`, and `BROWSER_NOTE`;
    - the playbook is always `platform`.
  - `jobs/src/fix.ts`: remove `serve`, `site_url` and `buildEnv`/`build_env`.
  - `jobs/src/agent.ts`: remove the `buildEnv` plumbing.
  - `jobs/src/gate.ts`: every binary file is refused, with no `binary_*` fields.
  - `playbooks/global.md`: line 3 "a club website" and line 12 "PR previews" become accurate drafts.
  - `.github/workflows/ticket.yml` (`build_env`, `HOTFIX_BUILD_ENV`), `.github/workflows/watch.yml` (the browser install for deployed screenshots).
  - `scripts/agent-sandbox.sh` (the Firebase comment).
  - The tests; `staticTarget` is deleted.

**Behaviour to pin:**
- **Schema.**
  - A target with `preview`, `deployed_screenshots`, `verify`, `build.out`, `binary_paths`, `sections`, phase `live` or no `stack` is refused, because the schema is strict.
  - `platform.yaml` still parses.
- **Gate.**
  - A binary file in a run's own change is refused as "is a binary file".
  - Committed bot baselines are still left out of the whole-branch check (R20).
- **Watcher.**
  - An open PR does the conflict check, then nothing.
  - A merged promote ticket says "On staging" and "Live" as before.
  - There's no browser and no screenshot.
- **Prompt.**
  - Only the platform playbook loads, and no `{{` is left.
  - The kind playbooks (`design`, `content`, `opinion`, `small-change`) still load for a forced kind.

- [ ] **Step 1: Write failing tests for the behaviour above.** Run them and keep the RED output.
- [ ] **Step 2: Delete and edit as listed.** Delete the tests of the removed paths: the build server, deployed screenshots, previews, the sync PR, `binary_paths` and the static prompt.
- [ ] **Step 3: Run the full suite.** It's green. `grep -rn "build\.out\|firebase\|preview_url\|syncPr\|prelaunch\|binary_paths" jobs/src worker/src targets .github` finds nothing but deliberate leftovers (for example the unused D1 columns in migrations), which you list.

### Task 6: Docs, the copy list and the hand-off

**Files:**
- Delete: `docs/target-repo-changes.md`.
- Create: `planning/2026-12-12-static-cleanup-doc-suggestions.md`.
- Modify: `planning/NEXT.md`.

- [ ] **Step 1: Read `~/Hermes/corpus/voice/voice-profile.md`.** Then write the suggestions file in the format of `planning/2026-12-11-platform-doc-suggestions.md`: each suggestion quotes the line it replaces or deletes. It covers:
  - every README and doc line that still describes nwHacks, external-templates, static sites, previews, the old PR gates, Figma or the design check: `README.md`, `docs/setup.md`, `docs/runbook.md`, `docs/add-a-target.md`, `targets/README.md`, `jobs/README.md`, `worker/README.md`;
  - the setup steps that go;
  - the code strings that cite setup step numbers, listed so they change with any renumbering;
  - the `FIGMA_TOKEN` secret, which Mackenzie can delete.
- [ ] **Step 2: Score the file** with `python3 ~/Hermes/scripts/detector_check.py <file>`. Make at most three honest passes, and report the scores.
- [ ] **Step 3: Update `planning/NEXT.md`.**
  - Add a "Static-site and Figma cleanup (Dec 12)" note: what went, what stays, the fixed `staged:` bug, and the proposed commit message.
  - Remove the hand-off items that no longer apply, for example the "Figma" or preview checks, and say so in your report.
  - Leave the rest as it is.
- [ ] **Step 4: Run `pnpm lint`.** It passes, and `grep -c "—"` on each file you touched is 0.
