import { baseBranch } from "@nwplus/hotfix-targets/helpers";
import { getTarget, loadTargets } from "@nwplus/hotfix-targets/load";
import { api, github, type Ticket } from "./lib.ts";
import { identity } from "./publish.ts";

// Runs as its own job after the watcher: deleting a branch takes write access to the target's
// code, which the watcher never holds.
const DONE = ["merged", "live", "closed"];

type Compare = { commits: { parents: unknown[]; commit: { author: { email: string } | null } }[] };

// A 404 is a branch that's already gone (a lead may delete it after merging).
const gone = <T>(p: Promise<T>) =>
  p.catch((e: Error) => (e.message.endsWith(": 404") ? null : Promise.reject(e)));

// Done tickets that still have a branch on the target repo, from the last two days.
export async function leftovers(targetId?: string) {
  const ids: string[] = [];
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
  for (const t of loadTargets().filter(
    (x) => x.phase !== "frozen" && (!targetId || x.id === targetId),
  )) {
    for (const x of await api<Ticket[]>(`/tickets?target=${t.id}&since=${recent}`))
      if (x.branch && DONE.includes(x.state) && x.updated_at > recent) ids.push(x.id);
  }
  return ids;
}

// Never anyone's own work: the ticket's branch goes only if every commit on it is the bot's (a
// merge from the base, like GitHub's Update branch, doesn't count). A branch someone else
// committed to stays.
export async function cleanup(ticketId: string) {
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  if (!t?.branch || !DONE.includes(t.state)) return;
  const target = getTarget(t.target);
  const git = `/repos/${target.repo}/git`;
  await api(`/settings/conflict:${t.id}`, { method: "DELETE" });
  const diff = await gone(
    github<Compare>(`/repos/${target.repo}/compare/${baseBranch(target)}...${t.branch}`),
  );
  if (diff) {
    const { email } = await identity();
    if (diff.commits.some((c) => c.parents.length < 2 && c.commit.author?.email !== email)) return;
    await github(`${git}/refs/heads/${t.branch}`, { method: "DELETE" });
  }
  await api(`/tickets/${t.id}`, { method: "PATCH", body: { branch: null } });
}

if (import.meta.main) {
  const arg = process.argv[2];
  for (const id of await leftovers(arg && arg !== "all" ? arg : undefined)) {
    try {
      await cleanup(id);
    } catch (e) {
      console.error(`cleanup ${id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
}
