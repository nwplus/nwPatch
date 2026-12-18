import type { Area } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { readJson } from "./lib.ts";

const ALWAYS = [
  "api.anthropic.com",
  "registry.npmjs.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

// Every host the agent user may reach on a run on a lead's own plan, subdomains included. The area's
// own sites are "=host", that name alone: www's is the apex nwplus.io, and its subdomains include
// prod's API.
export function egressHosts(area: Area, workerUrl: string) {
  const hosts = [...ALWAYS, new URL(workerUrl).hostname, ...area.egress];
  const sites = [area.urls.staging, area.urls.prod]
    .map((u) => new URL(u).hostname)
    .filter((h) => !hosts.includes(h))
    .map((h) => `=${h}`);
  return [...new Set([...hosts, ...sites])].filter((h) => /^=?[a-z0-9.-]+$/.test(h));
}

// egress.ts <report dir>: one host a line, for scripts/agent-sandbox.sh.
if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: egress.ts <report dir>");
  const job = readJson<{ ticket: { target: string; area: string | null } }>(`${dir}/job.json`);
  const target = getTarget(job.ticket.target);
  const area = target.areas.find((a) => a.id === job.ticket.area) ?? target.areas[0];
  if (!area) throw new Error("no area");
  console.log(egressHosts(area, process.env.WORKER_URL ?? "https://invalid.example").join("\n"));
}
