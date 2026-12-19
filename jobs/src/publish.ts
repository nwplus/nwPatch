import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Area, Stack, Target } from "@nwplus/hotfix-targets";
import { gatePaths } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import {
  BASELINE_MAX_BYTES,
  BASELINE_MAX_FILES,
  baselinePathOk,
  planButton,
  redoButton,
  slackText,
} from "@nwplus/hotfix-targets/shared";
import { z } from "zod";
import { gitAuthEnv } from "./checkout.ts";
import type { Inputs } from "./fix.ts";
import {
  BASELINES_CHANGED,
  CREDENTIAL,
  fileSha256,
  gate,
  inspect,
  mergeBase,
  touches,
} from "./gate.ts";
import {
  api,
  apiBytes,
  apiText,
  github,
  need,
  react,
  slack,
  type Ticket,
  threadPost,
} from "./lib.ts";
import { sizeTable } from "./pr-size.ts";
import { plansOn } from "./report.ts";

// What the fix job hands over through the Worker. It comes from the VM the agent ran on, so it's
// untrusted: validated here, gated again below, and its text filtered before it goes anywhere.
export const resultSchema = z.object({
  patch: z.string().max(256 * 1024),
  summary: z.string().max(1500),
  agent_ok: z.boolean(),
  agent_error: z.string().max(300).nullable(),
  agent_limit: z
    .object({ resets: z.string().max(100).nullable() })
    .nullable()
    .optional(),
  gate_ok: z.boolean(),
  gate_reasons: z.array(z.string().max(300)).max(30),
  shots: z.number().int().min(0).max(2).default(0),
  baselines: z
    .array(z.object({ path: z.string().max(300), sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .max(BASELINE_MAX_FILES)
    .default([]),
  baselines_ok: z.boolean().default(true),
  baselines_reason: z.string().max(300).nullable().default(null),
});
type Result = z.infer<typeof resultSchema>;

// For GitHub: no links (www., protocol-relative or full), no @mentions, no fence breaks, no em dashes.
export const prText = (s: string) =>
  s
    .replace(/—/g, "-")
    .replace(/(?:https?:)?\/\/\S+|\bwww\.\S+/gi, "(link removed)")
    .replace(/@(?=[A-Za-z0-9])/g, "@​")
    .replace(/`{3,}/g, "'''")
    .slice(0, 1500);

export function prTitle(section: string | null, summary: string) {
  const first =
    prText(summary)
      .split(/[;.\n]/)[0]
      ?.trim() ?? "";
  const short = first.length > 60 ? `${first.slice(0, 57).trimEnd()}...` : first;
  const scope = (section ?? "site").split(", ")[0]?.replace(/[^a-z0-9-]/g, "") || "site";
  return `fix(${scope}): ${short.charAt(0).toLowerCase()}${short.slice(1)}`;
}

export const PREVIEW_OFF = "- [ ] **Preview** this pull request on its own stack";

// The platform runs a PR on its own stack unless this line is unticked, and a missing line means
// run it, so a bot PR always has it, unticked.
export function previewOff(body: string) {
  const line = /^\s*[-*]\s+\[[ xX]\]\s+\*\*Preview\*\*.*$/gim;
  // ^\s* can take the blank lines above it too, and those stay.
  return line.test(body)
    ? body.replace(line, (m) => m.replace(/[^\n]*$/, PREVIEW_OFF))
    : `${body}\n\n## Preview\n\n${PREVIEW_OFF}`;
}

// The platform's template with Size, What and Evidence filled in, after each heading's comment.
// A heading it lacks goes at the end, so with no template it's the four sections, Preview last.
export function templateBody(
  template: string | null,
  o: {
    summary: string;
    ticket: Pick<Ticket, "id">;
    size: string;
    baselines: string[];
    shots: number;
  },
) {
  const n = o.baselines.length;
  const shots = o.shots
    ? "Before and after shots are in the ticket's Slack thread."
    : `No before and after shots were posted${n ? ", so the changed e2e frames under Files changed are the before and after" : ""}.`;
  // A bold Preview in the agent's text could pass for the real line, so it goes plain, however
  // many stars wrap it. Again until nothing changes, so taking some out never leaves a pair.
  let summary = prText(o.summary);
  let last: string;
  do {
    last = summary;
    summary = summary.replace(/\*{2,}(preview)\*{2,}/gi, "$1");
  } while (summary !== last);
  const sections = {
    Size: o.size,
    What: `\`\`\`text\n${summary}\n\`\`\`\n\nFrom ticket \`${o.ticket.id}\`. ${shots}`,
    Evidence: n
      ? `${n} e2e baseline${n === 1 ? "" : "s"} re-recorded in the Playwright image and checked with a second run: ${o.baselines.map((p) => `\`${p}\``).join(", ")}.`
      : "No e2e baselines changed.",
  };
  const filled = new Set<string>();
  // One pass over the template alone, so a heading in the summary is never a place to fill. Its
  // headings end in \n, so a template saved with CRLF endings gets plain ones first.
  let body = (template ?? "")
    .replace(/\r\n/g, "\n")
    .replace(
      /^## (Size|What|Evidence)[ \t]*\n(?:\s*<!--[\s\S]*?-->[ \t]*\n)?/gm,
      (m, name: keyof typeof sections) => {
        filled.add(name);
        return `${m}\n${sections[name]}\n`;
      },
    );
  for (const [name, text] of Object.entries(sections))
    if (!filled.has(name)) body = `${body.trimEnd()}\n\n## ${name}\n\n${text}\n`;
  return previewOff(body.trim());
}

function template(checkout: string) {
  for (const p of [
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
  ]) {
    if (existsSync(join(checkout, p))) return readFileSync(join(checkout, p), "utf8");
  }
  return null;
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// The e2e baselines the fix job re-recorded, from the Worker into the checkout. The list and the
// files both came by way of the agent's VM, so each is checked again here, as send and the Worker
// did. KV is eventually consistent: an upload a minute old may not show yet, so a missing one gets
// a few more reads. A wrong one doesn't, since it stays wrong. Returns why it refused, or null.
export async function addBaselines(o: {
  ticket: string;
  run: string;
  list: { path: string; sha256: string }[];
  e2e: Stack["e2e"];
  checkout: string;
  tries?: number;
  waitMs?: number;
}) {
  const { tries = 6, waitMs = 10_000 } = o;
  const max = o.e2e.max_baselines;
  if (o.list.length > max)
    return `it changes ${o.list.length} e2e baselines, more than the ${max} a bot PR may`;
  if (o.list.some((b) => !baselinePathOk(b.path, o.e2e.baselines)))
    return "a baseline file wasn't a plain PNG";
  if (new Set(o.list.map((b) => b.path)).size !== o.list.length)
    return "a baseline was listed twice";
  for (const b of o.list) {
    let png: Buffer | null = null;
    for (let i = 0; i < tries && !png; i++) {
      if (i) await new Promise((r) => setTimeout(r, waitMs));
      png = await apiBytes(`/tickets/${o.ticket}/baselines/${b.path}?run=${o.run}`);
    }
    if (!png) return "a baseline never showed up on the Worker";
    if (!png.subarray(0, 8).equals(PNG) || png.length > BASELINE_MAX_BYTES)
      return "a baseline file wasn't a plain PNG";
    if (fileSha256(png) !== b.sha256) return "a baseline changed after the fix job checked it";
    mkdirSync(dirname(join(o.checkout, b.path)), { recursive: true });
    writeFileSync(join(o.checkout, b.path), png);
  }
  if (o.list.length)
    execFileSync("git", ["add", "--", ...o.list.map((b) => b.path)], {
      cwd: o.checkout,
      stdio: "pipe",
    });
  return null;
}

// Commits go out as the App's bot user (or, on the PAT fallback, the PAT's owner), never as a
// made-up address that some stranger's GitHub account might own.
export async function identity() {
  const slug = process.env.HOTFIX_APP_SLUG;
  if (slug) {
    const login = `${slug}[bot]`;
    const u = await github<{ id: number }>(`/users/${encodeURIComponent(login)}`);
    return { name: login, email: `${u.id}+${login}@users.noreply.github.com` };
  }
  const me = await github<{ id: number; login: string }>("/user");
  return { name: me.login, email: `${me.id}+${me.login}@users.noreply.github.com` };
}

// "resets" from the run: an epoch Slack shows in each reader's own time zone, or the words Claude
// Code used (untrusted, so escaped).
export function resetText(resets: string | null) {
  const epoch = resets?.match(/^epoch:(\d{10})$/)?.[1];
  if (epoch) return ` It resets <!date^${epoch}^{date_short_pretty} at {time}|later>.`;
  return resets ? ` It resets ${slackText(resets)}.` : "";
}

// A plan out of usage isn't a failure: the ticket waits again with the buttons, so the same lead
// can press later or someone else can use their own plan.
async function planLimit(
  t: Ticket,
  target: Target,
  mode: Inputs["mode"],
  resets: string | null,
  refused = false,
) {
  await api(`/tickets/${t.id}`, {
    method: "PATCH",
    body: {
      state: mode === "fix" ? "routed" : "pr_open",
      error: refused ? "plan token refused" : "usage limit",
    },
  });
  if (!t.channel || !t.thread_ts) return;
  const { user } = t.plan_owner
    ? await slack<{ user: { real_name?: string; profile?: { display_name?: string } } }>(
        "users.info",
        { user: t.plan_owner },
      )
    : { user: {} as { real_name?: string; profile?: { display_name?: string } } };
  const name = slackText(user.profile?.display_name || user.real_name || "Someone");
  const text = refused
    ? `${name}'s Claude plan token was refused, so it has expired or been revoked. They can reconnect it (setup step 8) and press again, or use your own plan.`
    : `${name}'s Claude plan hit its usage limit.${resetText(resets)} Press again later, or use your own plan.`;
  const again =
    mode === "redo"
      ? [redoButton(t.id)]
      : mode === "followup"
        ? [
            button(
              "Run the follow-up with my Claude plan",
              "followup_subscription",
              `${t.id}|${t.thread_ts}`,
            ),
          ]
        : [
            planButton(t.id),
            // Fix it anyway runs on the API, so only while the Worker holds the agent's key.
            ...((await plansOn()).api && !target.private
              ? [button("Fix it anyway", "fix_anyway", t.id)]
              : []),
          ];
  await threadPost(t, text, [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "actions", elements: again },
  ]);
}

const button = (text: string, action_id: string, value: string) => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id,
  value,
});

export const splitMessageId = (id: string) => {
  const i = id.indexOf("-");
  return [id.slice(0, i), id.slice(i + 1)] as const;
};

// Runs on a fresh VM: applies the patch, gates it again with trusted code, then pushes. It never
// runs the patched code, so its tokens never meet anything the agent touched. Anything unexpected
// still leaves a fix where Retry reaches it, and a follow-up or redo back on its open PR.
export async function publish(ticketId: string, checkout: string) {
  try {
    await publishRun(ticketId, checkout);
  } catch (e) {
    const t = await api<Ticket>(`/tickets/${ticketId}`).catch(() => null);
    const mode = (JSON.parse(t?.inputs ?? "{}") as Partial<Inputs>).mode;
    await api(`/tickets/${ticketId}`, {
      method: "PATCH",
      body: { state: mode && mode !== "fix" ? "pr_open" : "failed", error: "publishing failed" },
    }).catch(() => null);
    throw e;
  }
}

async function publishRun(ticketId: string, checkout: string) {
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  if (!t?.inputs) return;
  const inputs = JSON.parse(t.inputs) as Inputs;
  const target = getTarget(t.target);
  // So the gate's deepening fetch reaches a private repo, with the token in git's env rather than
  // argv or .git/config.
  if (target.private) Object.assign(process.env, gitAuthEnv(need("GH_TOKEN")));
  const area = target.areas.find((a) => a.id === t.area) ?? (target.areas[0] as Area);
  const followup = inputs.mode === "followup";
  const redo = inputs.mode === "redo";
  const say = (text: string) => threadPost(t, text);

  // A lead may have claimed or closed it while the agent ran.
  if (t.state !== "running")
    return void (await say(`Not publishing: the ticket is ${t.state} now.`));
  if (!t.branch) throw new Error("ticket has no branch");

  // The Worker posts why: a failure with a Retry button, or a follow-up or redo back on its open
  // PR with No new commit. note: what the agent found, posted first so it reads before that.
  const fail = async (why: string, note = "") => {
    if (note) await say(note);
    await api(`/tickets/${t.id}`, {
      method: "PATCH",
      body: { state: followup || redo ? "pr_open" : "failed", error: why.slice(0, 300) },
    });
  };

  const raw = await apiText(`/tickets/${t.id}/result`);
  const parsed = resultSchema.safeParse(JSON.parse(raw ?? "null"));
  if (!parsed.success) return fail("the fix job didn't hand back a result");
  const result: Result = parsed.data;
  if (result.agent_limit && t.auth === "subscription")
    return planLimit(t, target, inputs.mode, result.agent_limit.resets);
  if (t.auth === "subscription" && !result.agent_ok && result.agent_error === "plan token refused")
    return planLimit(t, target, inputs.mode, null, true);
  if (!result.agent_ok) return fail(`the agent stopped (${result.agent_error ?? "unknown"})`);
  // The summary goes in Slack and the PR. A run that commits nothing posts it too, so a lead sees
  // what the agent found, like where a fix it couldn't make belongs.
  const leaks = CREDENTIAL.test(result.summary);
  const found = leaks ? "" : slackText(prText(result.summary));
  if (followup && !result.patch.trim()) {
    await api(`/tickets/${t.id}`, { method: "PATCH", body: { state: "pr_open", error: null } });
    return void (await say(found || "Nothing in the reply needed a change."));
  }
  if (!result.gate_ok) return fail(result.gate_reasons.join("; ") || "the gate failed", found);
  if (leaks) return fail("the summary looks like it holds a key or token");

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, stdio: "pipe", encoding: "utf8" });
  const patchFile = join(mkdtempSync(join(tmpdir(), "patch-")), "change.patch");
  writeFileSync(patchFile, result.patch);
  try {
    git("apply", "--index", "--binary", patchFile);
  } catch {
    return fail("the patch didn't apply");
  }
  // A follow-up's branch may hold the bot's own baselines, which stay out of the gate, and the
  // patch may not touch them.
  const exclude = [target.stack.e2e.baselines];
  if (touches(checkout, exclude)) return fail(BASELINES_CHANGED, found);
  const { changes, patch } = inspect(
    checkout,
    mergeBase(checkout, `origin/${inputs.base}`),
    exclude,
  );
  const again = gate(
    changes,
    { ...area, paths: gatePaths(target, area) },
    { patch, forbidden: new Set(inputs.hashes ?? []) },
  );
  if (!again.ok) return fail(again.reasons.join("; "), found);
  const why = result.baselines_ok
    ? await addBaselines({
        ticket: t.id,
        run: need("GITHUB_RUN_ID"),
        list: result.baselines,
        e2e: target.stack.e2e,
        checkout,
      })
    : (result.baselines_reason ?? "the e2e run didn't finish");
  if (why) return fail(why, found);
  const baselines = result.baselines.map((b) => b.path);

  const owner = target.repo.split("/")[0];
  const existing = await github<{ number: number; html_url: string }[]>(
    `/repos/${target.repo}/pulls?head=${owner}:${encodeURIComponent(t.branch)}&state=open`,
  );
  let pr = existing[0] ?? null;
  // A follow-up or redo with no open PR (merged or closed while it ran, or never linked) goes back
  // for the watcher to move on.
  if ((redo || followup) && !pr) return fail("the PR isn't open anymore");

  const who = await identity();
  git("checkout", "-B", t.branch);
  git(
    "-c",
    `user.name=${who.name}`,
    "-c",
    `user.email=${who.email}`,
    "commit",
    "-m",
    prTitle(t.section, t.summary),
  );
  // The token goes in the URL for this push only; the checkout never stored credentials. A private
  // repo's is in git's env already, and a second Authorization header gets the push refused.
  const remote = target.private
    ? `https://github.com/${target.repo}.git`
    : `https://x-access-token:${need("GH_TOKEN")}@github.com/${target.repo}.git`;
  if (redo) {
    // Only over the head the watcher saw, so a commit pushed since is never lost.
    git(
      "push",
      `--force-with-lease=refs/heads/${t.branch}:${inputs.head}`,
      remote,
      `HEAD:refs/heads/${t.branch}`,
    );
  } else if (followup) {
    git("push", remote, `HEAD:refs/heads/${t.branch}`);
  } else {
    // A retry after a half-finished publish may find the branch already there: replace it, but
    // only if it's still what we saw (a lease), so a person's commits on it are never lost.
    const seen = git("ls-remote", remote, `refs/heads/${t.branch}`).split("\t")[0]?.trim() ?? "";
    git(
      "push",
      `--force-with-lease=refs/heads/${t.branch}:${seen}`,
      remote,
      `HEAD:refs/heads/${t.branch}`,
    );
  }
  await api(`/tickets/${t.id}/baselines?run=${need("GITHUB_RUN_ID")}`, {
    method: "DELETE",
  }).catch(() => null);

  const summary = found || "Fixed.";
  const n = baselines.length;
  const reRecorded = n ? ` ${n} e2e baseline${n === 1 ? "" : "s"} re-recorded.` : "";
  // The platform's own template, with its Size table from this patch and its preview off.
  if (!pr && !followup) {
    pr = await github<{ number: number; html_url: string }>(`/repos/${target.repo}/pulls`, {
      method: "POST",
      body: {
        title: prTitle(t.section, t.summary),
        head: t.branch,
        base: inputs.base,
        draft: true,
        body: templateBody(template(checkout), {
          summary: result.summary,
          ticket: t,
          size: sizeTable(git("diff", "--numstat", "-M", `origin/${inputs.base}...HEAD`)),
          baselines,
          shots: result.shots,
        }),
      },
    });
  }
  const patchBody: Record<string, unknown> = { state: "pr_open", error: null };
  if (pr && !t.pr_number)
    Object.assign(patchBody, {
      pr_number: pr.number,
      pr_url: pr.html_url,
      pr_opened_at: new Date().toISOString(),
    });
  await api(`/tickets/${t.id}`, { method: "PATCH", body: patchBody });

  if (pr && redo) {
    await say(`${summary}\nRedone on the latest ${inputs.base} and pushed to the PR.${reRecorded}`);
  } else if (pr) {
    await say(
      `${summary}\n<${pr.html_url}|Draft PR>${followup ? " (new commit)" : ""}.${reRecorded}`,
    );
  }
  const [channel, ts] = splitMessageId(t.message_id);
  if (channel && ts) await react(channel, ts, "hammer_and_wrench");
}

if (import.meta.main) {
  const [ticketId, checkout] = process.argv.slice(2);
  if (!ticketId || !checkout) throw new Error("usage: publish.ts <ticket> <checkout>");
  try {
    await publish(ticketId, checkout);
  } catch (e) {
    // git's errors name the branch and the platform's files, and this log is public. publish()
    // has moved the ticket already. A failed lookup counts as private.
    const shown = await api<Ticket>(`/tickets/${ticketId}`)
      .then((t) => !!t && !getTarget(t.target).private)
      .catch(() => false);
    if (shown) throw e;
    console.error("publishing failed, and a private target's error stays out of this log");
    process.exit(1);
  }
}
