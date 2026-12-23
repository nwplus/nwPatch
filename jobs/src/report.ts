import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { devChannel, reporterThread } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { claudeUrl, slackText, ticketBlocks } from "@nwplus/hotfix-targets/shared";
import { api, post, react, readJson, slack, type Ticket, threadPost } from "./lib.ts";
import type { Loaded } from "./load.ts";
import type { Item, OpenTicket } from "./triage.ts";

type Triaged = {
  items: Item[];
  actions: { action: "close" | "claim"; ticket: string | null; note: string }[];
  status_question: boolean;
};
type State = { paused: boolean; spent_today: number; per_day_usd: number };

// A ticket's post unfurls its hidden source link into a preview of the reporter's message.
const PREVIEW = { unfurl_links: true };

// Where a new ticket starts. Only an auto, unpaused, in-budget site bug gets queued by itself.
export function startState(kind: string, area: Area, s: State) {
  if (kind === "needs_info") return { state: "needs_info", note: null };
  if (kind !== "site-bug") return { state: "routed", note: null };
  if (area.risk === "never")
    return {
      state: "routed",
      note: "Fixes are off for this site right now, so this one stays with the leads.",
    };
  if (area.risk === "ask")
    return { state: "routed", note: "This area waits for a lead before starting a job." };
  if (s.paused)
    return {
      state: "triaged",
      note: "The bot is paused, so no job will start until `/hotfix resume`.",
    };
  if (s.spent_today >= s.per_day_usd)
    return { state: "routed", note: "Today's budget is used up, so this waits for Fix it anyway." };
  return { state: "queued", note: null };
}

// on: whether the bot's owner has a Claude plan set up in the Worker. api: whether the Worker holds an
// API key, which Fix it anyway and Retry run on. A failed check means no plan button and the API
// buttons as before, never a lost ticket post.
export const plansOn = async () =>
  api<{ on?: boolean; api?: boolean } | null>("/plans")
    .then((r) => ({ on: r?.on === true, api: r?.api !== false }))
    .catch(() => ({ on: false, api: true }));

function statusText(open: OpenTicket[], fixes: boolean) {
  if (!fixes)
    return `Right now: ${open.length} open, all with the leads. Fixes are off for this site right now, so each one is fixed by hand.`;
  const n = (s: string[]) => open.filter((t) => s.includes(t.state)).length;
  return `Right now: ${n(["pr_open"])} with a fix ready for review, ${n(["merged"])} merged and waiting on the deploy, ${n(["queued", "running", "triaged"])} being worked on, ${n(["routed", "needs_info", "claimed", "failed"])} with a person. Fixes go up once they're reviewed and merged.`;
}

// What triage saved with a ticket: its screenshots, and what the reporter wrote when the bot asked.
type Saved = { image_files?: { name: string; url: string }[]; answer?: string };

// The later reports folded into a ticket. An entry also marks its message as counted.
const alsoOf = (t: Ticket) =>
  JSON.parse(t.also || "[]") as { message_id: string; files: { name: string; url: string }[] }[];

// The Slack files behind an item's image indexes.
export function imageRefs(r: Pick<Loaded, "files">, indexes: number[]) {
  const seen = r.files.filter((f) => f.path);
  return indexes.flatMap((i) => {
    const f = seen[i];
    return f?.url ? [{ name: f.name ?? "image", url: f.url }] : [];
  });
}

const question = (it: Item) =>
  slackText(it.question ?? "Which section is this, and on what screen?");

export async function report(dir: string) {
  const r = readJson<Loaded>(join(dir, "report.json"));
  const t = readJson<Triaged>(join(dir, "items.json"));
  const open = readJson<OpenTicket[]>(join(dir, "open.json"));
  const target: Target = getTarget(r.target);
  const thread = r.thread_ts ?? r.ts;

  if (target.phase === "frozen") {
    if (t.items.length)
      await post(
        r.channel,
        thread,
        `${slackText(target.name)} is archived for the season, so the bot isn't taking fixes for it.`,
      );
    await api(`/messages/${encodeURIComponent(r.message_id)}/triaged`, { method: "POST" });
    return;
  }

  // A lead's word in the thread closes or claims a ticket, and only a move that worked gets announced.
  for (const a of t.actions) {
    const ticket = a.ticket ? await api<Ticket>(`/tickets/${a.ticket}`) : null;
    if (!ticket) continue;
    const to = a.action === "close" ? "closed" : "claimed";
    const moved = await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: {
        state: to,
        claimed_by: to === "claimed" ? r.user : undefined,
        outcome: to === "closed" ? `Closed by <@${r.user}>` : undefined,
      },
    })
      .then(() => true)
      .catch(() => false);
    if (moved && ticket.channel && ticket.thread_ts) {
      await post(
        ticket.channel,
        ticket.thread_ts,
        to === "closed"
          ? `Closed after <@${r.user}>'s reply to the report.`
          : `<@${r.user}> has this one, so the bot won't start a job.`,
      );
    }
  }

  if (t.status_question)
    await post(
      r.channel,
      thread,
      statusText(
        open,
        target.areas.some((a) => a.risk !== "never"),
      ),
    );

  const state = await api<State>(`/state/${target.id}`);
  const dev = devChannel(target);
  const topLevelHere = !r.thread_ts && r.channel === dev;
  const reportable = t.items.filter((it) => it.kind !== "duplicate" && it.kind !== "not_site");
  const plans = await plansOn();
  const link = (
    await slack<{ permalink: string }>("chat.getPermalink", {
      channel: r.channel,
      message_ts: r.ts,
    })
  ).permalink;
  // An answer to the bot's question is about the ticket that asked it. If that ticket has left
  // needs_info, it already took this answer (a resend after a half-finished run) or moved on.
  const asked = r.ticket ? await api<Ticket>(`/tickets/${r.ticket}`) : null;
  let answering = asked?.state === "needs_info" ? asked : null;
  let answered = !!asked && !answering;
  let created = 0;
  // Tickets of this message made so far (this run or an earlier one), so each keeps its number.
  let n = 0;
  const numbered = topLevelHere && reportable.length > 1;

  for (const [index, it] of t.items.entries()) {
    if (it.kind === "not_site") continue;
    const dupe = it.duplicate_of ? await api<Ticket>(`/tickets/${it.duplicate_of}`) : null;
    const images = imageRefs(r, it.images);
    if (it.kind === "duplicate" && dupe && dupe.state !== "needs_info") {
      // Same problem again: its screenshots join the first ticket instead of opening another, and a
      // resend finds its message already counted there.
      if (alsoOf(dupe).some((a) => a.message_id === r.message_id)) continue;
      const also = [...alsoOf(dupe), { message_id: r.message_id, files: images }];
      await api(`/tickets/${dupe.id}`, { method: "PATCH", body: { also: JSON.stringify(also) } });
      const shots = images.length
        ? ` with ${images.length === 1 ? "a screenshot" : `${images.length} screenshots`}`
        : "";
      await threadPost(dupe, `Reported again${shots}: <${link}|message>.`);
      // The answer to the bot's question was a bug that has a ticket, so the one that asked is done.
      if (answering) {
        const outcome = `Closed, since it's the same as \`${dupe.id}\``;
        const body = { state: "closed", duplicate_of: dupe.id, outcome };
        await api(`/tickets/${answering.id}`, { method: "PATCH", body });
        answering = null;
      }
      // Merged ones can wait weeks for a release, and people keep reporting them.
      const theirs = reporterThread(target, r);
      if (dupe.state === "merged" && theirs)
        await post(
          r.channel,
          theirs,
          "This one's fixed already. It goes live with the next release.",
        );
      continue;
    }
    const area = target.areas.find((a) => a.id === it.area) ?? (target.areas[0] as Area);
    const start = startState(it.kind, area, state);
    const fields = {
      area: area.id,
      kind: it.kind === "needs_info" || it.kind === "duplicate" ? "site-bug" : it.kind,
      section: it.sections.join(", "),
      device: it.device,
      browser: it.browser,
      viewport: it.viewport,
      summary: it.summary,
      item: JSON.stringify({ ...it, image_files: images }),
    };
    const extra = [
      images.some((f) => f.name.endsWith("(still)"))
        ? "This came from a recording. If its still doesn't show the problem, a screenshot helps"
        : null,
      it.kind === "content" && area.content
        ? `<@${area.content.owner}> this lives in the CMS (${slackText(area.content.cms)})`
        : null,
      start.note,
    ].filter((x): x is string => !!x);
    const card = (x: Ticket, from: string | null, num: number | null = null) =>
      ticketBlocks(x, {
        extra,
        link: from,
        n: num,
        fixes: area.risk !== "never",
        api: plans.api,
        plan: plans.on,
        claude: claudeUrl(target.repo, x, r.text, link),
      });

    if (answered) {
      answered = false;
      continue;
    }
    // The first item of an answer updates the ticket that asked (or the one triage matched it to).
    const update = answering ?? (dupe?.state === "needs_info" ? dupe : null);
    if (update) {
      answering = null;
      const counted =
        update === dupe
          ? { also: JSON.stringify([...alsoOf(dupe), { message_id: r.message_id, files: [] }]) }
          : {};
      // Added to what the first message had: a run on the ticket may not read the thread it was asked in.
      const had = JSON.parse(update.item || "{}") as Saved;
      const image_files = [...(had.image_files ?? []), ...images];
      const answer = [had.answer, r.text].filter(Boolean).join("\n");
      fields.item = JSON.stringify({ ...it, image_files, answer });
      // Still not enough, so it asks again where it asked before, and the ticket stays there.
      if (it.kind === "needs_info") {
        const q = await threadPost(update, question(it));
        const body = { ...fields, ...counted, ...(q ? { post_ts: q.ts } : {}) };
        await api(`/tickets/${update.id}`, { method: "PATCH", body });
        continue;
      }
      const next = { ...update, ...fields, state: start.state } as Ticket;
      const thanks = "Thanks, that's enough to go on.";
      // Asked in the dev channel, the card goes in that same thread. Asked anywhere else, it goes in
      // the dev channel like any other ticket's, and the reporter only gets the thanks. Posted before
      // the ticket moves on, so a run that dies in between leaves two cards rather than none.
      const here = update.channel === dev;
      const p = here
        ? await threadPost(update, thanks, card(next, link), PREVIEW)
        : await post(dev, null, slackText(next.summary), card(next, link), PREVIEW);
      const body = {
        ...fields,
        ...counted,
        ...(start.state === update.state ? {} : { state: start.state }),
        // The card has the buttons, so it's the post that changes when the ticket closes.
        ...(p ? { post_ts: p.ts } : {}),
        ...(p && !here ? { channel: dev, thread_ts: p.ts } : {}),
      };
      await api(`/tickets/${update.id}`, { method: "PATCH", body });
      if (!here) await threadPost(update, thanks);
      continue;
    }

    // Keyed on the message and the item's place in it, so a re-run finds what it made last time.
    const ticket = await api<Ticket & { created: boolean }>("/tickets", {
      method: "POST",
      body: {
        ...fields,
        ticket_key: `${r.message_id}#${index}`,
        message_id: r.message_id,
        target: target.id,
        state: start.state,
      },
    });
    n++;
    if (!ticket.created && ticket.post_ts) continue;
    created++;
    const prefix = numbered ? `${n}. ` : "";

    if (it.kind === "needs_info") {
      // Ask where the reporter is; the answer comes back through triage, tied to this ticket.
      const q = await post(r.channel, thread, prefix + question(it));
      await api(`/tickets/${ticket.id}`, {
        method: "PATCH",
        body: { channel: r.channel, thread_ts: thread, post_ts: q.ts },
      });
      continue;
    }
    // From a top-level message in the dev channel, every ticket lives in that message's thread. Any
    // other gets a post there that links back, so the bot doesn't fill someone else's thread.
    const fallback = prefix + slackText(ticket.summary);
    const posted = topLevelHere
      ? await post(r.channel, r.ts, fallback, card(ticket, null, numbered ? n : null), PREVIEW)
      : await post(dev, null, fallback, card(ticket, link), PREVIEW);
    await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: topLevelHere
        ? { channel: r.channel, thread_ts: r.ts, post_ts: posted.ts }
        : { channel: dev, thread_ts: posted.ts, post_ts: posted.ts },
    });
  }

  // A report that's only about something else gets a line instead of silence.
  if (t.items.length && t.items.every((it) => it.kind === "not_site"))
    await post(
      r.channel,
      thread,
      `This doesn't look like it's about the ${slackText(target.name)} site, so the bot didn't make a ticket for it. If it is, reply with where on the page.`,
    );
  // The Worker adds eyes when it reads the message; this covers a reaction that failed there.
  if (created) await react(r.channel, r.ts, "eyes");
  await api(`/messages/${encodeURIComponent(r.message_id)}/triaged`, { method: "POST" });
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: report.ts <dir>");
  if (existsSync(join(dir, "items.json"))) await report(dir);
}
