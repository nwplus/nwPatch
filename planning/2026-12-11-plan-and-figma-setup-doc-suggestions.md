# Doc suggestions: plan and Figma setup

Nothing in docs/ is changed. Each item is "replace X with Y", X quoted exactly from the current file. Reword as you like.

Detector scores (one pass, ZeroGPT, pieces of 60+ words; "flagged" lines not reworked):
- setup step 3: 100% (154 words, rescored after fix round 1)
- setup step 7: 0% (76 words)
- setup step 9: 100% (170 words, includes the old bullet text kept as is)
- setup step 12 connect: 100% (325 words, rescored after the final fixes)
- setup step 12 disconnect: 73.8% (84 words, rescored after the final fixes)
- runbook Figma line: 100% (62 words)
- runbook plan token line: 100% (71 words)
- add-a-target design bullet: 100% (59 words, scored anyway)
- under 60 words, not scored: setup step 12 plan-only line

ZeroGPT flags your own posts now too (voice profile 2026-11-27), so these numbers are a calibration only.

## docs/setup.md

### Step 3 (line 16 to 18)
Replace:
```
## 3. Figma token (optional, before QA)

Reporters post screenshots, never frames, so the bot looks up the matching frame itself. Make a free Figma account on a club email (not a person's), give it view access to the design file, and create a personal access token with `file_content:read` and `file_metadata:read`. It lasts 90 days at most; note the expiry date for step 7. Without a token, someone exports the frames by hand instead (step 9).
```
with:
```
## 3. Figma token (optional, before QA)

Reporters post screenshots, never frames, so the bot looks up the matching frame itself. Make a free Figma account on a club email (not a person's) and give it view access to the design file. Then make a personal access token under Settings, Security, Personal access tokens, with `file_content:read` and `file_metadata:read` and the longest expiry. Store it with `gh secret set FIGMA_TOKEN --repo nwplus/nwPatch` (anyone with write access can run it; the settings page needs admin). Then a lead runs `/hotfix figma <link to the FINAL FOR DEV page>` in the hotfix channel (`/hotfix figma <area> <link>` if the target has more than one design area), see step 9. The daily digest posts a reminder in each target's hotfix channel, mentioning that target's leads, 14, 7 and 1 days before the token is 90 days old, counted from GitHub's date for `FIGMA_TOKEN`. Without a token, someone exports the frames by hand instead (step 9).
```

### Step 7 (line 78)
Replace:
```
In `targets/nwhacks-2027.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), the content owner (`content.owner`), designers who may add frames (`frame_pack.uploaders`), and if you have a Figma token, the file key, the FINAL FOR DEV page's node id (`12-34` or `12:34`) and `token_expires`. Leave `pr_gate: none` for now (step 10).
```
with:
```
In `targets/nwhacks-2027.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), the content owner (`content.owner`), and designers who may add frames (`frame_pack.uploaders`). The Figma file and page are set from Slack (step 9), so there's nothing to fill in for them here. `figma.file`, `figma.page` and `frame_pack.slack_thread` still work as a fallback when nothing is saved from Slack, but there is no `token_expires` any more. Leave `pr_gate: none` for now (step 10).
```

### Step 9 (line 104 to 109)
Replace:
```
Post a message in the hotfix channel, pin it, and put its ts in `frame_pack.slack_thread` (Copy link; the `p1234567890123456` part is the ts without its dot), then commit and redeploy as in step 7.

- With a Figma token: run `/hotfix frames refresh` once, then `/hotfix frames` to check the labels.
- Without one: someone with view access exports every page frame and state frame on FINAL FOR DEV as PNG at 1x in one go (viewers get the Export panel; HackCamp's file defaulted to 0.75x, so change it) and posts them in the pinned thread. Do it again whenever the design changes. Only the bot's uploads and those from `frame_pack.uploaders` count.
```
with:
```
In the hotfix channel, a lead runs `/hotfix figma <link to the FINAL FOR DEV page>` (`/hotfix figma <area> <link>` when the target has more than one design area). That saves the file and page and makes the frames thread if there isn't one, and the bot asks the lead to pin it. If `FIGMA_TOKEN` isn't set yet, the reply says how to make one and gives the `gh secret set FIGMA_TOKEN --repo nwplus/nwPatch` line (step 3). `/hotfix figma` on its own shows what's saved and when the token last changed.

- With a Figma token: saving a link starts a frames refresh, then `/hotfix frames` checks the labels.
- Without one: someone with view access exports every page frame and state frame on FINAL FOR DEV as PNG at 1x in one go (viewers get the Export panel; HackCamp's file defaulted to 0.75x, so change it) and posts them in the pinned thread. Do it again whenever the design changes. Only the bot's uploads and those from `frame_pack.uploaders` count.
```

### Step 12, "Plan-only fixes" (line 132)
Replace the first sentence's `set `PLAN_OWNERS`, put the area on `risk: ask`` with `connect a lead's plan (below), put the area on `risk: ask``. Full first sentence after the change:
```
To run fixes only on leads' plans: connect a lead's plan (below), put the area on `risk: ask`, and leave `ANTHROPIC_API_KEY` out of the Worker (skip that line in step 4).
```

### Step 12, "Connect a lead's plan" (lines 135 to 147)
Replace the numbered list and the paragraph after it, from "1. The lead runs `claude setup-token`" through "...since GitHub would otherwise create an empty environment for a name it doesn't know.", with:
```
1. The lead runs `/hotfix connect` in Slack. The reply is only visible to them and lists what's left to do.
2. They run `claude setup-token` on their own machine and keep the token in their password manager. Nobody else needs to see it.
3. Only if their `claude-plan-<their Slack member id>` environment is missing or isn't limited to `main`: the reply gives two `gh api` commands for an admin to run, which make it.
4. They store the token with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch` (it prompts for it), or on the environment's settings page. GitHub can't show a secret once it's saved, so nobody can read it back, admins included.
   - Setting an environment secret needs admin on the repo, so a lead who isn't an admin (everyone but the owner, while the repo is under a personal account) runs the same command with `--no-store`. It encrypts the token on their machine with the environment's public key, which anyone with read access can fetch, and prints only the result. They send that to an admin, who stores it with `gh api -X PUT repos/<owner>/nwPatch/environments/claude-plan-<id>/secrets/CLAUDE_CODE_OAUTH_TOKEN -f encrypted_value=<value> -f key_id=<the key_id from the same environment's secrets/public-key>`. Only GitHub can decrypt it. Encrypt for that environment: GitHub refuses a value encrypted with the repo's own key (422).
5. They press Check. It confirms the environment and the secret, records them as a plan owner, and posts "<@lead> connected their Claude plan." in the hotfix channel. No `wrangler.toml` edit and no redeploy.

A lead who hasn't connected a plan and presses the button gets a short note saying to run `/hotfix connect`. The environment is named only from the presser's id that `prepare` gets back from the Worker, after the id is checked against `^U[A-Z0-9]{8,12}$`; `prepare` refuses the run if the presser hasn't connected a plan (Check hasn't recorded them), since GitHub would otherwise create an empty environment for a name it doesn't know.
```
The old text is:
```
1. The lead runs `claude setup-token` on their own machine and keeps the token in their password manager. Nobody else needs to see it.
2. A repo admin, in `nwplus/nwPatch`, Settings, Environments, New environment: `claude-plan-<their Slack member id>` (for example `claude-plan-U0123ABCDEF`). Under deployment branches, allow `main` only.
3. Once their token is stored (step 4), the admin adds the lead's Slack id to `PLAN_OWNERS` under `[vars]` in `worker/wrangler.toml` (comma-separated), commits it, and runs `pnpm --filter @nwplus/hotfix-worker run deploy`. That list is the one place connected plans are set; an empty list turns the buttons off. An id added before its token is stored makes that lead's first press fail.
4. The lead pastes their own token into that environment's `CLAUDE_CODE_OAUTH_TOKEN` secret, on the environment's settings page or with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch`, which prompts for it. GitHub can't show a secret once it's saved, so nobody can read it back, admins included.
   - A lead who can't store secrets (everyone but the owner, while the repo is under a personal account) runs the same command with `--no-store`. It encrypts the token on their machine with the environment's public key, which anyone with read access can fetch, and prints only the result. They send that to the admin, who stores it with `gh api -X PUT repos/<owner>/nwPatch/environments/claude-plan-<id>/secrets/CLAUDE_CODE_OAUTH_TOKEN -f encrypted_value=<value> -f key_id=<the key_id from the same environment's secrets/public-key>`. Only GitHub can decrypt it. Encrypt for that environment: GitHub refuses a value encrypted with the repo's own key (422).
5. They rotate it after launch week (`docs/runbook.md`).

A lead who hasn't connected a plan and presses the button gets a short note pointing here. The environment is named only from the presser's id that `prepare` gets back from the Worker, after the id is checked against `^U[A-Z0-9]{8,12}$`; `prepare` refuses the run if the presser isn't in the list, since GitHub would otherwise create an empty environment for a name it doesn't know.
```
The `--no-store` route and the id-check paragraph are kept, reworded for `/hotfix connect`. Old text for reference is the block above.

### Step 12, closing paragraph (line 159)
Replace `rotate your token after launch week, or straight away` with `rotate your token when the yearly reminder says to, or straight away`. Full sentence after the change:
```
So read the report before you press, and rotate your token when the yearly reminder says to, or straight away if a report looks crafted (instructions aimed at the bot, odd links, a key pasted in). The API path keeps no credential on the VM at all, which is why it stays the default.
```

### Step 12, "Disconnect a plan" (line 147)
Replace:
```
Remove their id from `PLAN_OWNERS` and redeploy the Worker, then delete their `claude-plan-<id>` environment (which deletes the secret). They can also revoke the token in their Claude account settings.
```
with:
```
`/hotfix disconnect` lists the plans you may disconnect (a lead sees all of them, anyone else only their own), each with a Disconnect button. It removes the bot's record and replies with `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch` and a reminder to revoke the token in Claude's settings. To offboard someone, disconnect them first, since that takes effect at once. Taking them off `leads` in the target file only takes effect after the Worker redeploys, because the targets are bundled into it.
```

## docs/runbook.md

### Figma rotation (line 13)
Replace:
```
- Figma: tokens last 90 days at most. Make a new one, update `FIGMA_TOKEN`, put the new date in `figma.token_expires`, commit and run `pnpm --filter @nwplus/hotfix-worker run deploy` so the reminder knows.
```
with:
```
- Figma: make a new token on the club account (the longest expiry) and run `gh secret set FIGMA_TOKEN --repo nwplus/nwPatch`. Nothing to edit or deploy. The daily digest reminds 14, 7 and 1 days before 90 days from GitHub's date for the secret, and if Figma refuses the token the frames thread says it stopped working and gives the same line.
```

### Plan token rotation (line 15)
Replace:
```
- A lead's Claude plan token (setup step 12): each lead rotates their own after launch week. They run `claude setup-token` again, set the new one with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<their id> --repo nwplus/nwPatch`, and revoke the old one in their Claude account settings.
```
with:
```
- A lead's Claude plan token (setup step 12): the daily digest reminds the lead 14, 7 and 1 days before their token is a year old, by GitHub's date for the secret. They run `claude setup-token` again and set the new one with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<their id> --repo nwplus/nwPatch`, which resets the clock. No Slack step. Then they revoke the old one in their Claude account settings.
```

### "Runs on a lead's plan" (line 19)
No change needed. It does not name `PLAN_OWNERS`, and its last sentence "To connect or disconnect a lead, see setup step 12." is still right. Its "rotates their token after launch week" wording in the sandbox paragraph (line 21) is about leak risk, not the yearly reminder, so I left it.

## docs/add-a-target.md

### `design` bullet (line 27)
Replace:
```
- `design`: the frame pack's pinned thread, label overrides, `uploaders` (designers whose PNGs count, besides the bot), and the Figma file and FINAL FOR DEV page for automatic refreshes.
```
with:
```
- `design`: the frame pack's pinned thread, label overrides and `uploaders` (designers whose PNGs count, besides the bot). The Figma file, page and thread are set from Slack with `/hotfix figma <link>`, so `figma.file`, `figma.page` and `frame_pack.slack_thread` here are only a fallback when nothing is saved. There is no `token_expires`; the token's reminder runs off GitHub's date for `FIGMA_TOKEN`.
```
