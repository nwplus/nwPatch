# Setup

Everything here runs on accounts the club owns. Nothing in the repo holds a secret; each one goes into GitHub, Cloudflare or Slack once. Each step only needs the ones before it.

## 1. Check for a Slack app slot

If the nwPlus Slack is on the free plan, confirm it has a free app slot (10 max) before anything else.

## 2. Anthropic keys

In the club's existing Anthropic org (a brand-new org can start in a lower tier), make two workspaces, each with a key and a monthly spend limit:

- `hotfix-bot-agent`: the fix agent's key. It goes only in the Worker (step 3), which proxies the agent's calls, so the key never reaches the VM the agent runs on. The Worker reserves and meters each job's spend against `per_job_usd` and the day's against `per_day_usd`; this workspace's limit is the backstop behind both.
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
pnpm exec wrangler secret put ANTHROPIC_API_KEY   # the hotfix-bot-agent key; skip for plan-only fixes (step 8), which is the platform
pnpm run deploy
```

Use `pnpm run deploy`, not `pnpm deploy`: the second is pnpm's own command. `wrangler secret put` reads from the prompt or stdin, so no secret goes on the command line. The deploy prints the Worker's host, which the next steps need. The Worker uses one cron trigger (every 5 minutes); the free plan allows 5 per account.

## 4. GitHub repo and the two Apps (org owner)

Members can't create repos or Apps in the nwplus org, so an org owner does this. Do the switch to `nwplus/nwPatch` first (every App token step uses `owner: ${{ github.repository_owner }}`, which is `nwplus` only from there).

1. Create the public repo `nwplus/nwPatch`, with Mackenzie and a second maintainer as admins. Push this repo to it.
2. The Worker App (Settings, Developer settings, GitHub Apps, owned by the org). Install it on `nwplus/nwPatch` only.
   - Repository permissions: Contents read and write (to start jobs), Actions read, Environments read, Metadata read.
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

5. Invite the bot to the hotfix channel and to every channel a QA thread will live in (`/invite @nwpatch`). The shortcuts tell people to do this if they forget.

## 6. Fill in the target file

In `targets/platform.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), and the content owner (`content.owner`) for an area that has `content`.

Tickets only: an area on `risk: never` offers and starts no fixes at all. Its posts have Not a bug but no Fix it anyway, Retry or plan button, those presses get "Fixes are off for this site right now.", and no fix or follow-up job runs for it, whatever the ticket's state. Claims, closes and triage work as usual. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no jobs App key: the key is only for the fix agent's calls, and only prepare, publish, the watcher, its cleanup job and the canary's token job use the App. Triage still needs the repo's own `ANTHROPIC_API_KEY` (the triage key, step 7), and the Worker still needs the Worker App to start it. The platform's areas are on `ask`, so this only matters for a new target.

The first channel in `slack.channels` is the hotfix channel, where tickets go. Any later ones are extra intake channels, for example a dedicated QA channel. Everything posted in a listed channel goes to the model, replies under ordinary posts included, so list only dedicated QA or hotfix channels, never a general organisers channel.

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

## 8. Optional: fixes on a lead's Claude plan

A fallback for when the API path can't run (no key, or the day's budget is spent), or when a lead would rather spend their own plan. Any lead can connect their own plan, and a run always uses the plan of the person who pressed the button: nothing is pooled, and nothing ever falls back from one person's plan to another's. Anthropic's terms let a subscriber run Claude Code in CI for their own work, but a tool other people trigger has to use an API key, so a run on someone's plan only ever starts when that person presses "Fix with my Claude plan" (or "Run the follow-up with my Claude plan") themselves. The Worker records each press, `prepare` checks for an unused one and gets the presser's id back, and each press allows one run. Nothing automatic (the queue, `/hotfix resume`, Retry, the cron, triage or follow-ups) can start one.

Triage always uses the club's triage workspace (step 2), since it runs on everyone's messages.

### Plan-only fixes

To run fixes only on leads' plans: connect a lead's plan (below), put the area on `risk: ask`, and leave `ANTHROPIC_API_KEY` out of the Worker (skip that line in step 3). Ticket posts then show Not a bug and Fix with my Claude plan. Fix it anyway and Retry stay hidden, since they run on the API: pressing one on an older post sends the ticket back to the plan button with a note. Nothing on a plan run needs the Worker's key, from the press through prepare, the grant, the inputs, the screenshot uploads and publish. Publish and the watcher still need the jobs App on the target repo.

### Connect a lead's plan

1. The lead runs `/hotfix connect` in Slack. The reply is only visible to them and lists what's left to do.
2. They run `claude setup-token` on their own machine and keep the token in their password manager. Nobody else needs to see it.
3. Only if their `claude-plan-<their Slack member id>` environment is missing or isn't limited to `main`: the reply gives two `gh api` commands for an admin to run, which make it.
4. They store the token with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch` (it prompts for it), or on the environment's settings page. GitHub can't show a secret once it's saved, so nobody can read it back, admins included.
   - Setting an environment secret needs admin on the repo, so a lead who isn't an admin (everyone but the owner, while the repo is under a personal account) runs the same command with `--no-store`. It encrypts the token on their machine with the environment's public key, which anyone with read access can fetch, and prints only the result. They send that to an admin, who stores it with `gh api -X PUT repos/<owner>/nwPatch/environments/claude-plan-<id>/secrets/CLAUDE_CODE_OAUTH_TOKEN -f encrypted_value=<value> -f key_id=<the key_id from the same environment's secrets/public-key>`. Only GitHub can decrypt it. Encrypt for that environment: GitHub refuses a value encrypted with the repo's own key (422).
5. They press Check. It confirms the environment and the secret, records them as a plan owner, and posts "<@lead> connected their Claude plan." in the hotfix channel. No `wrangler.toml` edit and no redeploy.

A lead who hasn't connected a plan and presses the button gets a short note saying to run `/hotfix connect`. The environment is named only from the presser's id that `prepare` gets back from the Worker, after the id is checked against `^U[A-Z0-9]{8,12}$`; `prepare` refuses the run if the presser hasn't connected a plan (Check hasn't recorded them), since GitHub would otherwise create an empty environment for a name it doesn't know.

### Disconnect a plan

`/hotfix disconnect` lists the plans you may disconnect (a lead sees all of them, anyone else only their own), each with a Disconnect button. It removes the bot's record and replies with `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch` and a reminder to revoke the token in Claude's settings. To offboard someone, disconnect them first, since that takes effect at once. Taking them off `leads` in the target file only takes effect after the Worker redeploys, because the targets are bundled into it. Taking them out of the lead group takes effect at the Worker's next weekly read, or sooner with "Read the lead group again" in the runbook.

### What a run on a plan uses

The presser's own plan limits, and the ticket records whose plan ran it. Several runs can use the same plan at once; all fix jobs on a target, API and plan alike, are still held to 3 at a time. If a plan runs out of usage mid-run, the ticket thread says so (with the reset time when Claude Code gives one) and the ticket waits with the buttons again, so the same lead can press later or someone else can use their own plan. The dollar caps don't apply; the turn and time limits do. Claude Code talks to Anthropic directly with the token, never through the Worker. On that VM, the agent and the target's build run as a separate user with no sudo, and its traffic is limited to the hosts in the target file's `egress` list (subdomains included) plus Anthropic, the Worker, npm, GitHub and the site's own URLs (their exact hosts, without subdomains).

### What the sandbox does and doesn't stop

It stops the agent and the site's build from using sudo, from reading other processes, and from reaching any server that isn't on the allowlist. It can't read the plan token either: the token comes in on a pipe and it's in no env the agent user can read, so there's no credential for a crafted report to pull out of the agent. Names that aren't listed don't resolve, so DNS lookups are closed as a way out too.

Two of the old ways out are gone with that. Planting a key in the report and sending the token to someone else's account through Anthropic's API needed the agent to read the token, and so did writing it into the patch or the summary for publish to push. The gates and publish still refuse lines that look like a key or token (`sk-ant-`, `xoxb-` and the like).

What's left is that the allowlist works by IP, so a site sharing a listed host's IPs can still be reached, and the Fonts hosts sit on Google's shared API front ends. So read the report before you press. A token lasts until it expires (a year) or the lead steps down, and gets rotated at once if a report looks aimed at the bot, a gate refuses a token-shaped line, a machine or password manager is compromised, or a nwPatch admin leaves. The API path keeps no credential on the VM at all, which is why it stays the default.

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

The fix agent isn't part of this: it keeps going through the Worker's proxy and the Worker's own key. The fix jobs mint OIDC tokens too, for the Worker's grant, but their subjects (`repo:nwplus/nwPatch:ref:refs/heads/main`, or a `claude-plan-` environment) don't match the rule. If the repo moves again, change the rule's subject and owner id to match.
