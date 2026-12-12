# Doc suggestions: the static-site and Figma cleanup

I deleted `docs/target-repo-changes.md`, like you said. The only other edits are direct ones under R5, to the lines about `pnpm local` in README.md, jobs/README.md (about 10 lines) and worker/README.md (1 line). Nothing else in docs/ or the READMEs is changed. Each item is "replace X with Y", with X quoted from the current file. Reword as you like.

Yesterday's file is `planning/2026-12-11-platform-doc-suggestions.md`. Where both touch the same line, this one wins, since these lines describe things that are gone. Four places:
- `pr_gate` in add-a-target.md: the field is gone, so yesterday's `template` wording has nowhere to go. Delete the bullet.
- `phase` in add-a-target.md: only `promote` and `frozen` are left, so yesterday's line loses `prelaunch` and `live`.
- Setup step 5: yesterday's replacement drops external-templates and the PAT fallback already, so none of the old lines 44 and 56 to 59 need their own item. I only trim it, see below.
- Setup step 8 (the secrets and variables): yesterday's version still lists `FIGMA_TOKEN` and `FIREBASE_DEV_WEB_CONFIG`. Both go.

Step numbers below are today's, same as yesterday's. If you renumber, the map is at the end.

## README.md

### Line 3, the Figma frame
Replace `splits each reply into tickets, finds the matching frame in the Figma handoff itself, and for anything that's actually broken it writes the fix on a branch and posts` with `splits each reply into tickets, and for anything that's actually broken it writes the fix and opens it as a draft PR, and posts`.

### Line 5, the PR gate
Replace:
```
A lead reads the diff and opens the PR (or, once external-templates gates its preview workflow, the bot opens it as a draft), a person still reviews and merges every one, and design calls (a sticky navbar, more animation, a hover hint) go to the leads in a daily digest instead of becoming code.
```
with:
```
The bot opens the PR as a draft from the repo's own template, with the Preview box unticked. A person still reviews and merges every one, and design calls (a sticky navbar, more animation, a hover hint) go to the leads in a daily digest instead of becoming code.
```

### Line 15, costs
Replace `Triage is a few cents for a whole thread, and a fix job was about 30 cents in local runs.` with `Triage is a few cents for a whole thread. Platform fixes run on a lead's own Claude plan, so they cost the club no API money. On the API path a fix job was about 30 cents in the old local runs.`

### Line 19, the doc links
Replace `adding a site or a new season is in `docs/add-a-target.md`, and pausing, key rotation and launch day are in `docs/runbook.md`` with `adding a repo is in `docs/add-a-target.md`, and pausing and key rotation are in `docs/runbook.md``.

### Line 31, frames
Replace `triage, frames, the fix agent, the gate, publishing and the watcher` with `triage, the fix agent, the gate, publishing and the watcher`.

## targets/README.md

### Line 3
Replace `so a site repo has one area and a monorepo has one per app. A new launch is a new file, not new code.` with `so a monorepo has one per app. A new repo is a new file, not new code.`

## jobs/README.md and worker/README.md

Nothing left. The Task 2 to 5 deletions already took the frames, design check, local harness, preview and sync PR lines out of both.

## docs/add-a-target.md

### Line 3
Replace `A new site or a new season is a new file in `targets/`, not new code. Copy `targets/nwhacks-2027.yaml`, change what differs` with `A new repo is a new file in `targets/`, not new code. Copy `targets/platform.yaml`, change what differs`.

### `repo`, `branches` (line 8)
Replace ` Several targets can share a repo (external-templates holds every yearly site on its own branches).` with nothing, so it ends at `...its staging and prod branches.` and then the sentence about URLs and git refs.

### `pr_gate` (line 9)
Delete the whole bullet. The bot always opens the draft PR itself from the repo's template. This replaces yesterday's `pr_gate` item and removes the link to the deleted `docs/target-repo-changes.md`.

### `phase` (line 11)
Replace:
```
- `phase`: `prelaunch` (PRs into staging), `live` (PRs into prod, then a sync PR back into staging), `frozen` (archived; the bot replies and does nothing).
```
with:
```
- `phase`: `promote` (PRs always go into staging, and the bot never promotes: the thread says "on staging" once the deploy workflow succeeds for a commit that has the fix, and "live" once `branches.prod` contains the merge commit) or `frozen` (archived; the bot replies and does nothing). There's no sync PR anymore.
```

### Channel example (line 12)
Replace `for example a dedicated #nwhacks-qa` with `for example a dedicated QA channel`.

### `areas` (line 16)
Replace `A site repo has one; a monorepo has one per app.` with `A monorepo has one per app (the platform has ten).`

### `sections` (line 19)
Delete the bullet. Triage no longer gets a section list, and a ticket's own `sections` field is unchanged.

### `risk` (line 21)
Replace the end of the bullet, from `Claims, closes, triage and the design check work as usual.` through `triage still needs the repo's triage key.`, with:
```
Claims, closes and triage work as usual. Anything touching auth, schemas or hacker data starts at `never` or `ask`. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no jobs App key (setup step 5); triage still needs the repo's triage key.
```
That is yesterday's sentence with the design check cut out.

### `urls`, `preview`, `deployed_screenshots`, `verify`, `deploy_workflow` (line 23)
Replace with:
```
- `urls`, `deploy_workflow`: where it's deployed (https only), and which workflow file deploys the base branch (the watcher waits for it before saying it's on staging).
```

### `build` (line 24)
Replace with:
```
- `build`: the install command and the checks the gate runs.
```
Yesterday's `stack` bullet goes right after it as written, except that `stack` is required now (every target has one), so start it with "`stack` (required):".

### `max_diff` (line 25)
Replace:
```
- `max_diff`: the gate's file and line limits. `binary_paths` and `binary_max_kb`: the binary files a fix may add or change (none by default). Symlinks, submodules, mode changes and dot paths are always refused.
```
with:
```
- `max_diff`: the gate's file and line limits. The gate refuses every binary file, symlink, submodule, mode change and dot path. The bot's own e2e baselines reach the PR through the Worker instead (`stack.e2e`).
```

### `design` (line 27)
Delete the bullet.

### Then, step 2 (line 32)
Replace:
```
2. Install the GitHub App on the repo if it's a new one, and send the repo the changes in `docs/target-repo-changes.md` (adjusted for its workflows).
```
with:
```
2. Install the jobs App on the repo if it's a new one. The repo needs a PR template with the `- [ ] **Preview**` line, a deploy workflow, and a stack the target file can describe. `planning/2026-12-11-platform-pr.md` is what the platform needed.
```

## docs/setup.md

### Step 2, the triage key (line 14)
Replace `triage and the design check. Its key goes in the repo (step 8). Those run in jobs with no agent` with `triage. Its key goes in the repo (step 8). It runs in a job with no agent`.

### Step 3, Figma (lines 16 to 18)
Delete the whole step, heading and paragraph. See the renumbering map at the end.

### Step 4, the Anthropic key line (line 30)
Replace `skip while every area is risk: never (step 7), or for plan-only fixes (step 12)` with `skip for plan-only fixes (step 12), which is the platform`.

### Step 5, the Apps
Yesterday's replacement covers the whole step. Two lines in it describe a webhook the bot no longer reads, because the Issue comment handler went away with Push to the PR and Open the PR:
- In the jobs App's permissions, replace `Issues read (needed to receive Issue comment events), ` with nothing.
- In its webhook line, replace `Events: Pull request, Issue comment, Workflow run.` with `Events: Pull request, Workflow run.`

### Step 7, the target file (lines 76 to 88)
Replace the first paragraph (line 78) with:
```
In `targets/platform.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), and the content owner (`content.owner`) for an area that has `content`.
```
Replace the "Tickets only" paragraph (line 80) with:
```
Tickets only: an area on `risk: never` offers and starts no fixes at all. Its posts have Not a bug but no Fix it anyway, Retry or plan button, those presses get "Fixes are off for this site right now.", and no fix or follow-up job runs for it, whatever the ticket's state. Claims, closes and triage work as usual. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no jobs App key: the key is only for the fix agent's calls, and only publish, the watcher and its cleanup job use the App. Triage still needs the repo's own `ANTHROPIC_API_KEY` (the triage key, step 8), and the Worker still needs the Worker App to start it. The platform's areas are on `ask`, so this only matters for a new target.
```
In line 82, replace `for example a dedicated #nwhacks-qa` with `for example a dedicated QA channel`.

### Step 8, the secrets and variables (lines 94 to 98)
Yesterday's replacement for the secrets line still ends `...(the jobs App's original PEM) and `FIGMA_TOKEN` if you have one.` Make it:
```
Secrets: `ANTHROPIC_API_KEY` (the hotfix-bot-triage key), `SLACK_BOT_TOKEN`, `HOTFIX_API_SECRET` and `HOTFIX_APP_PRIVATE_KEY` (the jobs App's original PEM). There is no `HOTFIX_PAT`.
```
Yesterday's variables paragraph starts `Variables: `HOTFIX_APP_CLIENT_ID` and `HOTFIX_APP_SLUG` ...`, and ends `..., and `FIREBASE_DEV_WEB_CONFIG`. Set `HOTFIX_APP_SLUG`...`. Cut `, and `FIREBASE_DEV_WEB_CONFIG``, so it reads `... (both on the jobs App's page; commits go out as `<slug>[bot]`). Set `HOTFIX_APP_SLUG`: ...`. Then delete the rest of the old paragraph, `It's a variable because the values ship in the staging site's JS anyway, and its name is the one the target file's `build.env` gives.` Nothing reads a build variable now.

In line 98, replace `The triage and recheck jobs run in it.` with `The triage job runs in it.`

### Step 9, the frame pack (lines 102 to 107)
Delete the whole step.

### Step 10, lock down external-templates (lines 109 to 118)
Delete the whole step. It links `docs/target-repo-changes.md`, which is gone, and `pr_gate` is gone too.

### Step 11, count the preview channels (lines 120 to 122)
Delete the whole step.

### Step 12, plans (lines 128 and 132)
- Line 128: replace `Triage and the design check always use the club's triage workspace (step 2), since they run on everyone's messages.` with `Triage always uses the club's triage workspace (step 2), since it runs on everyone's messages.`
- Line 132: replace `Publish and the watcher still need the App on the target repo (or `HOTFIX_PAT`).` with `Publish and the watcher still need the jobs App on the target repo.`

### Step 12, the sandbox (line 157)
Replace `The Firebase and Fonts hosts are another, because they sit on Google's shared API front ends` with `The Fonts hosts are another, because they sit on Google's shared API front ends`.

### Step 13 (line 163)
Replace `the triage and recheck jobs trade the run's GitHub OIDC token` with `the triage job trades the run's GitHub OIDC token`.

## docs/runbook.md

### Rotate keys, Figma (line 13)
Delete the Figma bullet. The blank line after it (line 14) can go too.

### Line 21, the sandbox
Replace `the Google API front ends behind the Firebase and Fonts hosts` with `the Google API front ends behind the Fonts hosts`.

### The bot's branches (line 29)
Replace:
```
Once a ticket is merged, live or closed, the watch workflow's cleanup job deletes its branch on the target repo, and any follow-up side branch nobody pushed. It only deletes a branch whose commits are all the bot's (a merge from the base doesn't count), so a branch someone else committed to stays until they delete it. On the PAT fallback the bot commits as the PAT's owner with their GitHub noreply address, so that person's own commits made with the same address count as the bot's.
```
with:
```
Once a ticket is merged, live or closed, the watch workflow's cleanup job deletes its branch on the target repo. It only deletes a branch whose commits are all the bot's (a merge from the base doesn't count), so a branch someone else committed to stays until they delete it.
```
There are no follow-up side branches and no PAT fallback anymore.

### When a PR conflicts (line 33)
Replace the last four sentences, from `A redo merges the PR's branch` to the end, with:
```
A redo merges the PR's branch into the latest base, has the agent resolve the conflicts and check the fix again (after shots only), and force-pushes the result to the PR's branch, but only if nobody pushed to the PR since the conflict was spotted. Anyone's commits on the PR stay in the redo's content, folded into the bot's one commit. A redo that fails, or leaves conflict markers in, changes nothing and leaves the ticket on its PR.
```
The side branch and the Push to the PR press are gone.

### Refresh the frame pack (lines 35 to 37)
Delete the section.

### Launch day (lines 39 to 44)
Replace the whole section with:
```
## Launch day

Nothing to do on the bot's side. The platform's target is on `promote`: fixes always go into staging, the thread says "on staging" once the deploy workflow succeeds and "live" once prod has the merge, and the bot never promotes. There are no sync PRs and no branches waiting for a lead to open a PR.
```

### The Worker's cron (line 52)
Replace `at 17:00 UTC posts the digest and the Figma reminder` with `at 17:00 UTC posts the digest and the plan token reminders`.

### When something looks stuck (lines 58 and 59)
Delete both bullets: the one about a follow-up waiting on a side branch (`pr_gate: none`, Push to the PR), and the one about no preview link after 15 minutes. The preview line also cites setup step 7, which is the wrong step anyway.

## The setup step numbers in code and docs

If you delete steps 3, 9, 10 and 11 and renumber, the map is: 4 to 3, 5 to 4, 6 to 5, 7 to 6, 8 to 7, 12 to 8, 13 to 9. These code strings cite a step number and have to change in the same commit. Their tests expect the text, so they change together:
- `jobs/src/publish.ts:220`: `(setup step 12)`, and its expectation at `jobs/test/jobs.test.ts:1177`.
- `jobs/src/model.ts:32`: `docs/setup.md step 13`.
- `jobs/src/model.ts:47`: `docs/setup.md step 8` and `step 13`, and its expectation at `jobs/test/jobs.test.ts:2135`.
- `.github/workflows/ticket.yml:33`: `docs/setup.md step 13`.
- `docs/runbook.md:9` (step 13), `:15` (step 12) and `:19` (step 12). Line `:59` goes away above.

Inside setup.md, the step references in steps 2, 4, 7 and 12 (and the notes on steps 4 and 8 in yesterday's suggestions, plus "setup step 5" in its `risk` item) move the same way. Or skip renumbering: leave steps 3, 9, 10 and 11 as one-line "removed" stubs, and no code string changes. Ugly, but it's safe.

## The `FIGMA_TOKEN` secret

Delete `FIGMA_TOKEN` from the repo's secrets (Settings, Secrets and variables, Actions). Nothing reads it anymore. If you ever set `HOTFIX_VISION_MODEL` as a variable, delete that too. The old Figma rows in D1 (`frames:`, `design:`, `figma:` and a few more) stay as dead rows, since no migration touches them.

## `targets/README.md`

Line 6: replace "phase and routing helpers" with "routing helpers". `baseBranch` and `siteUrl` no longer read the phase.
