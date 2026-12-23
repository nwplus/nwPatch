import type { Area, Target } from "./schema.ts";

// No zod in here: the Worker imports this and nothing else at runtime.
export const baseBranch = (t: Target) => t.branches.staging;
export const siteUrl = (a: Area) => a.urls.staging;
export const targetForChannel = (targets: Target[], channel: string) =>
  targets.find((t) => t.slack.channels.includes(channel));
// The first channel is the devs': every ticket's card, its buttons and the talk about its fix. The rest
// are where people report. A target with just one does both in it.
export const devChannel = (t: Target) => t.slack.channels[0] as string;
export const takesReports = (t: Target, channel: string) =>
  t.slack.channels.length < 2 || channel !== devChannel(t);
// Where someone who reported in one of those hears how it's going: the thread of their own post. Null
// for a report from anywhere else (a QA thread, the shortcut in another channel), which only gets
// reactions, so the bot doesn't fill someone else's thread.
export const reporterThread = (
  t: Target,
  m: { channel: string; ts: string; thread_ts: string | null; source: string },
) =>
  m.source !== "qa_thread" && t.slack.channels.indexOf(m.channel) > 0
    ? (m.thread_ts ?? m.ts)
    : null;
export const isLead = (t: Target, user: string) => t.slack.leads.includes(user);
// Leads of a frozen target are done with it, so they don't count.
export const activeLead = (targets: Target[], user: string) =>
  targets.some((t) => t.phase !== "frozen" && isLead(t, user));
// risk never: tickets only. No fix or follow-up job, whatever the state, force flag or button.
export const fixesOff = (t: Target, area: string | null) =>
  (t.areas.find((a) => a.id === area) ?? t.areas[0])?.risk === "never";
// What the gate lets through: the area's paths plus files the stack's generators write.
export const gatePaths = (t: Target, a: Area) => [...a.paths, ...t.stack.generated];
