// What the Worker and the jobs both use. No zod or Node here: the Worker bundles this.

export const STATES = [
  "new",
  "triaged",
  "needs_info",
  "routed",
  "claimed",
  "queued",
  "running",
  "pr_open",
  "merged",
  "live",
  "closed",
  "failed",
] as const;
export type State = (typeof STATES)[number];

// Every kind shares this machine. closed is the only true end; live can still be closed for tidiness.
const NEXT: Record<State, State[]> = {
  new: ["triaged", "needs_info", "routed", "claimed", "closed"],
  triaged: ["queued", "routed", "claimed", "needs_info", "closed"],
  needs_info: ["triaged", "routed", "queued", "claimed", "closed"],
  routed: ["queued", "claimed", "closed"],
  claimed: ["queued", "closed"],
  // routed: the API path can't run (no key, or past budget), so it waits for a person.
  queued: ["running", "routed", "claimed", "closed", "failed"],
  // routed: a Claude plan ran out of usage, so it waits for someone to press again.
  running: ["pr_open", "routed", "failed", "claimed", "closed"],
  pr_open: ["running", "merged", "claimed", "closed"],
  merged: ["live", "failed", "closed"],
  live: ["closed"],
  failed: ["queued", "claimed", "closed"],
  closed: [],
};

export const OPEN_STATES: State[] = STATES.filter((s) => s !== "closed" && s !== "live");
export const isState = (s: unknown): s is State => STATES.includes(s as State);
// Same-state moves are refused, so a repeated event (two watchers, a retried webhook) posts nothing twice.
export const canMove = (from: State, to: State) => NEXT[from].includes(to);

export type Ticket = {
  id: string;
  ticket_key: string | null;
  message_id: string;
  target: string;
  area: string | null;
  kind: string;
  state: State;
  section: string | null;
  device: string | null;
  browser: string | null;
  viewport: string | null;
  summary: string;
  item: string;
  duplicate_of: string | null;
  needs_art: number;
  force: number;
  channel: string | null;
  thread_ts: string | null;
  post_ts: string | null;
  claimed_by: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_opened_at: string | null;
  preview_url: string | null;
  preview_warned: number;
  cost_usd: number;
  error: string | null;
  digested_at: string | null;
  also: string;
  inputs: string | null;
  run_id: string | null;
  dispatched_at: string | null;
  running_at: string | null;
  // subscription: started by the plan owner's own button press, on their Claude plan.
  auth: "api" | "subscription";
  plan_owner: string | null;
  created_at: string;
  updated_at: string;
};

// Slack sends message text with &, < and > as entities. Decode once on the way in, so the model and
// stored summaries hold plain text; slackText is the one escape on the way out.
export const slackDecode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// Escapes untrusted or model-written text for Slack mrkdwn. Escaping &, < and > turns every mention
// (<!channel>, <!subteam^..>, <@U..>) and link (<https://x|y>) into plain text. Add the bot's own links after.
export const slackText = (s: string) =>
  s.replace(/—/g, "-").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const LABEL: Record<string, string> = {
  "site-bug": "Site bug",
  design: "Design",
  content: "Content",
  opinion: "Opinion",
  needs_info: "Needs info",
};

const button = (text: string, action_id: string, value: string) => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id,
  value,
});

// Runs on the presser's own plan; the Worker refuses anyone who hasn't connected one.
export const planButton = (id: string) => button("Fix with my Claude plan", "fix_subscription", id);

// Redoes a fix whose PR conflicts with its base, also on the presser's own plan.
export const redoButton = (id: string) =>
  button("Redo it with my Claude plan", "redo_subscription", id);

// Only a connected plan's owner can press these, so a post with one pings them. They can mute the
// hotfix channel and still hear when it waits on them.
const PLAN_ONLY = ["fix_subscription", "followup_subscription", "redo_subscription"];
export const hasPlanButton = (blocks: unknown[] = []) =>
  (blocks as { elements?: { action_id?: string }[] }[]).some((b) =>
    b.elements?.some((e) => PLAN_ONLY.includes(e.action_id ?? "")),
  );

export function pingOwners(text: string, blocks: unknown[] | undefined, owners: string[]) {
  const ids = owners.filter((id) => /^U[A-Z0-9]{8,12}$/.test(id));
  if (!ids.length || !hasPlanButton(blocks)) return { text, blocks };
  const ping = `${ids.map((id) => `<@${id}>`).join(" ")}, this waits for your Claude plan.`;
  return {
    text: `${ping} ${text}`,
    blocks: [...(blocks ?? []), { type: "context", elements: [{ type: "mrkdwn", text: ping }] }],
  };
}

// A ticket's number in its thread (its place in creation order), or null when the thread has just one.
export function ticketNumber(thread: { id: string }[], id: string) {
  const i = thread.findIndex((x) => x.id === id);
  return thread.length < 2 || i < 0 ? null : i + 1;
}

// A ticket's post: made by triage, and redrawn by the Worker once the ticket is done (its state then
// has no buttons). extra lines are the bot's own text (already escaped where they quote anything).
// plan: add the button a lead with a connected Claude plan presses to run the fix on it.
// fixes: false for an area on risk never, which offers nothing that starts a fix.
// api: false when the Worker holds no agent key, so Fix it anyway and Retry (API runs) can't run.
// n: the ticket's number in a thread that holds several.
export function ticketBlocks(
  t: Pick<Ticket, "id" | "kind" | "section" | "device" | "viewport" | "summary" | "state">,
  extra: string[],
  link: string | null,
  plan = false,
  fixes = true,
  api = true,
  n: number | null = null,
) {
  const where = [t.section, t.device && t.device !== "unknown" ? t.device : null, t.viewport]
    .filter(Boolean)
    .join(" · ");
  // The source link has an empty label (a zero-width space): nothing shows, but with unfurl_links on
  // the post still gets the reporter's message as a preview card.
  const source = link ? `<${link}|​>` : "";
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${n ? `*${n}.* ` : ""}*${LABEL[t.kind] ?? t.kind}* · ${slackText(where)} · \`${t.id}\`\n> ${slackText(t.summary)}${source}`,
      },
    },
  ];
  if (extra.length)
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: extra.join(" · ") }] });
  const actions: unknown[] = [];
  if (t.state === "routed" || t.state === "triaged") {
    if (fixes && api) actions.push(button("Fix it anyway", "fix_anyway", t.id));
    actions.push(button("Not a bug", "not_a_bug", t.id));
  }
  if (t.state === "failed" && fixes && api) actions.push(button("Retry", "retry", t.id));
  if (plan && fixes && ["routed", "triaged", "queued", "failed"].includes(t.state))
    actions.push(planButton(t.id));
  if (actions.length) blocks.push({ type: "actions", elements: actions });
  return blocks;
}

export type FigmaLink = { file: string; node: string | null };

// design, file, proto and board URLs; branch URLs read from the branch; node-id 12-34 means 12:34.
export function parseFigmaLink(url: string): FigmaLink | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(
    /^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/,
  );
  if (!m) return null;
  const node = u.searchParams.get("node-id");
  return { file: m[2] ?? (m[1] as string), node: node ? node.replace(/-/g, ":") : null };
}

// Saved-over-file merges use this: the first value that's set, where empty or TBD means not yet.
export const firstSet = (...vs: (string | null | undefined)[]) =>
  vs.find((v) => v && !v.endsWith("TBD")) ?? null;

// What a fix run may upload as e2e baselines. The fix job, the Worker and publish all check these.
export const BASELINE_MAX_BYTES = 10 * 1024 * 1024;
export const BASELINE_MAX_FILES = 120;
export const baselinePathOk = (path: string, prefix: string) =>
  path.startsWith(prefix) &&
  !path.includes("..") &&
  !path.includes("//") &&
  /^[\w./-]+\.png$/.test(path);
