# Setup

Everything here runs on accounts the club owns. Nothing in the repo holds a secret; each one goes into GitHub, Cloudflare or Slack once. Each step only needs the ones before it.

## 1. Check for a Slack app slot

If the nwPlus Slack is on the free plan, confirm it has a free app slot (10 max) before anything else.

## 2. Anthropic keys

In the club's existing Anthropic org (a brand-new org can start in a lower tier), make two workspaces, each with a key and a monthly spend limit:

- `hotfix-bot-agent`: the fix agent's key, only if any lead's press should start a fix (step 8). It goes only in the Worker (step 3), which proxies the agent's calls, so the key never reaches the VM the agent runs on. The Worker reserves and meters each job's spend against `per_job_usd` and the day's against `per_day_usd`; this workspace's limit is the backstop behind both.
- `hotfix-bot-triage`: triage. Its key goes in the repo (step 7). It runs in a job with no agent and costs cents a thread, so a limit of about $10 a month is plenty. Once the repo has moved to nwplus, triage can drop this key for workload identity federation (step 9).

## 3. Cloudflare Worker and D1

On the club's Cloudflare account (fallback: Mackenzie's free account, moved later with a deploy there and a new request URL in the Slack app).

```sh
cd worker
pnpm exec wrangler login
pnpm exec wrangler d1 create hotfix-bot        # put the database_id in wrangler.toml
pnpm exec wrangler kv namespace create BASELINES   # put the id in wrangler.toml, replacing BASELINES_KV_ID_TBD
pnpm run db:migrate
pnpm exec wrangler secret put HOTFIX_API_SECRET   # a long random string; the same value goes in GitHub
pnpm exec wrangler secret put ANTHROPIC_API_KEY   # the hotfix-bot-agent key; skip it to run fixes only on your own plan (step 8), like the platform
pnpm run deploy
```

Use `pnpm run deploy`, not `pnpm deploy`: the second is pnpm's own command. `wrangler secret put` reads from the prompt or stdin, so no secret goes on the command line. The deploy prints the Worker's host, which the next steps need. The Worker uses one cron trigger (every 5 minutes); the free plan allows 5 per account.

## 4. GitHub repo and the two Apps (org owner)

Members can't create repos or Apps in the nwplus org, so an org owner does this. Do the switch to `nwplus/nwPatch` first (every App token step uses `owner: ${{ github.repository_owner }}`, which is `nwplus` only from there).

1. Create the public repo `nwplus/nwPatch`, with Mackenzie and a second maintainer as admins. Push this repo to it.
2. The Worker App (Settings, Developer settings, GitHub Apps, owned by the org). Install it on `nwplus/nwPatch` only.
   - Repository permissions: Contents read and write (to start jobs), Metadata read.
   - Webhook: off.
   - It replaces `GITHUB_DISPATCH_TOKEN`. An App isn't a repo admin, so it can't push past the push rules.
3. The jobs App, owned by the org too. Install it on `nwplus/platform` only.
   - Repository permissions: Contents read and write, Pull requests read and write, Actions read, Metadata read.
   - Webhook: on, URL `https://hotfix-bot.dymackenzie.workers.dev/github/webhooks`, with the same random value as the Worker's `GITHUB_WEBHOOK_SECRET`. Events: Pull request, Workflow run.
   - Its token is the only GitHub credential the jobs have, so there is no `HOTFIX_PAT` fallback. The write token is only minted in jobs that never run agent code (publish and cleanup), lasts an hour, and that code only pushes `hotfix/*`. The platform can't have branch protection on GitHub's free plan, so nothing on GitHub stops that token pushing to `prod`; that's accepted, with those limits.
4. Generate a private key for each App. The Worker needs its own as PKCS#8: `openssl pkcs8 -topk8 -nocrypt -in worker-app.pem -out worker-app-pkcs8.pem`. Then:

```sh
cd worker
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < worker-app-pkcs8.pem
pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET
```

`GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are the Worker App's, and the jobs App's key goes to step 7. Delete the key files once both are stored.

Delete `HOTFIX_PAT` from the repo's secrets and `GITHUB_DISPATCH_TOKEN` from the Worker (`pnpm exec wrangler secret delete GITHUB_DISPATCH_TOKEN`) once both Apps work.

## 5. Slack app

1. api.slack.com/apps, Create New App, From an app manifest, paste `slack-manifest.yml` with `WORKER_HOST` swapped for the Worker's host.
2. Install it to the workspace, members can install apps themselves. Keep it internal to the nwPlus workspace: apps distributed outside the Marketplace get 1 `conversations.replies` call a minute, which can't read a QA thread.
3. Add a second collaborator on the app.
4. Put the Signing Secret and the Bot User OAuth Token in the Worker:

```sh
cd worker
pnpm exec wrangler secret put SLACK_SIGNING_SECRET
pnpm exec wrangler secret put SLACK_BOT_TOKEN
```

5. Invite the bot to the dev channel, the report channels and every channel a QA thread will live in (`/invite @nwpatch`). The shortcuts tell people to do this if they forget.

## 6. Fill in the target file

In `targets/platform.yaml`: the channels' ids and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), and the content owner (`content.owner`) for an area that has `content`.

Tickets only: an area on `risk: never` offers and starts no fixes at all. Its posts have Not a bug and nothing that starts a fix, those presses get "Fixes are off for this site right now.", and no fix or follow-up job runs for it, whatever the ticket's state. Claims, closes and triage work as usual. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no jobs App key: the key is only for the fix agent's calls, and only prepare, publish, the watcher, its cleanup job and the canary's token job use the App. Triage still needs the repo's own `ANTHROPIC_API_KEY` (the triage key, step 7), and the Worker still needs the Worker App to start it. The platform's areas are on `ask`, so this only matters for a new target.

The first channel in `slack.channels` is the devs': every ticket gets one card there with its buttons, and everything about its fix goes in that card's thread, along with the canary's reports and any triage that failed. The rest are where people report. Each post there gets eyes, the bot's question if it needs one, a hammer while a fix is up and a check once it's done, and a line in its own thread when someone claims it, when it's on staging, when it's live and when it's closed. A reply there from the reporter, a lead or whoever claimed it goes to the fix once there is one.

Posts in the dev channel aren't reports, so people can talk there. To report from there, use the Send to nwPatch shortcut on the message. A target can also list just one channel, which then does both.

Everything posted in a report channel goes to the model, replies under ordinary posts included, so list only channels made for reports, never a general organisers channel.

Commit it, then redeploy the Worker so it has the new values (it bundles the targets when it deploys):

```sh
pnpm --filter @nwplus/hotfix-worker run deploy
```

## 7. Repo secrets and variables

In `nwplus/nwPatch`, Settings, Secrets and variables, Actions.

Secrets: `ANTHROPIC_API_KEY` (the hotfix-bot-triage key), `SLACK_BOT_TOKEN`, `HOTFIX_API_SECRET` and `HOTFIX_APP_PRIVATE_KEY` (the jobs App's original PEM). There is no `HOTFIX_PAT`.

Variables: `HOTFIX_APP_CLIENT_ID` and `HOTFIX_APP_SLUG` (both on the jobs App's page; commits go out as `<slug>[bot]`). Set `HOTFIX_APP_SLUG`: the token has to work alone now, and without the slug the bot asks GitHub's `/user` who it is, which an App token can't call.

Environment: Settings, Environments, New environment, `anthropic-triage`, with deployment branches limited to `main` and no reviewers or secrets. The triage job runs in it. That only matters once federation is on (step 9), but GitHub would otherwise create it on the first run with no branch limit. Leave the four `ANTHROPIC_*` federation variables unset until then.

The fix job, which runs the agent, references none of the secrets: every secret a job references is loaded into its runner when it starts, where a step with sudo can read it. So `ticket.yml` splits the work. `prepare` and `publish` hold the secrets and run no agent or target code. `fix` trades its GitHub OIDC token for a grant that only works for that ticket while it runs, and gets its inputs, Slack files, Anthropic calls and screenshot upload through the Worker with it. `jobs/test/workflows.test.ts` fails CI if a secret or a dependency cache ever shows up where it shouldn't.

## 8. What fixes run on

Two ways, and a target can have either or both. Every run is the same sandboxed job.

- **Your own Claude plan** (below), if you run the bot. This is what the platform uses. Only your own press of "Fix with my Claude plan" (or "Run the follow-up with my Claude plan") starts one.
- **An API key**, for any lead's press. Put it in the Worker as `ANTHROPIC_API_KEY` (step 3) and tickets get Fix it anyway and Retry too. The Worker meters each run against the target's `budgets`.

It's only ever your own plan, because Anthropic's terms let a subscriber run Claude Code in CI for their own work, but a tool other people trigger has to use an API key. They also say developers "may not collect, store, or intermediate Claude.ai credentials or session tokens" ([Claude Code's legal page](https://code.claude.com/docs/en/legal-and-compliance)), so the bot never takes anyone else's token. Other leads get Open in Claude Code instead.

Triage always uses the club's triage workspace (step 2), since it runs on everyone's messages.

### Set up your plan

1. Run `claude setup-token` on your own machine. The token lasts a year.
2. In `worker/`, run `pnpm exec wrangler secret put CLAUDE_PLAN_TOKEN` and paste it at the prompt.
3. Set `PLAN_OWNER` in `worker/wrangler.toml` to your Slack member id, and deploy.

It goes in the Worker and not in GitHub because GitHub hands a stored secret to any workflow on `main` that asks for it, and every nwPatch admin can change those, which includes every nwplus org owner. In the Worker, only whoever holds its Cloudflare account can get at it.

To stop, run `pnpm exec wrangler secret delete CLAUDE_PLAN_TOKEN` and revoke the token in your Claude settings.

### How a run gets the token

Your press is recorded in the Worker, and only a click in Slack makes one. `prepare` claims it for its run, with the GitHub OIDC token that says which run it is, each press allows one run, and nothing automatic (the queue, `/hotfix resume`, Retry, the cron, triage or replies) makes a press. The fix job then trades its own OIDC token for a grant, and the Worker hands your token to that grant only if this very run claimed your press, and never twice for one run. The job references no secrets at all, and `jobs/test/workflows.test.ts` fails CI if that changes.

If the plan runs out of usage mid-run, the thread says so (with the reset time when Claude Code gives one) and the ticket waits with its buttons again. The dollar caps don't apply to a plan run; the turn and time limits do.

### Open in Claude Code, for everyone else

A waiting ticket's post has an Open in Claude Code button. It opens claude.ai/code with the repo picked and the ticket filled in, on the plan of whoever clicks it, signed in through Anthropic, so nothing of theirs goes through the bot. The first time, they connect GitHub there. For a private repo, either an org owner puts the [Claude GitHub App](https://github.com/apps/claude) on it, or they run `/web-setup` in Claude Code to use their own `gh` login.

The bot doesn't follow a PR it didn't make, so they react with a :raising_hand: on the ticket first, and a :white_check_mark: once it's fixed.

### What the sandbox does and doesn't stop

The agent and the target's build run as a separate user with no sudo, which can't write to the folders the runner's own commands come from (`scripts/agent-sandbox.sh` checks that on every run). Its traffic is limited to the target file's `egress` list (subdomains included) plus Anthropic, the Worker, npm, GitHub and the site's own URLs (their exact hosts, without subdomains). Names that aren't listed don't resolve, so DNS lookups are closed as a way out too.

It can't read the plan token: it comes in on a pipe, goes on to Claude Code unread, and it's in no env the agent user can read. An API run signs in with its grant, which only works for that ticket while it runs and up to its budget. The gates and publish refuse lines that look like a key or token (`sk-ant-`, `xoxb-` and the like).

Two things are left. The allowlist works by IP, so a site sharing a listed host's IPs can still be reached, and the Fonts hosts sit on Google's shared API front ends, so read the report before you press. And an nwPatch admin could still change the bot's own code on `main` and catch the token during a run you start, which shows up in `main`'s history under their name.

## 9. Optional, after the repo moves to nwplus: triage without a stored key

The triage key is the one Anthropic credential kept in GitHub. With workload identity federation, the triage job trades the run's GitHub OIDC token for a short-lived Anthropic token instead, so there's nothing stored to leak or rotate. Those jobs already run in the `anthropic-triage` environment with `id-token: write`, so the workflows don't change: setting the four variables below switches them over, and once they're on federation they never send the key.

In the Console (an org admin): Settings, Workload identity, Connect workload, GitHub Actions.

1. Issuer: GitHub Actions (`https://token.actions.githubusercontent.com`) in discovery mode, so Anthropic fetches GitHub's signing keys itself.
2. Service account: a new one for the bot, added as a member of the `hotfix-bot-triage` workspace.
3. Federation rule, targeting that service account and the `hotfix-bot-triage` workspace, so its spend limit still applies:
   - subject exactly `repo:nwplus/nwPatch:environment:anthropic-triage`, with no wildcard;
   - the `ref` claim `refs/heads/main`;
   - events: allow `repository_dispatch`, since the wizard's default, "Only push", refuses every triage run (add `workflow_dispatch` too if you start triage by hand from the Actions tab);
   - the repository owner's numeric id (`repository_owner_id`): `7472155` for nwplus.

Then set the repo variables `ANTHROPIC_FEDERATION_RULE_ID` (`fdrl_...`), `ANTHROPIC_ORGANIZATION_ID` (the org's UUID, on the Console's Organization page), `ANTHROPIC_SERVICE_ACCOUNT_ID` (`svac_...`) and `ANTHROPIC_WORKSPACE_ID` (`wrkspc_...`). Post a test report and check the rule's authentication history in the Console. Then delete `ANTHROPIC_API_KEY` from the repo secrets, and the key itself from the workspace.

The fix agent isn't part of this: it signs in as step 8 says. The fix job mints an OIDC token too, for the Worker's grant, but its subject (`repo:nwplus/nwPatch:ref:refs/heads/main`) doesn't match the rule. If the repo moves again, change the rule's subject and owner id to match.
