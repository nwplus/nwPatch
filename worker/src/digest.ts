import type { Target } from "@nwplus/hotfix-targets";
import { leadChannel } from "@nwplus/hotfix-targets/helpers";
import { slackText } from "@nwplus/hotfix-targets/shared";
import type { Deps } from "./app.ts";
import type { Ticket } from "./store.ts";

const line = (t: Ticket) => `• ${slackText(t.summary)} (\`${t.id}\`)`;

function bySection(tickets: Ticket[]) {
  const groups = new Map<string, Ticket[]>();
  for (const t of tickets) {
    const key = t.section ?? "general";
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups]
    .map(([section, ts]) => `*${slackText(section)}*\n${ts.map(line).join("\n")}`)
    .join("\n");
}

// api: whether the Worker holds the agent's key, which Fix it anyway runs on.
export function digestText(target: Target, tickets: Ticket[], api: boolean) {
  const fresh = tickets.filter((t) => !t.digested_at);
  const opinions = fresh.filter(
    (t) => (t.kind === "opinion" || t.kind === "design") && t.state === "routed",
  );
  // Every open ticket but the design calls above, so a backlog waiting for plan presses shows up.
  const open = tickets.filter((t) => !opinions.includes(t));
  if (!opinions.length && !open.length) return null;

  const parts = [`*${slackText(target.name)} digest*`];
  if (opinions.length) {
    const anyway =
      api && target.areas.some((a) => a.risk !== "never") ? " (each post has Fix it anyway)" : "";
    parts.push(`Design calls for leads${anyway}:\n${bySection(opinions)}`);
  }
  if (open.length) {
    parts.push(
      `Open tickets:\n${open.map((t) => `• \`${t.id}\` ${t.state} · ${slackText(t.section ?? "?")} · ${slackText(t.summary)}${t.pr_url ? ` <${t.pr_url}|PR>` : ""}`).join("\n")}`,
    );
  }
  return { text: parts.join("\n\n"), digested: opinions.map((t) => t.id) };
}

const DAY = 86_400_000;

const daysSince = (iso: string, now: Date) => Math.floor((now.getTime() - Date.parse(iso)) / DAY);

// A GitHub read that fails just skips that reminder.
async function secretAge(d: Deps, now: Date, secret: string, env?: string) {
  try {
    const at = await d.github.secretUpdatedAt(secret, env);
    return at ? daysSince(at, now) : null;
  } catch (e) {
    console.error("github read:", e instanceof Error ? e.message : "error");
    return null;
  }
}

// A post that fails shouldn't stop the other targets' digests.
const post = (d: Deps, channel: string, text: string) =>
  d.slack.call("chat.postMessage", { channel, text }).then(
    () => true,
    (e: unknown) => {
      console.error("digest post:", e instanceof Error ? e.message : "error");
      return false;
    },
  );

async function planReminders(d: Deps, now: Date) {
  for (const user of d.planOwners) {
    const channel = leadChannel(d.targets, user);
    if (!channel) continue;
    const age = await secretAge(d, now, "CLAUDE_CODE_OAUTH_TOKEN", `claude-plan-${user}`);
    if (age !== 351 && age !== 358 && age !== 364) continue;
    await post(
      d,
      channel,
      `<@${user}> your Claude plan token is nearly a year old and will stop working. Run \`/hotfix connect\` again to renew it.`,
    );
  }
}

export async function daily(d: Deps, now = new Date()) {
  await planReminders(d, now);
  for (const t of d.targets) {
    if (t.phase === "frozen") continue;
    // The hotfix channel only; any later channels are just for intake.
    const channels = t.slack.channels.slice(0, 1).filter((c) => !c.endsWith("TBD"));

    const open = await d.store.listTickets({ target: t.id, open: true });
    const digest = digestText(t, open, !!d.secrets.anthropic);
    if (!digest) continue;
    // Tickets stay undigested after a failed post, so tomorrow's digest has them again.
    let sent = true;
    for (const channel of channels) sent = (await post(d, channel, digest.text)) && sent;
    if (!sent) continue;
    const at = now.toISOString();
    for (const id of digest.digested) await d.store.updateTicket(id, { digested_at: at });
  }
}
