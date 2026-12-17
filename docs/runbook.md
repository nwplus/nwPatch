# Runbook

## Pause and resume

`/hotfix pause` in the hotfix channel (leads only). Triage keeps running and tickets still get posted, but no fix job starts until `/hotfix resume`. Fix it anyway still works while paused, but the plan buttons don't: they say the bot is paused, so press them again after resuming. To stop everything, disable the `ticket` workflow in the repo's Actions tab.

## Rotate keys

- Anthropic: the agent's key lives only in the Worker (`wrangler secret put ANTHROPIC_API_KEY`), triage's only in GitHub (`ANTHROPIC_API_KEY`). Make the new key in the same workspace, swap it, delete the old one. Once triage is on federation (setup step 9) it has no key; to cut it off, archive its federation rule in the Console.
- Slack: reinstall the app to rotate the bot token, then update `SLACK_BOT_TOKEN` in GitHub and the Worker (`wrangler secret put SLACK_BOT_TOKEN`). The signing secret rotates on the app's Basic Information page.
- `HOTFIX_API_SECRET`: set the new value in the Worker first, then in GitHub. Jobs in between fail with 401 and can be retried.
- GitHub App keys: each App has its own. For the jobs App, generate a new key, update `HOTFIX_APP_PRIVATE_KEY` (PEM), then delete the old key on its page. For the Worker App, update the Worker's `GITHUB_APP_PRIVATE_KEY` (PKCS#8, see setup) the same way.
- A lead's Claude plan token (setup step 8): the daily digest reminds the lead 14, 7 and 1 days before their token is a year old, by GitHub's date for the secret. Rotate it right away if a report looks aimed at the bot, a gate refuses a token-shaped line, the lead's machine or password manager is compromised, or a nwPatch admin leaves. They run `claude setup-token` again and set the new one with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<their id> --repo nwplus/nwPatch`, which resets the clock. No Slack step. Then they revoke the old one in their Claude account settings.

## Runs on a lead's plan

Only a connected lead's own press of "Fix with my Claude plan" or "Run the follow-up with my Claude plan" starts one, and it always runs on that person's plan, never anyone else's: Anthropic's terms only let a subscriber run Claude Code for their own work, and anything other people trigger uses the API key. Every post with one of these buttons (or Redo it with my Claude plan) @mentions the connected leads, so they can mute the hotfix channel and still hear when something waits on them. Each press allows one run. A fix made on a plan never follows up by itself: replies in its thread get the follow-up button instead. A lead's Fix it anyway or Retry always runs on the API. Several runs can share one plan; all fix jobs on a target, API and plan, are held to 3 at once, and a press past that gets told to try again. A plan that hits its usage limit mid-run leaves the ticket waiting with the buttons and a note with the reset time, not failed. If a run's build fails to reach a host, add it to the area's `egress` list in the target file. An entry covers its subdomains too, so list the exact host you need (see `docs/add-a-target.md`). To connect or disconnect a lead, see setup step 8.

What the sandbox does and doesn't stop: the agent can't read the token at all, because it comes in on a pipe and sits in no env the agent user can read. It also can't use sudo or read other processes, and a name that isn't on the allowlist doesn't resolve, so DNS is closed too. Since both the Anthropic API path and the token-in-the-patch path needed the agent to read the token, neither applies anymore. What stays open is the hosts that have to be, and the list works by IP, so another site that shares a listed host's IPs can still be reached. I think that's fine for now, but a lead should still read the report before pressing, and rotate at once in the cases above. The API path keeps no credential on the VM, which is why it stays the default.

## Re-enable the watcher's cron

GitHub turns off scheduled workflows after 60 days without repo activity. At each launch, open Actions, `watch`, and enable it if it says it's disabled. The Worker starts the watcher every 5 minutes while a fix is out (and the App's webhooks, once installed), so the cron is only the backstop. To check one ticket by hand: Run workflow with its id.

## Read the lead group again

The Worker reads each target's lead group once a week. To pick up a change sooner, delete its saved copy and the next tick (within 5 minutes) reads the group again:

```sh
cd worker
pnpm exec wrangler d1 execute hotfix-bot --remote --command "delete from settings where key = 'lead_group:dev'"
```

## The bot's branches

Once a ticket is merged, live or closed, the watch workflow's cleanup job deletes its branch on the target repo. It only deletes a branch whose commits are all the bot's (a merge from the base doesn't count), so a branch someone else committed to stays until they delete it.

## When a PR conflicts

When GitHub says a bot PR conflicts with its base, the watcher says so once in the thread, with a link to GitHub's conflict editor and, with plans connected, Redo it with my Claude plan. Small conflicts are quickest in GitHub's editor. A redo merges the PR's branch into the latest base, has the agent resolve the conflicts and check the fix again (after shots only), and force-pushes the result to the PR's branch, but only if nobody pushed to the PR since the conflict was spotted. Anyone's commits on the PR stay in the redo's content, folded into the bot's one commit. A redo that fails, or leaves conflict markers in, changes nothing and leaves the ticket on its PR.

## Platform baselines

The platform's e2e screenshots (`e2e/baselines`, 120 PNGs) only match when they're recorded in the Playwright image the bot uses, `mcr.microsoft.com/playwright:v1.65.0-noble`, because the fonts change the pixels. After the platform's PR lands, `just e2e-update` runs in that image. To re-record by hand, run it on a Linux machine with Docker and commit only what changed.

A run can stop on two things, and neither opens a PR:
- "the e2e baselines didn't settle: the second run failed". The bot re-records the changed baselines, then runs every flow again as a check, and that second run failed. If the job had time, the bot already tried both runs once more (the Actions log says `e2e again`), so pressing the plan button again rarely helps. Without that line, press it once, since a slow page can flake. If it fails again, someone reproduces it with `just e2e` in the image on the platform. The runner's logs are gone with the runner and the public log only has the counts, so there is nothing to read in Actions.
- "it changes <n> e2e baselines, more than the 10 a bot PR may". The fix touches something shared (a layout, a font, a component many pages use). A lead reads the report and either splits it into smaller reports or has the platform team fix it by hand and re-record. `max_baselines` is on the platform target if 10 is wrong.

A baseline the Worker refused (not a PNG, a path outside `e2e/baselines/`, over 10 MiB, or changed between the upload and publish) fails the run with its own line, and a lead should look at the ticket's thread before pressing again.

## The canary

The canary workflow runs the plan job's steps on the platform's `main` with no ticket and no agent: the agent user and its egress list, install, the stack, the checks and the e2e flows twice. It runs on Monday mornings, and from Actions (canary, Run workflow) after the platform adds an outside host or changes its stack. When something breaks, it posts in the platform's channel with the failed step, check or flow by name, any screenshot that changed with no change to the code, and every host the sandbox blocked. A run started by hand posts even when nothing broke. A blocked host that a flow needs goes in the area's `egress` list, and a changed screenshot is usually one of those hosts. Its token job mints the read token with the jobs App and leaves it in the Worker, and the canary job takes it once with its OIDC token, so the job that runs platform code holds no secrets.

## Launch day

Nothing to do on the bot's side. The platform's target is on `promote`: fixes always go into staging, the thread says "on staging" once the deploy workflow succeeds and "live" once prod has the merge, and the bot never promotes. There are no sync PRs and no branches waiting for a lead to open a PR.

## End of season

Set `phase: frozen` and redeploy the Worker. Reports get one reply saying the site is archived, and no jobs run. Remove the hotfix channel from the target if the next season reuses it.

## The Worker's cron

One trigger, every 5 minutes: it fails jobs past their time limit (and revokes their grants), resends triage dispatches that failed, starts queued fixes (3 at a time per target, 10 open branches at most, none while paused or past budget unless forced) and waiting follow-ups, reads each lead group once a week, and at 17:00 UTC posts the digest and the plan token reminders. The free plan allows 5 triggers per account; this uses one.

## When something looks stuck

- A fix job that says `exchange 409`: another run already holds that ticket, or the run already took one. Press Retry; prepare clears the old claim.
- A ticket stuck in `running`: the job crashed. Its run is in Actions under `ticket`. Patch it back with the API (`PATCH /api/tickets/<id>` with `{"state":"failed"}`) and press Retry.
- The model or GitHub returns 429s: wait, then Retry. The Anthropic console shows the workspace's spend and limits.
- A button or a reply that did nothing: Slack got its answer before the Worker did the work, so an error there only shows in the Worker's logs (Workers and Pages, `hotfix-bot`, Logs in the Cloudflare dashboard). The free plan keeps a few days of them.
- A fix job that stops with "this job's budget is used up": the proxy reserves each call's worst case (max_tokens plus the request's size) before forwarding, so a long session can stop short of $3 in real spend. Press Fix it anyway or Retry for a fresh grant, or raise `per_job_usd`.

## Accepted risk: the fix VM

The fix job's VM keeps open network access and sudo, which the agent and the target's build both get. It holds nothing worth taking: no secrets are referenced in that job (CI checks), no dependency cache is shared with jobs that hold secrets, and its grant only reads that one ticket's inputs, posts a dozen screenshots to that ticket's thread, and spends up to that job's budget on Anthropic, for the job's time limit plus 5 minutes, and only while the ticket is running. What it hands to publish (the patch and summary) is validated, gated again and filtered on a fresh VM, and never run there.
