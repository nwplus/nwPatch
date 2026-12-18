# Add a target

A new repo is a new file in `targets/`, not new code. Copy `targets/platform.yaml`, change what differs, and run `pnpm --filter @nwplus/hotfix-targets test` to validate it.

## The fields

- `id`, `name`: `hackcamp-2027`, `HackCamp 2027`. The name shows in Slack.
- `repo`, `branches`: the repo and its staging and prod branches. These end up in URLs and git refs, so the schema only takes plain characters.
- `runner`: `actions-public` is the only one built. A private repo (`private: true`) runs there too, but only on a lead's own plan press, never the API path. Its code is checked out with a one-hour read token from the jobs App, and every step that runs its code prints fixed lines only (passed or failed, counts). Nothing from the repo reaches the public log or an artifact.
- `private`: `true` for a private repo. Fixes run on plans only, so the area needs `risk: ask`, and the target's `budgets` are never used.
- `phase`: `promote` (PRs always go into staging, and the bot never promotes: the thread says "on staging" once the deploy workflow succeeds for a commit that has the fix, and "live" once `branches.prod` contains the merge commit) or `frozen` (archived; the bot replies and does nothing). There's no sync PR anymore.
- `slack.channels`: the hotfix channel first, where tickets go. Any later ones are extra intake channels, for example a dedicated QA channel. Everything posted in a listed channel goes to the model, replies under ordinary posts included, so list only dedicated QA or hotfix channels, never a general organisers channel. A channel can belong to one target only. A QA thread in any other channel is registered at runtime with the Track QA thread shortcut.
- `slack.leads`: member ids who can claim, close, pause and press Fix it anyway. Include the directors.
- `slack.lead_group`: a Slack user group's handle, like `dev` for @dev. Everyone in it leads too, on top of `leads`. The Worker reads the group once a week, since it only really changes once a year. It needs the app's `usergroups:read` scope.
- `budgets`: `per_job_usd` caps one agent run, `per_day_usd` stops new jobs for the day (triage keeps running, fixes wait for Fix it anyway).

Each `areas` entry is a path scope with its own rules. A monorepo has one per app (the platform has ten).

- `paths`: globs the fix may touch. The gate rejects anything else.
- `notes`: repo facts the agent should know that the repo's own CLAUDE.md doesn't say.
- `risk`: `auto` starts jobs by itself, `ask` waits for a lead, `never` is tickets only: no fix or follow-up job ever runs, its posts have Not a bug but no Fix it anyway, Retry or plan button, and those presses get "Fixes are off for this site right now." Claims, closes and triage work as usual. Anything touching auth, schemas or hacker data starts at `never` or `ask`. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no jobs App key (setup step 4); triage still needs the repo's triage key.
- `kinds`: which ticket kinds the area takes. Kinds it doesn't list go to the leads as opinions.
- `urls`, `deploy_workflow`: where it's deployed (https only), and which workflow file deploys the base branch (the watcher waits for it before saying it's on staging).
- `build`: the install command and the checks the gate runs.
- `stack` (required): for a monorepo whose apps need a database and several servers. `postgres` is the image (pinned by digest), port, user, password and database the fix job starts with `docker run`, so no file from the repo runs as the runner. `setup` is the commands that prepare it (copy the env file, migrate, seed), `serve` starts the dev servers, and `ready` maps each app's name to the URL that answers when it's up (the agent opens those). `generated` lists the files only a generator may change. `e2e` is the Playwright image (pinned by digest), the e2e database, the `update` and `verify` commands, the `baselines` folder, and `max_baselines`: a run that changes more than that stops and goes to the leads instead of opening a PR. The agent works against the running stack, and after the gate the bot re-records the baselines in the image and runs the flows a second time to prove they're stable.
- `egress`: the extra hosts the build and the local screenshots need on a plan run, like a font or API host the site fetches. Entries cover subdomains too. Anthropic, the Worker, npm, GitHub and the site's own URLs are always on the list. The site's URLs count by their exact host only, so an apex like `nwplus.io` doesn't open its subdomains. Don't list a platform domain (`web.app`, `vercel.app`, `github.io`, `workers.dev`), because that opens every site on it, so list the exact host instead.
- `max_diff`: the gate's file and line limits. The gate refuses every binary file, symlink, submodule, mode change and dot path. The bot's own e2e baselines reach the PR through the Worker instead (`stack.e2e`).
- `content`: where CMS content lives, which repo files hold fallback copy, and who owns it (tagged on content tickets).

## Then

1. Add the target's hotfix channel to the Slack app (invite the bot) and its leads.
2. Install the jobs App on the repo if it's a new one. The repo needs a PR template with the `- [ ] **Preview**` line, a deploy workflow, and a stack the target file can describe.
3. Commit the file and deploy the Worker (`pnpm --filter @nwplus/hotfix-worker run deploy`), since it bundles the targets when it deploys.
4. Post the season's QA thread and run Track QA thread on it.
