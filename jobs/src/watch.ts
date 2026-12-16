import type { Area } from "@nwplus/hotfix-targets";
import { getTarget, loadTargets } from "@nwplus/hotfix-targets/load";
import { redoButton } from "@nwplus/hotfix-targets/shared";
import { api, github, react, type Ticket, threadPost } from "./lib.ts";
import { splitMessageId } from "./publish.ts";
import { plansOn } from "./report.ts";

type Pr = {
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha: string | null;
  // false when it conflicts with the base, null while GitHub works it out. Unlike mergeable_state,
  // it says so for a draft too.
  mergeable: boolean | null;
  head: { sha: string };
  base: { ref: string };
};

// One source message can hold many tickets; its reaction follows all of them.
export async function syncReactions(messageId: string) {
  const tickets = await api<Ticket[]>(`/tickets?message_id=${encodeURIComponent(messageId)}`);
  const [channel, ts] = splitMessageId(messageId);
  if (!tickets.length || !channel || !ts) return;
  const anyOpen = tickets.some((t) => t.state === "pr_open");
  const done = tickets.every((t) => t.state === "live" || t.state === "closed");
  await react(channel, ts, "hammer_and_wrench", anyOpen);
  if (done) await react(channel, ts, "white_check_mark");
}

// Whether `ref` has the commit in its history. The commit is a 40-hex SHA, so only the ref needs encoding.
export async function contains(repo: string, commit: string, ref: string) {
  const { status } = await github<{ status: string }>(
    `/repos/${repo}/compare/${commit}...${encodeURIComponent(ref)}`,
  );
  return status === "ahead" || status === "identical";
}

// A state change the Worker refuses (someone else already moved it) means there's nothing to post.
async function move(t: Ticket, body: Record<string, unknown>) {
  try {
    await api(`/tickets/${t.id}`, { method: "PATCH", body });
    return true;
  } catch {
    return false;
  }
}

// Said once per head, with GitHub's editor and, with plans on, the redo button. The head is what a
// redo builds on and checks its lease against, so it comes from GitHub, never the agent's VM.
async function conflicted(t: Ticket, pr: Pr, repo: string) {
  const key = `/settings/conflict:${t.id}`;
  if ((await api<{ head: string }>(key))?.head === pr.head.sha) return;
  await api(key, { method: "PUT", body: { head: pr.head.sha } });
  if (!t.channel || !t.thread_ts) return;
  const plans = (await plansOn()).on;
  const editor = `https://github.com/${repo}/pull/${t.pr_number}/conflicts`;
  const text = `This PR conflicts with ${pr.base.ref} now. Resolve it in <${editor}|GitHub's editor>${plans ? `, or press the button to have the bot redo the fix on the latest ${pr.base.ref}` : ""}.`;
  await threadPost(
    t,
    text,
    plans
      ? [
          { type: "section", text: { type: "mrkdwn", text } },
          { type: "actions", elements: [redoButton(t.id)] },
        ]
      : undefined,
  );
}

export async function watch(ticketId: string, now = Date.now()) {
  // Fetched fresh, right before acting, so a second watcher run doesn't post the same thing again.
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  if (!t?.pr_number) return;
  const target = getTarget(t.target);
  const area = target.areas.find((a) => a.id === t.area) ?? (target.areas[0] as Area);
  const pr = await github<Pr>(`/repos/${target.repo}/pulls/${t.pr_number}`);
  const say = (text: string) => threadPost(t, text);

  // A lead closed the ticket: close the bot's PR too, and say why on it. Once, so a PR a lead
  // reopens stays open.
  if (t.state === "closed") {
    const closed = `/settings/pr_closed:${t.id}`;
    if (pr.state === "open" && !(await api(closed))) {
      await github(`/repos/${target.repo}/issues/${t.pr_number}/comments`, {
        method: "POST",
        body: {
          body: "Closing: this ticket was closed in Slack (fixed another way, claimed, or not a bug).",
        },
      });
      await github(`/repos/${target.repo}/pulls/${t.pr_number}`, {
        method: "PATCH",
        body: { state: "closed" },
      });
      await api(closed, { method: "PUT", body: { pr: t.pr_number } });
    }
    return;
  }

  if (pr.state === "closed" && !pr.merged) {
    const outcome = "Closed: the PR was closed without merging";
    if (t.state === "pr_open" && (await move(t, { state: "closed", outcome }))) {
      await say("The PR was closed without merging, so this ticket is closed.");
      await syncReactions(t.message_id);
    }
    return;
  }

  if (pr.state === "open" && t.state === "pr_open") {
    const conflict = `/settings/conflict:${t.id}`;
    if (pr.mergeable === false) await conflicted(t, pr, target.repo);
    // Cleared by a redo or a lead, so an old redo button has nothing left to do.
    else if (pr.mergeable && (await api(conflict))) await api(conflict, { method: "DELETE" });
    return;
  }

  let state = t.state;
  if (pr.merged && state === "pr_open" && (await move(t, { state: "merged" }))) {
    state = "merged";
    await say("Merged. Waiting for the deploy.");
  }
  if (state !== "merged" || !pr.merge_commit_sha || !area.deploy_workflow) return;
  const { merge_commit_sha: merge } = pr;
  const staged = `/settings/staged:${t.id}`;
  // Prod first, so a staging lookup that throws never holds up Live, and a prod lookup that throws
  // (tried again next run) doesn't hold up On staging. A fix that reaches prod before the watcher
  // saw it on staging just goes live.
  if (await contains(target.repo, merge, target.branches.prod).catch(() => false)) {
    if (!(await move(t, { state: "live", error: null }))) return;
    // Nothing reads the note once it's live, so it goes before the post a Slack error could stop.
    await api(staged, { method: "DELETE" }).catch(() => null);
    await say(`Live on ${area.urls.prod}`);
    await syncReactions(t.message_id);
    return;
  }
  // Fixes land on staging first. A person promotes prod later, so there's no deploy-failed message.
  if (await api(staged)) return;
  const [deploy] = (
    await github<{ workflow_runs: { head_sha: string }[] }>(
      `/repos/${target.repo}/actions/workflows/${area.deploy_workflow}/runs?branch=${encodeURIComponent(target.branches.staging)}&status=success&per_page=1`,
    )
  ).workflow_runs;
  if (deploy && (await contains(target.repo, merge, deploy.head_sha))) {
    await api(staged, { method: "PUT", body: { at: new Date(now).toISOString() } });
    await say(`On staging: ${area.urls.staging}`);
  }
}

// Every open PR, merged ticket, and recently closed ticket with a PR, on the given target or all.
export async function due(targetId?: string) {
  const ids: string[] = [];
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
  for (const t of loadTargets().filter(
    (x) => x.phase !== "frozen" && (!targetId || x.id === targetId),
  )) {
    for (const x of await api<Ticket[]>(`/tickets?target=${t.id}`)) {
      if (!x.pr_number) continue;
      if (
        x.state === "pr_open" ||
        x.state === "merged" ||
        (x.state === "closed" && x.updated_at > recent)
      )
        ids.push(x.id);
    }
  }
  return ids;
}

if (import.meta.main) {
  const arg = process.argv[2];
  for (const id of await due(arg && arg !== "all" ? arg : undefined)) {
    try {
      await watch(id);
    } catch (e) {
      console.error(`watch ${id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
}
