import { getTarget } from "@nwplus/hotfix-targets/load";
import { api, github, post, type Ticket } from "./lib.ts";

// What publish left for a follow-up it put on a side branch: the PR's head it built on, and its commit.
// force: a redo, built on the latest base, so it replaces the PR's branch instead of adding to it.
type Waiting = { side: string; head: string; commit: string; force?: boolean };

// A lead pressed Push to the PR. GitHub's API only, with no checkout, so nothing from either branch
// runs here. It fast-forwards the PR's branch to the bot's one follow-up commit, and refuses if the
// PR's branch moved since publish built on it, or the side branch holds anything else.
// commit: the one on the post the lead read, from the button.
export async function pushFollowup(ticketId: string, commit: string | undefined) {
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  const w = await api<Waiting>(`/settings/push:${ticketId}`);
  if (!t?.branch || !w) return;
  const say = (text: string) =>
    t.channel && t.thread_ts ? post(t.channel, t.thread_ts, text) : null;
  if (w.commit !== commit)
    return void (await say(
      "Not pushed: a newer follow-up replaced this one. Use the newest post in the thread.",
    ));
  const git = `/repos/${getTarget(t.target).repo}/git`;
  const tip = (branch: string) =>
    github<{ object: { sha: string } }>(`${git}/ref/heads/${branch}`).then(
      (r) => r.object.sha,
      () => null,
    );
  if ((await tip(t.branch)) !== w.head)
    return void (await say(
      "Not pushed: the PR's branch moved since the bot made this follow-up. Reply in the thread for a fresh one.",
    ));
  if ((await tip(w.side)) !== w.commit)
    return void (await say(
      "Not pushed: the side branch holds something other than the bot's one follow-up commit.",
    ));
  // Even a redo's replace never loses anyone's commits: the PR's head is still the one it redid.
  await github(`${git}/refs/heads/${t.branch}`, {
    method: "PATCH",
    body: { sha: w.commit, force: w.force === true },
  });
  await github(`${git}/refs/heads/${w.side}`, { method: "DELETE" }).catch(() => null);
  await api(`/settings/push:${ticketId}`, { method: "DELETE" });
  if (w.force) await api(`/settings/conflict:${ticketId}`, { method: "DELETE" });
  await say("Pushed to the PR.");
}

if (import.meta.main) {
  const [id, commit] = process.argv.slice(2);
  if (!id) throw new Error("usage: push.ts <ticket> <commit>");
  await pushFollowup(id, commit);
}
