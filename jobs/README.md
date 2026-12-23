# @nwplus/hotfix-jobs

The work the Worker can't do: everything with images, models, builds and git. Each file is a step in `.github/workflows/`, run with plain `node` (Node 24 strips the types), and each step gets only the secrets it needs.

- `load.ts`: the message (re-read after edits), the 10 replies before it, its images and stills from screen recordings, and the target's open tickets.
- `triage.ts`: one small-model call that splits a message into items (kind, section, device, viewport, duplicates, lead actions). `viewport.ts` reads viewports from screenshot sizes and words.
- `report.ts`: creates tickets, posts them, applies lead decisions, answers status questions, reacts on the source.
- `fix.ts`: `prepare` (its own job, with secrets: checks the ticket and leaves its inputs in the Worker), then for the secret-free fix job `fetch` (OIDC to grant, inputs, files, what Claude Code signs in with), `agent`, `gate` and `send` (screenshots and the result go to the Worker, never a job output); `prompt.ts` builds the agent's prompt from `playbooks/`; `agent.ts` runs `claude -p`; `gate.ts` checks paths, modes, binaries, dot paths, diff and line size and copied inputs against the merge base, and runs the checks.
- `publish.ts`: the fresh-VM job that reads the result from the Worker, re-gates the patch and pushes the branch (and opens the draft PR). `watch.ts`: merges, conflicts and deploys. `adapters.ts`: the `runner` adapter.
- `model.ts`: the one model seam. In Actions, the Anthropic SDK with the triage key, or through workload identity federation once its four repo variables are set (a fresh GitHub OIDC token for every call). Otherwise the logged-in `claude` CLI.
- `shot.ts`: the screenshot tools the agent uses too.

Run alone:
- `pnpm --filter @nwplus/hotfix-jobs test` for the unit tests.

Must not import: anything in `worker/`. Only `@nwplus/hotfix-targets`, the Anthropic SDK, Playwright and zod.
