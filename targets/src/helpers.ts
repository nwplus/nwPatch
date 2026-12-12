import type { Area, Target } from "./schema.ts";

// No zod in here: the Worker imports this and nothing else at runtime.
export const baseBranch = (t: Target) =>
  t.phase === "live" ? t.branches.prod : t.branches.staging;
export const siteUrl = (t: Target, a: Area) => (t.phase === "live" ? a.urls.prod : a.urls.staging);
export const targetForChannel = (targets: Target[], channel: string) =>
  targets.find((t) => t.slack.channels.includes(channel));
export const isLead = (t: Target, user: string) => t.slack.leads.includes(user);
// Leads of a frozen target are done with it, so they don't count.
export const activeLead = (targets: Target[], user: string) =>
  targets.some((t) => t.phase !== "frozen" && isLead(t, user));
// The hotfix channel of the first live target this user leads, unless it's still a TBD placeholder.
export const leadChannel = (targets: Target[], user: string) => {
  const channel = targets.find((t) => t.phase !== "frozen" && isLead(t, user))?.slack.channels[0];
  return channel && !channel.endsWith("TBD") ? channel : null;
};
// risk never: tickets only. No fix or follow-up job, whatever the state, force flag or button.
export const fixesOff = (t: Target, area: string | null) =>
  (t.areas.find((a) => a.id === area) ?? t.areas[0])?.risk === "never";
// What the gate lets through: the area's paths plus files the stack's generators write.
export const gatePaths = (t: Target, a: Area) => [...a.paths, ...(t.stack?.generated ?? [])];
