import type { Target } from "@nwplus/hotfix-targets";
import {
  devChannel,
  fixesOff,
  isLead,
  reporterThread,
  takesReports,
  targetForChannel,
} from "@nwplus/hotfix-targets/helpers";
import {
  canMove,
  isState,
  numbered,
  OPEN_STATES,
  pingOwner,
  slackText,
  ticketBlocks,
  ticketNumber,
} from "@nwplus/hotfix-targets/shared";
import { Hono } from "hono";
import { type Blobs, baselineKey } from "./blobs.ts";
import { canaryRoutes } from "./canary.ts";
import { type Dispatch, INSTALLATION_TOKEN } from "./github.ts";
import { grantRoutes, type OidcConfig, type ProxyConfig, verifyOidc } from "./grants.ts";
import { isMember, type Slack, safeEqual, verifyGithub, verifySlack } from "./slack.ts";
import {
  type PressKind,
  type Store,
  TICKET_FIELDS,
  type Ticket,
  type TicketPatch,
} from "./store.ts";

// Everyone in a target's Slack lead group leads it too. The group changes about once a year, so the
// cron reads it once a week, or as soon as there's no saved copy (deleting the copy is how to pick
// up a change sooner). A press never waits on Slack.
const leadGroupKey = (handle: string) => `lead_group:${handle}`;
const LEAD_GROUP_MS = 7 * 86_400_000;
type SavedGroup = { at: string; users: string[] };

export async function withGroupLeads(store: Store, targets: Target[]) {
  return Promise.all(
    targets.map(async (t) => {
      if (!t.slack.lead_group) return t;
      const saved = await store.getSetting(leadGroupKey(t.slack.lead_group));
      const users = saved ? (JSON.parse(saved) as SavedGroup).users : [];
      return { ...t, slack: { ...t.slack, leads: [...t.slack.leads, ...users] } };
    }),
  );
}

async function refreshLeadGroups(d: Deps, now: Date) {
  const due: string[] = [];
  for (const h of new Set(d.targets.flatMap((t) => t.slack.lead_group ?? []))) {
    const saved = await d.store.getSetting(leadGroupKey(h));
    const at = saved ? Date.parse((JSON.parse(saved) as SavedGroup).at) : 0;
    if (now.getTime() - at >= LEAD_GROUP_MS) due.push(h);
  }
  if (!due.length) return;
  const { usergroups = [] } = await d.slack.call<{
    usergroups?: { handle: string; users?: string[] }[];
  }>("usergroups.list", { include_users: true });
  // A group that's gone (renamed or disabled) saves no one.
  for (const h of due) {
    const users = usergroups.find((g) => g.handle === h)?.users ?? [];
    await d.store.setSetting(leadGroupKey(h), JSON.stringify({ at: now.toISOString(), users }));
  }
}

export type Deps = {
  store: Store;
  slack: Slack;
  dispatch: Dispatch;
  targets: Target[];
  secrets: {
    slackSigning: string;
    api: string;
    githubWebhook: string;
    slackToken: string;
    // The club's API key, which any lead's press can run on. Empty turns the API buttons off.
    anthropic: string;
    // The bot owner's own Claude token (setup step 8), handed only to a run they pressed for.
    plan: string;
  };
  oidc: OidcConfig;
  proxy: ProxyConfig;
  // Whose plan that is, by Slack id. Null turns the plan buttons off.
  planOwner: string | null;
  blobs: Blobs;
  defer: (p: Promise<unknown>) => void;
  fetcher?: typeof fetch;
};

type SlackFile = {
  id: string;
  name?: string;
  mimetype?: string;
  original_w?: number;
  original_h?: number;
};
type SlackMessage = {
  ts: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  files?: SlackFile[];
};

const MAX_RUNNING = 3;
const MAX_BRANCHES = 10;
const FOLLOWUP_GAP_MS = 10 * 60_000;
const HOLD_MS = 10 * 60_000;
const NOT_MEMBER = "Sorry, nwPatch only takes requests from full members of this workspace.";
const FIXES_OFF = "Fixes are off for this site right now.";
// A press on a button left on the post of a ticket that's done.
const alreadyDone = (t: Ticket) =>
  `This ticket is already ${t.state === "live" ? "live" : "closed"}.`;

const filesJson = (files: SlackFile[] = []) =>
  JSON.stringify(
    files.map((f) => ({
      id: f.id,
      name: f.name,
      mimetype: f.mimetype,
      w: f.original_w,
      h: f.original_h,
    })),
  );

const targetOf = (d: Deps, t: Pick<Ticket, "target">) => d.targets.find((x) => x.id === t.target);
const areaOf = (target: Target | undefined, t: Pick<Ticket, "area">) =>
  target?.areas.find((a) => a.id === t.area) ?? target?.areas[0];

// The channel's own target, or the only live one when a QA thread sits in a general channel.
function pickTarget(d: Deps, channel: string) {
  const own = targetForChannel(d.targets, channel);
  if (own) return own;
  const active = d.targets.filter((t) => t.phase !== "frozen");
  return active.length === 1 ? active[0] : undefined;
}

// missing_scope: a DM, which the bot can't be added to.
const notInChannel = (e: unknown) =>
  /not_in_channel|channel_not_found|missing_scope/.test(String(e));

// Eyes as soon as it's read, so nobody thinks they're ignored. Nothing waits on it or stops if it fails.
const eyes = (d: Deps, channel: string, timestamp: string) =>
  d.defer(d.slack.call("reactions.add", { channel, timestamp, name: "eyes" }).catch(() => {}));

const permalink = (d: Deps, channel: string, ts: string) =>
  d.slack.call<{ permalink?: string }>("chat.getPermalink", { channel, message_ts: ts }).then(
    (r) => r.permalink ?? null,
    () => null,
  );

// The message a ticket came from, as its id has it: channel-ts.
function sourceOf(t: Ticket) {
  const i = t.message_id.indexOf("-");
  return { channel: t.message_id.slice(0, i), ts: t.message_id.slice(i + 1) };
}

async function intake(
  d: Deps,
  channel: string,
  m: SlackMessage,
  target: string,
  source: "qa_thread" | "channel" | "shortcut",
  user: string,
  ticket: string | null = null,
) {
  const id = `${channel}-${m.ts}`;
  const fresh = await d.store.insertMessage({
    id,
    channel,
    ts: m.ts,
    thread_ts: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null,
    user,
    text: m.text ?? "",
    files: filesJson(m.files),
    target,
    source,
    ticket,
  });
  if (fresh) eyes(d, channel, m.ts);
  // A failed dispatch leaves dispatched_at empty, and the cron sends it again. So does a hold: a
  // screenshot right after its text waits for that triage, so it joins the ticket instead of
  // making another. Other people's replies never wait.
  const holdSince = new Date(Date.now() - HOLD_MS).toISOString();
  if (fresh && !(await d.store.held(id, holdSince))) {
    await d.dispatch("triage", { message_id: id });
    await d.store.markDispatched(id);
  }
  return fresh;
}

// A line in a ticket's thread, numbered when the thread holds several tickets.
async function note(
  d: Deps,
  t: Ticket,
  text: string,
  blocks?: unknown[],
  extra: Record<string, unknown> = {},
) {
  if (!t.channel || !t.thread_ts) return;
  const n = ticketNumber(await d.store.ticketsInThread(t.channel, t.thread_ts), t.id);
  const line = numbered(n, text, blocks);
  await d.slack.call("chat.postMessage", {
    channel: t.channel,
    thread_ts: t.thread_ts,
    ...pingOwner(line.text, line.blocks, d.planOwner),
    ...extra,
  });
}

// Everyone who reported this in a public channel (a duplicate's reporter too) hears how it's going in
// the thread of their own post. The card, its buttons and the talk about the fix stay with the devs.
// A ticket still on the bot's question lives in that thread itself, which gets its notes already.
async function tellReporters(d: Deps, t: Ticket, text: string) {
  const target = targetOf(d, t);
  if (!target) return;
  const also = JSON.parse(t.also || "[]") as { message_id: string }[];
  const threads = new Map<string, { channel: string; thread_ts: string }>();
  for (const id of [t.message_id, ...also.map((a) => a.message_id)]) {
    const m = await d.store.getMessage(id);
    const thread_ts = m && reporterThread(target, m);
    if (thread_ts && (m.channel !== t.channel || thread_ts !== t.thread_ts))
      threads.set(`${m.channel}-${thread_ts}`, { channel: m.channel, thread_ts });
  }
  // A post can make several tickets, so each line says which one it's about.
  const what = t.summary.length > 80 ? `${t.summary.slice(0, 79).trimEnd()}…` : t.summary;
  for (const thread of threads.values())
    await d.slack
      .call("chat.postMessage", { ...thread, text: `"${slackText(what)}": ${text}` })
      .catch((e: unknown) => console.error("reporter:", e instanceof Error ? e.message : "error"));
}

// The report's own reactions follow every ticket it made: a hammer while a fix is up for one (its PR
// stays up through a follow-up), a check once they're all done. One that closed as another ticket's
// duplicate isn't done until that one is, and its lines say when.
async function syncReactions(d: Deps, t: Ticket) {
  const all = await d.store.listTickets({ message_id: t.message_id });
  const { channel, ts } = sourceOf(t);
  const react = (method: "add" | "remove", name: string) =>
    d.slack.call(`reactions.${method}`, { channel, timestamp: ts, name }).catch(() => {});
  const up = all.some((x) => x.state === "pr_open" || (x.state === "running" && x.pr_number));
  await react(up ? "add" : "remove", "hammer_and_wrench");
  if (all.every((x) => !OPEN_STATES.includes(x.state) && !x.duplicate_of))
    await react("add", "white_check_mark");
}

const button = (text: string, action_id: string, value: string) => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id,
  value,
});

// The button the bot's owner presses to run this on their own Claude plan. Pressing it is the only way
// a subscription run starts.
export function planBlocks(text: string, value: string, kind: "fix" | "followup") {
  const label =
    kind === "fix" ? "Fix with my Claude plan" : "Run the follow-up with my Claude plan";
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        button(label, kind === "fix" ? "fix_subscription" : "followup_subscription", value),
      ],
    },
  ];
}

async function budgetState(d: Deps, target: Target) {
  const paused = (await d.store.getSetting(`paused:${target.id}`)) === "1";
  const over = (await d.store.spentToday(target.id)) >= target.budgets.per_day_usd;
  return { paused, over };
}

// Jobs holding one of a target's 3 run slots: running, or dispatched and about to.
const activeJobs = (open: Ticket[]) =>
  open.filter((t) => t.state === "running" || (t.state === "queued" && t.dispatched_at)).length;

// Starts queued fixes, oldest first: at most 3 running and 10 open branches per target, and none
// while paused or past today's budget unless a lead forced it. The rest wait for the next drain.
export async function drainQueue(d: Deps, target: Target) {
  const open = await d.store.listTickets({ target: target.id, open: true });
  const { paused, over } = await budgetState(d, target);
  let active = activeJobs(open);
  let branches = open.filter(
    (t) => t.branch && ["running", "pr_open", "merged"].includes(t.state),
  ).length;
  // Subscription tickets never start from here: only the owner's own press dispatches those. Nor
  // does anything in an area whose fixes are off.
  for (const t of open.filter(
    (x) =>
      x.state === "queued" &&
      !x.dispatched_at &&
      x.auth !== "subscription" &&
      !fixesOff(target, x.area),
  )) {
    // The API path can't run: with a plan set up, the ticket waits with its button instead. That
    // takes no run slot, so it happens before the limits below.
    const key = !!d.secrets.anthropic;
    if ((!key || (over && !t.force)) && d.planOwner) {
      const text = key
        ? "Today's budget is used up, so this waits for a person."
        : "The bot has no API key, so this waits for Fix with my Claude plan.";
      await d.store.updateTicket(t.id, { state: "routed" });
      await note(d, t, text, planBlocks(text, t.id, "fix"));
      continue;
    }
    if (!key) {
      await d.store.updateTicket(t.id, { state: "routed" });
      await note(d, t, "The bot has no API key and no plan set up, so this waits for a person.");
      continue;
    }
    if (active >= MAX_RUNNING || branches >= MAX_BRANCHES) break;
    if (!t.force && (paused || over)) continue;
    await d.dispatch("fix", { ticket_id: t.id, target: target.id });
    await d.store.updateTicket(t.id, { dispatched_at: new Date().toISOString() });
    active++;
    if (!t.branch) branches++;
  }
}

// One follow-up per ticket every 10 minutes, never while one runs, never while paused or past budget.
// The latest reply waits as pending and goes out when allowed (the agent reads the whole thread anyway).
async function tryFollowup(d: Deps, t: Ticket) {
  const pending = await d.store.getSetting(`followup_pending:${t.id}`);
  const target = targetOf(d, t);
  if (!pending || !target || t.state !== "pr_open" || fixesOff(target, t.area)) return null;
  // A fix made on the owner's plan only follows up on their own press.
  if (t.auth === "subscription") return "plan";
  const { paused, over } = await budgetState(d, target);
  if (paused) return "paused";
  if (over) return "budget";
  const last = Number((await d.store.getSetting(`followup_at:${t.id}`)) ?? 0);
  if (Date.now() - last < FOLLOWUP_GAP_MS) return "soon";
  const open = await d.store.listTickets({ target: target.id, open: true });
  if (activeJobs(open) >= MAX_RUNNING) return "busy";
  await d.dispatch("followup", { ticket_id: t.id, ts: pending, target: target.id });
  await d.store.setSetting(`followup_at:${t.id}`, String(Date.now()));
  await d.store.deleteSetting(`followup_pending:${t.id}`);
  return "started";
}

// The waiting reply on a plan-made fix gets the button the plan's owner presses to run it. Once until
// they press it: later replies ride along, since the follow-up reads the whole thread.
async function askForPlan(d: Deps, t: Ticket) {
  const ts = await d.store.getSetting(`followup_pending:${t.id}`);
  if (!ts || !d.planOwner) return;
  if (await d.store.getSetting(`plan_asked:${t.id}`)) return;
  const text =
    "This fix ran on a Claude plan, so its follow-ups only start when its owner presses this.";
  await note(d, t, text, planBlocks(text, `${t.id}|${ts}`, "followup"));
  await d.store.setSetting(`plan_asked:${t.id}`, ts);
}

// What publish leaves for a plan out of usage, which it posts itself with the buttons to press again.
const PLAN_STOPS = ["usage limit", "plan token refused"];

// Everything that should happen when a ticket changes state, wherever the change came from.
// A done ticket's post keeps its summary and source link, loses its buttons, and says how it ended.
async function settlePost(d: Deps, t: Ticket, outcome: string) {
  if (!t.channel || !t.post_ts) return;
  const { channel, ts } = sourceOf(t);
  // A post in its source's own thread never had a link to it.
  const link = t.channel === channel && t.thread_ts === ts ? null : await permalink(d, channel, ts);
  // Like the post itself, so the preview card stays (and no attachments, which would replace it).
  const n = ticketNumber(await d.store.ticketsInThread(t.channel, t.thread_ts ?? ""), t.id);
  await d.slack.call("chat.update", {
    channel: t.channel,
    ts: t.post_ts,
    text: slackText(t.summary),
    blocks: ticketBlocks(t, { extra: [outcome], link, n }),
    unfurl_links: true,
  });
}

// outcome: how a ticket that's leaving the open states ended, for its post ("Closed by @x").
export async function afterChange(d: Deps, before: Ticket, after: Ticket, outcome?: string) {
  if (before.state === after.state) return;
  // A read token the fix job never took (it stopped first) is no use once the run is over.
  if (before.state === "running") await d.store.deleteSetting(`read_token:${after.id}`);
  const target = targetOf(d, after);
  // A needs_info ticket's post is the bot's question, so it stays as it was.
  const done = OPEN_STATES.includes(before.state) && !OPEN_STATES.includes(after.state);
  if (done && before.state !== "needs_info")
    await settlePost(d, after, outcome ?? (after.state === "live" ? "Live" : "Closed")).catch(
      () => null,
    );
  if (after.state === "failed") {
    const why = slackText(after.error ?? "the job failed");
    const off = !target || fixesOff(target, after.area);
    const plan = d.planOwner && !off ? planBlocks("", after.id, "fix")[1] : null;
    await note(d, after, `This one stopped: ${why}.`, [
      { type: "section", text: { type: "mrkdwn", text: `This one stopped: ${why}.` } },
      ...(plan ? [plan] : []),
      // Retry runs on the API, so it needs the Worker's key.
      ...(off || !d.secrets.anthropic
        ? []
        : [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  text: { type: "plain_text", text: "Retry" },
                  action_id: "retry",
                  value: after.id,
                },
              ],
            },
          ]),
    ]);
  }
  // The watcher closes the bot's PR with a comment.
  if (after.state === "closed" && (after.pr_number || after.branch))
    await d.dispatch("watch", { target: after.target });
  if (target && (after.state === "queued" || before.state === "running"))
    await drainQueue(d, target);
  if (before.state === "running" && after.state === "pr_open") {
    // A follow-up or redo that stopped: from publish, or a crash (prepare, the failed job, the time
    // limit), which only leaves the error.
    if (after.error && !PLAN_STOPS.includes(after.error))
      await note(d, after, `No new commit: ${slackText(after.error)}.`);
    // Asked when a run ends or a reply comes in, not by the cron or resume.
    if ((await tryFollowup(d, after)) === "plan") await askForPlan(d, after);
  }
  // The reporters last, since nothing above waits on them hearing.
  if (done || before.state === "pr_open" || after.state === "pr_open")
    await syncReactions(d, after);
  if (after.state === "claimed")
    await tellReporters(d, after, `<@${after.claimed_by}> is working on this one.`);
  if (after.state === "live")
    await tellReporters(d, after, `fixed and live on ${areaOf(target, after)?.urls.prod}.`);
  if (after.state === "closed") {
    const how = outcome ?? "Closed";
    await tellReporters(d, after, `${how.charAt(0).toLowerCase()}${how.slice(1)}.`);
  }
}

// Null when something else moved the ticket first, so there's nothing left to announce.
async function move(d: Deps, t: Ticket, patch: TicketPatch, outcome?: string) {
  const after = await d.store.updateTicket(t.id, patch, t.state);
  if (after) await afterChange(d, t, after, outcome);
  return after;
}

type MessageEvent = SlackMessage & {
  type: "message";
  channel: string;
  subtype?: string;
  bot_id?: string;
  user_team?: string;
};

// A fix is out for it, so a reply about it can go to that fix.
const hasFix = (target: Target, t: Ticket) =>
  (t.state === "pr_open" || t.state === "running") && !fixesOff(target, t.area);

// Several tickets in one thread and no word on which: asked there, and the reply waits for a pick.
async function askWhich(d: Deps, e: MessageEvent, options: { t: Ticket; label: string }[]) {
  const { user, ts, thread_ts, channel, text: reply, files } = e;
  await d.store.setSetting(
    `pick:${channel}:${ts}`,
    JSON.stringify({ user, ts, thread_ts, channel, text: reply, files }),
  );
  const text = "Which one is this about?";
  await d.slack.call("chat.postMessage", {
    channel,
    thread_ts,
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: options.map(({ t, label }) => button(label, "pick_ticket", `${t.id}:${ts}`)),
      },
    ],
  });
}

// The reply a fix's follow-up is for. One made under the report instead of in the ticket's own thread
// is linked there first, with the reply as the link's preview, so whoever has the fix sees it.
async function onFixReply(d: Deps, e: MessageEvent, t: Ticket) {
  if (e.channel !== t.channel) {
    const link = await permalink(d, e.channel, e.ts);
    const where = link ? `<${link}|under the report>` : "under the report";
    await note(d, t, `<@${e.user}> replied ${where}.`, undefined, { unfurl_links: true });
  }
  const target = targetOf(d, t);
  // No fix out yet: the run that makes one reads both threads.
  if (!target || !hasFix(target, t)) return;
  await d.store.setSetting(`followup_pending:${t.id}`, e.ts);
  const why = await tryFollowup(d, t);
  if (why === "paused")
    await note(d, t, "The bot is paused, so this follow-up waits for `/hotfix resume`.");
  if (why === "budget")
    await note(d, t, "Today's budget is used up, so this follow-up waits until tomorrow.");
  if (why === "plan") await askForPlan(d, t);
}

async function onTicketThread(d: Deps, e: MessageEvent, tickets: Ticket[]) {
  const user = e.user as string;
  const target = targetOf(d, tickets[0] as Ticket);
  if (!target) return;
  const lead = isLead(target, user);
  const live = tickets.filter((x) => OPEN_STATES.includes(x.state));
  if (live.length > 1) {
    // A number up front picks the ticket. Positions count every ticket, so a closed one keeps its number.
    const n = Number(/^\s*#?(\d{1,2})(?!\d)/.exec(e.text ?? "")?.[1]);
    const picked = tickets[n - 1];
    if (picked && OPEN_STATES.includes(picked.state)) return onTicketThread(d, e, [picked]);
    const source = await d.store.getMessage((tickets[0] as Ticket).message_id);
    if (!lead && user !== source?.user && !live.some((x) => x.claimed_by === user)) return;
    return askWhich(
      d,
      e,
      live.map((t) => ({ t, label: `${tickets.indexOf(t) + 1}. ${t.summary.slice(0, 60)}` })),
    );
  }

  // With fixes off there's no follow-up; an answer to a question still goes back through triage.
  const open = tickets.find((x) => hasFix(target, x));
  if (open) {
    const source = await d.store.getMessage(open.message_id);
    if (!lead && user !== source?.user && user !== open.claimed_by) return;
    return onFixReply(d, e, open);
  }
  // An answer to the bot's question goes back through triage, tied to the ticket it answers.
  const waiting = tickets.find((x) => x.state === "needs_info");
  if (waiting) await intake(d, e.channel, e, waiting.target, "channel", user, waiting.id);
}

// A reply under a report in a public channel. Once a fix is out, one from its reporter, whoever claimed
// it or a lead goes to that fix. False for any other, which is an answer or a new report.
async function onReportReply(d: Deps, e: MessageEvent, target: Target, thread: string) {
  const user = e.user as string;
  const theirs = (await d.store.ticketsReportedIn(e.channel, thread)).filter(
    (t) =>
      OPEN_STATES.includes(t.state) &&
      (user === t.reporter || user === t.claimed_by || isLead(target, user)),
  );
  if (!theirs.some((t) => hasFix(target, t))) return false;
  eyes(d, e.channel, e.ts);
  // No numbers here: the cards that carry them are in the dev channel.
  if (theirs.length > 1)
    await askWhich(
      d,
      e,
      theirs.map((t) => ({ t, label: t.summary.slice(0, 70) })),
    );
  else await onFixReply(d, e, theirs[0] as Ticket);
  return true;
}

async function onMessage(d: Deps, e: MessageEvent, team?: string) {
  if (e.bot_id || !e.user) return;
  if (e.subtype && e.subtype !== "file_share" && e.subtype !== "thread_broadcast") return;
  if (e.user_team && team && e.user_team !== team) return;

  const thread = e.thread_ts && e.thread_ts !== e.ts ? e.thread_ts : null;
  const target = targetForChannel(d.targets, e.channel);
  if (thread) {
    const qa = await d.store.getQaThread(e.channel, thread);
    if (qa) {
      if (targetOf(d, qa) && (await isMember(d.slack, e.user)))
        await intake(d, e.channel, e, qa.target, "qa_thread", e.user);
      return;
    }
    // In a public channel first, since a post can make both a fix that's up and a question still open
    // in this very thread.
    if (target && e.channel !== devChannel(target) && (await isMember(d.slack, e.user)))
      if (await onReportReply(d, e, target, thread)) return;
    const tickets = await d.store.ticketsInThread(e.channel, thread);
    if (tickets.some((t) => OPEN_STATES.includes(t.state))) {
      if (await isMember(d.slack, e.user)) await onTicketThread(d, e, tickets);
      return;
    }
    // In a listed channel, a reply under an ordinary post (one the bot took in) counts like a
    // QA-thread reply, even once its ticket is done: it may not be fixed after all. That leaves out
    // the bot's own posts.
    if (!target || !(await d.store.getMessage(`${e.channel}-${thread}`))) return;
  }
  // Talk in the dev channel isn't a report, unless it's the only channel.
  if (target && takesReports(target, e.channel) && (await isMember(d.slack, e.user)))
    await intake(d, e.channel, e, target.id, "channel", e.user);
}

type ReactionEvent = {
  type: "reaction_added";
  user: string;
  reaction: string;
  item: { type: string; channel: string; ts: string };
};

async function onReaction(d: Deps, e: ReactionEvent) {
  if (e.item.type !== "message") return;
  const to =
    e.reaction === "raising_hand" ? "claimed" : e.reaction === "white_check_mark" ? "closed" : null;
  if (!to) return;
  const found = await d.store.ticketsForItem(e.item.channel, e.item.ts);
  // A reaction on a ticket post means that ticket. On a source message, only if it made exactly one.
  const onPost = found.filter((t) => t.post_ts === e.item.ts);
  const candidates = (onPost.length ? onPost : found).filter(
    (t) => t.state !== to && canMove(t.state, to),
  );
  const target = candidates[0] && targetOf(d, candidates[0]);
  if (!target || !isLead(target, e.user)) return;
  if (candidates.length > 1) {
    await d.slack.call("chat.postMessage", {
      channel: e.item.channel,
      thread_ts: e.item.ts,
      text: `<@${e.user}> this message has ${candidates.length} tickets, so the bot didn't change any. React on the ticket post you mean in <#${devChannel(target)}> instead.`,
    });
    return;
  }
  const t = candidates[0] as Ticket;
  const moved = await move(
    d,
    t,
    { state: to, claimed_by: to === "claimed" ? e.user : t.claimed_by },
    to === "closed" ? `Closed by <@${e.user}>` : undefined,
  );
  if (!moved) return;
  await note(
    d,
    t,
    to === "claimed"
      ? `<@${e.user}> has this one, so the bot won't start a job.`
      : `Closed by <@${e.user}>.`,
  );
}

type Interaction = {
  type: string;
  callback_id?: string;
  user: { id: string; team_id?: string };
  team?: { id: string };
  channel: { id: string };
  message: SlackMessage;
  response_url?: string;
  actions?: { action_id: string; value: string }[];
};

const HABITS =
  "Reply in this thread with anything you spot. It helps to name the section, say phone, laptop or half screen, and attach a screenshot.";

// Guests, Slack Connect people and bots get a polite no on every command, shortcut and button.
async function allowed(d: Deps, p: Pick<Interaction, "user" | "team">) {
  if (p.user.team_id && p.team?.id && p.user.team_id !== p.team.id) return false;
  return isMember(d.slack, p.user.id);
}

async function canRead(d: Deps, channel: string, ts: string) {
  try {
    await d.slack.call("conversations.replies", { channel, ts, limit: 1 });
    return true;
  } catch (e) {
    if (notInChannel(e)) return false;
    throw e;
  }
}

async function onShortcut(d: Deps, p: Interaction, reply: (text: string) => Promise<unknown>) {
  if (!(await allowed(d, p))) return reply(NOT_MEMBER);
  const channel = p.channel.id;
  const user = p.user.id;
  if (!(await canRead(d, channel, p.message.ts)))
    return reply("Add @nwpatch to this channel first, then try again.");
  if (p.callback_id === "track_qa_thread") {
    const target = pickTarget(d, channel);
    if (!target)
      return reply(
        "This channel isn't linked to a target, so I don't know which site this thread is for.",
      );
    if (!isLead(target, user)) return reply("Only leads can track a QA thread.");
    const ts = p.message.thread_ts ?? p.message.ts;
    await d.store.addQaThread({ channel, ts, target: target.id, registered_by: user });
    await d.slack.call("chat.postMessage", {
      channel,
      thread_ts: ts,
      text: `nwPatch is watching this thread for ${target.name}. ${HABITS}`,
    });
    return reply(`Tracking this thread for ${target.name}.`);
  }
  if (p.callback_id === "send_to_hotfix_bot") {
    const parent = p.message.thread_ts;
    const qa = parent ? await d.store.getQaThread(channel, parent) : null;
    const target = qa ? d.targets.find((t) => t.id === qa.target) : pickTarget(d, channel);
    if (!target)
      return reply(
        "I couldn't tell which site this is about. Post it in that site's report channel instead.",
      );
    const fresh = await intake(
      d,
      channel,
      p.message,
      target.id,
      "shortcut",
      p.message.user ?? user,
    );
    return reply(fresh ? "Sent to nwPatch." : "nwPatch already has this message.");
  }
}

// The owner's own press, and nothing else, starts a run on their Claude plan. The press is recorded,
// the run has to claim it to get the token, and each one allows exactly one run.
async function onPlanButton(
  d: Deps,
  p: Interaction,
  action: { action_id: string; value: string },
  reply: (text: string) => Promise<unknown>,
) {
  const [id = "", ts] = action.value.split("|");
  const t = await d.store.getTicket(id);
  const target = t && targetOf(d, t);
  if (!t || !target) return reply("That ticket is gone.");
  if (!OPEN_STATES.includes(t.state)) return reply(alreadyDone(t));
  if (fixesOff(target, t.area)) return reply(FIXES_OFF);
  // Unlike Fix it anyway: with no key, plan runs are all there is.
  if ((await d.store.getSetting(`paused:${target.id}`)) === "1")
    return reply("The bot is paused, so nothing starts until `/hotfix resume`.");
  if (!d.planOwner) return reply("The bot has no Claude plan set up (setup step 8).");
  // Anthropic's terms only let a plan do its owner's own work, so nobody else can spend it.
  if (p.user.id !== d.planOwner)
    return reply(
      `This runs on <@${d.planOwner}>'s own Claude plan, so only they can press it. Open in Claude Code on the ticket's post runs it on yours.`,
    );
  // Plan runs share the target's limit of 3 fix jobs at once with API runs.
  const open = await d.store.listTickets({ target: target.id, open: true });
  if (activeJobs(open) >= MAX_RUNNING) {
    return reply(
      `${MAX_RUNNING} fixes are already running for this site. Press again when one finishes.`,
    );
  }
  // A double-click would start the same run twice, so the press that starts one holds the ticket
  // for 2 minutes. Taken after each check that only replies, so a refused press holds nothing.
  const press = `press:${t.id}`;
  const starting = async () => !(await d.store.lease(press, Date.now() + 120_000, Date.now()));
  // A job GitHub didn't take frees the ticket for the next press.
  const refused = async (what: string) => {
    await d.store.deleteSetting(press);
    return reply(
      `GitHub didn't take the job, so the ${what} didn't start. Press again in a minute.`,
    );
  };
  if (action.action_id === "followup_subscription") {
    if (t.state !== "pr_open" || !ts)
      return reply(`This ticket is ${t.state}, so there's no follow-up to run.`);
    if (await starting()) return reply("Already starting.");
    await d.store.addPress({ ticket: t.id, user: p.user.id, kind: "followup" });
    const sent = await d
      .dispatch("followup", { ticket_id: t.id, ts, target: target.id, auth: "subscription" })
      .then(
        () => true,
        () => false,
      );
    if (!sent) return refused("follow-up");
    await d.store.setSetting(`followup_at:${t.id}`, String(Date.now()));
    await d.store.deleteSetting(`followup_pending:${t.id}`);
    await d.store.deleteSetting(`plan_asked:${t.id}`);
    return note(d, t, `<@${p.user.id}> started the follow-up on their Claude plan.`);
  }
  // The watcher saw the PR conflict and kept its head, which the redo builds on.
  if (action.action_id === "redo_subscription") {
    if (t.state !== "pr_open" || !(await d.store.getSetting(`conflict:${t.id}`)))
      return reply("This PR has no conflict to redo.");
    if (await starting()) return reply("Already starting.");
    // The PR may be from a run on the API key, and prepare only claims a press for a plan ticket.
    await d.store.setAuth(t.id, "subscription");
    await d.store.addPress({ ticket: t.id, user: p.user.id, kind: "redo" });
    const sent = await d
      .dispatch("redo", { ticket_id: t.id, target: target.id, auth: "subscription" })
      .then(
        () => true,
        () => false,
      );
    if (!sent) {
      await d.store.setAuth(t.id, t.auth);
      return refused("redo");
    }
    return note(d, t, `<@${p.user.id}> started a redo on the latest base, on their Claude plan.`);
  }
  const waiting = t.state === "queued" && !t.dispatched_at;
  if (!waiting && !canMove(t.state, "queued"))
    return reply(`This ticket is ${t.state}, so there's nothing to start.`);
  if (await starting()) return reply("Already starting.");
  await d.store.setAuth(t.id, "subscription");
  await d.store.addPress({ ticket: t.id, user: p.user.id, kind: "fix" });
  // Marked dispatched first, so the queue never picks it up as an API run in between.
  const stamp = { dispatched_at: new Date().toISOString() };
  await (waiting ? d.store.updateTicket(t.id, stamp) : move(d, t, { state: "queued", ...stamp }));
  try {
    await d.dispatch("fix", { ticket_id: t.id, target: target.id, auth: "subscription" });
  } catch {
    // Left queued as dispatched, it would wait 30 minutes, and the queue never resends plan runs.
    await d.store.updateTicket(t.id, { state: t.state, dispatched_at: t.dispatched_at });
    await d.store.setAuth(t.id, t.auth);
    return refused("fix");
  }
  return note(d, t, `<@${p.user.id}> started a fix on their Claude plan.`);
}

async function onButton(d: Deps, p: Interaction, reply: (text: string) => Promise<unknown>) {
  const action = p.actions?.[0];
  // Slack reports a press on a link button too. The link did the work.
  if (!action || action.action_id === "open_claude") return;
  if (!(await allowed(d, p))) return reply(NOT_MEMBER);
  if (["fix_subscription", "followup_subscription", "redo_subscription"].includes(action.action_id))
    return onPlanButton(d, p, action, reply);
  const [id = "", ts = ""] = action.value.split(":");
  const t = await d.store.getTicket(id);
  const target = t && targetOf(d, t);
  if (!t || !target) return reply("That ticket is gone.");
  if (!OPEN_STATES.includes(t.state)) return reply(alreadyDone(t));
  const user = p.user.id;
  if (action.action_id === "pick_ticket") {
    // Kept under the channel it was asked in, which is this button's.
    const key = `pick:${p.channel.id}:${ts}`;
    const raw = await d.store.getSetting(key);
    if (!raw) return reply("That reply already went to a ticket.");
    const saved = JSON.parse(raw) as MessageEvent;
    if (user !== saved.user && !isLead(target, user))
      return reply("Only the person who wrote it or a lead can pick.");
    await d.store.deleteSetting(key);
    if (saved.channel !== t.channel) {
      await onFixReply(d, saved, t);
      return reply("Sent.");
    }
    const thread = await d.store.ticketsInThread(t.channel ?? "", t.thread_ts ?? "");
    await onTicketThread(d, saved, [t]);
    return reply(`Sent to ${thread.findIndex((x) => x.id === t.id) + 1}.`);
  }
  if (!isLead(target, user)) return reply("Only leads can do that.");

  if (action.action_id === "fix_anyway" || action.action_id === "retry") {
    if (fixesOff(target, t.area)) return reply(FIXES_OFF);
    if (!canMove(t.state, "queued"))
      return reply(`This ticket is ${t.state}, so there's nothing to start.`);
    // With no key the queue sends it back to the plan button, with its own note.
    if (d.secrets.anthropic) await note(d, t, `<@${user}> started a fix. A job is on its way.`);
    // A lead's Fix it anyway or Retry always runs on the API, even for a ticket the owner ran before.
    await d.store.setAuth(t.id, "api");
    await move(d, t, { state: "queued", force: action.action_id === "fix_anyway" ? 1 : t.force });
    return;
  }
  if (action.action_id === "not_a_bug" && canMove(t.state, "closed")) {
    const how = `Closed as not a bug by <@${user}>`;
    if (await move(d, t, { state: "closed" }, how)) await note(d, t, `${how}.`);
  }
}

async function status(d: Deps, targets: Target[]) {
  const lines: string[] = [];
  for (const t of targets) {
    const open = await d.store.listTickets({ target: t.id, open: true });
    const spent = await d.store.spentToday(t.id);
    const paused = (await d.store.getSetting(`paused:${t.id}`)) === "1";
    const counts = OPEN_STATES.map((s) => [s, open.filter((x) => x.state === s).length] as const)
      .filter(([, n]) => n)
      .map(([s, n]) => `${n} ${s}`)
      .join(", ");
    lines.push(
      `*${slackText(t.name)}* (${t.phase}${paused ? ", paused" : ""}${t.areas.every((a) => a.risk === "never") ? ", fixes off" : ""}): ${counts || "no open tickets"}. Spent today: $${spent.toFixed(2)} of $${t.budgets.per_day_usd}.`,
    );
    for (const x of open.slice(-10)) {
      lines.push(
        `• \`${x.id}\` ${x.state} · ${slackText(x.section ?? "?")} · ${slackText(x.summary)}${x.pr_url ? ` <${x.pr_url}|PR>` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

// Tickets parked while paused (or stopped by the budget) go back in the queue, oldest first.
async function resume(d: Deps, target: Target) {
  const open = await d.store.listTickets({ target: target.id, open: true });
  for (const t of open) {
    const parked =
      !fixesOff(target, t.area) &&
      ((t.state === "triaged" && t.kind === "site-bug") ||
        (t.state === "failed" && /paused|budget/.test(t.error ?? "")));
    if (parked) await d.store.updateTicket(t.id, { state: "queued" });
  }
  await drainQueue(d, target);
  for (const t of open) if (t.state === "pr_open") await tryFollowup(d, t);
}

async function command(d: Deps, text: string, user: string, channel: string) {
  if (!(await isMember(d.slack, user))) return NOT_MEMBER;
  const own = pickTarget(d, channel);
  const targets = own ? [own] : d.targets;
  const words = text.trim().toLowerCase().split(/\s+/);
  if (words[0] === "status") return status(d, targets);
  if (words[0] === "pause" || words[0] === "resume") {
    if (!own) return "Run this in one of the site's channels.";
    if (!isLead(own, user)) return "Only leads can pause the bot.";
    await d.store.setSetting(`paused:${own.id}`, words[0] === "pause" ? "1" : "0");
    if (words[0] === "pause")
      return `Paused ${own.name}. Triage still runs; no fix jobs start until \`/hotfix resume\`.`;
    d.defer(resume(d, own));
    return `Resumed ${own.name}. Anything parked while paused goes back in the queue.`;
  }
  return "Try `/hotfix status`, `/hotfix pause` or `/hotfix resume`.";
}

type Repo = { full_name?: string };

async function githubHook(d: Deps, event: string, p: Record<string, unknown>) {
  const repo = (p.repository as Repo | undefined)?.full_name;
  const targets = d.targets.filter((t) => t.repo === repo);
  if (!targets.length) return;
  const watch = (t: Target) => d.dispatch("watch", { target: t.id });

  // A push to the base can put a merged fix on staging, or make an open PR conflict.
  if (event === "workflow_run") {
    const run = p.workflow_run as {
      conclusion: string;
      head_branch: string;
      head_repository?: Repo;
    };
    // Only runs from the target repo itself: a fork's run can't mark anything live.
    if (
      p.action !== "completed" ||
      run.conclusion !== "success" ||
      run.head_repository?.full_name !== repo
    )
      return;
    for (const t of targets) {
      if (run.head_branch !== t.branches.staging && run.head_branch !== t.branches.prod) continue;
      const open = await d.store.listTickets({ target: t.id, open: true });
      if (open.some((x) => x.state === "merged" || x.state === "pr_open")) await watch(t);
    }
    return;
  }

  if (event === "pull_request") {
    const pr = p.pull_request as {
      number: number;
      head: { ref: string; repo?: Repo };
    };
    if (!pr.head.ref.startsWith("hotfix/") || pr.head.repo?.full_name !== repo) return;
    for (const t of targets) if (await d.store.ticketByPr(t.id, pr.number)) await watch(t);
  }
}

// Every 5 minutes: fail jobs past their time limit, resend lost dispatches, drain the queue and
// waiting follow-ups. Once an hour: the watcher, and old picks.
export async function tick(d: Deps, now = new Date()) {
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const hourly = now.getUTCMinutes() < 5;
  // A Slack error (no usergroups:read until the app is reinstalled) keeps the last saved copy, and
  // the next tick tries again.
  await refreshLeadGroups(d, now).catch((e: unknown) =>
    console.error("lead groups:", e instanceof Error ? e.message : "error"),
  );
  // Past the jobs' own limits (prepare, the 90-minute fix job and publish). A follow-up or redo goes
  // back to its open PR like every other crash path, and a fix gets Retry (no inputs: its prepare
  // never finished, so it's a first fix).
  for (const t of await d.store.staleRunning(ago(130 * 60_000))) {
    const { mode } = JSON.parse(t.inputs ?? "{}") as { mode?: string };
    const state = mode === "followup" || mode === "redo" ? "pr_open" : "failed";
    await move(d, t, { state, error: "the job ran past its time limit" });
  }
  for (const m of await d.store.undispatched(ago(5 * 60_000), ago(86_400_000), ago(HOLD_MS))) {
    await d.dispatch("triage", { message_id: m.id });
    await d.store.markDispatched(m.id);
  }
  // Sent but never triaged (its job failed): again 20 minutes later, 3 times at most, while it's
  // under 2 hours old. A run that finds its message already triaged stops at once.
  for (const m of await d.store.untriaged(ago(20 * 60_000), ago(2 * 3_600_000))) {
    await d.dispatch("triage", { message_id: m.id });
    await d.store.markResent(m.id);
  }
  // Past those and still untriaged: a lead hears about it once. It's already marked, so a Slack
  // error here can't hold up the rest of the tick.
  const failed = await d.store.failedTriage(ago(20 * 60_000), ago(2 * 3_600_000), ago(86_400_000));
  for (const m of failed) {
    await d.slack
      .call("reactions.add", { channel: m.channel, timestamp: m.ts, name: "warning" })
      .catch(() => {});
    const target = targetOf(d, m);
    if (!target) continue;
    const link = await permalink(d, m.channel, m.ts);
    const where = link ? `<${link}|this report>` : `a report in <#${m.channel}>`;
    const text = `Triage failed on ${where}. Can a lead take a look?`;
    await d.slack.call("chat.postMessage", { channel: devChannel(target), text }).catch(() => {});
  }
  for (const target of d.targets.filter((t) => t.phase !== "frozen")) {
    const open = await d.store.listTickets({ target: target.id, open: true });
    // Dispatched but never started (GitHub dropped it): send it again. A plan run only starts from
    // a press, so it goes back to its button instead.
    for (const t of open) {
      if (t.state === "queued" && t.dispatched_at && t.dispatched_at < ago(30 * 60_000)) {
        if (t.auth !== "subscription") {
          await d.store.updateTicket(t.id, { dispatched_at: null });
          continue;
        }
        await d.store.updateTicket(t.id, { state: "routed", dispatched_at: null });
        const text = "GitHub never started that run, so this waits for another press.";
        await note(d, t, text, planBlocks(text, t.id, "fix"));
      }
    }
    await drainQueue(d, target);
    for (const t of open) if (t.state === "pr_open") await tryFollowup(d, t);
    // The jobs App's webhooks start the watcher on merges, deploys and pushes to the base. This is for
    // the ones that never came, or a dispatch GitHub dropped: anything still out, or done with its
    // branch still there.
    if (!hourly) continue;
    const recent = await d.store.listTickets({ target: target.id, since: ago(2 * 86_400_000) });
    if (recent.some((t) => t.state === "pr_open" || t.state === "merged" || t.branch))
      await d.dispatch("watch", { target: target.id });
  }
  if (!hourly) return;
  // A reply nobody picked a ticket for in a week won't be picked now. Its key ends in the reply's ts.
  const week = now.getTime() / 1000 - 7 * 86_400;
  for (const key of await d.store.settingKeys("pick:"))
    if (Number(key.split(":")[2]) < week) await d.store.deleteSetting(key);
}

// What a job holding the API secret may read and write. Never gh_token, the JWKS or pause state.
const SETTINGS = /^(pr_closed|conflict|staged):[a-z0-9]{6}$/;
const isPressKind = (k?: string): k is PressKind => k === "fix" || k === "followup" || k === "redo";

export function createApp(d: Deps) {
  const app = new Hono();
  const fetcher = d.fetcher ?? fetch;
  const respond = (url: string | undefined) => (text: string) =>
    url
      ? fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ response_type: "ephemeral", text }),
        })
      : Promise.resolve();

  // Slack wants an answer within 3 seconds, so anything slower runs after the response.
  const slackBody = async (c: {
    req: { text(): Promise<string>; header(n: string): string | undefined };
  }) => {
    const body = await c.req.text();
    const ok = await verifySlack(
      d.secrets.slackSigning,
      body,
      c.req.header("x-slack-request-timestamp"),
      c.req.header("x-slack-signature"),
    );
    return ok ? body : null;
  };

  app.get("/", (c) => c.text("hotfix bot"));

  app.post("/slack/events", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const p = JSON.parse(body) as {
      type: string;
      challenge?: string;
      team_id?: string;
      event?: { type: string };
    };
    if (p.type === "url_verification") return c.json({ challenge: p.challenge });
    // We ack fast, so a retry after a timeout is a duplicate of a delivery that still ran. Any other
    // retry (an error on our side) is the only copy that gets in.
    if (c.req.header("x-slack-retry-reason") === "http_timeout") return c.body(null, 200);
    const e = p.event;
    if (e?.type === "message") d.defer(onMessage(d, e as MessageEvent, p.team_id));
    if (e?.type === "reaction_added") d.defer(onReaction(d, e as ReactionEvent));
    return c.body(null, 200);
  });

  app.post("/slack/interactions", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const p = JSON.parse(new URLSearchParams(body).get("payload") ?? "{}") as Interaction;
    const reply = respond(p.response_url);
    if (p.type === "message_action") d.defer(onShortcut(d, p, reply));
    if (p.type === "block_actions") d.defer(onButton(d, p, reply));
    return c.body(null, 200);
  });

  app.post("/slack/commands", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const f = new URLSearchParams(body);
    const text = await command(
      d,
      f.get("text") ?? "",
      f.get("user_id") ?? "",
      f.get("channel_id") ?? "",
    );
    return c.json({ response_type: "ephemeral", text });
  });

  app.post("/github/webhooks", async (c) => {
    const body = await c.req.text();
    if (!(await verifyGithub(d.secrets.githubWebhook, body, c.req.header("x-hub-signature-256")))) {
      return c.text("bad signature", 401);
    }
    d.defer(githubHook(d, c.req.header("x-github-event") ?? "", JSON.parse(body)));
    return c.body(null, 202);
  });

  const api = new Hono();
  api.use(async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    if (!d.secrets.api || !safeEqual(auth, `Bearer ${d.secrets.api}`))
      return c.text("unauthorized", 401);
    await next();
  });

  api.get("/messages/:id", async (c) => {
    const m = await d.store.getMessage(c.req.param("id"));
    return m ? c.json(m) : c.notFound();
  });
  api.post("/messages/:id/triaged", async (c) => {
    await d.store.markTriaged(c.req.param("id"));
    return c.body(null, 204);
  });

  api.get("/tickets", async (c) => {
    const q = c.req.query();
    return c.json(
      await d.store.listTickets({
        target: q.target,
        message_id: q.message_id,
        open: q.open === "1",
        since: q.since,
      }),
    );
  });
  // Idempotent on ticket_key: a re-run of triage gets the ticket it made last time, created: false.
  api.post("/tickets", async (c) => {
    const b = await c.req.json<Record<string, unknown>>();
    if (
      typeof b.message_id !== "string" ||
      typeof b.target !== "string" ||
      typeof b.kind !== "string"
    ) {
      return c.text("message_id, target and kind are required", 400);
    }
    if (!isState(b.state) || typeof b.summary !== "string")
      return c.text("bad state or summary", 400);
    const key = typeof b.ticket_key === "string" ? b.ticket_key : null;
    const { ticket, created } = await d.store.createTicket({
      ...pick(b),
      ticket_key: key,
      message_id: b.message_id,
      target: b.target,
      kind: b.kind,
      state: b.state,
      summary: b.summary,
    });
    const target = targetOf(d, ticket);
    if (created && ticket.state === "queued" && target) d.defer(drainQueue(d, target));
    return c.json({ ...ticket, created }, created ? 201 : 200);
  });
  api.get("/tickets/:id", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    return t ? c.json(t) : c.notFound();
  });
  api.patch("/tickets/:id", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    const b = await c.req.json<Record<string, unknown>>();
    if (b.state !== undefined && (!isState(b.state) || !canMove(t.state, b.state))) {
      return c.json({ error: `can't move ${t.state} to ${String(b.state)}`, ticket: t }, 409);
    }
    const patch = pick(b);
    const after = await d.store.updateTicket(t.id, patch, patch.state && t.state);
    if (!after) return c.json({ error: "the ticket just moved", ticket: t }, 409);
    // How a close or a go-live ended, for the ticket's post; not a stored field.
    const outcome = typeof b.outcome === "string" ? b.outcome.slice(0, 200) : undefined;
    d.defer(afterChange(d, t, after, outcome));
    return c.json(after);
  });
  // The watcher saw the fix on staging. It says so in the ticket's thread, and the reporters hear it
  // from here, like every other step.
  api.post("/tickets/:id/staged", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    const url = areaOf(targetOf(d, t), t)?.urls.staging;
    d.defer(tellReporters(d, t, `fixed on staging, ${url}. It goes live with the next release.`));
    return c.body(null, 204);
  });
  api.get("/tickets/:id/result", async (c) => {
    const r = await d.store.getResult(c.req.param("id"));
    return r === null ? c.notFound() : c.text(r);
  });
  // Written by the prepare job (trusted). The fix job reads it back with its OIDC grant.
  api.put("/tickets/:id/inputs", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    await d.store.setInputs(t.id, JSON.stringify(await c.req.json()));
    return c.body(null, 204);
  });

  // The prepare job's GitHub read token for a private target, for the fix job to pick up once.
  api.put("/tickets/:id/read-token", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    const { token } = await c.req.json<{ token?: string }>().catch(() => ({ token: undefined }));
    if (typeof token !== "string" || !INSTALLATION_TOKEN.test(token))
      return c.text("not an installation token", 400);
    if (t.state !== "running" || !d.targets.find((x) => x.id === t.target)?.private)
      return c.text("no read token for this ticket", 409);
    await d.store.setSetting(`read_token:${t.id}`, token);
    return c.body(null, 204);
  });

  // publish downloads the baselines the fix job uploaded, and clears them when it's done.
  api.get("/tickets/:id/baselines/*", async (c) => {
    const run = c.req.query("run");
    if (!run || !/^\d+$/.test(run)) return c.text("run needs digits", 400);
    const path = c.req.path.slice(c.req.path.indexOf("/baselines/") + "/baselines/".length);
    const png = await d.blobs.get(baselineKey(c.req.param("id"), run, path));
    return png ? new Response(png, { headers: { "content-type": "image/png" } }) : c.notFound();
  });
  api.delete("/tickets/:id/baselines", async (c) => {
    const run = c.req.query("run");
    if (!run || !/^\d+$/.test(run)) return c.text("run needs digits", 400);
    const prefix = `${c.req.param("id")}/${run}/`;
    for (const k of await d.blobs.list(prefix)) await d.blobs.delete(k);
    return c.body(null, 204);
  });

  // prepare asks here before a run on the owner's plan: is there an unused press of theirs for it? Its
  // OIDC token says which run is asking. The API secret is a GitHub secret, so it can't be enough to
  // claim a press for some other run.
  api.post("/tickets/:id/claim-press", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    const { jwt, kind } = await c.req.json<{ jwt?: string; kind?: string }>();
    if (t?.auth !== "subscription" || !jwt || !isPressKind(kind)) return c.text("no press", 409);
    const claims = await verifyOidc(d, jwt, d.oidc);
    if (!claims) return c.text("not a run of the ticket workflow", 409);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const owner = await d.store.claimPress(t.id, kind, String(claims.run_id), since);
    if (!owner || owner !== d.planOwner) return c.text("no press by the plan's owner", 409);
    await d.store.setPlanOwner(t.id, owner);
    return c.json({ owner });
  });

  // For the jobs that post tickets: whether the plan buttons are on and whose plan it is (they get
  // pinged), and whether the Worker holds an API key, which Fix it anyway and Retry run on.
  api.get("/plans", (c) =>
    c.json({ on: !!d.planOwner, api: !!d.secrets.anthropic, owner: d.planOwner }),
  );

  api.get("/state/:target", async (c) => {
    const id = c.req.param("target");
    const t = d.targets.find((x) => x.id === id);
    if (!t) return c.notFound();
    return c.json({
      paused: (await d.store.getSetting(`paused:${id}`)) === "1",
      spent_today: await d.store.spentToday(id),
      per_day_usd: t.budgets.per_day_usd,
    });
  });
  // With the lead group's saved members, so triage and follow-ups agree with the buttons.
  api.get("/leads/:target", (c) => {
    const t = d.targets.find((x) => x.id === c.req.param("target"));
    return t ? c.json(t.slack.leads) : c.notFound();
  });
  api.get("/settings/:key", async (c) => {
    const key = c.req.param("key");
    if (!SETTINGS.test(key)) return c.text("not readable", 403);
    const v = await d.store.getSetting(key);
    return v === null ? c.notFound() : c.json(JSON.parse(v));
  });
  api.put("/settings/:key", async (c) => {
    const key = c.req.param("key");
    if (!SETTINGS.test(key)) return c.text("not writable", 403);
    await d.store.setSetting(key, JSON.stringify(await c.req.json()));
    return c.body(null, 204);
  });
  api.delete("/settings/:key", async (c) => {
    const key = c.req.param("key");
    if (!SETTINGS.test(key)) return c.text("not writable", 403);
    await d.store.deleteSetting(key);
    return c.body(null, 204);
  });

  grantRoutes(app, d, fetcher);
  canaryRoutes(app, api, d);
  app.route("/api", api);
  return app;
}

function pick(b: Record<string, unknown>): TicketPatch {
  const out: Record<string, unknown> = {};
  for (const k of TICKET_FIELDS) {
    const v = b[k];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string" && typeof v !== "number") continue;
    out[k] = v;
  }
  return out as TicketPatch;
}
