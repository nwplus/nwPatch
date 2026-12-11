import { baseBranch } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { api, github, post, type Ticket } from "./lib.ts";

type Pr = { number: number; html_url: string; created_at: string };

// A lead read the diff and pressed Open the PR. GitHub's API only, with no checkout, so nothing
// from the branch runs here. The title and body are the ones publish put in the diff link's form.
// commit: the one on the post the lead read, from the button.
export async function openPr(ticketId: string, commit: string | undefined) {
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  const pull = await api<{ title: string; body: string; base?: string }>(
    `/settings/pr:${ticketId}`,
  );
  if (!t?.branch || t.state !== "pr_open" || t.pr_number || !pull) return;
  const say = (text: string) =>
    t.channel && t.thread_ts ? post(t.channel, t.thread_ts, text) : null;
  const target = getTarget(t.target);
  const repo = target.repo;
  // Someone may have opened it from the diff link before the watcher noticed.
  let [pr] = await github<Pr[]>(
    `/repos/${repo}/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(t.branch)}&state=open`,
  );
  if (!pr) {
    // Opening runs the target's workflows on the branch, so only on the code the lead read.
    const tip = await github<{ object: { sha: string } }>(
      `/repos/${repo}/git/ref/heads/${t.branch}`,
    ).then(
      (r) => r.object.sha,
      () => null,
    );
    if (tip !== commit)
      return void (await say(
        "Not opened: the branch moved since this post. Use the newest post in the thread.",
      ));
    try {
      pr = await github<Pr>(`/repos/${repo}/pulls`, {
        method: "POST",
        body: { ...pull, head: t.branch, base: pull.base ?? baseBranch(target) },
      });
    } catch (e) {
      console.error(e instanceof Error ? e.message : "opening the PR failed");
      return void (await say(
        "GitHub wouldn't open the PR. The diff link above still opens it by hand.",
      ));
    }
  }
  await api(`/tickets/${t.id}`, {
    method: "PATCH",
    body: { pr_number: pr.number, pr_url: pr.html_url, pr_opened_at: pr.created_at },
  });
  await api(`/settings/pr:${t.id}`, { method: "DELETE" });
  await say(`PR: <${pr.html_url}|#${pr.number}>`);
}

if (import.meta.main) {
  const [id, commit] = process.argv.slice(2);
  if (!id) throw new Error("usage: open.ts <ticket> <commit>");
  await openPr(id, commit);
}
