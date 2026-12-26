# nwPatch

A Slack bot that turns bug reports on nwPlus sites into draft PRs.

[How it works](#how-it-works) · [Reporting](#reporting) · [For leads](#for-leads) · [Costs](#costs) · [Docs](#docs) · [Working on it](#working-on-it)

This started with HackCamp's QA thread, which got 165 replies from 25 people in a week, and the first 38 of those held 36 separate things to fix, so most of the work was reading the thread, finding the right section and working out what screen size someone meant before anyone could even start on a fix. The bot does that part, and once someone gives it the go-ahead it writes the fix too.

Right now it covers the platform's web apps: nwplus.io, the portal, judging, admin, bio, sign-in and the nwHacks 2027 site.

## How it works

1. Someone posts in #nwpatching, or replies in a QA thread the bot is watching.
2. The bot splits the post into tickets, works out the app, section and screen size for each one, and posts a card for it. If there's already a ticket for the same thing, the new report gets added to that one.
3. Every card waits for a person, so nothing becomes code until someone presses a button on it. That goes for bugs and for design calls (a sticky navbar, more animation, a hover hint).
4. The agent reproduces the bug in a browser on its own copy of the platform and makes the smallest fix it can, which then has to pass the platform's own checks and e2e flows.
5. The bot opens the PR as a draft from the repo's own template, with the Preview box unticked, and posts the before and after screenshots in the ticket's thread so a reviewer can tell at a glance if it's right. A person still reviews and merges every one.
6. The thread says when the fix is on staging and when it's live. The bot never promotes anything itself, so going live waits for the next release.

## Reporting

There's no template, you can post one line, a screenshot or a list of sixteen things and it will split them up. Three things do help a lot though:

- Name the app and the section, or paste the URL.
- Say phone, laptop or half screen.
- Attach a screenshot (a full screenshot from your phone tells it the exact screen size, a crop doesn't).

If it's already posted in another channel, run the Send to nwPatch shortcut on that message. The bot has to be in the channel first (`/invite @nwpatch`).

The bot reacts to your post so you know where it's at:

| Reaction | What it means |
| --- | --- |
| :eyes: | The bot has read it. |
| :hammer_and_wrench: | A fix is up as a draft PR. |
| :white_check_mark: | Everything in your post is fixed or closed. |
| :warning: | Triage failed, so a lead has to look at it. |

If it can't tell what you mean it asks a question in the thread, so just answer there. If a fix isn't right, say what's off in the same thread and it can go back to the agent.

## For leads

Leads are everyone in `@dev` on Slack, plus the list in `targets/platform.yaml`.

| Type | Control | What it does |
| --- | --- | --- |
| Reaction | :raising_hand: on a report or a card | You've got it, and the bot won't start a job. |
| Reaction | :white_check_mark: on a report or a card | Closes the ticket. |
| Button | Fix with my Claude plan | Starts a fix on the bot owner's own Claude plan, so only they can press it. |
| Button | Open in Claude Code | Opens the ticket in Claude Code on your own plan, with the repo and the report filled in ([connecting GitHub](docs/setup.md#open-in-claude-code-for-everyone-else)). |
| Button | Not a bug | Closes the ticket as not a bug. |
| Command | `/hotfix status` | Lists the open tickets and what was spent today. |
| Command | `/hotfix pause`, `/hotfix resume` | Stops and starts fixes. Triage keeps running either way. |
| Shortcut | Track QA thread | Adds a QA thread. Run it on the post with the staging link. |

The bot doesn't follow a PR it didn't make, so if you fix something yourself, react with a :raising_hand: first and a :white_check_mark: once it's done.

## Costs

The only real cost is Anthropic usage.

| What | Runs on | Cost |
| --- | --- | --- |
| Worker | Cloudflare's free plan | $0 |
| Jobs | GitHub Actions in this public repo (free minutes) | $0 |
| Triage | The club's Anthropic key | A few cents for a whole thread |
| Fixes | The bot owner's own Claude plan | No API money |

There's no API key for fixes right now. If the Worker gets one, any lead can start a fix with Fix it anyway. On that path a fix job was about 30 cents in the old local runs, each job is capped at $3 and each day at $40, and the bot's Anthropic workspace has its own monthly limit on top of that.

## Docs

Maintained by Mackenzie.

| Doc | What's in it |
| --- | --- |
| [Setup](docs/setup.md) | The accounts, keys and Apps it needs, and what fixes run on |
| [Add a target](docs/add-a-target.md) | Adding a repo, and what each field in its file does |
| [Runbook](docs/runbook.md) | Pausing, rotating keys, the canary, and what to do when something looks stuck |

## Working on it

Node 24, pnpm 11, Biome, tsgo and Vitest, the same as the platform monorepo.

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

Changes go in as PRs, and CI runs the same checks plus the agent's sandbox on GitHub's own image. The jobs run from `main`, so a merge is enough for those, but the Worker needs a deploy to pick up a change in `worker/` or `targets/`.

| Folder | What's in it |
| --- | --- |
| [`worker/`](worker/README.md) | The Cloudflare Worker (Slack, GitHub webhooks, ticket API) |
| [`jobs/`](jobs/README.md) | Triage, the fix agent, the gate, publishing and the watcher |
| [`targets/`](targets/README.md) | One YAML file per repo and the schema for it |
| [`playbooks/`](playbooks) | What the fix agent is told, per ticket kind |
| [`scripts/`](scripts) | The sandbox the agent runs in |
| [`.github/workflows/`](.github/workflows) | What runs the jobs: `ticket` (triage and fixes), `watch` (merges and deploys), `canary` (a dry run every Monday) and `ci` |
