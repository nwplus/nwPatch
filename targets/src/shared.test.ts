import { describe, expect, it } from "vitest";
import {
  canMove,
  isState,
  OPEN_STATES,
  pingOwners,
  planButton,
  redoButton,
  STATES,
  slackDecode,
  slackText,
} from "./shared.ts";

describe("pingOwners", () => {
  const actions = (...elements: unknown[]) => [{ type: "actions", elements }];

  it("mentions the plan owners on a post only they can act on", () => {
    const out = pingOwners("Stopped.", actions(redoButton("abc123")), ["U0OWNER001", "U0OWNER002"]);
    const ping = "<@U0OWNER001> <@U0OWNER002>, this waits for your Claude plan.";
    expect(out.text).toBe(`${ping} Stopped.`);
    expect(out.blocks?.at(-1)).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: ping }],
    });
  });

  it("leaves every other post alone, and skips ids that aren't Slack users", () => {
    const other = actions({ type: "button", action_id: "not_a_bug" });
    expect(pingOwners("Hi", other, ["U0OWNER001"])).toEqual({ text: "Hi", blocks: other });
    expect(pingOwners("Hi", undefined, ["U0OWNER001"])).toEqual({ text: "Hi", blocks: undefined });
    const plan = actions(planButton("abc123"));
    expect(pingOwners("Hi", plan, ["<!channel>", ""])).toEqual({ text: "Hi", blocks: plan });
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
