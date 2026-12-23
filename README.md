# nwPatch

This started with HackCamp's QA thread, which got 165 replies from 25 people in a week, and the first 38 of those held 36 separate things to fix, so most of the work was reading the thread, finding the right section and working out what screen size someone meant before anyone could even start on a fix. The bot does that part. It reads the QA thread under the staging link (and the hotfix channel after launch), splits each reply into tickets, and for anything that's actually broken it writes the fix and opens it as a draft PR, and posts the before and after screenshots in the hotfix channel so a reviewer can tell at a glance if it's right.

The bot opens the PR as a draft from the repo's own template, with the Preview box unticked. A person still reviews and merges every one, and design calls (a sticky navbar, more animation, a hover hint) go to the leads in a daily digest instead of becoming code.

## Reporting

There's no template, you can post one line, a screenshot or a list of sixteen things and it will split them up. Three things do help a lot though: name the section, say phone, laptop or half screen, and attach a screenshot (a full screenshot from your phone tells it the exact screen size, a crop doesn't).

Leads have a few controls. A :raising_hand: on a report or a ticket post means you've got it and the bot won't start a job, and a :white_check_mark: closes it. Fix it anyway on a ticket starts a job for something the bot wouldn't fix by itself, and `/hotfix status`, `/hotfix pause` and `/hotfix resume` do what they say. To add a QA thread, run the Track QA thread shortcut on the post with the staging link.

## Costs

It runs on accounts the club already has: a Cloudflare Worker on the free plan, GitHub Actions in this public repo (free minutes), and the Slack app. The only real cost is Anthropic usage. Triage is a few cents for a whole thread. Platform fixes run on the bot owner's own Claude plan, so they cost the club no API money. On the API path a fix job was about 30 cents in the old local runs. Each job is capped at $3 and each day at $40, and the bot's Anthropic workspace has its own monthly limit on top of that.

## Maintainers

Mackenzie and a second maintainer (see `docs/setup.md`). Setup is in `docs/setup.md`, adding a repo is in `docs/add-a-target.md`, and pausing and key rotation are in `docs/runbook.md`.

## Working on it

Node 24, pnpm 11, Biome, tsgo and Vitest, the same as the platform monorepo, since it will probably move in there.

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

- `worker/`: the Cloudflare Worker (Slack, GitHub webhooks, ticket API, digest)
- `jobs/`: triage, the fix agent, the gate, publishing and the watcher, run by `.github/workflows/`
- `targets/`: one YAML file per repo and the schema for it
- `playbooks/`: what the fix agent is told, per ticket kind
