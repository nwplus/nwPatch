import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageLimit } from "../src/agent.ts";
import { gitAuthEnv } from "../src/checkout.ts";
import { cleanup, leftovers } from "../src/cleanup.ts";
import { baseBaselines, handOverReadToken, mergeForRedo, prepare } from "../src/fix.ts";
import { leadsOf, slack } from "../src/lib.ts";
import { load } from "../src/load.ts";
import { ask } from "../src/model.ts";
import { addBaselines, identity, PREVIEW_OFF, publish, resetText } from "../src/publish.ts";
import { report } from "../src/report.ts";
import { due, watch } from "../src/watch.ts";
import { apiTarget } from "./fixtures.ts";

// The API fixture and the real platform, but on auto whatever they say for now (so these cover the
// fix path), unless a test sets a risk. A test can also give it extra channels.
const over = vi.hoisted(() => ({
  channels: null as string[] | null,
  risk: "auto" as "auto" | "ask" | "never",
}));
vi.mock("@nwplus/hotfix-targets/load", async (real) => {
  const { withApi } = await import("./fixtures.ts");
  const mod = await real<typeof import("@nwplus/hotfix-targets/load")>();
  const patch = (t: ReturnType<typeof mod.getTarget>) => ({
    ...t,
    slack: over.channels ? { ...t.slack, channels: over.channels } : t.slack,
    areas: t.areas.map((a) => ({ ...a, risk: over.risk })),
  });
  return {
    ...mod,
    getTarget: (id: string) => patch(withApi(mod).getTarget(id)),
    loadTargets: (dir?: string) => withApi(mod).loadTargets(dir).map(patch),
  };
});

// One fake for the Worker API, Slack, GitHub and Anthropic. Each test fills in the routes it needs.
type Call = { method: string; url: string; body: unknown; headers: Headers };
type Route = (c: Call) => Response | undefined;
let calls: Call[] = [];
let routes: Route[] = [];
const on = (method: string, pattern: RegExp, reply: (c: Call) => unknown, status = 200) =>
  routes.push((c) =>
    c.method === method && pattern.test(c.url)
      ? reply(c) instanceof Response
        ? (reply(c) as Response)
        : Response.json(reply(c), { status })
      : undefined,
  );
const sent = (method: string, pattern: RegExp) =>
  calls.filter((c) => c.method === method && pattern.test(c.url));
const slackArgs = (c: Call) => Object.fromEntries(new URLSearchParams(String(c.body)));

beforeEach(() => {
  calls = [];
  routes = [];
  Object.assign(process.env, {
    WORKER_URL: "https://bot.test",
    HOTFIX_API_SECRET: "api",
    SLACK_BOT_TOKEN: "xoxb-test",
    GH_TOKEN: "ghs_test",
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? init.body.startsWith("{")
          ? JSON.parse(init.body)
          : init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : undefined;
    const c = { method: init?.method ?? "GET", url, body, headers: new Headers(init?.headers) };
    calls.push(c);
    for (const r of routes) {
      const res = r(c);
      if (res) return res;
    }
    if (url.startsWith("https://slack.com/api/"))
      return Response.json({ ok: true, ts: "999.000", permalink: "https://slack.test/p" });
    return new Response("not mocked", { status: 500 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const ticket = (over: Record<string, unknown> = {}) => ({
  id: "abc123",
  message_id: "C0QA-100.000",
  target: apiTarget.id,
  area: "site",
  kind: "site-bug",
  state: "queued",
  section: "faq",
  device: "phone",
  browser: null,
  viewport: "393x852",
  summary: "faq title cut off",
  item: JSON.stringify({ image_files: [{ name: "a.png", url: "https://files.slack.com/a.png" }] }),
  force: 0,
  channel: "C0HOTFIX",
  thread_ts: "200.000",
  post_ts: "200.000",
  branch: null,
  pr_number: null,
  pr_url: null,
  pr_opened_at: null,
  also: "[]",
  inputs: null,
  updated_at: new Date().toISOString(),
  ...over,
});

describe("report", () => {
  function dir(items: unknown[], extra: Record<string, unknown> = {}) {
    const d = mkdtempSync(join(tmpdir(), "report-"));
    writeFileSync(
      join(d, "report.json"),
      JSON.stringify({
        message_id: "C0QA-100.000",
        channel: "C0QA",
        ts: "100.000",
        thread_ts: "50.000",
        user: "U0MEMBER01",
        target: apiTarget.id,
        ticket: null,
        text: "t",
        author: "member-1",
        is_lead: false,
        files: [],
        context: [],
        ...extra,
      }),
    );
    writeFileSync(
      join(d, "items.json"),
      JSON.stringify({ items, actions: [], status_question: false }),
    );
    writeFileSync(join(d, "open.json"), "[]");
    return d;
  }
  const item = (over: Record<string, unknown> = {}) => ({
    kind: "site-bug",
    area: null,
    section: "faq",
    sections: ["faq"],
    device: "phone",
    browser: null,
    viewport_words: null,
    viewport: "393x852",
    state: null,
    summary: "<!channel> faq cut off",
    images: [],
    duplicate_of: null,
    question: null,
    same_cause: null,
    ...over,
  });

  it("creates keyed tickets, posts them escaped, and reacts on the source", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on(
      "POST",
      /\/api\/tickets$/,
      (c) => {
        const b = c.body as { state: string; summary: string; kind: string };
        return {
          ...ticket({ state: b.state, summary: b.summary, kind: b.kind, post_ts: null }),
          created: true,
        };
      },
      201,
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(
      dir([
        item(),
        item({
          kind: "design",
          section: "hero",
          sections: ["hero"],
          summary: "lights behind shelf",
        }),
      ]),
    );

    const creates = sent("POST", /\/api\/tickets$/).map(
      (c) => c.body as { ticket_key: string; kind: string },
    );
    expect(creates.map((b) => b.ticket_key)).toEqual(["C0QA-100.000#0", "C0QA-100.000#1"]);
    // A design item goes to the leads as it is, like an opinion.
    expect(creates[1]).toMatchObject({ kind: "design", state: "routed" });
    expect(creates[1]).not.toHaveProperty("needs_art");
    const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
    expect(posts[0]?.blocks).toContain("&lt;!channel&gt; faq cut off");
    expect(posts[0]?.blocks).not.toContain("<!channel>");
    expect(posts[1]?.blocks).toContain("*Design* ·");
    expect(posts[1]?.blocks).toContain("Fix it anyway");
    expect(posts[1]?.blocks).not.toMatch(/Design check|Needs art/);
    // The source link has no text, and unfurls into a preview of the report under the post.
    expect(posts[0]?.blocks).toContain("faq cut off<https://slack.test/p|​>");
    expect(posts[0]?.blocks).not.toContain("Source message");
    expect(posts[0]).toMatchObject({ unfurl_links: "true", unfurl_media: "false" });
    expect(sent("POST", /reactions\.add/).map(slackArgs)[0]?.name).toBe("eyes");
  });

  it("shows a reporter's Q&A as Q&A, escaped once", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on(
      "POST",
      /\/api\/tickets$/,
      (c) => ({
        ...ticket({ summary: (c.body as { summary: string }).summary, post_ts: null }),
        created: true,
      }),
      201,
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item({ summary: "Q&A link on Home -> FAQ is dead" })]));
    const blocks = String(sent("POST", /chat\.postMessage/).map(slackArgs)[0]?.blocks);
    expect(blocks).toContain("Q&amp;A link on Home -&gt; FAQ is dead");
    expect(blocks).not.toContain("&amp;amp;");
  });

  it("posts nothing again when a re-run finds the tickets it already made", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("POST", /\/api\/tickets$/, () => ({ ...ticket(), created: false }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item()]));
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
    expect(sent("POST", /reactions\.add/)).toEqual([]);
  });

  it("answers a report that's only about something other than the site", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item({ kind: "not_site", summary: "portal login fails" })]));
    expect(sent("POST", /\/api\/tickets$/)).toEqual([]);
    expect(sent("POST", /chat\.postMessage/).map(slackArgs)).toEqual([
      expect.objectContaining({
        channel: "C0QA",
        thread_ts: "50.000",
        text: "This doesn't look like it's about the nwHacks 2027 site, so the bot didn't make a ticket for it. If it is, reply with where on the page.",
      }),
    ]);
    expect(sent("POST", /\/api\/messages\/.+\/triaged$/)).toHaveLength(1);
  });

  it("says nothing extra when the same message also had a site report", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on(
      "POST",
      /\/api\/tickets$/,
      () => ({ ...ticket({ state: "queued", post_ts: null }), created: true }),
      201,
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item({ kind: "not_site", summary: "portal login fails" }), item()]));
    const texts = sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toContain("doesn't look like");
  });

  describe("an answer to the bot's question", () => {
    // asked: where the question went, which is the ticket's thread until it's answered.
    async function answer(asked: Record<string, unknown>, says: object = {}, extra: object = {}) {
      over.channels = ["C0HOTFIX", "C0PUBLIC"];
      try {
        on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
        on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "needs_info", ...asked }));
        on("GET", /\/api\/tickets\/dup001$/, () => ticket({ id: "dup001", state: "pr_open" }));
        on("PATCH", /\/api\/tickets\/(abc123|dup001)$/, () => ticket());
        on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
        const d = dir([item({ summary: "faq cut off", ...says })], { ticket: "abc123", ...extra });
        await report(d);
      } finally {
        over.channels = null;
      }
      expect(sent("POST", /\/api\/tickets$/)).toEqual([]);
      return {
        posts: sent("POST", /chat\.postMessage/).map(slackArgs),
        // One move, with the card's place in it, so nothing sees the ticket half moved.
        patches: sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body),
      };
    }

    it("puts the card in the dev channel and only thanks the reporter in theirs", async () => {
      const { posts, patches } = await answer({ channel: "C0PUBLIC", thread_ts: "100.000" });
      expect(posts.map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
        ["C0HOTFIX", undefined, "faq cut off"],
        ["C0PUBLIC", "100.000", "Thanks, that's enough to go on."],
      ]);
      expect(posts[0]?.blocks).toContain("faq cut off");
      expect(posts[1]?.blocks).toBeUndefined();
      const home = { channel: "C0HOTFIX", thread_ts: "999.000", post_ts: "999.000" };
      expect(patches).toEqual([expect.objectContaining({ state: "queued", ...home })]);
    });

    it("keeps the first message's screenshots, and what they wrote back, with the ticket", async () => {
      const first = { name: "first.png", url: "https://files.slack.com/first.png" };
      const second = { name: "second.png", url: "https://files.slack.com/second.png", path: "x" };
      const { patches } = await answer(
        { channel: "C0PUBLIC", item: JSON.stringify({ image_files: [first] }) },
        { images: [0] },
        { text: "the accordion on the faq", files: [second] },
      );
      const saved = JSON.parse(String((patches[0] as { item: string }).item));
      expect(saved.image_files.map((f: { name: string }) => f.name)).toEqual([
        "first.png",
        "second.png",
      ]);
      expect(saved.answer).toBe("the accordion on the faq");
    });

    it("asks again in the same thread when the answer isn't enough either", async () => {
      const at = { channel: "C0PUBLIC", thread_ts: "100.000" };
      const { posts, patches } = await answer(at, {
        kind: "needs_info",
        question: "Which page is that on?",
      });
      expect(posts.map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
        ["C0PUBLIC", "100.000", "Which page is that on?"],
      ]);
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({ post_ts: "999.000" });
      // Still waiting there, so the next reply is an answer too.
      for (const k of ["state", "channel", "thread_ts"]) expect(patches[0]).not.toHaveProperty(k);
    });

    it("closes the ticket that asked when the answer is a bug that has a ticket", async () => {
      const at = { channel: "C0PUBLIC", thread_ts: "100.000" };
      const { patches } = await answer(at, { kind: "duplicate", duplicate_of: "dup001" });
      expect(patches).toEqual([
        {
          state: "closed",
          duplicate_of: "dup001",
          outcome: "Closed, since it's the same as `dup001`",
        },
      ]);
    });

    it("keeps the card in the same thread when it was asked in the dev channel", async () => {
      const { posts, patches } = await answer({ channel: "C0HOTFIX", thread_ts: "200.000" });
      expect(posts.map((p) => [p.channel, p.thread_ts])).toEqual([["C0HOTFIX", "200.000"]]);
      expect(posts[0]?.text).toBe("Thanks, that's enough to go on.");
      expect(posts[0]?.blocks).toContain("faq cut off");
      expect(patches).toEqual([expect.objectContaining({ state: "queued", post_ts: "999.000" })]);
      expect(patches[0]).not.toHaveProperty("thread_ts");
    });
  });

  it("tells someone reporting a bug that's merged already that it's fixed, in a public channel", async () => {
    over.channels = ["C0HOTFIX", "C0PUBLIC"];
    try {
      let dupe = ticket({ id: "dup001", state: "merged" });
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("GET", /\/api\/tickets\/dup001$/, () => dupe);
      on("PATCH", /\/api\/tickets\/dup001$/, () => dupe);
      on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
      const again = [item({ kind: "duplicate", duplicate_of: "dup001" })];
      const from = (channel: string) => ({
        channel,
        ts: "300.000",
        thread_ts: null,
        source: "channel",
      });
      const told = async (d: string) => {
        calls = [];
        await report(d);
        return sent("POST", /chat\.postMessage/)
          .map(slackArgs)
          .filter((p) => String(p.text).includes("fixed already"))
          .map((p) => [p.channel, p.thread_ts]);
      };
      expect(await told(dir(again, from("C0PUBLIC")))).toEqual([["C0PUBLIC", "300.000"]]);
      // Not in someone else's channel, and not while it's still being worked on.
      expect(await told(dir(again, from("C0QA")))).toEqual([]);
      dupe = ticket({ id: "dup001", state: "routed" });
      expect(await told(dir(again, from("C0PUBLIC")))).toEqual([]);
    } finally {
      over.channels = null;
    }
  });

  it("posts a single report from a public channel to the dev channel, not its own thread", async () => {
    over.channels = ["C0HOTFIX", "C0QA"];
    try {
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("POST", /\/api\/tickets$/, () => ({ ...ticket({ post_ts: null }), created: true }), 201);
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
      on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
      await report(dir([item()], { thread_ts: null }));
      const posted = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
      expect(posted?.channel).toBe("C0HOTFIX");
      expect(posted?.thread_ts).toBeUndefined();
      expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
        channel: "C0HOTFIX",
      });
    } finally {
      over.channels = null;
    }
  });

  describe("a top-level message in the dev channel", () => {
    const top = {
      channel: "C0HOTFIX",
      ts: "100.000",
      thread_ts: null,
      message_id: "C0HOTFIX-100.000",
    };
    function mocks() {
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on(
        "POST",
        /\/api\/tickets$/,
        (c) => ({
          ...ticket({ summary: (c.body as { summary: string }).summary, post_ts: null }),
          created: true,
        }),
        201,
      );
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
      on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    }

    it("posts every ticket of a top-level message in its thread, numbered", async () => {
      over.channels = ["C0HOTFIX"];
      try {
        mocks();
        await report(dir([item({ summary: "one" }), item({ summary: "two" })], top));
        const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
        expect(posts.map((p) => p.thread_ts)).toEqual(["100.000", "100.000"]);
        expect(posts.map((p) => p.text)).toEqual(["1. one", "2. two"]);
        expect(String(posts[0]?.blocks)).toContain("*1.* ");
        expect(String(posts[1]?.blocks)).toContain("*2.* ");
        for (const c of sent("PATCH", /\/api\/tickets\/abc123$/))
          expect(c.body).toMatchObject({ channel: "C0HOTFIX", thread_ts: "100.000" });
      } finally {
        over.channels = null;
      }
    });

    it("keeps a single ticket unnumbered", async () => {
      over.channels = ["C0HOTFIX"];
      try {
        mocks();
        await report(dir([item({ summary: "one" })], top));
        const post = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
        expect(post?.text).toBe("one");
        expect(String(post?.blocks)).not.toContain("*1.*");
        expect(post?.thread_ts).toBe("100.000");
      } finally {
        over.channels = null;
      }
    });

    it("still posts tracked-thread reports top-level in the dev channel, with the link", async () => {
      over.channels = ["C0HOTFIX"];
      try {
        mocks();
        await report(dir([item({ summary: "one" }), item({ summary: "two" })]));
        const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
        expect(posts.map((p) => p.channel)).toEqual(["C0HOTFIX", "C0HOTFIX"]);
        expect(posts.map((p) => p.thread_ts)).toEqual([undefined, undefined]);
        expect(posts.map((p) => p.text)).toEqual(["one", "two"]);
        expect(String(posts[0]?.blocks)).toContain("https://slack.test/p");
      } finally {
        over.channels = null;
      }
    });
  });

  it("posts Not a bug, the plan button and Open in Claude Code with a plan and no key", async () => {
    // As the platform runs today: risk ask, the owner's plan, and no key in the Worker.
    over.risk = "ask";
    try {
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("GET", /\/api\/plans$/, () => ({ on: true, api: false }));
      on(
        "POST",
        /\/api\/tickets$/,
        (c) => ({
          ...ticket({ state: (c.body as { state: string }).state, post_ts: null }),
          created: true,
        }),
        201,
      );
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
      on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
      await report(dir([item()], { text: "the faq is cut off on my phone" }));
      const blocks = JSON.parse(
        String(sent("POST", /chat\.postMessage/).map(slackArgs)[0]?.blocks),
      ) as { type: string; elements?: { action_id: string; url?: string }[] }[];
      const actions = blocks.find((b) => b.type === "actions")?.elements ?? [];
      expect(actions.map((e) => e.action_id)).toEqual([
        "not_a_bug",
        "fix_subscription",
        "open_claude",
      ]);
      const prompt = new URL(String(actions[2]?.url)).searchParams.get("prompt");
      // The ticket, what the reporter wrote, and the link back to it.
      for (const part of ["abc123", "the faq is cut off on my phone", "https://slack.test/p"])
        expect(prompt).toContain(part);
    } finally {
      over.risk = "auto";
    }
  });

  it("offers nothing that starts a fix, and promises none, when the site's fixes are off", async () => {
    over.risk = "never";
    try {
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("GET", /\/api\/plans$/, () => ({ on: true }));
      on(
        "POST",
        /\/api\/tickets$/,
        (c) => ({
          ...ticket({ state: (c.body as { state: string }).state, post_ts: null }),
          created: true,
        }),
        201,
      );
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
      on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
      const d = dir([item()]);
      const triaged = { items: [item()], actions: [], status_question: true };
      writeFileSync(join(d, "items.json"), JSON.stringify(triaged));
      await report(d);
      expect(sent("POST", /\/api\/tickets$/)[0]?.body).toMatchObject({ state: "routed" });
      const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
      const blocks = String(posts.find((a) => a.blocks)?.blocks);
      expect(blocks).toContain("not_a_bug");
      expect(blocks).not.toContain("fix_anyway");
      expect(blocks).not.toContain("fix_subscription");
      expect(blocks).not.toContain("open_claude");
      expect(blocks).toContain("Fixes are off for this site right now");
      expect(posts.map((a) => String(a.text))).toContainEqual(
        expect.stringContaining("all with the leads"),
      );
    } finally {
      over.risk = "auto";
    }
  });

  it("adds nothing twice when a resend finds its message already counted on the first ticket", async () => {
    let dupe = ticket({ id: "dup001", state: "pr_open" });
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("GET", /\/api\/tickets\/dup001$/, () => dupe);
    on("PATCH", /\/api\/tickets\/dup001$/, (c) => {
      dupe = { ...dupe, ...(c.body as object) };
      return dupe;
    });
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    const d = dir([item({ kind: "duplicate", duplicate_of: "dup001" })]);
    await report(d);
    await report(d);
    expect(sent("PATCH", /\/api\/tickets\/dup001$/)).toHaveLength(1);
    expect(
      sent("POST", /chat\.postMessage/)
        .map(slackArgs)
        .map((a) => a.text),
    ).toEqual([expect.stringContaining("Reported again")]);
    // Anything that isn't a ticket's post keeps unfurls off.
    expect(sent("POST", /chat\.postMessage/).map(slackArgs)[0]).toMatchObject({
      unfurl_links: "false",
      unfurl_media: "false",
    });
  });

  it("opens no second ticket when a resent answer finds its question already answered", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "queued" }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item()], { ticket: "abc123" }));
    expect(sent("POST", /\/api\/tickets$/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\//)).toEqual([]);
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
  });

  it("only announces a lead's close when the Worker took it", async () => {
    const d = dir([], { is_lead: true });
    writeFileSync(
      join(d, "items.json"),
      JSON.stringify({
        items: [],
        actions: [{ action: "close", ticket: "abc123", note: "done" }],
        status_question: false,
      }),
    );
    on("GET", /\/api\/tickets\/abc123$/, () => ticket());
    on("PATCH", /\/api\/tickets\/abc123$/, () => ({ error: "nope" }), 409);
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(d);
    expect(
      sent("POST", /chat\.postMessage/)
        .map(slackArgs)
        .some((a) => String(a.text).includes("Closed")),
    ).toBe(false);
    // Who closed it goes with the move, for the ticket's post.
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
      state: "closed",
      outcome: "Closed by <@U0MEMBER01>",
    });
  });
});

describe("prepare", () => {
  it("marks a paused ticket failed with the reason instead of starting", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket());
    on("GET", /\/api\/state\//, () => ({ paused: true, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    expect(await prepare("abc123")).toBeNull();
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "failed", error: "the bot is paused" },
    ]);
  });

  it("starts nothing for a site whose fixes are off, even forced, and sends a queued ticket back to the leads", async () => {
    over.risk = "never";
    try {
      on("GET", /\/api\/tickets\/abc123$/, () => ticket({ force: 1 }));
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "routed" }));
      expect(await prepare("abc123")).toBeNull();
      expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
        { state: "routed" },
      ]);
    } finally {
      over.risk = "auto";
    }
  });

  it("fails a ticket that already has a PR, with its link, instead of returning quietly", async () => {
    const url = "https://github.com/nwplus/external-templates/pull/5";
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ pr_number: 5, pr_url: url }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    expect(await prepare("abc123")).toBeNull();
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "failed", error: `it already has a PR, ${url}` },
    ]);
  });

  it("puts a follow-up whose prepare crashes back on its PR, and leaves a crashed fix failed", async () => {
    const crash = async (t: ReturnType<typeof ticket>, followupTs?: string) => {
      routes = [];
      calls = [];
      on("GET", /\/api\/tickets\/abc123$/, () => t);
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
      on("GET", /\/api\/messages\//, () => ({ error: "down" }), 500);
      await expect(prepare("abc123", followupTs)).rejects.toThrow();
      return sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body);
    };
    const open = ticket({ state: "pr_open", branch: "hotfix/x-abc123", pr_number: 5 });
    expect(await crash(open, "201.000")).toEqual([
      { state: "running" },
      { state: "pr_open", error: "prepare failed" },
    ]);
    expect(await crash(ticket())).toEqual([
      { state: "running" },
      { state: "failed", error: "prepare failed" },
    ]);
  });

  it("leaves inputs with Slack file links and their hashes, never the bytes", async () => {
    const before = JSON.stringify({ mode: "fix", ticket: { inputs: '{"mode":"fix"}' } });
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ inputs: before }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: apiTarget.id,
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({
      ok: true,
      messages: [{ ts: "100.000", text: "the faq title is cut off" }],
    }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1, 2, 3])));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("PUT", /\/api\/tickets\/abc123\/inputs$/, () => new Response(null, { status: 204 }));
    const inputs = await prepare("abc123");
    const put = sent("PUT", /\/inputs$/)[0]?.body as {
      files: { url: string }[];
      hashes: string[];
      branch: string;
      mode: string;
      ticket: { inputs: string | null };
    };
    expect(put.mode).toBe("fix");
    // The last run's inputs stay out, so they don't nest (and double) with every run.
    expect(put.ticket.inputs).toBeNull();
    expect(put.files).toEqual([
      { name: "a.png", source: "slack", url: "https://files.slack.com/a.png" },
    ]);
    expect(put.hashes).toEqual([
      "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    ]);
    expect(put.branch).toMatch(/^hotfix\/faq-faq-title-cut-off-abc123$/);
    expect(inputs?.text).toBe("the faq title is cut off");
    expect(put).not.toHaveProperty("site_url");
  });

  it("leaves out a screenshot deleted from Slack since, instead of failing every run", async () => {
    const item = JSON.stringify({
      image_files: ["gone.png", "a.png"].map((name) => ({
        name,
        url: `https://files.slack.com/${name}`,
      })),
    });
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ item }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: apiTarget.id,
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({ ok: true, messages: [{ ts: "100.000" }] }));
    on("GET", /files\.slack\.com\/gone\.png/, () => new Response("gone", { status: 404 }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1, 2, 3])));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    await prepare("abc123");
    const put = sent("PUT", /\/inputs$/)[0]?.body as {
      files: { name: string }[];
      images: number[];
      hashes: string[];
    };
    expect(put.files.map((f) => f.name)).toEqual(["a.png"]);
    expect(put.images).toEqual([0]);
    expect(put.hashes).toHaveLength(1);
  });

  it("gives the agent what the reporter answered when the bot asked for more", async () => {
    const item = JSON.stringify({ image_files: [], answer: "the accordion on the faq" });
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ item }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: "50.000",
      user: "U1",
      target: apiTarget.id,
      source: "qa_thread",
      ticket: null,
    }));
    on("POST", /conversations\.replies/, () => ({
      ok: true,
      messages: [{ ts: "100.000", user: "U1", text: "something's off" }],
    }));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    await prepare("abc123");
    expect((sent("PUT", /\/inputs$/)[0]?.body as { text: string } | undefined)?.text).toBe(
      "something's off\n\nWhen the bot asked for more, they wrote:\nthe accordion on the faq",
    );
  });

  describe("the ticket thread's PNGs", () => {
    const png = (name: string, mimetype = "image/png") => ({
      name,
      mimetype,
      url_private_download: `https://files.slack.com/${name}`,
    });
    async function run(t: ReturnType<typeof ticket>, followupTs?: string) {
      on("GET", /\/api\/tickets\/abc123$/, () => t);
      on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
      on("GET", /\/api\/messages\//, () => ({
        channel: "C0QA",
        ts: "100.000",
        thread_ts: null,
        user: "U1",
        target: apiTarget.id,
        ticket: null,
      }));
      on("POST", /conversations\.history/, () => ({ ok: true, messages: [{ ts: "100.000" }] }));
      // A lead's and a member's PNG, a member's text file and the bot's own shot.
      on("POST", /conversations\.replies/, (c) =>
        slackArgs(c).ts === "200.000"
          ? {
              ok: true,
              messages: [
                { ts: "200.000", user: "U0LEAD0001", text: "like this", files: [png("lead.png")] },
                {
                  user: "U0MEMBER01",
                  text: "and this",
                  files: [png("member.png"), png("notes.txt", "text/plain")],
                },
                { bot_id: "B0BOT", text: "Before / After", files: [png("after.png")] },
              ],
            }
          : { ok: true, messages: [] },
      );
      on("GET", /files\.slack\.com\//, () => new Response(new Uint8Array([1])));
      on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
      await prepare("abc123", followupTs);
      return sent("PUT", /\/inputs$/)[0]?.body as Record<string, unknown>;
    }

    // The lead's post is this ticket's report here, so it's already the ticket's text and images.
    it("gives a fix run what people replied under its ticket, without the report or the bot's posts", async () => {
      const put = await run(ticket({ message_id: "C0HOTFIX-200.000" }));
      expect(put.files).toEqual(
        ["a.png", "member.png"].map((name) => ({
          name,
          source: "slack",
          url: `https://files.slack.com/${name}`,
        })),
      );
      expect(put.images).toEqual([0, 1]);
      expect(put.thread).toEqual([{ author: "member", text: "and this" }]);
      expect(put).not.toHaveProperty("frame");
    });

    it("reads the reporter's own thread too when they reported in a public channel, in order", async () => {
      over.channels = ["C0HOTFIX", "C0PUBLIC"];
      try {
        const threads: Record<string, unknown[]> = {
          "C0HOTFIX 200.000": [
            { ts: "200.000", bot_id: "B0BOT", text: "the card" },
            { ts: "230.000", user: "U0LEAD0001", text: "check the footer as well" },
          ],
          "C0PUBLIC 100.000": [
            { ts: "100.000", user: "U1", text: "the report" },
            { ts: "210.000", user: "U1", text: "it's on ipad too", files: [png("ipad.png")] },
            { ts: "220.000", bot_id: "B0BOT", text: "someone is working on this one" },
          ],
        };
        const both = async (t: ReturnType<typeof ticket>, followupTs?: string) => {
          routes = [];
          calls = [];
          on("GET", /\/api\/messages\//, () => ({
            channel: "C0PUBLIC",
            ts: "100.000",
            thread_ts: null,
            user: "U1",
            target: apiTarget.id,
            source: "channel",
            ticket: null,
          }));
          on("POST", /conversations\.replies/, (c) => ({
            ok: true,
            messages: threads[`${slackArgs(c).channel} ${slackArgs(c).ts}`],
          }));
          return (await run(t, followupTs)).thread;
        };
        const at = { message_id: "C0PUBLIC-100.000" };
        const added = [
          { author: "member", text: "it's on ipad too" },
          { author: "lead", text: "check the footer as well" },
        ];
        expect(await both(ticket(at))).toEqual(added);
        const put = sent("PUT", /\/inputs$/)[0]?.body as { files: { name: string }[] };
        expect(put.files.map((f) => f.name)).toEqual(["a.png", "ipad.png"]);
        // A follow-up reads the bot's side of the ticket's own thread as well.
        const open = ticket({ ...at, state: "pr_open", branch: "hotfix/x-abc123", pr_number: 5 });
        expect(await both(open, "210.000")).toEqual([
          { author: "the bot", text: "the card" },
          ...added,
        ]);
      } finally {
        over.channels = null;
      }
    });

    it("runs a fix on the report alone when its thread can't be read", async () => {
      on("POST", /conversations\.replies/, () => ({ ok: false, error: "thread_not_found" }));
      const put = await run(ticket());
      expect(put.images).toEqual([0]);
      expect(put.thread).toEqual([]);
    });

    it("gives every member's PNG to a follow-up as an image, the lead's too", async () => {
      const open = ticket({ state: "pr_open", branch: "hotfix/x-abc123", pr_number: 5 });
      const put = await run(open, "201.000");
      expect(put.files).toEqual(
        ["a.png", "lead.png", "member.png"].map((name) => ({
          name,
          source: "slack",
          url: `https://files.slack.com/${name}`,
        })),
      );
      expect(put.images).toEqual([0, 1, 2]);
      expect(put.thread).toEqual([
        { author: "lead", text: "like this" },
        { author: "member", text: "and this" },
        { author: "the bot", text: "Before / After" },
      ]);
      expect(put).not.toHaveProperty("frame");
    });
  });
});

// What GitHub gives a job with id-token: write, for the claim.
const stubOidc = () => {
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://oidc.test/token?v=1");
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "request-token");
  on("GET", /^https:\/\/oidc\.test\//, () => ({ value: "this-run" }));
};

describe("prepare on the owner's plan", () => {
  beforeEach(stubOidc);
  afterEach(() => vi.unstubAllEnvs());

  it("refuses without an unused press, never asks for a ticket that isn't a plan ticket, and puts a refused press back with its button", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "api" }));
    expect(await prepare("abc123", undefined, "subscription")).toBeNull();
    expect(sent("POST", /claim-press/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
    routes = [];
    stubOidc();
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({}), 409);
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "routed" }));
    expect(await prepare("abc123", undefined, "subscription")).toBeNull();
    // Which run is asking comes from GitHub's token, not from a number anyone could send.
    expect(sent("POST", /claim-press/).at(-1)?.body).toEqual({ jwt: "this-run", kind: "fix" });
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "routed" },
    ]);
    const note = sent("POST", /chat\.postMessage/)
      .map(slackArgs)
      .at(-1);
    expect(note?.blocks).toContain("fix_subscription");
  });

  it("goes ahead with a press, past an API budget that's used up", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002" }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 99, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: apiTarget.id,
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({
      ok: true,
      messages: [{ ts: "100.000", text: "t" }],
    }));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1])));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    const r = await prepare("abc123", undefined, "subscription");
    expect(r?.mode).toBe("fix");
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({ state: "running" });
  });

  it("redoes on the PR head the watcher saw, and starts nothing without one", async () => {
    const head = "a".repeat(40);
    const open = () =>
      ticket({ auth: "subscription", state: "pr_open", branch: "hotfix/x-abc123", pr_number: 5 });
    on("GET", /\/api\/tickets\/abc123$/, open);
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002" }));
    on("GET", /\/api\/settings\/conflict:abc123$/, () => new Response("none", { status: 404 }));
    expect(await prepare("abc123", undefined, "subscription", true)).toBeNull();
    expect(sent("POST", /claim-press/)[0]?.body).toEqual({ jwt: "this-run", kind: "redo" });
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
    routes = [];
    stubOidc();
    on("GET", /\/api\/tickets\/abc123$/, open);
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002" }));
    on("GET", /\/api\/settings\/conflict:abc123$/, () => ({ head }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: apiTarget.id,
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({ ok: true, messages: [{ ts: "100.000" }] }));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1])));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    expect(await prepare("abc123", undefined, "subscription", true)).toMatchObject({
      mode: "redo",
      head,
      base: "nwhacks2027_dev",
      branch: "hotfix/x-abc123",
    });
  });
});

describe("prepare on a private target", () => {
  const priv = () => ticket({ target: "platform", area: "api" });

  it("marks the inputs as private, and names the branch after the ticket alone", async () => {
    stubOidc();
    on("GET", /\/api\/tickets\/abc123$/, () => ({ ...priv(), auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002" }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: "platform",
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({ ok: true, messages: [{ ts: "100.000" }] }));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1])));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    const r = await prepare("abc123", undefined, "subscription");
    vi.unstubAllEnvs();
    expect(r?.private).toBe(true);
    // The branch shows in public logs (publish's checkout of a follow-up), so nothing about the
    // bug in it, not even its section.
    expect(r?.branch).toBe("hotfix/abc123");
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toContainEqual({
      branch: "hotfix/abc123",
    });
  });

  // api() reads a 404 as nothing there, which here would mean the token went nowhere.
  it("hands the read token to the Worker, and stops with a fixed line unless it's stored", async () => {
    const token = `ghs_${"a".repeat(36)}`;
    let status = 204;
    on("PUT", /\/api\/tickets\/abc123\/read-token$/, () =>
      status === 204 ? new Response(null, { status }) : new Response(`no ${token}`, { status }),
    );
    await handOverReadToken("/tickets/abc123", token);
    const put = sent("PUT", /read-token$/).map((c) => [c.headers.get("authorization"), c.body]);
    expect(put).toEqual([["Bearer api", { token }]]);
    for (const code of [400, 404, 409]) {
      status = code;
      const error = await handOverReadToken("/tickets/abc123", token).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toBe(`the Worker didn't take the read token (${code})`);
    }
  });
});

describe("publish", () => {
  function checkout() {
    const d = mkdtempSync(join(tmpdir(), "publish-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: d });
    git("init", "-q", "-b", "nwhacks2027_dev");
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "src/a.ts"), "one\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/nwhacks2027_dev", "HEAD");
    return d;
  }
  const inputs = JSON.stringify({ mode: "fix", base: "nwhacks2027_dev", hashes: [] });
  const followInputs = JSON.stringify({ mode: "followup", base: "nwhacks2027_dev", hashes: [] });
  const result = (over: Record<string, unknown> = {}) =>
    new Response(
      JSON.stringify({
        patch: "",
        summary: "done",
        agent_ok: true,
        agent_error: null,
        gate_ok: true,
        gate_reasons: [],
        ...over,
      }),
    );
  const followPatch =
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-two\n+three\n";
  const PR = "https://github.com/nwplus/external-templates/pull/5";
  // Every target has a stack, and publish finds its run's baselines by this, as Actions sets it.
  beforeEach(() => vi.stubEnv("GITHUB_RUN_ID", "561"));
  afterEach(() => vi.unstubAllEnvs());

  // A bare remote holding the base and the bot's PR branch, and publish's checkout of the PR branch.
  // git's insteadOf sends publish's push to GitHub to the bare remote.
  function prRemote(checkout = "hotfix/x-abc123") {
    const d = mkdtempSync(join(tmpdir(), "pr-"));
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd,
        encoding: "utf8",
      }).trim();
    const seed = join(d, "seed");
    mkdirSync(join(seed, "src"), { recursive: true });
    git(seed, "init", "-q", "-b", "nwhacks2027_dev");
    writeFileSync(join(seed, "src/a.ts"), "one\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "base");
    git(seed, "checkout", "-qb", "hotfix/x-abc123");
    writeFileSync(join(seed, "src/a.ts"), "two\n");
    git(seed, "commit", "-qam", "fix");
    const remote = join(d, "remote.git");
    git(d, "init", "-q", "--bare", remote);
    git(seed, "push", "-q", remote, "nwhacks2027_dev", "hotfix/x-abc123");
    const co = join(d, "checkout");
    git(d, "clone", "-q", "-b", checkout, remote, co);
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", `url.${remote}.insteadOf`);
    vi.stubEnv(
      "GIT_CONFIG_VALUE_0",
      "https://x-access-token:ghs_test@github.com/nwplus/external-templates.git",
    );
    return { co, tip: (ref: string) => git(remote, "rev-parse", ref) };
  }

  it("sends a redo whose PR closed back to the ticket, pushing nothing", async () => {
    const { co, tip } = prRemote("nwhacks2027_dev");
    const redoInputs = JSON.stringify({ mode: "redo", base: "nwhacks2027_dev", hashes: [] });
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", pr_number: 5, inputs: redoInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () =>
      result({
        patch:
          "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-one\n+three\n",
      }),
    );
    on("GET", /api\.github\.com\/repos\/nwplus\/external-templates\/pulls\?head=/, () => []);
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    const before = tip("hotfix/x-abc123");
    await publish("abc123", co);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "pr_open", error: "the PR isn't open anymore" },
    ]);
    // The Worker posts why, from the error.
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
    expect(tip("hotfix/x-abc123")).toBe(before);
  });

  it("sends a follow-up whose PR merged while it ran back to the ticket, pushing nothing", async () => {
    const { co, tip } = prRemote();
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", pr_number: 5, inputs: followInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => result({ patch: followPatch }));
    on("GET", /api\.github\.com\/repos\/nwplus\/external-templates\/pulls\?head=/, () => []);
    on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "hotfix-bot" }));
    on("PUT", /\/api\/settings\/pr:abc123$/, () => new Response(null, { status: 204 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    const before = tip("hotfix/x-abc123");
    await publish("abc123", co);
    // Back on pr_open, where the watcher sees the merge and moves it on.
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "pr_open", error: "the PR isn't open anymore" },
    ]);
    // The Worker posts why, from the error.
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
    expect(tip("hotfix/x-abc123")).toBe(before);
  });

  const pushed = (summary: string) => {
    const remote = prRemote();
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => result({ patch: followPatch, summary }));
    on("GET", /api\.github\.com\/repos\/nwplus\/external-templates\/pulls\?head=/, () => []);
    on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "hotfix-bot" }));
    on("PUT", /\/api\/settings\/pr:abc123$/, () => new Response(null, { status: 204 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    return remote;
  };

  it("opens a draft from the template on a public target too, pushing the branch with the token in the URL", async () => {
    const { co } = pushed("Moved the hover peek under a hover media query.");
    on("POST", /api\.github\.com\/repos\/nwplus\/external-templates\/pulls$/, () => ({
      number: 5,
      html_url: PR,
    }));
    await publish("abc123", co);

    const pull = sent("POST", /external-templates\/pulls$/)[0]?.body as {
      draft: boolean;
      body: string;
    };
    expect(pull.draft).toBe(true);
    expect(pull.body.split(PREVIEW_OFF)).toHaveLength(2);
    expect(pull.body).toContain("Moved the hover peek under a hover media query.");
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).at(-1)?.body).toMatchObject({
      state: "pr_open",
      pr_number: 5,
    });
    expect(sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text)).toEqual([
      `Moved the hover peek under a hover media query.\n<${PR}|Draft PR>.`,
    ]);
  });

  it("says nothing in the reply needed a change when a follow-up's patch is empty", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs: followInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => result({ summary: "" }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "pr_open", error: null },
    ]);
    expect(sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text)).toEqual([
      "Nothing in the reply needed a change.",
    ]);
  });

  it("says what the agent found instead when a follow-up changes nothing", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs: followInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () =>
      result({ summary: "The reply asks for new FAQ copy, which lives in Firestore & the CMS." }),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text)).toEqual([
      "The reply asks for new FAQ copy, which lives in Firestore &amp; the CMS.",
    ]);
  });

  it("posts what the agent found before the failure when a fix commits nothing", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () =>
      result({
        summary: "The redirect lives in firebase.json, outside src/**, so it needs a person.",
        gate_ok: false,
        gate_reasons: ["the agent changed nothing"],
      }),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text)).toEqual([
      "The redirect lives in firebase.json, outside src/**, so it needs a person.",
    ]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "failed", error: "the agent changed nothing" },
    ]);
    // The Worker's "This one stopped" note follows the PATCH, so the agent's words come first.
    const order = calls.flatMap((c) =>
      /chat\.postMessage/.test(c.url) ? ["post"] : c.method === "PATCH" ? ["patch"] : [],
    );
    expect(order).toEqual(["post", "patch"]);
  });

  it("never posts a summary that looks like a token, even from a run that failed", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs: followInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () =>
      result({
        patch: followPatch,
        summary: "tried, and xoxb-1-2-3",
        gate_ok: false,
        gate_reasons: ["src/b.ts is outside src/**"],
      }),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "pr_open", error: "src/b.ts is outside src/**" },
    ]);
  });

  it("refuses a summary that looks like it holds a key or token", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () =>
      result({ patch: followPatch, summary: "padding fixed, and xoxb-1-2-3" }),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "failed",
      error: "the summary looks like it holds a key or token",
    });
  });

  it("puts a follow-up whose publish crashes back on its PR", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs: followInputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => new Response("down", { status: 500 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await expect(publish("abc123", checkout())).rejects.toThrow();
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "pr_open", error: "publishing failed" },
    ]);
  });

  it("fails the ticket on a result that doesn't validate", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => new Response(JSON.stringify({ patch: 5 })));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
      state: "failed",
      error: "the fix job didn't hand back a result",
    });
  });

  it("gates the patch again on its own VM and refuses one the agent's gate let through", async () => {
    const patch =
      "diff --git a/.github/x.yml b/.github/x.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/x.yml\n@@ -0,0 +1 @@\n+on: push\n";
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on(
      "GET",
      /\/api\/tickets\/abc123\/result$/,
      () =>
        new Response(
          JSON.stringify({
            patch,
            summary: "done",
            agent_ok: true,
            agent_error: null,
            gate_ok: true,
            gate_reasons: [],
          }),
        ),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
      state: "failed",
      error: ".github/x.yml is a dot path",
    });
    expect(sent("POST", /api\.github\.com/)).toEqual([]);
  });

  const limited = (resets: string | null) =>
    new Response(
      JSON.stringify({
        patch: "",
        summary: "",
        agent_ok: false,
        agent_error: "usage limit",
        agent_limit: { resets },
        gate_ok: false,
        gate_reasons: [],
      }),
    );

  const refused = () =>
    new Response(
      JSON.stringify({
        patch: "",
        summary: "",
        agent_ok: false,
        agent_error: "plan token refused",
        agent_limit: null,
        gate_ok: false,
        gate_reasons: [],
      }),
    );

  it("asks for a new plan token when it was refused, and leaves the ticket waiting", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        inputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => refused());
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { profile: { display_name: "Sam" } } }));
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "routed",
      error: "plan token refused",
    });
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.text).toBe(
      "Sam's Claude plan token was refused, so it has expired or been revoked. They can store a new one (setup step 8) and press again. Open in Claude Code on the ticket's post still runs on yours.",
    );
    expect(msg?.blocks).toContain("fix_subscription");
  });

  it("leaves a fix waiting with the buttons when the plan hits its limit", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        inputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited("epoch:1764612000"));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { profile: { display_name: "Sam" } } }));
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "routed",
      error: "usage limit",
    });
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.text).toBe(
      "Sam's Claude plan hit its usage limit. It resets <!date^1764612000^{date_short_pretty} at {time}|later>. They can press again later. Open in Claude Code on the ticket's post still runs on yours.",
    );
    expect(msg?.blocks).toContain("fix_subscription");
    expect(msg?.blocks).toContain("fix_anyway");
  });

  it("leaves Fix it anyway off the usage-limit post when the Worker holds no key", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        inputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited(null));
    on("GET", /\/api\/plans$/, () => ({ on: true, api: false }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { real_name: "Sam" } }));
    await publish("abc123", checkout());
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.blocks).toContain("fix_subscription");
    expect(msg?.blocks).not.toContain("fix_anyway");
  });

  it("puts a follow-up back on its PR with the follow-up button, and quotes the reset words escaped", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        pr_number: 5,
        inputs: followInputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited("3pm <!here>"));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { real_name: "Sam Lee" } }));
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "pr_open",
      error: "usage limit",
    });
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.text).toContain("It resets 3pm &lt;!here&gt;.");
    expect(msg?.blocks).toContain("followup_subscription");
  });

  it("treats a limit on an API run as an ordinary failure", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited(null));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({ state: "failed" });
  });

  it("reads Claude Code's limit messages, with and without a reset time", () => {
    expect(usageLimit("Claude AI usage limit reached|1764612000")).toEqual({
      resets: "epoch:1764612000",
    });
    expect(usageLimit("You've hit your limit · resets 3pm (America/Vancouver)")).toEqual({
      resets: "3pm (America/Vancouver)",
    });
    expect(usageLimit("Usage limit reached for today")).toEqual({ resets: null });
    expect(usageLimit("TypeError: cannot read property of undefined")).toBeNull();
    expect(resetText(null)).toBe("");
  });

  it("commits as the App's bot user, looked up by slug", async () => {
    process.env.HOTFIX_APP_SLUG = "nwplus-hotfix";
    on("GET", /api\.github\.com\/users\/nwplus-hotfix%5Bbot%5D$/, () => ({ id: 4242 }));
    expect(await identity()).toEqual({
      name: "nwplus-hotfix[bot]",
      email: "4242+nwplus-hotfix[bot]@users.noreply.github.com",
    });
    delete process.env.HOTFIX_APP_SLUG;
    on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "someone" }));
    expect((await identity()).email).toBe("7+someone@users.noreply.github.com");
  });

  // The platform: private, so git's env holds the token. Publish opens the draft from its template
  // and pushes follow-ups and redos straight to the PR's branch.
  describe("on a private target", () => {
    // The signature and IHDR's length, whose zeros make git call it binary as it would a real one.
    const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const PLATFORM_PR = "https://github.com/nwplus/platform/pull/7";
    const TEMPLATE =
      "## Size\n\n<!-- the table\n     goes here -->\n\n## What\n\n<!-- what -->\n\n## Evidence\n\n<!-- flows -->\n\n## Preview\n\n- [x] **Preview** this pull request on its own stack\n";
    const change = (from: string, to: string) =>
      `diff --git a/apps/api/src/a.ts b/apps/api/src/a.ts\n--- a/apps/api/src/a.ts\n+++ b/apps/api/src/a.ts\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
    const home = { path: "e2e/baselines/home.png", sha256: sha(PNG) };
    const e2e = getTarget("platform").stack.e2e;

    // main with the template and, for a follow-up or redo, the PR's branch, with main moved on
    // since. The PR holds a baseline the bot re-recorded on its first run, as big as a real one.
    // git's global config puts the bare remote in GitHub's place, since publish sets
    // GIT_CONFIG_COUNT itself for a private repo.
    function platform(o: { pr?: boolean; ref?: string } = {}) {
      const d = mkdtempSync(join(tmpdir(), "platform-"));
      const git = (cwd: string, ...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
          cwd,
          encoding: "utf8",
        }).trim();
      const seed = join(d, "seed");
      mkdirSync(join(seed, "apps/api/src"), { recursive: true });
      mkdirSync(join(seed, ".github"));
      writeFileSync(join(seed, "apps/api/src/a.ts"), "one\n");
      writeFileSync(join(seed, ".github/pull_request_template.md"), TEMPLATE);
      git(seed, "init", "-q", "-b", "main");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "base");
      if (o.pr) {
        git(seed, "checkout", "-qb", "hotfix/x-abc123");
        writeFileSync(join(seed, "apps/api/src/a.ts"), "two\n");
        mkdirSync(join(seed, "e2e/baselines"), { recursive: true });
        writeFileSync(join(seed, home.path), Buffer.concat([PNG, randomBytes(80 * 1024)]));
        git(seed, "add", ".");
        git(seed, "commit", "-qm", "fix");
        git(seed, "checkout", "-q", "main");
        writeFileSync(join(seed, "apps/api/src/b.ts"), "b\n");
        git(seed, "add", ".");
        git(seed, "commit", "-qm", "later");
      }
      const remote = join(d, "remote.git");
      git(d, "init", "-q", "--bare", remote);
      git(seed, "push", "-q", remote, "--all");
      const co = join(d, "checkout");
      git(d, "clone", "-q", "-b", o.ref ?? "main", remote, co);
      writeFileSync(
        join(d, "gitconfig"),
        `[url "${remote}"]\n\tinsteadOf = https://github.com/nwplus/platform.git\n`,
      );
      vi.stubEnv("GIT_CONFIG_GLOBAL", join(d, "gitconfig"));
      for (const k of Object.keys(gitAuthEnv("x"))) vi.stubEnv(k, undefined);
      vi.stubEnv("GITHUB_RUN_ID", "560");
      return {
        co,
        tip: (ref: string) => git(remote, "rev-parse", ref),
        branches: (pattern: string) => git(remote, "branch", "--list", pattern),
        show: (spec: string) => execFileSync("git", ["show", spec], { cwd: remote }),
      };
    }

    function serve(o: {
      inputs: Record<string, unknown>;
      result?: Record<string, unknown>;
      open?: boolean;
    }) {
      on("GET", /\/api\/tickets\/abc123$/, () =>
        ticket({
          target: "platform",
          area: "api",
          state: "running",
          branch: "hotfix/x-abc123",
          pr_number: o.open ? 7 : null,
          inputs: JSON.stringify({ base: "main", hashes: [], ...o.inputs }),
        }),
      );
      on("GET", /\/api\/tickets\/abc123\/result$/, () =>
        result({ patch: change("one", "three"), baselines: [home], ...o.result }),
      );
      on("GET", /api\.github\.com\/repos\/nwplus\/platform\/pulls\?head=/, () =>
        o.open ? [{ number: 7, html_url: PLATFORM_PR }] : [],
      );
      on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "hotfix-bot" }));
      on(
        "GET",
        /\/api\/tickets\/abc123\/baselines\/e2e\/baselines\/\w+\.png\?run=560$/,
        () => new Response(PNG),
      );
      on("POST", /api\.github\.com\/repos\/nwplus\/platform\/pulls$/, () => ({
        number: 7,
        html_url: PLATFORM_PR,
      }));
      on(
        "DELETE",
        /\/api\/tickets\/abc123\/baselines\?run=560$/,
        () => new Response(null, { status: 204 }),
      );
      on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    }
    const texts = () => sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text);

    it("opens the draft from the template, with one unticked Preview line, a Size table and the checked baselines", async () => {
      const { co, tip, show } = platform();
      serve({ inputs: { mode: "fix" } });
      await publish("abc123", co);

      const pull = sent("POST", /api\.github\.com\/repos\/nwplus\/platform\/pulls$/)[0]?.body as {
        body: string;
      };
      expect(pull).toMatchObject({ draft: true, base: "main", head: "hotfix/x-abc123" });
      expect(pull.body.split(PREVIEW_OFF)).toHaveLength(2);
      expect(pull.body).not.toMatch(/\[[xX]\]\s+\*\*Preview/);
      expect(pull.body).toContain(
        "goes here -->\n\n| Area | Files | + | − |\n|---|---:|---:|---:|\n| e2e baselines (images) | 1 | 0 | 0 |\n| Code | 1 | 1 | 1 |\n",
      );
      expect(pull.body).toContain(
        "1 e2e baseline re-recorded in the Playwright image and checked with a second run: `e2e/baselines/home.png`.",
      );
      // This run's copy, checked, then in the bot's one commit byte for byte, and cleared after.
      expect(sent("GET", /\/baselines\//).map((c) => c.url)).toEqual([
        "https://bot.test/api/tickets/abc123/baselines/e2e/baselines/home.png?run=560",
      ]);
      expect(show("hotfix/x-abc123:e2e/baselines/home.png")).toEqual(PNG);
      expect(tip("hotfix/x-abc123~1")).toBe(tip("main"));
      expect(sent("DELETE", /\/baselines\?run=560$/)).toHaveLength(1);
      // The token went in git's env, never the push's URL (the remote only stands in for the plain
      // one) or .git/config.
      expect(process.env.GIT_CONFIG_VALUE_0).toBe(gitAuthEnv("ghs_test").GIT_CONFIG_VALUE_0);
      expect(readFileSync(join(co, ".git/config"), "utf8")).not.toContain("ghs_test");
      expect(texts()).toEqual([`done\n<${PLATFORM_PR}|Draft PR>. 1 e2e baseline re-recorded.`]);
    });

    it("fails a baseline whose bytes changed since the fix job checked them, pushing nothing", async () => {
      const { co, branches } = platform();
      serve({
        inputs: { mode: "fix" },
        result: { baselines: [{ ...home, sha256: "0".repeat(64) }] },
      });
      await publish("abc123", co);
      expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
        { state: "failed", error: "a baseline changed after the fix job checked it" },
      ]);
      expect(texts()).toEqual(["done"]);
      expect(branches("hotfix/*")).toBe("");
      expect(sent("POST", /api\.github\.com/)).toEqual([]);
    });

    // The fix job's gate refuses this too, but its VM ran the agent, so publish checks again.
    it("refuses a patch that changes e2e baselines itself, pushing nothing", async () => {
      const { co, branches } = platform();
      const baseline =
        "diff --git a/e2e/baselines/x.png b/e2e/baselines/x.png\nnew file mode 100644\n--- /dev/null\n+++ b/e2e/baselines/x.png\n@@ -0,0 +1 @@\n+not from the bot\n";
      serve({ inputs: { mode: "fix" }, result: { patch: `${change("one", "three")}${baseline}` } });
      await publish("abc123", co);
      const error = "the agent changed e2e baselines, which only the bot re-records";
      expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
        { state: "failed", error },
      ]);
      expect(texts()).toEqual(["done"]);
      expect(sent("GET", /\/baselines\//)).toEqual([]);
      expect(branches("hotfix/*")).toBe("");
    });

    it.each([
      ["the e2e flows failed with the fix", "the e2e flows failed with the fix"],
      [null, "the e2e run didn't finish"],
    ])(
      "fails with the fix job's baseline reason (%s), after what the agent found",
      async (reason, error) => {
        const { co, branches } = platform();
        serve({
          inputs: { mode: "fix" },
          result: { baselines: [], baselines_ok: false, baselines_reason: reason },
        });
        await publish("abc123", co);
        expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
          { state: "failed", error },
        ]);
        expect(texts()).toEqual(["done"]);
        expect(sent("GET", /\/baselines\//)).toEqual([]);
        expect(branches("hotfix/*")).toBe("");
      },
    );

    it("pushes a follow-up straight to the PR's branch, past the bot's own baselines on it", async () => {
      const { co, tip, branches } = platform({ pr: true, ref: "hotfix/x-abc123" });
      const head = tip("hotfix/x-abc123");
      serve({
        inputs: { mode: "followup" },
        open: true,
        result: {
          patch: change("two", "three"),
          baselines: [home, { ...home, path: "e2e/baselines/teams.png" }],
        },
      });
      await publish("abc123", co);
      expect(tip("hotfix/x-abc123~1")).toBe(head);
      expect(branches("hotfix/abc123-*")).toBe("");
      expect(texts()).toEqual([
        `done\n<${PLATFORM_PR}|Draft PR> (new commit). 2 e2e baselines re-recorded.`,
      ]);
      expect(JSON.stringify(sent("POST", /chat\.postMessage/).map(slackArgs))).not.toContain(
        "push_followup",
      );
    });

    it("fails a follow-up with no PR number and no open PR, pushing nothing", async () => {
      const { co, tip } = platform({ pr: true, ref: "hotfix/x-abc123" });
      const head = tip("hotfix/x-abc123");
      serve({ inputs: { mode: "followup" }, result: { patch: change("two", "three") } });
      await publish("abc123", co);
      expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
        { state: "pr_open", error: "the PR isn't open anymore" },
      ]);
      expect(texts()).toEqual([]);
      expect(tip("hotfix/x-abc123")).toBe(head);
    });

    it("redoes on the latest base and pushes it over the PR's branch", async () => {
      const { co, tip, branches } = platform({ pr: true });
      serve({ inputs: { mode: "redo", head: tip("hotfix/x-abc123") }, open: true });
      await publish("abc123", co);
      expect(tip("hotfix/x-abc123~1")).toBe(tip("main"));
      expect(branches("hotfix/abc123-*")).toBe("");
      expect(texts()).toEqual([
        "done\nRedone on the latest main and pushed to the PR. 1 e2e baseline re-recorded.",
      ]);
    });

    it("leaves the PR's branch alone on a redo once it moved past the head the watcher saw", async () => {
      const { co, tip } = platform({ pr: true });
      const now = tip("hotfix/x-abc123");
      serve({ inputs: { mode: "redo", head: tip("main~1") }, open: true });
      await expect(publish("abc123", co)).rejects.toThrow(/stale info/);
      expect(tip("hotfix/x-abc123")).toBe(now);
      expect(sent("PATCH", /\/api\/tickets\/abc123$/).at(-1)?.body).toEqual({
        state: "pr_open",
        error: "publishing failed",
      });
    });

    // KV is eventually consistent, so an upload from a minute ago may not show yet.
    it("waits for a baseline the Worker doesn't show yet, but not for a bad one", async () => {
      const co = checkout();
      const url = /\/baselines\/e2e\/baselines\/home\.png\?run=560$/;
      on("GET", url, () =>
        sent("GET", url).length > 1 ? new Response(PNG) : new Response("no", { status: 404 }),
      );
      on("GET", /never\.png\?run=560$/, () => new Response("no", { status: 404 }));
      const add = (list: { path: string; sha256: string }[], tries?: number) =>
        addBaselines({ ticket: "abc123", run: "560", list, e2e, checkout: co, tries, waitMs: 0 });

      expect(await add([home])).toBeNull();
      expect(sent("GET", url)).toHaveLength(2);
      expect(readFileSync(join(co, home.path))).toEqual(PNG);
      expect(
        execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: co, encoding: "utf8" }),
      ).toBe(`${home.path}\n`);
      expect(await add([{ ...home, path: "e2e/baselines/never.png" }], 3)).toBe(
        "a baseline never showed up on the Worker",
      );
      expect(sent("GET", /never\.png/)).toHaveLength(3);
      // Wrong bytes stay wrong, so one read.
      expect(await add([{ ...home, sha256: "0".repeat(64) }])).toBe(
        "a baseline changed after the fix job checked it",
      );
      expect(sent("GET", url)).toHaveLength(3);
    });

    it("refuses every kind of bad baseline, and nothing reaches the checkout", async () => {
      const co = checkout();
      const text = Buffer.from("not a png at all");
      const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
      const bytes: Record<string, Buffer<ArrayBuffer>> = {
        "text.png": text,
        "big.png": big,
        "home.png": PNG,
      };
      on(
        "GET",
        /\/baselines\/e2e\/baselines\/\w+\.png\?run=560$/,
        (c) => new Response(bytes[c.url.match(/(\w+\.png)\?/)?.[1] ?? ""]),
      );
      const one = (path: string, body = PNG) => ({ path, sha256: sha(body) });
      const notPng = "a baseline file wasn't a plain PNG";
      const cases: [{ path: string; sha256: string }[], string][] = [
        [
          Array.from({ length: 11 }, (_, i) => one(`e2e/baselines/${i}.png`)),
          "it changes 11 e2e baselines, more than the 10 a bot PR may",
        ],
        [[one("e2e/baselines/../x.png")], notPng],
        [[one("/e2e/baselines/x.png")], notPng],
        [[one("e2e/flows/x.png")], notPng],
        [[one("e2e/baselines/x.txt")], notPng],
        [[one("e2e/baselines/text.png", text)], notPng],
        [[one("e2e/baselines/big.png", big)], notPng],
        [[one("e2e/baselines/home.png", text)], "a baseline changed after the fix job checked it"],
        [
          [one("e2e/baselines/home.png"), one("e2e/baselines/home.png")],
          "a baseline was listed twice",
        ],
      ];
      for (const [list, reason] of cases)
        expect(
          await addBaselines({ ticket: "abc123", run: "560", list, e2e, checkout: co, waitMs: 0 }),
        ).toBe(reason);
      // The count and the paths go first, so only the last three were fetched.
      expect(sent("GET", /\/baselines\//)).toHaveLength(3);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: co, encoding: "utf8" })).toBe(
        "",
      );
    });
  });
});

describe("redo", () => {
  // The PR's branch and a base that moved on since, behind a bare remote, and a clone of the base.
  function conflicted() {
    const d = mkdtempSync(join(tmpdir(), "redo-"));
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd,
        encoding: "utf8",
      });
    const seed = join(d, "seed");
    mkdirSync(join(seed, "src"), { recursive: true });
    git(seed, "init", "-q", "-b", "nwhacks2027_dev");
    writeFileSync(join(seed, "src/a.ts"), "one\n");
    writeFileSync(join(seed, "src/b.ts"), "b\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "base");
    git(seed, "checkout", "-qb", "hotfix/x-abc123");
    writeFileSync(join(seed, "src/a.ts"), "two\n");
    writeFileSync(join(seed, "src/b.ts"), "b, fixed\n");
    git(seed, "commit", "-qam", "fix");
    git(seed, "checkout", "-q", "nwhacks2027_dev");
    writeFileSync(join(seed, "src/a.ts"), "uno\n");
    git(seed, "commit", "-qam", "someone else's change");
    const remote = join(d, "remote.git");
    git(d, "init", "-q", "--bare", remote);
    git(seed, "push", "-q", remote, "nwhacks2027_dev", "hotfix/x-abc123");
    const co = join(d, "checkout");
    git(d, "clone", "-q", "-b", "nwhacks2027_dev", remote, co);
    return { co, git };
  }

  it("merges the PR's branch into the latest base, leaving only the real conflicts", () => {
    const { co, git } = conflicted();
    expect(mergeForRedo(co, "hotfix/x-abc123", "nwhacks2027_dev")).toEqual(["src/a.ts"]);
    const a = readFileSync(join(co, "src/a.ts"), "utf8");
    expect(a).toContain("<<<<<<< HEAD");
    expect(a).toContain("uno");
    expect(a).toContain("two");
    // The fix's other change came over without a conflict, and nothing got committed.
    expect(readFileSync(join(co, "src/b.ts"), "utf8")).toBe("b, fixed\n");
    expect(git(co, "rev-parse", "HEAD")).toBe(git(co, "rev-parse", "origin/nwhacks2027_dev"));
  });

  // A private target's clone already has both refs, and its token is revoked by then.
  it("merges what the checkout already has, with no fetch, when asked to", () => {
    const { co, git } = conflicted();
    git(co, "remote", "set-url", "origin", join(co, "missing"));
    expect(mergeForRedo(co, "hotfix/x-abc123", "nwhacks2027_dev", false)).toEqual(["src/a.ts"]);
  });

  // git leaves a baseline unmerged when the base deleted it and the PR re-recorded it.
  it("puts back the base's baselines, even one the base deleted since", () => {
    const d = mkdtempSync(join(tmpdir(), "redo-"));
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd,
        encoding: "utf8",
      });
    const seed = join(d, "seed");
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(seed, path)), { recursive: true });
      writeFileSync(join(seed, path), text);
    };
    git(d, "init", "-q", "-b", "main", seed);
    write("src/a.ts", "one\n");
    write("e2e/baselines/gone.png", "base");
    write("e2e/baselines/kept.png", "base");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "base");
    git(seed, "checkout", "-qb", "hotfix/abc123");
    write("src/a.ts", "two\n");
    write("e2e/baselines/gone.png", "re-recorded");
    write("e2e/baselines/kept.png", "re-recorded");
    git(seed, "commit", "-qam", "fix and its baselines");
    git(seed, "checkout", "-q", "main");
    write("src/a.ts", "uno\n");
    git(seed, "rm", "-q", "e2e/baselines/gone.png");
    git(seed, "commit", "-qam", "someone else's change, and a flow went");
    git(d, "init", "-q", "--bare", "remote.git");
    git(seed, "push", "-q", join(d, "remote.git"), "main", "hotfix/abc123");
    const co = join(d, "checkout");
    git(d, "clone", "-q", "-b", "main", join(d, "remote.git"), co);

    const conflicts = mergeForRedo(co, "hotfix/abc123", "main");
    expect(conflicts.sort()).toEqual(["e2e/baselines/gone.png", "src/a.ts"]);
    expect(baseBaselines(co, "e2e/baselines/", conflicts)).toEqual(["src/a.ts"]);
    expect(existsSync(join(co, "e2e/baselines/gone.png"))).toBe(false);
    expect(readFileSync(join(co, "e2e/baselines/kept.png"), "utf8")).toBe("base");
    expect(git(co, "status", "--porcelain", "--", "e2e/baselines/")).toBe("");
  });
});

describe("load", () => {
  const row = {
    channel: "C0QA",
    ts: "100.000",
    thread_ts: null,
    user: "U1",
    target: apiTarget.id,
    ticket: null,
    triaged_at: null,
  };

  it("marks a message it can't read as triaged, and stops at one an earlier run finished", async () => {
    on("GET", /\/api\/messages\/C0QA-100\.000$/, () => row);
    on("POST", /conversations\.history/, () => ({ ok: false, error: "not_in_channel" }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    expect(await load("C0QA-100.000", mkdtempSync(join(tmpdir(), "load-")))).toBeNull();
    expect(sent("POST", /\/triaged$/)).toHaveLength(1);
    routes = [];
    calls = [];
    on("GET", /\/api\/messages\/C0QA-100\.000$/, () => ({ ...row, triaged_at: "2026-11-26" }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    expect(await load("C0QA-100.000", mkdtempSync(join(tmpdir(), "load-")))).toBeNull();
    expect(sent("POST", /slack\.com/)).toEqual([]);
  });

  it("marks the open ticket a reply's own post made, so triage can file the reply under it", async () => {
    on("GET", /\/api\/messages\/C0QA-101\.000$/, () => ({
      ...row,
      ts: "101.000",
      thread_ts: "100.000",
    }));
    on("POST", /conversations\.replies/, () => ({
      ok: true,
      messages: [
        { ts: "100.000", user: "U1", text: "the faq is cut off" },
        { ts: "101.000", user: "U1", text: "here's the screenshot" },
      ],
    }));
    on("GET", /\/api\/tickets\?target=/, () => [
      ticket({ id: "abc123", message_id: "C0QA-100.000" }),
      ticket({ id: "def456", message_id: "C0QA-7.000" }),
    ]);
    const d = mkdtempSync(join(tmpdir(), "load-"));
    expect((await load("C0QA-101.000", d))?.context).toEqual([
      { author: "member-1", text: "the faq is cut off" },
    ]);
    const open = JSON.parse(readFileSync(join(d, "open.json"), "utf8")) as {
      id: string;
      parent?: boolean;
    }[];
    expect(open.map((t) => [t.id, t.parent ?? false])).toEqual([
      ["abc123", true],
      ["def456", false],
    ]);
  });
});

describe("slack", () => {
  it("waits as long as Slack asks when it's posting too fast", async () => {
    on("POST", /chat\.postMessage/, () =>
      sent("POST", /chat\.postMessage/).length < 3
        ? new Response("", { status: 429, headers: { "retry-after": "0.01" } })
        : { ok: true, ts: "1.0" },
    );
    expect(await slack("chat.postMessage", { channel: "C1" })).toMatchObject({ ts: "1.0" });
    expect(sent("POST", /chat\.postMessage/)).toHaveLength(3);
  });
});

describe("leadsOf", () => {
  it("takes the Worker's leads for a target with a lead group, and just the list if it can't say", async () => {
    const t = { ...apiTarget, slack: { ...apiTarget.slack, lead_group: "dev" } };
    on("GET", /\/api\/leads\/api-site$/, () => [...apiTarget.slack.leads, "U0DEV00001"]);
    expect(await leadsOf(t)).toEqual([...apiTarget.slack.leads, "U0DEV00001"]);
    // Unmocked, the Worker answers 500.
    routes = [];
    expect(await leadsOf(t)).toEqual(apiTarget.slack.leads);
    // No group, no call.
    expect(await leadsOf(apiTarget)).toEqual(apiTarget.slack.leads);
    expect(sent("GET", /\/api\/leads\//)).toHaveLength(2);
  });
});

describe("watch", () => {
  const gh = (path: string) =>
    new RegExp(`api\\.github\\.com/repos/nwplus/external-templates${path}`);

  it("says once per head when the PR conflicts, with the redo button, and forgets it once it clears", async () => {
    const head = "a".repeat(40);
    let pr: Record<string, unknown> = {
      state: "open",
      merged: false,
      merge_commit_sha: null,
      mergeable: false,
      head: { sha: head },
      base: { ref: "nwhacks2027_dev" },
    };
    let seen: unknown = null;
    const key = /\/api\/settings\/conflict:abc123$/;
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "pr_open", pr_number: 9 }));
    on("GET", gh("/pulls/9$"), () => pr);
    on("GET", key, () => seen ?? new Response("none", { status: 404 }));
    on("PUT", key, (c) => {
      seen = c.body;
      return new Response(null, { status: 204 });
    });
    on("DELETE", key, () => {
      seen = null;
      return new Response(null, { status: 204 });
    });
    on("GET", /\/api\/plans$/, () => ({ on: true, api: false, owner: "U08QV6CJBGB" }));
    await watch("abc123");
    await watch("abc123");
    const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
    expect(posts).toHaveLength(1);
    // Only the plan's owner can press Redo, so the post pings them.
    expect(posts[0]?.text).toMatch(/^<@U08QV6CJBGB>, this waits for your Claude plan\. /);
    expect(posts[0]?.text).toContain("This PR conflicts with nwhacks2027_dev now.");
    expect(posts[0]?.text).toContain(
      "https://github.com/nwplus/external-templates/pull/9/conflicts",
    );
    expect(posts[0]?.blocks).toContain("redo_subscription");
    expect(seen).toEqual({ head });
    pr = { ...pr, mergeable: true };
    await watch("abc123");
    expect(seen).toBeNull();
  });

  it("does the conflict check on an open PR, then nothing", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "pr_open", pr_number: 9 }));
    on("GET", gh("/pulls/9$"), () => ({
      state: "open",
      merged: false,
      merge_commit_sha: null,
      mergeable: true,
      head: { sha: "a".repeat(40) },
      base: { ref: "nwhacks2027_dev" },
    }));
    on("GET", /\/api\/settings\/conflict:abc123$/, () => new Response("none", { status: 404 }));
    await watch("abc123");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://bot.test/api/tickets/abc123",
      "GET https://api.github.com/repos/nwplus/external-templates/pulls/9",
      "GET https://bot.test/api/settings/conflict:abc123",
    ]);
  });

  it("says Live once prod has the merge, with no browser or screenshot, and nothing if someone already did", async () => {
    const merge = "m".repeat(40);
    let t = ticket({ state: "merged", pr_number: 9 });
    let taken = false;
    on("GET", /\/api\/tickets\/abc123$/, () => t);
    on("GET", /\/api\/tickets\?message_id=/, () => [t]);
    on("GET", gh("/pulls/9$"), () => ({
      state: "closed",
      merged: true,
      merge_commit_sha: merge,
      base: { ref: "nwhacks2027_dev" },
    }));
    on("GET", gh(`/compare/${merge}\\.\\.\\.nwhacks2027_main$`), () => ({ status: "identical" }));
    on("PATCH", /\/api\/tickets\/abc123$/, (c) => {
      if (taken) return Response.json({ error: "can't move live to live" }, { status: 409 });
      t = { ...t, ...(c.body as object) };
      return t;
    });
    on("DELETE", /\/api\/settings\/staged:abc123$/, () => new Response(null, { status: 204 }));
    await watch("abc123");
    expect(t).toMatchObject({ state: "live", error: null });
    taken = true;
    t = { ...t, state: "merged" };
    await watch("abc123");
    expect(sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text)).toEqual([
      "Live on https://api-site.example",
    ]);
    expect(sent("POST", /files\.getUploadURLExternal/)).toEqual([]);
  });

  it("leaves a pushed branch with no PR number alone: no lookup, nothing to watch", async () => {
    const t = ticket({ state: "pr_open", branch: "hotfix/sponsors-x-abc123", pr_number: null });
    on("GET", /\/api\/tickets\?target=/, () => [t]);
    on("GET", /\/api\/tickets\/abc123$/, () => t);
    expect(await due(apiTarget.id)).toEqual([]);
    await watch("abc123");
    expect(sent("GET", /api\.github\.com/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
  });

  it("closes the bot's PR with a comment when the ticket was closed in Slack, once", async () => {
    let closed: unknown = null;
    const key = /\/api\/settings\/pr_closed:abc123$/;
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "closed", pr_number: 9 }));
    on("GET", gh("/pulls/9$"), () => ({
      state: "open",
      merged: false,
      merge_commit_sha: null,
      base: { ref: "nwhacks2027_dev" },
    }));
    on("POST", gh("/issues/9/comments$"), () => ({}));
    on("PATCH", gh("/pulls/9$"), () => ({}));
    on("GET", key, () => closed ?? new Response("none", { status: 404 }));
    on("PUT", key, (c) => {
      closed = c.body;
      return new Response(null, { status: 204 });
    });
    await watch("abc123");
    // A lead reopened it, and the watcher still visits closed tickets for two days.
    await watch("abc123");
    expect(sent("PATCH", gh("/pulls/9$")).map((c) => c.body)).toEqual([{ state: "closed" }]);
    expect(sent("POST", gh("/issues/9/comments$"))).toHaveLength(1);
  });

  describe("promote", () => {
    const pf = (path: string) => new RegExp(`api\\.github\\.com/repos/nwplus/platform${path}`);
    const merge = "m".repeat(40);
    const deployed = "d".repeat(40);
    const key = /\/api\/settings\/staged:abc123$/;
    let t = ticket();
    let prod = "behind";
    let main = "ahead";
    let staged: unknown = null;
    let pr: Record<string, unknown> = {};
    // Tickets from the same message, sharing its thread, made before this one.
    let before: unknown[] = [];

    beforeEach(() => {
      main = "ahead";
      prod = "behind";
      before = [];
      pr = { state: "closed", merged: true, merge_commit_sha: merge, base: { ref: "main" } };
      staged = null;
      t = ticket({ target: "platform", area: "portal", state: "merged", pr_number: 7 });
      on("GET", /\/api\/tickets\/abc123$/, () => t);
      on("GET", /\/api\/tickets\?message_id=/, () => [...before, t]);
      on("GET", pf("/pulls/7$"), () => pr);
      on(
        "GET",
        pf("/actions/workflows/deploy\\.yml/runs\\?branch=main&status=success&per_page=1$"),
        () => ({
          workflow_runs: [{ head_sha: deployed }],
        }),
      );
      on("GET", pf(`/compare/${merge}\\.\\.\\.${deployed}$`), () =>
        main === "404" ? new Response("Not Found", { status: 404 }) : { status: main },
      );
      on("GET", pf(`/compare/${merge}\\.\\.\\.prod$`), () =>
        prod === "502" ? new Response("Bad Gateway", { status: 502 }) : { status: prod },
      );
      on("GET", key, () => staged ?? new Response("none", { status: 404 }));
      on("PUT", key, (c) => {
        staged = c.body;
        return new Response(null, { status: 204 });
      });
      // The Worker's part: the reporters hear it from there. An older Worker answers 404.
      on("POST", /\/api\/tickets\/abc123\/staged$/, () => new Response("none", { status: 404 }));
      on("DELETE", key, () => {
        staged = null;
        return new Response(null, { status: 204 });
      });
      on("PATCH", /\/api\/tickets\/abc123$/, (c) => {
        t = { ...t, ...(c.body as object) };
        return t;
      });
    });
    const said = () => sent("POST", /chat\.postMessage/).map((c) => slackArgs(c).text);

    it("says on staging once the deploy contains the merge, and only once", async () => {
      await watch("abc123");
      await watch("abc123");
      expect(said()).toEqual(["On staging: https://portal.seminus.io"]);
      expect(sent("POST", /\/staged$/)).toHaveLength(1);
      expect(t.state).toBe("merged");
    });

    it("says nothing while the deploy on main doesn't contain the merge yet", async () => {
      main = "behind";
      await watch("abc123");
      expect(said()).toEqual([]);
      expect(staged).toBeNull();
    });

    it("keeps the ticket merged while prod is behind, then goes live once prod has it", async () => {
      await watch("abc123");
      expect(t.state).toBe("merged");
      prod = "identical";
      await watch("abc123");
      expect(t).toMatchObject({ state: "live", error: null });
      expect(said()).toEqual([
        "On staging: https://portal.seminus.io",
        "Live on https://portal.nwplus.io",
      ]);
      expect(staged).toBeNull();
      // never a screenshot for the platform
      expect(sent("POST", /files\.getUploadURLExternal/)).toEqual([]);
    });

    it("goes live when prod is ahead of the merge too, and never opens a sync PR", async () => {
      prod = "ahead";
      await watch("abc123");
      expect(t.state).toBe("live");
      expect(sent("POST", pf("/pulls$"))).toEqual([]);
    });

    // Prod is checked first, so a staging lookup that throws can't hold the ticket back.
    it("goes live once prod has the merge even when the staging compare is a 404", async () => {
      main = "404";
      prod = "identical";
      await watch("abc123");
      expect(t).toMatchObject({ state: "live", error: null });
      expect(said()).toEqual(["Live on https://portal.nwplus.io"]);
    });

    it("still says on staging when the prod compare fails", async () => {
      prod = "502";
      await watch("abc123");
      expect(said()).toEqual(["On staging: https://portal.seminus.io"]);
      expect(t.state).toBe("merged");
    });

    // Nothing reads the note once the ticket is live, so a Slack error can't strand it.
    it("clears the staged note before saying Live", async () => {
      staged = { at: "2026-12-14T00:00:00.000Z" };
      prod = "identical";
      on("POST", /chat\.postMessage/, () => ({ ok: false, error: "channel_not_found" }));
      await expect(watch("abc123")).rejects.toThrow("channel_not_found");
      expect(t.state).toBe("live");
      expect(staged).toBeNull();
    });

    it("starts its line with the ticket's number in a thread several tickets share", async () => {
      before = [ticket({ id: "first1", target: "platform", state: "pr_open" })];
      await watch("abc123");
      expect(said()).toEqual(["*2.* On staging: https://portal.seminus.io"]);
    });

    it("leaves a pr_open ticket on an area without a preview alone", async () => {
      t = ticket({ target: "platform", area: "portal", state: "pr_open", pr_number: 7 });
      pr = {
        state: "open",
        merged: false,
        merge_commit_sha: null,
        mergeable: true,
        base: { ref: "main" },
      };
      on("GET", /\/api\/settings\/conflict:abc123$/, () => new Response("none", { status: 404 }));
      await watch("abc123");
      expect(said()).toEqual([]);
      expect(sent("GET", /api\.github\.com\/repos\/nwplus\/platform\/issues\/7\/comments/)).toEqual(
        [],
      );
    });
  });
});

describe("cleanup", () => {
  const gh = (path: string) =>
    new RegExp(`api\\.github\\.com/repos/nwplus/external-templates${path}`);
  const branch = "hotfix/faq-x-abc123";
  const bot = "7+hotfix-bot@users.noreply.github.com";
  const commit = (email: string, parents = 1) => ({
    parents: Array(parents).fill({ sha: "p" }),
    commit: { author: { email } },
  });
  let t = ticket();
  const setup = (state: string, compare: () => unknown) => {
    t = ticket({ state, branch, pr_number: 9 });
    on("GET", /\/api\/tickets\/abc123$/, () => t);
    on("PATCH", /\/api\/tickets\/abc123$/, (c) => {
      t = { ...t, ...(c.body as object) };
      return t;
    });
    on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "hotfix-bot" }));
    on("GET", gh(`/compare/nwhacks2027_dev\\.\\.\\.${branch}$`), compare);
    on("DELETE", gh(`/git/refs/heads/${branch}$`), () => new Response(null, { status: 204 }));
    on("DELETE", /\/api\/settings\/conflict:abc123$/, () => new Response(null, { status: 204 }));
  };

  it("deletes a done ticket's branch when every commit on it is the bot's, and forgets it", async () => {
    // A lead's Update branch adds a merge commit: that's the base coming in, not their own work.
    setup("merged", () => ({ commits: [commit(bot), commit("lead@example.com", 2)] }));
    await cleanup("abc123");
    expect(sent("DELETE", gh(`/git/refs/heads/${branch}$`))).toHaveLength(1);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([{ branch: null }]);
    expect(sent("DELETE", /\/api\/settings\/conflict:abc123$/)).toHaveLength(1);
    expect(sent("GET", /\/api\/settings\/(push|pr):/)).toEqual([]);
    expect(sent("DELETE", /\/api\/settings\/(push|pr):/)).toEqual([]);
  });

  it("leaves a done ticket's branches alone when someone else committed to them", async () => {
    setup("closed", () => ({ commits: [commit(bot), commit("lead@example.com")] }));
    await cleanup("abc123");
    expect(sent("DELETE", /api\.github\.com/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
  });

  it("forgets a branch that's already gone", async () => {
    setup("live", () => new Response("Not Found", { status: 404 }));
    await cleanup("abc123");
    expect(sent("DELETE", gh(`/git/refs/heads/${branch}$`))).toEqual([]);
    expect(t.branch).toBeNull();
  });

  it("picks done tickets that still have a branch, from the last two days", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    on("GET", /\/api\/tickets\?target=/, () => [
      ticket({ id: "mrg001", state: "merged", branch }),
      ticket({ id: "liv001", state: "live", branch }),
      ticket({ id: "cls001", state: "closed", branch }),
      ticket({ id: "cls002", state: "closed", branch, updated_at: old }),
      ticket({ id: "liv002", state: "live" }),
      ticket({ id: "opn001", state: "pr_open", branch }),
      ticket({ id: "clm001", state: "claimed", branch }),
      ticket({ id: "fld001", state: "failed", branch }),
    ]);
    expect(await leftovers(apiTarget.id)).toEqual(["mrg001", "liv001", "cls001"]);
  });
});

describe("model seam", () => {
  const reply = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text: '{"ok":true}' }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, output_tokens: 100 },
  };
  const FEDERATION = {
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test",
    ANTHROPIC_ORGANIZATION_ID: "00000000-0000-0000-0000-000000000000",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_test",
    ANTHROPIC_WORKSPACE_ID: "wrkspc_test",
  };
  const stubEnv = (env: Record<string, string>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  };
  const simple = { system: "s", prompt: "p", schema: { type: "object" } };
  afterEach(() => vi.unstubAllEnvs());

  it("sends the SDK call with the schema as structured output and images as base64", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const img = join(mkdtempSync(join(tmpdir(), "img-")), "a.png");
    writeFileSync(img, Buffer.from([137, 80, 78, 71]));
    on("POST", /api\.anthropic\.com\/v1\/messages/, () => reply);
    const r = await ask<{ ok: boolean }>({
      system: "sys",
      prompt: "hi",
      images: [img],
      schema: { type: "object" },
      model: "small",
    });
    const body = sent("POST", /api\.anthropic\.com/)[0]?.body as Record<string, unknown> & {
      messages: { content: { type: string; source?: { data: string } }[] }[];
    };
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.system).toBe("sys");
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema: { type: "object" } },
    });
    expect(body.messages[0]?.content.map((b) => b.type)).toEqual(["image", "text"]);
    expect(body.messages[0]?.content[0]?.source?.data).toBe(
      Buffer.from([137, 80, 78, 71]).toString("base64"),
    );
    expect(r).toEqual({ ok: true });
  });

  it("trades a fresh GitHub OIDC token on every call once federation is set, and never sends the key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wif-"));
    stubEnv({
      ...FEDERATION,
      GITHUB_ACTIONS: "true",
      RUNNER_TEMP: dir,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      ANTHROPIC_IDENTITY_TOKEN_FILE: "",
      // Still set, as it is until the owner deletes it: with federation on it must never go out.
      ANTHROPIC_API_KEY: "sk-ant-api03-stored",
    });
    on("GET", /oidc\.test/, () => ({ value: `github-jwt-${sent("GET", /oidc\.test/).length}` }));
    on("POST", /\/v1\/oauth\/token$/, (c) => ({
      access_token: `sk-ant-oat01-${(c.body as { assertion: string }).assertion.slice(-1)}`,
      token_type: "Bearer",
      expires_in: 600,
    }));
    on("POST", /\/v1\/messages/, () => reply);
    await ask(simple);
    await ask(simple);

    const oidc = sent("GET", /oidc\.test/);
    expect(oidc.map((c) => c.url)).toEqual(
      Array(2).fill(
        "https://oidc.test/token?api-version=2.0&audience=https%3A%2F%2Fapi.anthropic.com",
      ),
    );
    expect(oidc.map((c) => c.headers.get("authorization"))).toEqual(
      Array(2).fill("Bearer request-token"),
    );
    expect(sent("POST", /\/v1\/oauth\/token$/).map((c) => c.body)).toEqual(
      [1, 2].map((i) => ({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `github-jwt-${i}`,
        federation_rule_id: "fdrl_test",
        organization_id: FEDERATION.ANTHROPIC_ORGANIZATION_ID,
        service_account_id: "svac_test",
        workspace_id: "wrkspc_test",
      })),
    );
    // The second call is the refresh: a new GitHub token, a new exchange, a new bearer.
    expect(sent("POST", /\/v1\/messages/).map((c) => c.headers.get("authorization"))).toEqual([
      "Bearer sk-ant-oat01-1",
      "Bearer sk-ant-oat01-2",
    ]);
    expect(calls.flatMap((c) => [...c.headers.values()]).join(" ")).not.toContain("api03");
    const file = join(dir, "anthropic-identity-token");
    expect(readFileSync(file, "utf8")).toBe("github-jwt-2");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("uses the key while any federation id is missing, with no OIDC fetch or exchange", async () => {
    stubEnv({
      ...FEDERATION,
      ANTHROPIC_WORKSPACE_ID: "",
      GITHUB_ACTIONS: "true",
      ANTHROPIC_API_KEY: "sk-ant-api03-stored",
    });
    on("POST", /\/v1\/messages/, () => reply);
    await ask(simple);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/messages"]);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer sk-ant-api03-stored");
  });

  it("names the setup a job is missing instead of failing on auth", async () => {
    stubEnv({
      ...FEDERATION,
      ANTHROPIC_ORGANIZATION_ID: "",
      ANTHROPIC_WORKSPACE_ID: "",
      GITHUB_ACTIONS: "true",
      ANTHROPIC_API_KEY: "",
    });
    await expect(ask(simple)).rejects.toThrow(
      "set the ANTHROPIC_API_KEY repo secret (docs/setup.md step 7), or all four federation variables (missing ANTHROPIC_ORGANIZATION_ID, ANTHROPIC_WORKSPACE_ID; step 9)",
    );
    expect(calls).toEqual([]);
  });
});
