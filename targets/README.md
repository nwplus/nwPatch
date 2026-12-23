# @nwplus/hotfix-targets

The registry of repos the bot works on. One YAML file per repo (`*.yaml` in this folder), validated by `src/schema.ts`. A target has one or more areas (path scopes with their own risk, kinds, build and diff limits), so a monorepo has one per app. A new repo is a new file, not new code. How to write one: `docs/add-a-target.md`.

- `src/schema.ts`: the zod schema and `parseTargets` (also checks ids and channels are unique).
- `src/helpers.ts`: routing helpers (`baseBranch`, `siteUrl`, `targetForChannel`, `devChannel`, `isLead`). Type-only imports, so the Worker can use it without bundling zod.
- `src/load.ts`: reads and validates every YAML file here (Node only).
- `src/to-json.ts`: writes `worker/gen/targets.gen.json`, which the Worker bundles since it can't read files at runtime.

Run alone: `pnpm --filter @nwplus/hotfix-targets test` validates the shipped files. `pnpm --filter @nwplus/hotfix-targets json` regenerates the Worker's copy.

Must not import: anything from `worker/` or `jobs/`. Only `zod` and `yaml`.
