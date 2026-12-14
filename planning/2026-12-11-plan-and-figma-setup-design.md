# Connecting a plan and Figma from Slack

2026-12-11. Approved by Mackenzie on 2026-12-11. The build steps are in `planning/2026-12-11-plan-and-figma-setup-plan.md`. Approach A, picked on 2026-12-11 after a review showed B needed more GitHub access than planned.

## Why

The setups people actually hit are the one-off, per-person ones, and today they're the clunkiest:

- Connecting a lead's Claude plan (setup.md step 12) takes four steps across three tools: the lead runs `claude setup-token`; an admin makes the `claude-plan-<id>` environment; an admin adds the id to `PLAN_OWNERS` in `worker/wrangler.toml`, commits and redeploys the Worker; the lead sets the secret with `gh`.
- Figma (setup.md steps 3, 7 and 9) takes a token that lasts 90 days at most, the `FIGMA_TOKEN` repo secret, three fields in the target file (`figma.file`, `figma.page`, `figma.token_expires`), a pinned thread's ts copied into `frame_pack.slack_thread`, a commit and a redeploy. Renewing the token means the secret, the date, a commit and a redeploy again. nwHacks 2027 never set it up (all `TBD`).

These happen rarely ("if ever"), so nobody remembers how. The redeploys and file edits should go, and the bot should say exactly what to run.

## Goals

- `/hotfix connect` gives a lead the exact commands to run, a Check button confirms the secret arrived, and the bot records them as a plan owner. No YAML, toml or redeploy.
- `/hotfix disconnect` undoes the bot's side and gives the command for GitHub's.
- `/hotfix figma <link>` saves the Figma file and page from a link and makes the frames thread if there isn't one. Setting the token is one `gh secret set`, which the reply gives.
- The bot says when Figma refuses the token, and warns before the token or a plan token gets old, going by the date GitHub keeps for each secret, not a date someone types in.

## Non-goals

- The installer's one-time setup (Slack app, Worker, D1, the repo, the GitHub App, Anthropic keys). Unchanged.
- Day-to-day use (buttons, reactions, the other commands). Unchanged.
- A page that takes tokens (approach B), and the Worker writing secrets.

## Anti-goals (a failure even if it works)

- A token anywhere but the person's machine and GitHub: not in Slack, the Worker, D1 or a log.
- The Worker gaining any write access to the bot repo's secrets, variables or environments.

## Constraints

- The Worker reads a secret's name and dates through GitHub's API, never its value. That needs read access only.
- Creating an environment needs GitHub's Administration permission, which also controls the push rules. The Worker never gets it, so making a lead's environment stays an admin's step.
- An environment secret can be set by a repo admin (`gh secret set --env`, or the environment's settings page). The `2026developers` team has admin on nwPatch. A repo secret like `FIGMA_TOKEN` can be set by anyone with write.
- The Slack app has no `pins:write` and no DM scope, and adding one means a workspace admin reinstalls it. Slash command replies are ephemeral (only the person who ran it sees them), and buttons work in them.
- The target files are bundled when the Worker deploys, so anything in them takes a redeploy.
- A run on a plan still only starts from its owner's own press (Dec 1 decision), and each plan token stays in its own environment limited to `main`.

## Approaches

- **A, picked: Slack commands that give the exact commands, and the person sets the secret.** The Worker only reads that a secret exists and when it changed. Costs: setting a plan token needs `gh` (or GitHub's page) and admin on nwPatch, so a lead outside the dev team needs an admin for that one step.
- B: the same commands plus a one-time page where the browser encrypts the token and the Worker stores it. No terminal, but storing needs Secrets: write, which covers every repo secret, and Environments: write, which also writes environment variables that override repo ones (the plan job's build env, triage's federation settings). A hacked Worker could redirect data. Dropped for that.
- C: local scripts with the admin's own logins. Nothing changes in the Worker, but only a dev with Node, `gh`, `wrangler` and admin can use them.

## Design

### Plans

- `/hotfix connect`, for the leads of any target. The reply lists, for that lead:
  1. `claude setup-token`, run on their own machine.
  2. If their environment `claude-plan-<id>` doesn't exist yet, or isn't limited to `main`: the two `gh api` commands that make it with deployment branches limited to `main`, marked as an admin's step. (If someone deleted it by hand, GitHub would remake it on the next press with no branch limit, so this check matters.)
  3. `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo <bot repo>`, which prompts for the token, or the environment's settings page.
  4. A Check button.
- Check reads the environment (exists, limited to `main`) and the secret (exists). If something's missing it says which step. If all is there, it puts the lead in `plan_owners`, says their plan buttons now show, and posts `<@lead> connected their Claude plan.` in the hotfix channel, so a token set by someone else is visible.
- `/hotfix disconnect` removes the row, then replies with `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo <bot repo>` and a reminder to revoke the token in their Claude settings. Anyone with a row can run it for themselves; for a lead, its reply lists every connected plan with a Disconnect button each (`/hotfix` gets no user ids from mentions, since it's set to `should_escape: false`).
- A plan owner is a row whose user is still a lead of a target that isn't frozen, checked on every read. Taking someone off `leads` turns their plan buttons off at once. That, plus a lead disconnecting them, is the offboarding in the docs.
- `PLAN_OWNERS` leaves `wrangler.toml`. Everything that reads `d.planOwners` (the plan buttons, the pings, `onPlanButton`, prepare's check in the API, `/api/plan`) reads `plan_owners` instead. No import from the old variable: Mackenzie's token has to go into nwplus/nwPatch at the switch anyway, and `/hotfix connect` is how.
- The daily digest mentions a plan owner in the hotfix channel 14, 7 and 1 days before a year from their secret's last update on GitHub (`claude setup-token` tokens last a year), saying to run `/hotfix connect` again. Renewing with `gh` alone resets it, with no Slack step.

### Figma

- `/hotfix figma <link>`, for the leads of the channel's target, reads the file key and page node id from a link to the FINAL FOR DEV page (`figma.com/design/<key>/...?node-id=12-34`, or `/file/`; `12-34` becomes `12:34`) and saves them for the area. A target with more than one area that has a `design` block takes `/hotfix figma <area> <link>`. The area needs a `design` block in its target file already (uploaders and labels stay there).
- `/hotfix figma` with no link shows what's saved: the file, the page, the thread, and whether `FIGMA_TOKEN` is set and when it last changed.
- No frames thread yet (none saved, and the target file's `frame_pack.slack_thread` is unset or `TBD`): the bot posts a "Frame pack" message in the hotfix channel, saves its ts, and asks the lead to pin it.
- If `FIGMA_TOKEN` isn't set, the reply says how to make one (a club Figma account; Settings, Security, Personal access tokens, with `file_content:read` and `file_metadata:read` and the longest expiry) and gives `gh secret set FIGMA_TOKEN --repo <bot repo>`. Anyone with write can run it. `frames.yml` doesn't change.
- Saving a link starts a refresh (not forced) when the token is set. After setting a token, `/hotfix frames refresh` checks it, as today.
- `figma.token_expires` goes. The digest warns 14, 7 and 1 days before 90 days from `FIGMA_TOKEN`'s last update on GitHub.
- When Figma answers 401 or 403, the frames post says the token stopped working and gives the `gh secret set` line, instead of "the pack may be stale".
- The Worker and the jobs read the file, page and thread from D1 first and the target file second, so nwHacks keeps its current thread with nothing to do. The jobs read them through `/api/settings`, so `SETTINGS` takes the new keys. That changes `packConfig` in `jobs/src/frames.ts` and the Worker's frames-thread check (around `app.ts:396`).

### GitHub access

- The Worker's GitHub token gains read-only access on the bot repo: environments (do they exist, which branches can use them) and Actions secrets' metadata (names and dates). No writes. The builder confirms the exact fine-grained permission names; nothing on the write side.
- Separate, and still open for the switch: both push rules let admins bypass them "always", so a dispatch PAT made on an admin's account can push to main. That's about which identity the Worker holds (NEXT.md), not this design.

### Data

- Migration `0007`: `plan_owners (user primary key, connected_at)`. The Figma file, page and thread per area go in the settings table.

### Docs

setup.md step 12 becomes "run `/hotfix connect` and follow its reply", and steps 3, 7 and 9 become `/hotfix figma <link>` plus the token line. The runbook's rotation lines and add-a-target.md's design fields follow. The builder drafts these; Mackenzie rewords them.

### Tests

- Worker: the connect reply with and without the environment, and with one that isn't limited to `main`. Check with the environment missing, the secret missing, and everything there (recorded once, and the channel post). Disconnect for yourself and, as a lead, for someone else. Plan owners from D1 everywhere `planOwners` was used, and dropped once they're not a lead of an active target. Figma link parsing (design and file links, both node-id forms, a bad link). The frames thread made once. Both reminders on the right days from GitHub's dates. `SETTINGS` takes only the new keys.
- Jobs: `packConfig` from the Worker's settings, falling back to the target file; the 401 and 403 message.

### Done means

`pnpm lint && pnpm typecheck && pnpm test` pass. On the deployed Worker, Mackenzie runs `/hotfix connect`, sets the secret with `gh`, presses Check, and their next plan press runs: this is also how their token gets into nwplus/nwPatch at the switch. `/hotfix figma <link>` plus `gh secret set FIGMA_TOKEN` gives a frame pack rendered from Figma.

## Calls made in this doc, not decided by Mackenzie

- Leads only for connect and the Figma commands. Plan owners stay global across targets, as `PLAN_OWNERS` is today.
- A plan owner stops counting once they're not a lead of any target that isn't frozen. Disconnect works for yourself, or for someone else if you're a lead.
- A Check button rather than the bot polling GitHub.
- Connect and Check refuse an environment that isn't limited to `main`.
- The reply gives the environment commands, rather than a separate script.
- Reminders go by GitHub's own last-updated dates, so nothing has to be typed in.
- The bot asks for the frames thread to be pinned, rather than adding `pins:write` (a reinstall).
- Saved Figma settings win over the target file, and the target file stays as the fallback.
- No import from `PLAN_OWNERS`.
- A channel post on every connect.

## Left to the builder

- The exact fine-grained permission names for reading environments and secrets' metadata, as long as they're read-only.
- The wording of replies and posts (Mackenzie rewords user-facing copy).
- Where `plan_owners` is loaded (per request in `index.ts`, or where it's used).
