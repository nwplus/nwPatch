// The platform's Size table, in its `just pr-size` format, from this patch's numstat. The bot's own
// code: publish runs nothing from the platform. A file counts under the first area it matches.
const AREAS = [
  { label: "Lockfile", review: false, match: /(^|\/)pnpm-lock\.yaml$/ },
  {
    label: "API contract + client (generated)",
    review: false,
    match: /^apps\/api\/openapi\.json$|^packages\/api-client\/src\/|\.gen\.ts$/,
  },
  { label: "Drizzle snapshots (generated)", review: false, match: /(^|\/)migrations\/meta\// },
  { label: "e2e baselines (images)", review: false, match: /^e2e\/baselines\// },
  { label: "Migrations (SQL)", review: true, match: /(^|\/)migrations\/[^/]+\.sql$/ },
  { label: "Tests", review: true, match: /\.(test|spec)\.[^/]+$|^e2e\// },
  { label: "Docs", review: true, match: /^docs\/|\.md$/ },
  {
    label: "Config and infra",
    review: true,
    match:
      /^(infra|\.github)\/|(^|\/)(package\.json|justfile|turbo\.json|biome\.json|tsconfig[^/]*\.json|vite\.config\.ts|drizzle\.config\.ts|\.env\.example)$/,
  },
  { label: "Code", review: true, match: /^/ },
];

export function sizeTable(numstat: string) {
  const rows = AREAS.map((a) => ({ ...a, files: 0, added: 0, removed: 0 }));
  for (const line of numstat.split("\n")) {
    const [added, removed, ...path] = line.split("\t");
    if (!path.length) continue;
    // -M shows a rename as dir/{old => new}/file or old => new, and it counts under the new path.
    const file = path
      .join("\t")
      .replace(/\{[^{}]* => ([^{}]*)\}/, "$1")
      .replace(/^.* => /, "")
      .replace("//", "/");
    const row = rows.find((r) => r.match.test(file));
    if (!row) continue;
    row.files += 1;
    // A binary file's counts are "-".
    row.added += Number(added) || 0;
    row.removed += Number(removed) || 0;
  }
  const n = (x: number) => x.toLocaleString("en-US");
  const total = (label: string, of: typeof rows) => {
    const sum = (k: "files" | "added" | "removed") => `**${n(of.reduce((s, r) => s + r[k], 0))}**`;
    return `| ${label} | ${sum("files")} | ${sum("added")} | ${sum("removed")} |`;
  };
  return [
    "| Area | Files | + | − |",
    "|---|---:|---:|---:|",
    ...rows
      .filter((r) => r.files)
      .map((r) => `| ${r.label} | ${n(r.files)} | ${n(r.added)} | ${n(r.removed)} |`),
    total("**Total**", rows),
    total(
      "**To review** (without generated files, lockfile and images)",
      rows.filter((r) => r.review),
    ),
  ].join("\n");
}
