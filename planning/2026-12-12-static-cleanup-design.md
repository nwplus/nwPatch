# Clearing out nwHacks, static sites and Figma

2026-12-12. Scope decided by Mackenzie on 2026-12-12: "All of it" and "Remove them too". The build steps are in `planning/2026-12-12-static-cleanup-plan.md`.

## Why

The platform is the only target now, and nothing uses the nwHacks website setup anymore. The nwHacks target is frozen, and the code only static sites and the Figma frame pack used just sits there. Mackenzie chose to remove all of it, not keep it dormant.

## What goes

1. **The nwHacks target**
   - `targets/nwhacks-2027.yaml` (repo `nwplus/external-templates`).
   - Anything only it used: `jobs/src/triage-fixture.ts`, the FAQ fixtures for `pnpm local`, and `docs/target-repo-changes.md`.
2. **Everything only static-site targets used**
   - Building and serving an `out` folder.
   - Firebase preview links and preview warnings.
   - Deployed screenshots.
   - `pr_gate` `none` and `environment`: side branches, Open the PR, Push to the PR, the open-pr and push-followup jobs, and the PR form link.
   - Phases `prelaunch` and `live`, with the sync PR.
   - `local.ts`, the static prompt vars and `site-bug.md`.
3. **The Figma frame pack and the design check**
   - `frames.ts`, `frame.ts`, `design-check.ts` and `frames.yml`.
   - `/hotfix figma` and `/hotfix frames`.
   - Saved Figma settings, FIGMA_TOKEN reminders and the designer-PNG recheck.
   - The area `design` section and the vision model.

## What stays

- **The platform path, unchanged.**
  - `stack`, `private`, phase `promote` and its watcher.
  - The private clone, the e2e baselines, publish with the template and `previewOff`.
- **The dormant API-key path.** Prepare refuses it for private targets.
- **Tracked QA threads**, and the `frozen` phase with its filters.
- **Triage**, with all its kinds (`site-bug`, `design`, `content`, `opinion`, `duplicate`, `needs_info`, `not_site`). Its item `state` field stays as harmless metadata.
- **The `content` area section** and `content.md`.
- **Ticket sections**: the `section` column, `Item.sections` and `shot.ts --section`. Only the area config list goes.
- **`shot.ts`'s `--url`, `--section`, `--measure`, `measure()`, `shot()` and `browserEnv`.** The agent runs them.
- **`viewport.ts`, `ticketBlocks`, `assertRunner`** and every D1 migration.

## Behaviour that changes

- **Design tickets go to the leads as `design`.**
  - Before, the check rewrote them to `opinion`.
  - Without the check, report.ts would mark each one "Design check unavailable" and turn it into an opinion. That rewrite goes.
  - The daily digest lists routed `design` tickets next to opinions.
- **Thread PNGs.**
  - On a fix run, a lead's PNG in the ticket thread used to be treated as a design frame. Now it's ignored.
  - On a follow-up it still reaches the agent as an image, as it did before.
- **The prompt loses** the frame tool, the frame note and the frame's extra viewport. Nothing static is left in it.
- **The watcher** just returns for an open PR after its conflict check. It never looks for previews.
- **Fixed in passing:** the Worker's settings allowlist had no `staged:` entry, so the watcher's "On staging" read and write answered 403. Added.

## Calls made, not decided by Mackenzie

- **`pr_gate` comes out of the schema.** Only the template behaviour is left.
- **Phases:** `PHASES` is `promote` and `frozen`, and `stack` becomes required.
- **Binaries:** `binary_paths` and `binary_max_kb` go, and the gate refuses every binary file. Committed bot baselines stay excluded, as before.
- **Sections:** the area `sections` list goes; ticket sections stay.
- **Docs:** `docs/target-repo-changes.md` is deleted.
  - Every other doc and README gets a suggestions file in Mackenzie's style rather than direct edits.
  - The suggestions file also lists the code strings that cite setup step numbers, so they change together if the steps are renumbered.
- **Unused D1 schema is left in place:** columns `needs_art`, `preview_url` and `preview_warned`, and the `tickets_branch` index.
- **Untouched files:** `planning/` history and `fixtures/local/` (git-ignored, on disk only).
- **Tests stop reading the shipped YAML** for generic behaviour. They use hand-written fixtures, and the Worker's API-path tests use an explicit non-private fixture.
- **Dependencies:** `pngjs` and `@types/pngjs` are removed from the jobs package.

## Inventory (read on 2026-12-12; line numbers drift as tasks land)

**Delete**

| Area | Files |
|---|---|
| Targets, fixtures, docs | `targets/nwhacks-2027.yaml`, `jobs/src/triage-fixture.ts`, `fixtures/planted-faq.json`, `fixtures/planted-faq-design.json`, `fixtures/opinion-faq.json`, `fixtures/injection-faq.json`, `fixtures/README.md`, `docs/target-repo-changes.md` |
| Static-site jobs | `jobs/src/local.ts`, `jobs/src/open.ts`, `jobs/src/push.ts`, `playbooks/site-bug.md` |
| Figma | `jobs/src/frames.ts`, `jobs/src/frame.ts`, `jobs/src/design-check.ts`, `.github/workflows/frames.yml`, `worker/src/design.ts`, `jobs/test/frames.test.ts` |

**Edit, by subsystem**

- **Schema and targets**
  - `targets/src/schema.ts`: remove `PHASES` prelaunch/live; `preview`, `deployed_screenshots`, `verify`; `build.build`/`out`/`env`; `binary_paths`/`binary_max_kb`; area `sections` and `design`; `pr_gate`. `stack` becomes required, and the build check goes.
  - `targets/src/helpers.ts`: `baseBranch` and `siteUrl` lose their `live` ternaries.
  - `targets/src/shared.ts`: remove `FigmaLink`, `parseFigmaLink` and `firstSet`, and remove `needs_art`, `preview_url` and `preview_warned` from `Ticket`.
  - `targets/platform.yaml`: remove the `deployed_screenshots` and `verify` lines and `pr_gate`.
- **Watcher, shot, adapters**
  - `jobs/src/watch.ts`: remove `PREVIEW_GRACE`, `DEPLOY_FAILED`, `ensureBrowsers`, `screenshot`, `syncPr`, `linkPr`, the preview block, the non-promote tail, and `due()`'s `pr_open && branch` clause.
  - `jobs/src/shot.ts`: remove `serve`, `TYPES`, `--serve` and `--path`.
  - `jobs/src/adapters.ts`: remove `previews`.
- **Prompt and fix job**
  - `jobs/src/prompt.ts`: remove `LOCAL_URL`, `INSTALL`, `BUILD`, `OUT`, `BROWSER_NOTE`, `localUrl`, `FRAME` and `FRAME_NOTE`, the frame viewport, the non-stack branches, and the `site-bug` choice.
  - `jobs/src/fix.ts`: remove `serve`, `site_url`, `buildEnv`/`build_env`, the frame blocks in prepare, fetch and send, and the `readPng`/`frames` imports.
  - `jobs/src/agent.ts`: remove the `buildEnv` plumbing.
- **Publish and cleanup**
  - `jobs/src/publish.ts`: remove `prBody`, the side branches, the Push to the PR and Open the PR posts, the `pr_gate` conditionals and `gateNote`. Keep `button`, `previewOff` and `templateBody`.
  - `jobs/src/cleanup.ts`: remove the `push:`/`pr:` handling.
- **Gate, triage, report, model**
  - `jobs/src/gate.ts`: the binary refusal becomes unconditional.
  - `jobs/src/report.ts`: remove `needs_art`, `design_reason`, `unchecked` and the design extra lines.
  - `jobs/src/triage.ts`: change the SYSTEM line about the design check, and remove the area `sections` line.
  - `jobs/src/model.ts`: remove the `vision` model, `HOTFIX_VISION_MODEL` and its price row.
- **Worker**
  - `worker/src/app.ts`:
    - remove `FIGMA_LINK`, the designer recheck, the frames-thread skip, `frames()`, `requestRefresh`, `figma()`, the frames/figma subcommands and help, the LEASES routes and `/frames/refresh`;
    - remove the `push_followup`/`open_pr` handlers, `COMMIT`/`OLDER_POST`, the `issue_comment` webhook branch and the `ticketByBranch` fallback;
    - `SETTINGS` gains `staged` and loses `push`, `pr`, `frames`, `design` and `figma`.
  - `worker/src/digest.ts`: remove `needs_art`, `figmaDue` and the Figma reminder; include `design`.
  - `worker/src/github.ts`: remove the `push_followup`, `open_pr`, `frames` and `recheck` dispatch types.
  - `worker/src/store.ts`: remove `ticketByBranch`, `preview_url`/`preview_warned` from the field list, and `needs_art`.
- **Workflows, packages, playbooks, manifest**
  - `.github/workflows/ticket.yml`: remove the dispatch types `push_followup`, `open_pr` and `recheck`; the `recheck`, `push-followup` and `open-pr` jobs; triage's frames and design-check steps; and `build_env`/`HOTFIX_BUILD_ENV`.
  - `.github/workflows/watch.yml`: remove the browser install.
  - `jobs/package.json`: remove `pngjs` and `@types/pngjs`, then refresh the lockfile.
  - Root `package.json`: remove the `local` and `triage:fixture` scripts.
  - `playbooks/global.md`: change line 3 ("a club website"), line 12 ("PR previews") and the line 27 `Frames:` bullet.
  - `playbooks/design.md` and `playbooks/opinion.md`: rewrite and fix the references.
  - `slack-manifest.yml`: change the command description and `usage_hint`.
  - `scripts/agent-sandbox.sh`: remove the Firebase comment.
- **Tests:** rebase or trim across `jobs/test` and `worker/test`, per task.

**Code strings that cite setup step numbers** (for the docs suggestions): `jobs/src/publish.ts` ("setup step 12"), `jobs/src/model.ts` ("step 8", "step 13"), `.github/workflows/ticket.yml` (around line 34), `docs/runbook.md:15`, and two `jobs/test/jobs.test.ts` expectations.
