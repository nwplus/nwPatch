import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget, loadTargets } from "@nwplus/hotfix-targets/load";
import { redoButton } from "@nwplus/hotfix-targets/shared";
import { previews } from "./adapters.ts";
import { api, github, post, react, slackUpload, type Ticket } from "./lib.ts";
import { splitMessageId } from "./publish.ts";
import { plansOn } from "./report.ts";
import { shot } from "./shot.ts";
import { defaultViewport, parseViewport } from "./viewport.ts";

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
const PREVIEW_GRACE = 15 * 60_000;
const DEPLOY_FAILED = "the deploy after the merge failed";

// Browsers only get installed when a screenshot is actually due, and only in the watch job.
let browsers = !process.env.HOTFIX_INSTALL_BROWSERS;
function ensureBrowsers() {
  if (browsers) return;
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@nwplus/hotfix-jobs",
      "exec",
      "playwright",
      "install",
      "--with-deps",
      "chromium",
      "webkit",
    ],
    { stdio: "inherit" },
  );
  browsers = true;
}

async function screenshot(url: string, t: Ticket, title: string) {
  if (!t.channel || !t.thread_ts) return;
  const out = join(mkdtempSync(join(tmpdir(), "watch-")), "shot.png");
  try {
    ensureBrowsers();
    await shot({
      url,
      viewport: parseViewport(t.viewport) ?? defaultViewport(t.device),
      section: t.section?.split(", ")[0],
      out,
      browser: t.device === "phone" ? "webkit" : "chromium",
    });
    await slackUpload(t.channel, t.thread_ts, [{ path: out, title }], title);
  } catch {
    // A missing screenshot isn't worth failing the watcher over.
  }
}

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

async function syncPr(target: Target) {
  const { prod, staging } = target.branches;
  const owner = target.repo.split("/")[0];
  const open = await github<unknown[]>(
    `/repos/${target.repo}/pulls?head=${owner}:${prod}&base=${staging}&state=open`,
  );
  if (open.length) return; // the open one picks up new commits by itself
  await github(`/repos/${target.repo}/pulls`, {
    method: "POST",
    body: {
      title: `chore: sync ${prod} into ${staging}`,
      head: prod,
      base: staging,
      body: "Hotfixes merged into prod, brought back into staging. Opened by nwPatch.",
    },
  }).catch(() => null); // nothing to sync is a 422; fine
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

// Under pr_gate none a lead opens the PR, and only the App's webhook would tell the Worker, so a
// branch the bot pushed gets its PR looked up here. Any state: the watcher may run hours later.
async function linkPr(t: Ticket, branch: string) {
  const repo = getTarget(t.target).repo;
  const [pr] = await github<{ number: number; html_url: string; created_at: string }[]>(
    `/repos/${repo}/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(branch)}&state=all`,
  );
  if (!pr) return t;
  const linked = await api<Ticket>(`/tickets/${t.id}`, {
    method: "PATCH",
    body: { pr_number: pr.number, pr_url: pr.html_url, pr_opened_at: pr.created_at },
  });
  if (t.channel && t.thread_ts)
    await post(t.channel, t.thread_ts, `PR: <${pr.html_url}|#${pr.number}>`);
  return linked;
}

// Said once per head, with GitHub's editor and, with plans on, the redo button. The head is what a
// redo builds on and what Push to the PR checks, so it comes from GitHub, never the agent's VM.
async function conflicted(t: Ticket, pr: Pr, repo: string) {
  const key = `/settings/conflict:${t.id}`;
  if ((await api<{ head: string }>(key))?.head === pr.head.sha) return;
  await api(key, { method: "PUT", body: { head: pr.head.sha } });
  if (!t.channel || !t.thread_ts) return;
  const plans = (await plansOn()).on;
  const editor = `https://github.com/${repo}/pull/${t.pr_number}/conflicts`;
  const text = `This PR conflicts with ${pr.base.ref} now. Resolve it in <${editor}|GitHub's editor>${plans ? `, or press the button to have the bot redo the fix on the latest ${pr.base.ref}` : ""}.`;
  await post(
    t.channel,
    t.thread_ts,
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
  let t = await api<Ticket>(`/tickets/${ticketId}`);
  if (t?.state === "pr_open" && t.branch && !t.pr_number) t = await linkPr(t, t.branch);
  if (!t?.pr_number) return;
  const target = getTarget(t.target);
  const area = target.areas.find((a) => a.id === t.area) ?? (target.areas[0] as Area);
  const pr = await github<Pr>(`/repos/${target.repo}/pulls/${t.pr_number}`);
  const say = (text: string) =>
    t.channel && t.thread_ts ? post(t.channel, t.thread_ts, text) : null;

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
    if (t.preview_url || !area.preview) return;
    const url = await previews[area.preview.adapter](target.repo, t.pr_number, area.preview.site);
    if (url) {
      if (!(await move(t, { preview_url: url }))) return;
      await say(`Preview: ${url}`);
      if (area.deployed_screenshots === "preview-and-live")
        await screenshot(url, t, `Preview at ${t.viewport ?? "the report's size"}`);
    } else if (
      // With an environment gate the preview waits on a lead's approval, so silence is expected.
      target.pr_gate === "none" &&
      !t.preview_warned &&
      t.pr_opened_at &&
      now - Date.parse(t.pr_opened_at) > PREVIEW_GRACE &&
      (await move(t, { preview_warned: 1 }))
    ) {
      await say(
        "No preview link after 15 minutes. The shared preview site may be out of channels (50 max), so check the PR's checks.",
      );
    }
    return;
  }

  let state = t.state;
  if (pr.merged && state === "pr_open" && (await move(t, { state: "merged" }))) {
    state = "merged";
    await say("Merged. Waiting for the deploy.");
  }
  if (state !== "merged" || !pr.merge_commit_sha || !area.deploy_workflow) return;
  if (target.phase === "promote") {
    const { merge_commit_sha: merge } = pr;
    const staged = `/settings/staged:${t.id}`;
    // Prod first, so a staging lookup that throws never holds up Live. A fix that reaches prod
    // before the watcher saw it on staging just goes live.
    if (await contains(target.repo, merge, target.branches.prod)) {
      if (!(await move(t, { state: "live", error: null }))) return;
      await say(`Live on ${area.urls.prod}`);
      if (area.deployed_screenshots !== "never") await screenshot(area.urls.prod, t, "Live");
      await syncReactions(t.message_id);
      await api(staged, { method: "DELETE" });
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
    return;
  }
  const runs = await github<{ workflow_runs: { status: string; conclusion: string | null }[] }>(
    `/repos/${target.repo}/actions/workflows/${area.deploy_workflow}/runs?branch=${encodeURIComponent(pr.base.ref)}&head_sha=${pr.merge_commit_sha}`,
  );
  const run = runs.workflow_runs[0];
  if (run?.status !== "completed") return;
  if (run.conclusion !== "success") {
    // It stays merged, so a re-run of the deploy can still mark it live. Said once.
    if (t.error !== DEPLOY_FAILED && (await move(t, { error: DEPLOY_FAILED })))
      await say(
        "The deploy after the merge failed. Re-run it in Actions, and the bot marks this live once it passes.",
      );
    return;
  }
  if (!(await move(t, { state: "live", error: null }))) return;
  const live = siteUrl(target, area);
  await say(`Live on ${live}`);
  if (area.deployed_screenshots !== "never") await screenshot(live, t, "Live");
  await syncReactions(t.message_id);
  if (target.phase === "live") await syncPr(target);
}

// Every open PR, merged ticket, and recently closed ticket with a PR, on the given target or all.
export async function due(targetId?: string) {
  const ids: string[] = [];
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
  for (const t of loadTargets().filter(
    (x) => x.phase !== "frozen" && (!targetId || x.id === targetId),
  )) {
    for (const x of await api<Ticket[]>(`/tickets?target=${t.id}`)) {
      // A pushed branch counts too: a lead may have opened its PR since.
      if (!x.pr_number && !(x.state === "pr_open" && x.branch)) continue;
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
