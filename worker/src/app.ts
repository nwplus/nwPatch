import type { Target } from "@nwplus/hotfix-targets";
import {
  activeLead,
  fixesOff,
  isLead,
  leadChannel,
  targetForChannel,
} from "@nwplus/hotfix-targets/helpers";
import {
  canMove,
  isState,
  OPEN_STATES,
  parseFigmaLink,
  pingOwners,
  slackText,
  ticketBlocks,
  ticketNumber,
} from "@nwplus/hotfix-targets/shared";
import { Hono } from "hono";
import { type Blobs, baselineKey } from "./blobs.ts";
import { designOf } from "./design.ts";
import { daily } from "./digest.ts";
import { type Dispatch, type EnvironmentState, GithubError, type GithubReads } from "./github.ts";
import { grantRoutes, type OidcConfig, type ProxyConfig } from "./grants.ts";
import { isMember, type Slack, safeEqual, verifyGithub, verifySlack } from "./slack.ts";
import {
  type PressKind,
  type Store,
  TICKET_FIELDS,
  type Ticket,
  type TicketPatch,
} from "./store.ts";

// The connected plans of people who still lead a target that isn't frozen.
export async function loadPlanOwners(store: Store, targets: Target[]) {
  const rows = await store.planOwnerRows();
  return rows.map((r) => r.user).filter((u) => activeLead(targets, u));
}

export type Deps = {
  store: Store;
  slack: Slack;
  dispatch: Dispatch;
  github: GithubReads;
  targets: Target[];
  secrets: {
    slackSigning: string;
    api: string;
    githubWebhook: string;
    slackToken: string;
    anthropic: string;
  };
  oidc: OidcConfig;
  proxy: ProxyConfig;
  // Slack ids of the leads who've connected their own Claude plan. Empty turns the plan buttons off.
  planOwners: string[];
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
const FIGMA_LINK = /https:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\//;
const NOT_MEMBER = "Sorry, nwPatch only takes requests from full members of this workspace.";
const FIXES_OFF = "Fixes are off for this site right now.";
// Open the PR and Push to the PR carry <ticket id>:<commit>, the commit the lead read.
const COMMIT = /^[0-9a-f]{40}$/;
const OLDER_POST = "This button is from an older post. Reply in the thread for a fresh one.";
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

// A private repo never runs on the club's key, even when the Worker holds one.
const apiOn = (d: Deps, t: Target | undefined) => !!d.secrets.anthropic && !t?.private;

// The channel's own target, or the only live one when a QA thread sits in a general channel.
function pickTarget(d: Deps, channel: string) {
  const own = targetForChannel(d.targets, channel);
  if (own) return own;
  const active = d.targets.filter((t) => t.phase !== "frozen");
  return active.length === 1 ? active[0] : undefined;
}

const notInChannel = (e: unknown) => /not_in_channel|channel_not_found/.test(String(e));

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
  // Eyes as soon as it's read, so nobody thinks they're ignored. Triage goes ahead if it fails.
  if (fresh)
    d.defer(
      d.slack.call("reactions.add", { channel, timestamp: m.ts, name: "eyes" }).catch(() => {}),
    );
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

const note = (d: Deps, t: Ticket, text: string, blocks?: unknown[]) =>
  t.channel && t.thread_ts
    ? d.slack.call("chat.postMessage", {
        channel: t.channel,
        thread_ts: t.thread_ts,
        ...pingOwners(text, blocks, d.planOwners),
      })
    : Promise.resolve();

const button = (text: string, action_id: string, value: string) => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id,
  value,
});

// A button any connected lead can press to run this on their own Claude plan. Pressing it is the
// only way a subscription run starts.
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
    // The API path can't run: with a plan owner set, the ticket waits with their button instead.
    // That takes no run slot, so it happens before the limits below.
    const noApi = !apiOn(d, target) || (over && !t.force);
    if (noApi && d.planOwners.length) {
      const text = apiOn(d, target)
        ? "Today's budget is used up, so this waits for a person."
        : "Fixes only run on a lead's Claude plan right now, so this waits for Fix with my Claude plan.";
      await d.store.updateTicket(t.id, { state: "routed" });
      await note(d, t, text, planBlocks(text, t.id, "fix"));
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
  // A fix made on a Claude plan only follows up on a connected lead's own press.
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

// The waiting reply on a plan-made fix gets the button a connected lead presses to run it.
async function askForPlan(d: Deps, t: Ticket) {
  const ts = await d.store.getSetting(`followup_pending:${t.id}`);
  if (!ts || !d.planOwners.length) return;
  const text =
    "This fix ran on a Claude plan, so its follow-ups only start when someone with a connected plan presses this.";
  await note(d, t, text, planBlocks(text, `${t.id}|${ts}`, "followup"));
}

// Everything that should happen when a ticket changes state, wherever the change came from.
// A done ticket's post keeps its summary and source link, loses its buttons, and says how it ended.
async function settlePost(d: Deps, t: Ticket, outcome: string) {
  if (!t.channel || !t.post_ts) return;
  const i = t.message_id.indexOf("-");
  const [channel, ts] = [t.message_id.slice(0, i), t.message_id.slice(i + 1)];
  // A post in its source's own thread never had a link to it.
  const link =
    t.channel === channel && t.thread_ts === ts
      ? null
      : await d.slack
          .call<{ permalink?: string }>("chat.getPermalink", { channel, message_ts: ts })
          .then(
            (r) => r.permalink ?? null,
            () => null,
          );
  // Like the post itself, so the preview card stays (and no attachments, which would replace it).
  const n = ticketNumber(await d.store.ticketsInThread(t.channel, t.thread_ts ?? ""), t.id);
  await d.slack.call("chat.update", {
    channel: t.channel,
    ts: t.post_ts,
    text: slackText(t.summary),
    blocks: ticketBlocks(t, [outcome], link, false, true, true, n),
    unfurl_links: true,
  });
}

// outcome: how a ticket that's leaving the open states ended, for its post ("Closed by @x").
export async function afterChange(d: Deps, before: Ticket, after: Ticket, outcome?: string) {
  if (before.state === after.state) return;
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
    const plan = d.planOwners.length && !off ? planBlocks("", after.id, "fix")[1] : null;
    await note(d, after, `This one stopped: ${why}.`, [
      { type: "section", text: { type: "mrkdwn", text: `This one stopped: ${why}.` } },
      ...(plan ? [plan] : []),
      // Retry runs on the API, so it needs the Worker's key.
      ...(off || !apiOn(d, target)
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
  // Asked only when a run ends: the cron and resume try follow-ups too, and would ask every time.
  if (before.state === "running" && after.state === "pr_open") {
    if ((await tryFollowup(d, after)) === "plan") await askForPlan(d, after);
  }
}

async function move(d: Deps, t: Ticket, patch: TicketPatch, outcome?: string) {
  const after = await d.store.updateTicket(t.id, patch);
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

async function onTicketThread(d: Deps, e: MessageEvent, tickets: Ticket[]) {
  const user = e.user as string;
  const t = tickets[0] as Ticket;
  const target = targetOf(d, t);
  if (!target) return;
  const lead = isLead(target, user);
  const live = tickets.filter((x) => OPEN_STATES.includes(x.state));
  if (live.length > 1) {
    // A number up front picks the ticket. Positions count every ticket, so a closed one keeps its number.
    const n = Number(/^\s*#?(\d{1,2})(?!\d)/.exec(e.text ?? "")?.[1]);
    const picked = tickets[n - 1];
    if (picked && OPEN_STATES.includes(picked.state)) return onTicketThread(d, e, [picked]);
    const source = await d.store.getMessage(t.message_id);
    if (!lead && user !== source?.user && !live.some((x) => x.claimed_by === user)) return;
    await d.store.setSetting(
      `pick:${e.channel}:${e.ts}`,
      JSON.stringify({
        user,
        ts: e.ts,
        thread_ts: e.thread_ts,
        channel: e.channel,
        text: e.text,
        files: e.files,
      }),
    );
    const text = "Which one is this about?";
    const buttons = tickets.flatMap((x, i) =>
      OPEN_STATES.includes(x.state)
        ? [button(`${i + 1}. ${x.summary.slice(0, 60)}`, "pick_ticket", `${x.id}:${e.ts}`)]
        : [],
    );
    await d.slack.call("chat.postMessage", {
      channel: e.channel,
      thread_ts: e.thread_ts,
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: buttons },
      ],
    });
    return;
  }
  const designer = lead || target.areas.some((a) => a.design?.frame_pack.uploaders.includes(user));
  if (FIGMA_LINK.test(e.text ?? "")) {
    await note(
      d,
      t,
      "The bot can't open Figma links one at a time (the free plan allows only a few reads a month). Paste the frame here as a 1x PNG instead.",
    );
  }

  // With fixes off there's no follow-up; an answer to a question still goes back through triage.
  const open = tickets.find(
    (x) => (x.state === "pr_open" || x.state === "running") && !fixesOff(target, x.area),
  );
  if (open) {
    const source = await d.store.getMessage(open.message_id);
    if (!lead && user !== source?.user && user !== open.claimed_by) return;
    await d.store.setSetting(`followup_pending:${open.id}`, e.ts);
    const why = await tryFollowup(d, open);
    if (why === "paused")
      await note(d, open, "The bot is paused, so this follow-up waits for `/hotfix resume`.");
    if (why === "budget")
      await note(d, open, "Today's budget is used up, so this follow-up waits until tomorrow.");
    if (why === "plan") await askForPlan(d, open);
    return;
  }
  // A designer's frame on a design call reruns the design check against it.
  const routed = tickets.find(
    (x) => x.state === "routed" && (x.kind === "design" || x.kind === "opinion"),
  );
  const png = e.files?.find((f) => f.mimetype === "image/png");
  if (routed && designer && png)
    return d.dispatch("recheck", { ticket_id: routed.id, file: png.id, target: target.id });
  // An answer to the bot's question goes back through triage, tied to the ticket it answers.
  const waiting = tickets.find((x) => x.state === "needs_info");
  if (waiting) await intake(d, e.channel, e, waiting.target, "channel", user, waiting.id);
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
      if (await isMember(d.slack, e.user))
        await intake(d, e.channel, e, qa.target, "qa_thread", e.user);
      return;
    }
    const tickets = await d.store.ticketsInThread(e.channel, thread);
    if (tickets.length) {
      if (await isMember(d.slack, e.user)) await onTicketThread(d, e, tickets);
      return;
    }
    // In a listed channel, a reply under an ordinary post (one the bot took in) counts like a
    // QA-thread reply. That leaves out the bot's own posts and the frame pack's thread.
    const frames =
      target &&
      (await Promise.all(target.areas.map((a) => designOf(d, target, a)))).some(
        (x) => x.thread === thread,
      );
    if (!target || frames || !(await d.store.getMessage(`${e.channel}-${thread}`))) return;
  }
  if (target && (await isMember(d.slack, e.user)))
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
      text: `<@${e.user}> this message has ${candidates.length} tickets, so the bot didn't change any. React on the ticket post you mean in the hotfix channel instead.`,
    });
    return;
  }
  const t = candidates[0] as Ticket;
  await move(
    d,
    t,
    { state: to, claimed_by: to === "claimed" ? e.user : t.claimed_by },
    to === "closed" ? `Closed by <@${e.user}>` : undefined,
  );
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
        "I couldn't tell which site this is about. Post it in the hotfix channel instead.",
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

// The owner's own press, and nothing else, starts a run on their Claude plan. The press is recorded
// so prepare can check it, and each one allows exactly one run.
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
  if (!d.planOwners.length) {
    return reply("Nobody has connected a Claude plan yet. A lead can run `/hotfix connect`.");
  }
  // Only ever the presser's own plan: no pooling, and no fallback to anyone else's.
  if (!d.planOwners.includes(p.user.id)) {
    return reply("Connect your Claude plan first: run `/hotfix connect`.");
  }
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
    return note(d, t, `<@${p.user.id}> started the follow-up on their Claude plan.`);
  }
  // The watcher saw the PR conflict and kept its head, which the redo builds on.
  if (action.action_id === "redo_subscription") {
    if (t.state !== "pr_open" || !(await d.store.getSetting(`conflict:${t.id}`)))
      return reply("This PR has no conflict to redo.");
    if (await starting()) return reply("Already starting.");
    await d.store.addPress({ ticket: t.id, user: p.user.id, kind: "redo" });
    const sent = await d
      .dispatch("redo", { ticket_id: t.id, target: target.id, auth: "subscription" })
      .then(
        () => true,
        () => false,
      );
    if (!sent) return refused("redo");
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

const TRY_AGAIN = "GitHub didn't answer, so I can't check. Try again in a minute.";
const SEE_LINE =
  "If you're sure you did it, the bot's GitHub token may not be able to see it. Ask a repo admin to check it.";
const unreadable = (e: unknown) =>
  e instanceof GithubError && (e.status === 401 || e.status === 403);
// Logs the failure (message only), and tells a missing permission from an outage.
function githubFailed(e: unknown, what: string, permission: string) {
  console.error("github:", e instanceof Error ? e.message : "error");
  if (!unreadable(e)) return TRY_AGAIN;
  return `The bot's GitHub token can't read ${what}. A repo admin needs to give it ${permission} read permission.`;
}
const planEnv = (user: string) => `claude-plan-${user}`;
const deleteLine = (d: Deps, user: string) =>
  `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env ${planEnv(user)} --repo ${d.oidc.repo}`;

type Reply = { text: string; blocks?: unknown[] };

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });

async function connect(d: Deps, user: string): Promise<string | Reply> {
  if (!activeLead(d.targets, user)) return "Only leads can connect a plan.";
  const repo = d.oidc.repo;
  const env = planEnv(user);
  let state: EnvironmentState;
  try {
    state = await d.github.environment(env);
  } catch (e) {
    return githubFailed(e, "environments", "Actions");
  }
  const steps: object[] = [
    section("*Step 1.* Make a token on your Claude plan, then copy it:\n```claude setup-token```"),
  ];
  if (state !== "main-only") {
    steps.push(
      section(
        `*Step 2* (a repo admin runs this). Makes your environment, limited to \`main\`:\n\`\`\`gh api -X PUT repos/${repo}/environments/${env} -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"\ngh api -X POST repos/${repo}/environments/${env}/deployment-branch-policies -f name=main -f type=branch\`\`\``,
      ),
    );
  }
  steps.push(
    section(
      `*Step 3.* Store it. \`gh\` asks for the token, so it never goes in Slack:\n\`\`\`gh secret set CLAUDE_CODE_OAUTH_TOKEN --env ${env} --repo ${repo}\`\`\`\nStoring an environment secret needs admin on the repo. Without admin, run the same command with \`--no-store\` and send the value it prints to an admin, or use the environment's settings page on GitHub.`,
    ),
    { type: "actions", elements: [button("Check", "plan_check", user)] },
  );
  return { text: "Connect your Claude plan. Run these, then press Check.", blocks: steps };
}

function disconnect(
  d: Deps,
  user: string,
  rows: { user: string; connected_at: string }[],
): Reply | string {
  const mine = activeLead(d.targets, user) ? rows : rows.filter((r) => r.user === user);
  if (!mine.length) return "No plans are connected.";
  const blocks = mine.flatMap((r) => [
    {
      ...section(`<@${r.user}> connected ${r.connected_at.slice(0, 10)}`),
      accessory: button("Disconnect", "plan_disconnect", r.user),
    },
  ]);
  return { text: "Connected plans.", blocks };
}

async function onPlanCheck(d: Deps, user: string, reply: (text: string) => Promise<unknown>) {
  if (!activeLead(d.targets, user)) return reply("Only leads can connect a plan.");
  const env = planEnv(user);
  let state: EnvironmentState;
  let updated: string | null = null;
  try {
    state = await d.github.environment(env);
  } catch (e) {
    return reply(githubFailed(e, "environments", "Actions"));
  }
  try {
    if (state === "main-only")
      updated = await d.github.secretUpdatedAt("CLAUDE_CODE_OAUTH_TOKEN", env);
  } catch (e) {
    return reply(githubFailed(e, "environment secrets", "Environments"));
  }
  if (state === "missing") return reply(`Step 2 isn't done: ${env} doesn't exist. ${SEE_LINE}`);
  if (state === "open") return reply(`Step 2 isn't done: ${env} isn't limited to \`main\`.`);
  if (!updated) return reply(`Step 3 isn't done: no token in ${env}. ${SEE_LINE}`);
  const isNew = await d.store.addPlanOwner(user, updated);
  await reply("Connected. Your plan can now run fixes when you press its button.");
  const channel = isNew && leadChannel(d.targets, user);
  if (channel)
    await d.slack
      .call("chat.postMessage", { channel, text: `<@${user}> connected their Claude plan.` })
      .catch((e: unknown) => console.error("plan post:", e instanceof Error ? e.message : "error"));
}

async function onPlanDisconnect(
  d: Deps,
  user: string,
  owner: string,
  reply: (text: string) => Promise<unknown>,
) {
  if (owner !== user && !activeLead(d.targets, user))
    return reply("Only leads can disconnect someone else's plan.");
  if (!(await d.store.removePlanOwner(owner))) return reply(`<@${owner}>'s plan wasn't connected.`);
  return reply(
    `Disconnected <@${owner}>. To delete the token too, run:\n\`\`\`${deleteLine(d, owner)}\`\`\`\nAnd revoke the token in your Claude settings.`,
  );
}

async function onButton(d: Deps, p: Interaction, reply: (text: string) => Promise<unknown>) {
  if (!(await allowed(d, p))) return reply(NOT_MEMBER);
  const action = p.actions?.[0];
  if (!action) return;
  if (action.action_id === "plan_check") return onPlanCheck(d, p.user.id, reply);
  if (action.action_id === "plan_disconnect")
    return onPlanDisconnect(d, p.user.id, action.value, reply);
  if (["fix_subscription", "followup_subscription", "redo_subscription"].includes(action.action_id))
    return onPlanButton(d, p, action, reply);
  const [id = "", commit = ""] = action.value.split(":");
  const t = await d.store.getTicket(id);
  const target = t && targetOf(d, t);
  if (!t || !target) return reply("That ticket is gone.");
  if (!OPEN_STATES.includes(t.state)) return reply(alreadyDone(t));
  const user = p.user.id;
  if (action.action_id === "pick_ticket") {
    // Same channel as the ticket: the reply was made in its thread.
    const key = `pick:${t.channel}:${commit}`;
    const raw = await d.store.getSetting(key);
    if (!raw) return reply("That reply already went to a ticket.");
    const saved = JSON.parse(raw) as MessageEvent;
    if (user !== saved.user && !isLead(target, user))
      return reply("Only the person who wrote it or a lead can pick.");
    await d.store.deleteSetting(key);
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
    if (apiOn(d, target)) await note(d, t, `<@${user}> started a fix. A job is on its way.`);
    // A lead's Fix it anyway or Retry always runs on the API, even for a ticket the owner ran before.
    await d.store.setAuth(t.id, "api");
    await move(d, t, { state: "queued", force: action.action_id === "fix_anyway" ? 1 : t.force });
    return;
  }
  // A follow-up that went to a side branch (pr_gate none) reaches the PR only through this press.
  if (action.action_id === "push_followup") {
    const waiting = await d.store.getSetting(`push:${t.id}`);
    if (!waiting) return reply("There's no follow-up waiting to be pushed.");
    if (!COMMIT.test(commit)) return reply(OLDER_POST);
    // The job checks again, this just answers a replaced post right away.
    if ((JSON.parse(waiting) as { commit?: string } | null)?.commit !== commit)
      return reply("A newer follow-up replaced this one. Use the newest post in the thread.");
    await d.dispatch("push_followup", { ticket_id: t.id, target: target.id, commit });
    return note(d, t, `<@${user}> is pushing the follow-up to the PR.`);
  }
  // pr_gate none: a lead who read the diff opens the PR from the thread instead of GitHub's form.
  if (action.action_id === "open_pr") {
    if (t.pr_number) return reply(`The PR is already open: <${t.pr_url}|#${t.pr_number}>.`);
    if (t.state !== "pr_open" || !(await d.store.getSetting(`pr:${t.id}`)))
      return reply("There's no PR waiting to be opened.");
    if (!COMMIT.test(commit)) return reply(OLDER_POST);
    await d.dispatch("open_pr", { ticket_id: t.id, target: target.id, commit });
    return note(d, t, `<@${user}> is opening the PR.`);
  }
  if (action.action_id === "not_a_bug" && canMove(t.state, "closed")) {
    await move(d, t, { state: "closed" }, `Closed as not a bug by <@${user}>`);
    return note(d, t, `Closed as not a bug by <@${user}>.`);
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

async function frames(d: Deps, targets: Target[]) {
  const lines: string[] = [];
  for (const t of targets) {
    const raw = await d.store.getSetting(`frames:${t.id}`);
    if (!raw) {
      lines.push(
        `*${slackText(t.name)}*: no frame pack yet. Run \`/hotfix frames refresh\` or post 1x PNGs in the frames thread.`,
      );
      continue;
    }
    const pack = JSON.parse(raw) as {
      refreshed_at: string;
      labels: Record<string, { name: string; width: number; height: number }>;
    };
    const labels = Object.entries(pack.labels)
      .map(
        ([label, f]) => `• \`${slackText(label)}\` ${slackText(f.name)} (${f.width} x ${f.height})`,
      )
      .join("\n");
    lines.push(
      `*${slackText(t.name)}*: last refreshed ${pack.refreshed_at.slice(0, 16).replace("T", " ")} UTC\n${labels}`,
    );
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

// At most one refresh run an hour, however it was asked for.
// The lease is taken here so the answer is right, the dispatch is deferred so Slack gets it in time.
// force skips an unexpired lease: a changed page can't wait an hour for its render.
async function requestRefresh(d: Deps, t: Target, force = false): Promise<boolean> {
  const key = `frames_dispatch:${t.id}`;
  if (force) await d.store.deleteSetting(key);
  if (!(await d.store.lease(key, Date.now() + 3_600_000, Date.now()))) return false;
  d.defer(
    d.dispatch("frames", { target: t.id, force }).catch(async (e: unknown) => {
      console.error("frames dispatch:", e instanceof Error ? e.message : "error");
      await d.store.deleteSetting(key);
    }),
  );
  return true;
}

async function figma(
  d: Deps,
  text: string,
  user: string,
  own: Target | undefined,
): Promise<string> {
  if (!own) return "Run this in a target's hotfix channel.";
  if (!isLead(own, user)) return "Only leads can set up Figma.";
  const areas = own.areas.filter((a) => a.design);
  if (!areas.length) return `${own.name} has no design area.`;
  // Original case: the file key is case sensitive.
  const rest = text.trim().split(/\s+/).slice(1);
  const named = areas.find((a) => a.id === rest[0]?.toLowerCase());
  const area = named ?? (areas.length === 1 ? areas[0] : undefined);
  const arg = rest
    .slice(named ? 1 : 0)
    .join(" ")
    .replace(/^<|[|>].*$/g, "");
  if (!area)
    return `Which area? Try \`/hotfix figma <area> <link>\` with one of: ${areas.map((a) => a.id).join(", ")}.`;

  let tokenAt: string | null | undefined;
  let noRead = false;
  const readToken = async () => {
    try {
      tokenAt = await d.github.secretUpdatedAt("FIGMA_TOKEN");
    } catch (e) {
      console.error("github:", e instanceof Error ? e.message : "error");
      noRead = unreadable(e);
    }
  };
  const setToken = `Make a Figma token on a club Figma account: Settings, Security, Personal access tokens, with \`file_content:read\` and \`file_metadata:read\` and the longest expiry. Then run \`gh secret set FIGMA_TOKEN --repo ${d.oidc.repo}\` and paste it.`;

  if (!arg) {
    await readToken();
    const x = await designOf(d, own, area);
    const token =
      tokenAt === undefined
        ? "couldn't check FIGMA_TOKEN"
        : tokenAt
          ? `FIGMA_TOKEN changed ${tokenAt.slice(0, 10)}`
          : "FIGMA_TOKEN isn't set";
    return `${area.id}: file ${x.file ?? "not set"}, page ${x.page ?? "not set"}, thread ${x.thread ?? "not set"}. ${token}.`;
  }

  const link = parseFigmaLink(arg);
  if (!link?.node || !/^[A-Za-z0-9_:-]+$/.test(link.node))
    return "That isn't a link to a Figma page. Copy the link to the page from Figma.";
  await readToken();
  const key = `design:${own.id}:${area.id}`;
  const before = await designOf(d, own, area);
  let thread = before.thread;
  if (!thread) {
    const post = await d.slack
      .call("chat.postMessage", {
        channel: own.slack.channels[0],
        text: "Frame pack. Pin this message; the bot keeps the frames in this thread.",
      })
      .catch(() => null);
    thread = (post as { ts?: string } | null)?.ts ?? null;
  }
  await d.store.setSetting(key, JSON.stringify({ file: link.file, page: link.node, thread }));
  const saved = `Saved ${area.id}: file ${link.file}, page ${link.node}.`;
  if (noRead)
    return `${saved} The bot's GitHub token can't read secrets, so I can't check FIGMA_TOKEN. A repo admin needs to give it Secrets read permission.`;
  if (tokenAt === undefined)
    return `${saved} Couldn't check FIGMA_TOKEN, so no refresh yet. Try again in a bit.`;
  if (!tokenAt) return `${saved} ${setToken}`;
  // A different file or page isn't re-rendered unless forced: the render check goes by the file's version.
  const changed = before.file !== link.file || before.page !== link.node;
  return (await requestRefresh(d, own, changed))
    ? `${saved} Refreshing the frame pack.`
    : `${saved} The frame pack was refreshed in the last hour.`;
}

async function command(
  d: Deps,
  text: string,
  user: string,
  channel: string,
): Promise<string | Reply> {
  if (!(await isMember(d.slack, user))) return NOT_MEMBER;
  const own = pickTarget(d, channel);
  const targets = own ? [own] : d.targets;
  const words = text.trim().toLowerCase().split(/\s+/);
  if (words[0] === "status") return status(d, targets);
  if (words[0] === "frames" && words[1] === "refresh") {
    if (!own) return "Run this in a target's hotfix channel.";
    if (!isLead(own, user)) return "Only leads can refresh the frame pack.";
    // Figma's free plan allows only a handful of renders a month.
    if (!(await d.store.lease(`frames_refresh:${own.id}`, Date.now() + 3_600_000, Date.now()))) {
      return "The frame pack was refreshed in the last hour. Try again later.";
    }
    d.defer(d.dispatch("frames", { target: own.id, force: true }));
    return "Refreshing the frame pack. The bot posts in the frames thread when it's done.";
  }
  if (words[0] === "frames") return frames(d, targets);
  if (words[0] === "figma") return figma(d, text, user, targetForChannel(d.targets, channel));
  if (words[0] === "connect") return connect(d, user);
  if (words[0] === "disconnect") return disconnect(d, user, await d.store.planOwnerRows());
  if (words[0] === "pause" || words[0] === "resume") {
    if (!own) return "Run this in a target's hotfix channel.";
    if (!isLead(own, user)) return "Only leads can pause the bot.";
    await d.store.setSetting(`paused:${own.id}`, words[0] === "pause" ? "1" : "0");
    if (words[0] === "pause")
      return `Paused ${own.name}. Triage still runs; no fix jobs start until \`/hotfix resume\`.`;
    d.defer(resume(d, own));
    return `Resumed ${own.name}. Anything parked while paused goes back in the queue.`;
  }
  return "Try `/hotfix status`, `/hotfix frames`, `/hotfix frames refresh`, `/hotfix pause`, `/hotfix resume`, `/hotfix connect`, `/hotfix disconnect` or `/hotfix figma`.";
}

type Repo = { full_name?: string };

async function githubHook(d: Deps, event: string, p: Record<string, unknown>) {
  const repo = (p.repository as Repo | undefined)?.full_name;
  const targets = d.targets.filter((t) => t.repo === repo);
  if (!targets.length) return;
  const watch = (t: Target) => d.dispatch("watch", { target: t.id });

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
      if (open.some((x) => x.state === "merged")) await watch(t);
    }
    return;
  }

  if (event === "pull_request") {
    const pr = p.pull_request as {
      number: number;
      html_url: string;
      head: { ref: string; repo?: Repo };
    };
    if (!pr.head.ref.startsWith("hotfix/") || pr.head.repo?.full_name !== repo) return;
    for (const t of targets) {
      let ticket = await d.store.ticketByPr(t.id, pr.number);
      // With pr_gate none a lead opens the PR, so the webhook is where the ticket learns its number.
      const byBranch = ticket ? null : await d.store.ticketByBranch(t.id, pr.head.ref);
      if (byBranch && !byBranch.pr_number) {
        ticket = await d.store.updateTicket(byBranch.id, {
          pr_number: pr.number,
          pr_url: pr.html_url,
          pr_opened_at: new Date().toISOString(),
        });
        await note(d, byBranch, `PR: <${pr.html_url}|#${pr.number}>`);
      }
      if (ticket) await watch(t);
    }
    return;
  }

  if (event === "issue_comment") {
    const issue = p.issue as { number: number; pull_request?: unknown };
    const author = (p.comment as { user?: { login?: string } } | undefined)?.user?.login;
    // Preview links only count from the deploy action's own comments.
    if (!issue.pull_request || author !== "github-actions[bot]") return;
    for (const t of targets) if (await d.store.ticketByPr(t.id, issue.number)) await watch(t);
  }
}

// Every 5 minutes: fail jobs past their time limit, resend lost dispatches, drain the queue and
// waiting follow-ups, and start the watcher while a fix is out. Once a day at 17:00 UTC (9am in
// Vancouver): the digest and the token reminder.
export async function tick(d: Deps, now = new Date()) {
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  // Past the jobs' own limits (prepare, a 90-minute plan run and publish). A follow-up or redo goes back to its open PR like every other crash
  // path, and a fix gets Retry (no inputs: its prepare never finished, so it's a first fix).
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
    const channel = targetOf(d, m)?.slack.channels[0];
    if (!channel) continue;
    const link = await d.slack
      .call<{ permalink?: string }>("chat.getPermalink", { channel: m.channel, message_ts: m.ts })
      .then(
        (r) => r.permalink,
        () => null,
      );
    const where = link ? `<${link}|this report>` : `a report in <#${m.channel}>`;
    const text = `Triage failed on ${where}. Can a lead take a look?`;
    await d.slack.call("chat.postMessage", { channel, text }).catch(() => {});
  }
  for (const target of d.targets.filter((t) => t.phase !== "frozen")) {
    const open = await d.store.listTickets({ target: target.id, open: true });
    // Dispatched but never started (GitHub dropped it): send it again.
    for (const t of open) {
      if (t.state === "queued" && t.dispatched_at && t.dispatched_at < ago(30 * 60_000)) {
        await d.store.updateTicket(t.id, { dispatched_at: null });
      }
    }
    await drainQueue(d, target);
    for (const t of open) if (t.state === "pr_open") await tryFollowup(d, t);
    // While a fix is out (its branch pushed, its PR open, or merged and waiting on the deploy), the
    // watcher runs from here: without the App there are no webhooks, and GitHub's cron runs late.
    if (open.some((t) => t.state === "pr_open" || t.state === "merged"))
      await d.dispatch("watch", { target: target.id });
  }
  const day = now.toISOString().slice(0, 10);
  if (now.getUTCHours() === 17 && (await d.store.getSetting("daily_at")) !== day) {
    await d.store.setSetting("daily_at", day);
    await daily(d, now);
  }
}

// What a job holding the API secret may read and write. Never gh_token, the JWKS or pause state.
const SETTINGS =
  /^(frames:[a-z0-9-]+|design:[a-z0-9-]+:[a-z0-9-]+|figma:[a-z0-9-]+:[a-z0-9-]+|(push|pr|pr_closed|conflict|staged):[a-z0-9]{6})$/;
const isPressKind = (k?: string): k is PressKind => k === "fix" || k === "followup" || k === "redo";
const LEASES = /^figma-render:[a-z0-9-]+$/;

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
    // We ack fast, so a retry means a duplicate; the first delivery already ran.
    if (c.req.header("x-slack-retry-num")) return c.body(null, 200);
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
    const r = await command(
      d,
      f.get("text") ?? "",
      f.get("user_id") ?? "",
      f.get("channel_id") ?? "",
    );
    return c.json({ response_type: "ephemeral", ...(typeof r === "string" ? { text: r } : r) });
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
    const after = await d.store.updateTicket(t.id, pick(b));
    // How a close or a go-live ended, for the ticket's post; not a stored field.
    const outcome = typeof b.outcome === "string" ? b.outcome.slice(0, 200) : undefined;
    if (after) d.defer(afterChange(d, t, after, outcome));
    return c.json(after);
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
    if (typeof token !== "string" || !/^ghs_[A-Za-z0-9_]{20,255}$/.test(token))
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

  // prepare asks here before a subscription run: is there an unused press for this, by a lead who's
  // still connected? The answer is the presser, the one plan the run may use.
  api.post("/tickets/:id/claim-press", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    const { run_id, kind } = await c.req.json<{ run_id?: string; kind?: string }>();
    if (t?.auth !== "subscription" || !run_id || !isPressKind(kind)) {
      return c.text("no press", 409);
    }
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const owner = await d.store.claimPress(t.id, kind, run_id, since);
    if (!owner || !d.planOwners.includes(owner)) return c.text("no press by a connected plan", 409);
    await d.store.setPlanOwner(t.id, owner);
    return c.json({ owner });
  });

  // For the jobs that post tickets: whether the plan buttons are on and whose they are (they get
  // pinged), and whether the Worker holds the agent's key (api), which Fix it anyway and Retry run on.
  api.get("/plans", (c) =>
    c.json({ on: d.planOwners.length > 0, api: !!d.secrets.anthropic, owners: d.planOwners }),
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
  // frames.yml holds this while it renders, so two Figma renders never run at once.
  api.post("/leases/:key", async (c) => {
    const key = c.req.param("key");
    if (!LEASES.test(key)) return c.text("no such lease", 403);
    const { seconds } = await c.req.json<{ seconds?: number }>();
    const until = Date.now() + Math.min(Math.max(Number(seconds) || 600, 60), 3600) * 1000;
    return (await d.store.lease(key, until, Date.now())) ? c.body(null, 204) : c.text("held", 409);
  });
  api.delete("/leases/:key", async (c) => {
    const key = c.req.param("key");
    if (!LEASES.test(key)) return c.text("no such lease", 403);
    await d.store.deleteSetting(key);
    return c.body(null, 204);
  });
  // A design check that wants fresher frames asks here; at most one refresh run an hour.
  api.post("/frames/refresh", async (c) => {
    const { target } = await c.req.json<{ target?: string }>();
    const t = d.targets.find((x) => x.id === target);
    if (!t) return c.notFound();
    return c.body(null, (await requestRefresh(d, t)) ? 202 : 204);
  });

  grantRoutes(app, d, fetcher);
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
