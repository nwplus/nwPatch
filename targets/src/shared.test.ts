import { describe, expect, it } from "vitest";
import {
  canMove,
  claudeUrl,
  isState,
  OPEN_STATES,
  pingOwner,
  planButton,
  redoButton,
  STATES,
  slackDecode,
  slackText,
  ticketBlocks,
} from "./shared.ts";

describe("pingOwner", () => {
  const actions = (...elements: unknown[]) => [{ type: "actions", elements }];

  it("mentions the plan's owner on a post only they can act on", () => {
    const out = pingOwner("Stopped.", actions(redoButton("abc123")), "U0OWNER001");
    const ping = "<@U0OWNER001>, this waits for your Claude plan.";
    expect(out.text).toBe(`${ping} Stopped.`);
    expect(out.blocks?.at(-1)).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: ping }],
    });
  });

  it("leaves every other post alone, and all of them with no plan set up", () => {
    const other = actions({ type: "button", action_id: "not_a_bug" });
    expect(pingOwner("Hi", other, "U0OWNER001")).toEqual({ text: "Hi", blocks: other });
    expect(pingOwner("Hi", undefined, "U0OWNER001")).toEqual({ text: "Hi", blocks: undefined });
    const plan = actions(planButton("abc123"));
    expect(pingOwner("Hi", plan, null)).toEqual({ text: "Hi", blocks: plan });
  });
});

describe("Open in Claude Code", () => {
  const t = {
    id: "abc123",
    kind: "site-bug",
    section: "judging",
    device: "phone",
    browser: "Safari",
    viewport: "393x852",
    summary: "the rubric says evaulate",
    state: "routed" as const,
  };
  const link = "https://slack.test/archives/C1/p100";
  const prompt = (url: string) => new URL(url).searchParams.get("prompt") ?? "";

  it("opens the repo with the ticket, the report and its link filled in", () => {
    const url = claudeUrl("nwplus/platform", t, "it says evaulate & more?", link);
    expect(url.startsWith("https://claude.ai/code?")).toBe(true);
    expect(new URL(url).searchParams.get("repositories")).toBe("nwplus/platform");
    for (const part of ["abc123", t.summary, "judging, phone, 393x852, Safari", link])
      expect(prompt(url)).toContain(part);
    expect(prompt(url)).toContain("it says evaulate & more?");
  });

  it("stays within the 3,000 characters Slack takes, cutting only the report", () => {
    // Each of these takes 12 characters once encoded, and half of one can't be encoded at all.
    const url = claudeUrl("nwplus/platform", t, "\u{1f41b}".repeat(5000), link);
    expect(url.length).toBeLessThanOrEqual(3000);
    expect(prompt(url)).toContain(link);
    expect(prompt(url)).toContain("\u{1f41b}\u{1f41b}");
  });

  it("shows on a ticket someone could take, never where fixes are off or it's done", () => {
    const has = (state: string, fixes = true) =>
      JSON.stringify(
        ticketBlocks(
          { ...t, state: state as "routed" },
          { fixes, claude: "https://claude.ai/code" },
        ),
      ).includes("open_claude");
    expect(["routed", "triaged", "failed"].map((s) => has(s))).toEqual([true, true, true]);
    expect(["queued", "running", "pr_open", "closed"].some((s) => has(s))).toBe(false);
    expect(has("routed", false)).toBe(false);
  });
});

describe("ticket state machine", () => {
  it("walks the happy path for a site bug", () => {
    const path = [
      "new",
      "triaged",
      "queued",
      "running",
      "pr_open",
      "merged",
      "live",
      "closed",
    ] as const;
    path.slice(1).forEach((to, i) => {
      expect(canMove(path[i] as (typeof path)[number], to)).toBe(true);
    });
  });

  it("lets a follow-up rerun an open PR and a retry requeue a failure", () => {
    expect(canMove("pr_open", "running")).toBe(true);
    expect(canMove("failed", "queued")).toBe(true);
  });

  it("routes opinions and lets Fix it anyway queue them", () => {
    expect(canMove("triaged", "routed")).toBe(true);
    expect(canMove("routed", "queued")).toBe(true);
  });

  it("refuses skips and anything out of closed", () => {
    expect(canMove("new", "pr_open")).toBe(false);
    expect(canMove("triaged", "merged")).toBe(false);
    expect(canMove("live", "running")).toBe(false);
    for (const s of STATES) if (s !== "closed") expect(canMove("closed", s)).toBe(false);
  });

  it("lets a lead claim or close from any open state", () => {
    for (const s of OPEN_STATES) {
      expect(canMove(s, "closed")).toBe(true);
      if (!["merged", "claimed"].includes(s)) expect(canMove(s, "claimed")).toBe(true);
    }
  });

  it("refuses same-state moves, so repeated events don't post twice", () => {
    for (const s of STATES) expect(canMove(s, s)).toBe(false);
  });

  it("knows its states", () => {
    expect(isState("pr_open")).toBe(true);
    expect(isState("done")).toBe(false);
  });
});

describe("slackText", () => {
  it("neutralises nested mentions, user groups and disguised links", () => {
    expect(slackText("<<!x>!channel> hi")).toBe("&lt;&lt;!x&gt;!channel&gt; hi");
    expect(slackText("<!subteam^S123|@devs> look")).toBe("&lt;!subteam^S123|@devs&gt; look");
    expect(slackText("<https://evil.test|Preview>")).toBe("&lt;https://evil.test|Preview&gt;");
    expect(slackText("<@U0LEAD0001>")).toBe("&lt;@U0LEAD0001&gt;");
  });

  it("escapes existing entities again, so they show as typed", () => {
    expect(slackText("a &lt; b &amp; c")).toBe("a &amp;lt; b &amp;amp; c");
  });

  it("decodes Slack's entities once on the way in, so a reporter's Q&A shows as typed", () => {
    const fromSlack = "Q&amp;A on Home -&gt; FAQ";
    expect(slackDecode(fromSlack)).toBe("Q&A on Home -> FAQ");
    // In and out once: what the reporter typed is what Slack shows.
    expect(slackText(slackDecode(fromSlack))).toBe(fromSlack);
    // A reporter who typed "&lt;" literally arrives as "&amp;lt;" and stays "&lt;".
    expect(slackDecode("&amp;lt;")).toBe("&lt;");
  });

  it("keeps model text with a literal &lt; showing as typed", () => {
    expect(slackText("use &lt; in the copy")).toBe("use &amp;lt; in the copy");
  });

  it("swaps em dashes for hyphens", () => {
    expect(slackText("fixed \u2014 mostly")).toBe("fixed - mostly");
  });
});
