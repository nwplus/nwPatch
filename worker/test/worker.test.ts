import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import shipped from "../gen/targets.gen.json";
import { createApp, drainQueue, loadPlanOwners, tick } from "../src/app.ts";
import { BASELINE_TTL_S, baselineKey } from "../src/blobs.ts";
import { designOf } from "../src/design.ts";
import { daily, digestText } from "../src/digest.ts";
import { GRANT_MS, sha256 } from "../src/grants.ts";
import worker from "../src/index.ts";
import { slackClient, verifySlack } from "../src/slack.ts";
import { D1Store, type Ticket, today } from "../src/store.ts";
import {
  api,
  DESIGNER,
  event,
  GUEST,
  githubRequest,
  HOTFIX,
  interaction,
  LEAD,
  MEMBER,
  makeDeps,
  newTicket,
  noFixes,
  OIDC,
  OUTSIDE,
  OWNER,
  OWNER2,
  oidcKit,
  privateTarget,
  QA,
  slackRequest,
  target,
} from "./helpers.ts";

const store = () => new D1Store(env.DB);
const T = "nwhacks-2027";
const base = { target: T, kind: "site-bug", summary: "x" } as const;

beforeEach(async () => {
  await env.DB.batch(
    [
      "messages",
      "qa_threads",
      "tickets",
      "settings",
      "spend",
      "grants",
      "runs",
      "results",
      "presses",
      "plan_owners",
    ].map((t) => env.DB.prepare(`delete from ${t}`)),
  );
});

const message = (s: D1Store, id: string, user: string) =>
  s.insertMessage({
    id,
    channel: QA,
    ts: id.split("-")[1] ?? "1.0",
    thread_ts: null,
    user,
    text: "t",
    files: "[]",
    target: T,
    source: "qa_thread",
    ticket: null,
  });

describe("slack signature", () => {
  it("accepts a good signature and rejects a bad, stale or missing one", async () => {
    const req = await slackRequest("/slack/events", "hello");
    const ts = req.headers.get("x-slack-request-timestamp") ?? "";
    const sig = req.headers.get("x-slack-signature") ?? "";
    expect(await verifySlack("test-signing", "hello", ts, sig)).toBe(true);
    expect(await verifySlack("test-signing", "hello!", ts, sig)).toBe(false);
    expect(await verifySlack("other", "hello", ts, sig)).toBe(false);
    expect(await verifySlack("test-signing", "hello", ts, sig, Number(ts) + 301)).toBe(false);
    expect(await verifySlack("test-signing", "hello", undefined, sig)).toBe(false);
  });
});

describe("entry file", () => {
  it("answers Slack's url check and refuses unsigned requests", async () => {
    const ctx = createExecutionContext();
    const ok = await worker.fetch(
      await slackRequest(
        "/slack/events",
        JSON.stringify({ type: "url_verification", challenge: "abc" }),
      ),
      env as never,
      ctx,
    );
    expect(await ok.json()).toEqual({ challenge: "abc" });
    const bad = await worker.fetch(
      await slackRequest("/slack/events", "{}", "wrong"),
      env as never,
      ctx,
    );
    expect(bad.status).toBe(401);
  });

  it("guards the ticket API with the bearer secret", async () => {
    const ctx = createExecutionContext();
    expect((await worker.fetch(api("/tickets", {}, "nope"), env as never, ctx)).status).toBe(401);
    expect((await worker.fetch(api("/tickets"), env as never, ctx)).status).toBe(200);
    await waitOnExecutionContext(ctx);
  });
});

describe("entry file plan owners", () => {
  it("loads connected plans from D1 for a lead of a shipped target", async () => {
    const lead = shipped.find((t) => t.phase !== "frozen")?.slack.leads[0];
    if (!lead) throw new Error("fixture needs a lead");
    await store().addPlanOwner(lead, "2026-12-11T00:00:00Z");
    const ctx = createExecutionContext();
    const res = await worker.fetch(api("/plans"), env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(((await res.json()) as { owners: string[] }).owners).toEqual([lead]);
  });
});

describe("intake", () => {
  it("acks before the slow work finishes (the 3 second rule)", async () => {
    const s = store();
    await s.addQaThread({ channel: QA, ts: "100.000", target: T, registered_by: LEAD });
    const { deps, dispatched, settle } = makeDeps(s, { slowMs: 5000 });
    const started = Date.now();
    const res = await createApp(deps).fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: QA,
          ts: "101.000",
          thread_ts: "100.000",
          user: MEMBER,
          text: "faq overflows",
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(dispatched).toHaveLength(0);
    await settle();
    expect(dispatched).toEqual([{ type: "triage", payload: { message_id: `${QA}-101.000` } }]);
    expect((await s.getMessage(`${QA}-101.000`))?.dispatched_at).toBeTruthy();
  }, 15_000);

  it("stores QA thread replies and top-level hotfix posts, ignoring the rest", async () => {
    const s = store();
    await s.addQaThread({ channel: QA, ts: "100.000", target: T, registered_by: LEAD });
    const { deps, calls, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const send = async (e: Record<string, unknown>) =>
      app.fetch(await slackRequest("/slack/events", event(e)));
    await send({
      type: "message",
      channel: QA,
      ts: "101.000",
      thread_ts: "100.000",
      user: MEMBER,
      text: "a",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "102.000",
      user: MEMBER,
      text: "b",
      files: [{ id: "F1", name: "s.png", original_w: 1179, original_h: 2556 }],
    });
    await send({
      type: "message",
      channel: QA,
      ts: "103.000",
      user: MEMBER,
      text: "not in a thread",
    });
    await send({
      type: "message",
      channel: QA,
      ts: "104.000",
      thread_ts: "999.000",
      user: MEMBER,
      text: "other thread",
    });
    await send({ type: "message", channel: HOTFIX, ts: "105.000", user: GUEST, text: "guest" });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "106.000",
      bot_id: "B1",
      user: MEMBER,
      text: "bot",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "107.000",
      user: MEMBER,
      user_team: "T0OTHER",
      text: "connect",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "102.000",
      subtype: "message_changed",
      user: MEMBER,
    });
    await send({
      type: "message",
      channel: QA,
      ts: "101.000",
      thread_ts: "100.000",
      user: MEMBER,
      text: "a",
    });
    await settle();
    expect(dispatched.map((x) => x.payload.message_id).sort()).toEqual(
      [`${QA}-101.000`, `${HOTFIX}-102.000`].sort(),
    );
    expect(JSON.parse((await s.getMessage(`${HOTFIX}-102.000`))?.files ?? "[]")).toEqual([
      { id: "F1", name: "s.png", w: 1179, h: 2556 },
    ]);
    // Eyes go on what it took in, once each, and on nothing it ignored.
    const eyes = calls.filter((c) => c.method === "reactions.add");
    expect(eyes.map((c) => `${c.args.channel} ${c.args.timestamp} ${c.args.name}`).sort()).toEqual(
      [`${QA} 101.000 eyes`, `${HOTFIX} 102.000 eyes`].sort(),
    );
  });

  it("still triages a message when the eyes reaction fails", async () => {
    const s = store();
    const { deps, dispatched, settle } = makeDeps(s);
    const real = deps.slack;
    deps.slack = {
      async call(method, args) {
        if (method === "reactions.add") throw new Error("slack reactions.add: ratelimited");
        return (await real.call(method, args)) as never;
      },
    };
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/events",
        event({ type: "message", channel: HOTFIX, ts: "102.000", user: MEMBER, text: "b" }),
      ),
    );
    await settle();
    expect(dispatched.map((x) => x.payload.message_id)).toEqual([`${HOTFIX}-102.000`]);
  });

  it("ties an answer in a needs_info thread to that ticket", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "needs_info",
      channel: QA,
      thread_ts: "100.000",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: QA,
          ts: "102.000",
          thread_ts: "100.000",
          user: MEMBER,
          text: "the faq, on my phone",
        }),
      ),
    );
    await settle();
    expect(dispatched[0]?.type).toBe("triage");
    expect((await s.getMessage(`${QA}-102.000`))?.ticket).toBe(t.id);
  });

  it("resends a dispatch that failed, from the cron", async () => {
    const s = store();
    await message(s, `${QA}-300.000`, MEMBER);
    await env.DB.prepare("update messages set created_at = ?")
      .bind(new Date(Date.now() - 6 * 60_000).toISOString())
      .run();
    const { deps, dispatched } = makeDeps(s);
    await tick(deps);
    expect(dispatched).toEqual([{ type: "triage", payload: { message_id: `${QA}-300.000` } }]);
    await tick(deps);
    expect(dispatched).toHaveLength(1);
  });

  it("holds a second message from the same person in a thread until the first is triaged, and nobody else's", async () => {
    const s = store();
    await s.addQaThread({ channel: QA, ts: "100.000", target: T, registered_by: LEAD });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const post = async (ts: string, user: string) => {
      const e = { type: "message", channel: QA, ts, thread_ts: "100.000", user, text: "x" };
      await app.fetch(await slackRequest("/slack/events", event(e)));
      await settle();
    };
    await post("101.000", MEMBER);
    await post("102.000", MEMBER);
    await post("103.000", DESIGNER);
    const sent = () => dispatched.map((x) => x.payload.message_id);
    expect(sent()).toEqual([`${QA}-101.000`, `${QA}-103.000`]);
    const later = new Date(Date.now() + 6 * 60_000);
    await tick(deps, later);
    expect(sent()).toHaveLength(2);
    await s.markTriaged(`${QA}-101.000`);
    await tick(deps, later);
    expect(sent()).toEqual([`${QA}-101.000`, `${QA}-103.000`, `${QA}-102.000`]);
  });

  describe("replies in a listed channel", () => {
    // The target lists HOTFIX; its frame pack lives in the thread under 300.000.
    async function setup() {
      const s = store();
      const made = makeDeps(s);
      made.deps.targets = [
        {
          ...target,
          areas: target.areas.map((a) =>
            a.design
              ? {
                  ...a,
                  design: {
                    ...a.design,
                    frame_pack: { ...a.design.frame_pack, slack_thread: "300.000" },
                  },
                }
              : a,
          ),
        },
      ];
      const app = createApp(made.deps);
      const post = async (channel: string, ts: string, user: string, thread_ts?: string) => {
        const e = { type: "message", channel, ts, thread_ts, user, text: "x" };
        await app.fetch(await slackRequest("/slack/events", event(e)));
        await made.settle();
      };
      const sent = () => made.dispatched.map((x) => x.payload.message_id ?? x.type);
      return { s, post, sent, ...made };
    }

    it("triages a reply under an ordinary post, and nothing in an unlisted channel, under the bot's own posts or in the frames thread", async () => {
      const { s, post, sent } = await setup();
      await post(HOTFIX, "100.000", MEMBER);
      await post(HOTFIX, "101.000", DESIGNER, "100.000");
      await post(QA, "102.000", MEMBER, "50.000");
      // 90.000 is a post the bot never took in (its own, say).
      await post(HOTFIX, "103.000", MEMBER, "90.000");
      await post(HOTFIX, "300.000", LEAD);
      await post(HOTFIX, "301.000", DESIGNER, "300.000");
      expect(sent()).toEqual([`${HOTFIX}-100.000`, `${HOTFIX}-101.000`, `${HOTFIX}-300.000`]);
      // Stored with its thread, so triage reads the post and the replies before it as context.
      expect((await s.getMessage(`${HOTFIX}-101.000`))?.thread_ts).toBe("100.000");
    });

    it("still sends a reply in a ticket's thread to follow-up handling", async () => {
      const { s, post, dispatched } = await setup();
      // A single report keeps its own thread, so its ticket lives under the reporter's post.
      await post(HOTFIX, "200.000", MEMBER);
      const t = await newTicket(s, {
        ...base,
        message_id: `${HOTFIX}-200.000`,
        state: "pr_open",
        channel: HOTFIX,
        thread_ts: "200.000",
      });
      await post(HOTFIX, "201.000", MEMBER, "200.000");
      expect(dispatched.slice(1)).toEqual([
        { type: "followup", payload: { ticket_id: t.id, ts: "201.000", target: T } },
      ]);
    });

    it("holds a reply under the same person's own post until that post is triaged, so it joins its ticket", async () => {
      const { s, post, sent, deps } = await setup();
      await post(HOTFIX, "100.000", MEMBER);
      await post(HOTFIX, "101.000", MEMBER, "100.000");
      expect(sent()).toEqual([`${HOTFIX}-100.000`]);
      await s.markTriaged(`${HOTFIX}-100.000`);
      await tick(deps, new Date(Date.now() + 6 * 60_000));
      expect(sent()).toEqual([`${HOTFIX}-100.000`, `${HOTFIX}-101.000`]);
    });
  });

  it("stops holding after 10 minutes when the first message never gets triaged", async () => {
    const s = store();
    await s.addQaThread({ channel: QA, ts: "100.000", target: T, registered_by: LEAD });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    for (const ts of ["101.000", "102.000"]) {
      const e = { type: "message", channel: QA, ts, thread_ts: "100.000", user: MEMBER, text: "x" };
      await app.fetch(await slackRequest("/slack/events", event(e)));
      await settle();
    }
    expect(dispatched).toHaveLength(1);
    await tick(deps, new Date(Date.now() + 11 * 60_000));
    expect(dispatched.map((x) => x.payload.message_id)).toEqual([`${QA}-101.000`, `${QA}-102.000`]);
  });

  it("sends a message whose triage never finished again, 3 times at most, in its first 2 hours", async () => {
    const s = store();
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    await message(s, `${QA}-300.000`, MEMBER);
    await message(s, `${QA}-301.000`, LEAD);
    await message(s, `${QA}-302.000`, DESIGNER);
    await env.DB.prepare("update messages set created_at = ?, dispatched_at = ?")
      .bind(ago(30), ago(25))
      .run();
    await s.markTriaged(`${QA}-301.000`);
    await env.DB.prepare("update messages set created_at = ? where id = ?")
      .bind(ago(180), `${QA}-302.000`)
      .run();
    const { deps, dispatched } = makeDeps(s);
    for (let i = 0; i < 5; i++) {
      await tick(deps);
      await env.DB.prepare("update messages set dispatched_at = ?").bind(ago(25)).run();
    }
    expect(dispatched.map((x) => x.payload.message_id)).toEqual(Array(3).fill(`${QA}-300.000`));
    // 3 resends, then the next tick told the leads (4).
    expect((await s.getMessage(`${QA}-300.000`))?.resent).toBe(4);
  });

  it("flags a message still untriaged after its resends to the leads, once", async () => {
    const s = store();
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const sent = async (ts: string, created: number, dispatched: number, resent: number) => {
      await message(s, `${QA}-${ts}`, MEMBER);
      await env.DB.prepare(
        "update messages set created_at = ?, dispatched_at = ?, resent = ? where id = ?",
      )
        .bind(ago(created), ago(dispatched), resent, `${QA}-${ts}`)
        .run();
    };
    // Out of resends; past 2 hours with some left; still being resent; from a day before.
    await sent("300.000", 90, 25, 3);
    await sent("301.000", 150, 25, 1);
    await sent("302.000", 60, 25, 1);
    await sent("303.000", 30 * 60, 29 * 60, 3);
    const { deps, calls } = makeDeps(s);
    await tick(deps);
    await tick(deps);
    const flags = calls.filter((c) => c.method === "reactions.add").map((c) => c.args);
    expect(flags.map((a) => `${a.channel} ${a.timestamp} ${a.name}`).sort()).toEqual([
      `${QA} 300.000 warning`,
      `${QA} 301.000 warning`,
    ]);
    const posts = calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args);
    expect(posts.map((a) => a.channel)).toEqual([HOTFIX, HOTFIX]);
    expect(posts.map((a) => String(a.text)).sort()).toEqual([
      `Triage failed on <https://slack.test/archives/${QA}/p300000|this report>. Can a lead take a look?`,
      `Triage failed on <https://slack.test/archives/${QA}/p301000|this report>. Can a lead take a look?`,
    ]);
  });
});

describe("follow-ups", () => {
  async function setup(user: string) {
    const s = store();
    await message(s, `${QA}-50.000`, MEMBER);
    const t = await newTicket(s, {
      ...base,
      message_id: `${QA}-50.000`,
      state: "pr_open",
      channel: HOTFIX,
      thread_ts: "200.000",
    });
    const made = makeDeps(s);
    const app = createApp(made.deps);
    const reply = async (ts: string, from = user) => {
      await app.fetch(
        await slackRequest(
          "/slack/events",
          event({
            type: "message",
            channel: HOTFIX,
            ts,
            thread_ts: "200.000",
            user: from,
            text: "still cut off",
          }),
        ),
      );
      await made.settle();
    };
    return { s, t, reply, ...made };
  }

  it("starts one from the reporter, at most once every 10 minutes, and queues the rest", async () => {
    const { s, t, reply, dispatched, deps } = await setup(MEMBER);
    await reply("201.000");
    expect(dispatched).toEqual([
      { type: "followup", payload: { ticket_id: t.id, ts: "201.000", target: T } },
    ]);
    await reply("202.000");
    expect(dispatched).toHaveLength(1);
    expect(await s.getSetting(`followup_pending:${t.id}`)).toBe("202.000");
    await s.setSetting(`followup_at:${t.id}`, String(Date.now() - 11 * 60_000));
    await tick(deps);
    expect(dispatched[1]?.payload.ts).toBe("202.000");
  });

  it("ignores replies from people who aren't the reporter, the claimer or a lead", async () => {
    const { reply, dispatched } = await setup("U0RANDOM01");
    await reply("201.000");
    expect(dispatched).toEqual([]);
  });

  it("waits while paused and says so", async () => {
    const { s, reply, dispatched, calls } = await setup(LEAD);
    await s.setSetting(`paused:${T}`, "1");
    await reply("201.000");
    expect(dispatched).toEqual([]);
    expect(calls.some((c) => String(c.args.text).includes("paused"))).toBe(true);
  });

  it("waits while 3 jobs hold the target's slots, one of them dispatched but not running yet", async () => {
    const { s, t, reply, dispatched } = await setup(MEMBER);
    for (let i = 0; i < 2; i++) {
      const x = await newTicket(s, { ...base, message_id: `busy${i}`, state: "queued" });
      await s.updateTicket(x.id, { state: "running" });
    }
    const sent = await newTicket(s, { ...base, message_id: "busy2", state: "queued" });
    await s.updateTicket(sent.id, { dispatched_at: new Date().toISOString() });
    await reply("201.000");
    expect(dispatched).toEqual([]);
    expect(await s.getSetting(`followup_pending:${t.id}`)).toBe("201.000");
  });

  it("queues a reply that comes in while one is running, then starts it when that finishes", async () => {
    const { s, t, reply, dispatched, deps, settle } = await setup(MEMBER);
    await s.updateTicket(t.id, { state: "running" });
    await reply("201.000");
    expect(dispatched).toEqual([]);
    const res = await createApp(deps).fetch(
      api(`/tickets/${t.id}`, { method: "PATCH", body: JSON.stringify({ state: "pr_open" }) }),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(dispatched.map((x) => x.type)).toEqual(["followup"]);
  });
});

describe("design threads", () => {
  it("reruns the design check when a designer drops a PNG, and asks for a PNG instead of a Figma link", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      kind: "opinion",
      message_id: "m",
      state: "routed",
      channel: HOTFIX,
      thread_ts: "400.000",
    });
    const { deps, dispatched, calls, settle } = makeDeps(s);
    const app = createApp(deps);
    const post = async (user: string, extra: Record<string, unknown>) => {
      await app.fetch(
        await slackRequest(
          "/slack/events",
          event({
            type: "message",
            channel: HOTFIX,
            ts: `40${calls.length}.5`,
            thread_ts: "400.000",
            user,
            ...extra,
          }),
        ),
      );
      await settle();
    };
    await post(MEMBER, {
      subtype: "file_share",
      files: [{ id: "F0FRAME01", mimetype: "image/png" }],
    });
    expect(dispatched).toEqual([]);
    await post(DESIGNER, {
      subtype: "file_share",
      files: [{ id: "F0FRAME01", mimetype: "image/png" }],
    });
    expect(dispatched).toEqual([
      { type: "recheck", payload: { ticket_id: t.id, file: "F0FRAME01", target: T } },
    ]);
    await post(DESIGNER, { text: "here https://www.figma.com/design/AbC/x?node-id=1-2" });
    expect(calls.some((c) => String(c.args.text).includes("1x PNG"))).toBe(true);
  });
});

describe("controls", () => {
  it("lets a lead claim with raising_hand and close with a check, and ignores everyone else", async () => {
    const s = store();
    const a = await newTicket(s, {
      ...base,
      message_id: `${QA}-101.000`,
      state: "queued",
      channel: HOTFIX,
      thread_ts: "300.000",
      post_ts: "300.000",
    });
    const b = await newTicket(s, {
      ...base,
      message_id: "other",
      state: "pr_open",
      channel: HOTFIX,
      thread_ts: "301.000",
      post_ts: "301.000",
    });
    const { deps, settle } = makeDeps(s);
    const app = createApp(deps);
    const react = async (user: string, reaction: string, channel: string, ts: string) =>
      app.fetch(
        await slackRequest(
          "/slack/events",
          event({ type: "reaction_added", user, reaction, item: { type: "message", channel, ts } }),
        ),
      );
    await react(MEMBER, "white_check_mark", QA, "101.000");
    await react(LEAD, "raising_hand", QA, "101.000");
    await react(LEAD, "white_check_mark", HOTFIX, "301.000");
    await react(LEAD, "eyes", HOTFIX, "300.000");
    await settle();
    expect((await s.getTicket(a.id))?.state).toBe("claimed");
    expect((await s.getTicket(a.id))?.claimed_by).toBe(LEAD);
    expect((await s.getTicket(b.id))?.state).toBe("closed");
  });

  it("asks which ticket when a source message made several", async () => {
    const s = store();
    const one = await newTicket(s, {
      ...base,
      message_id: `${QA}-500.000`,
      state: "routed",
      channel: HOTFIX,
      thread_ts: "501.000",
      post_ts: "501.000",
    });
    await newTicket(s, {
      ...base,
      message_id: `${QA}-500.000`,
      state: "routed",
      channel: HOTFIX,
      thread_ts: "502.000",
      post_ts: "502.000",
    });
    const { deps, settle, calls } = makeDeps(s);
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "reaction_added",
          user: LEAD,
          reaction: "white_check_mark",
          item: { type: "message", channel: QA, ts: "500.000" },
        }),
      ),
    );
    await settle();
    expect((await s.getTicket(one.id))?.state).toBe("routed");
    expect(calls.some((c) => String(c.args.text).includes("2 tickets"))).toBe(true);
  });

  it("registers a QA thread from the shortcut, for leads only, and only where the bot can read", async () => {
    const s = store();
    const { deps, settle } = makeDeps(s);
    const replies: string[] = [];
    deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(deps);
    const shortcut = (user: string, channel = QA) =>
      interaction({
        type: "message_action",
        callback_id: "track_qa_thread",
        user: { id: user },
        channel: { id: channel },
        message: { ts: "400.000" },
        response_url: "https://hooks.slack.test/r",
      });
    await app.fetch(await slackRequest("/slack/interactions", shortcut(MEMBER)));
    await app.fetch(await slackRequest("/slack/interactions", shortcut(LEAD, OUTSIDE)));
    await app.fetch(await slackRequest("/slack/interactions", shortcut(LEAD)));
    await settle();
    expect(replies).toContain("Add @nwpatch to this channel first, then try again.");
    expect((await s.getQaThread(QA, "400.000"))?.target).toBe(T);
    expect(await s.getQaThread(OUTSIDE, "400.000")).toBeNull();
  });

  it("refuses guests and people from other teams on buttons, shortcuts and commands", async () => {
    const s = store();
    const t = await newTicket(s, { ...base, kind: "opinion", message_id: "m", state: "routed" });
    const { deps, settle, dispatched } = makeDeps(s);
    const replies: string[] = [];
    deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(deps);
    const click = (user: Record<string, unknown>) =>
      interaction({
        type: "block_actions",
        user,
        team: { id: "T0NWPLUS" },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id: "fix_anyway", value: t.id }],
      });
    await app.fetch(await slackRequest("/slack/interactions", click({ id: GUEST })));
    await app.fetch(
      await slackRequest("/slack/interactions", click({ id: LEAD, team_id: "T0OTHER" })),
    );
    await settle();
    expect(replies.every((r) => r.includes("full members"))).toBe(true);
    expect(dispatched).toEqual([]);
    const cmd = await app.fetch(
      await slackRequest(
        "/slack/commands",
        new URLSearchParams({ text: "status", user_id: GUEST, channel_id: HOTFIX }).toString(),
      ),
    );
    expect(((await cmd.json()) as { text: string }).text).toContain("full members");
  });

  it("queues Fix it anyway for leads, and the queue dispatches it", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      kind: "opinion",
      message_id: "m",
      state: "routed",
      summary: "sticky navbar",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const click = (user: string) =>
      interaction({
        type: "block_actions",
        user: { id: user },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        actions: [{ action_id: "fix_anyway", value: t.id }],
      });
    await app.fetch(await slackRequest("/slack/interactions", click(MEMBER)));
    await settle();
    expect((await s.getTicket(t.id))?.state).toBe("routed");
    await app.fetch(await slackRequest("/slack/interactions", click(LEAD)));
    await settle();
    const after = await s.getTicket(t.id);
    expect(after?.state).toBe("queued");
    expect(after?.force).toBe(1);
    expect(after?.dispatched_at).toBeTruthy();
    expect(dispatched).toEqual([{ type: "fix", payload: { ticket_id: t.id, target: T } }]);
  });

  it("pushes a side-branch follow-up only on a lead's press, and only when one is waiting", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "pr_open",
      channel: HOTFIX,
      thread_ts: "800.000",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const replies: string[] = [];
    deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(deps);
    const commit = "c".repeat(40);
    const press = async (user: string) => {
      const p = {
        type: "block_actions",
        user: { id: user },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id: "push_followup", value: `${t.id}:${commit}` }],
      };
      await app.fetch(await slackRequest("/slack/interactions", interaction(p)));
      await settle();
    };
    await press(LEAD);
    expect(replies).toEqual(["There's no follow-up waiting to be pushed."]);
    await s.setSetting(
      `push:${t.id}`,
      JSON.stringify({ side: "hotfix/x", head: "a".repeat(40), commit }),
    );
    await press(MEMBER);
    expect(replies.at(-1)).toBe("Only leads can do that.");
    expect(dispatched).toEqual([]);
    await press(LEAD);
    expect(dispatched).toEqual([
      { type: "push_followup", payload: { ticket_id: t.id, target: T, commit } },
    ]);
  });

  it("refuses Open the PR and Push to the PR from an older post, or one a newer follow-up replaced", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "pr_open",
      branch: "hotfix/faq-x-abc123",
      channel: HOTFIX,
      thread_ts: "800.000",
    });
    await s.setSetting(`pr:${t.id}`, JSON.stringify({ title: "fix: x", body: "y" }));
    await s.setSetting(
      `push:${t.id}`,
      JSON.stringify({ side: "hotfix/x", head: "a".repeat(40), commit: "c".repeat(40) }),
    );
    const { deps, dispatched, settle } = makeDeps(s);
    const replies: string[] = [];
    deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(deps);
    const press = async (action_id: string, value: string) => {
      const p = {
        type: "block_actions",
        user: { id: LEAD },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id, value }],
      };
      await app.fetch(await slackRequest("/slack/interactions", interaction(p)));
      await settle();
    };
    // Posts from before the buttons carried their commit hold only the ticket id.
    await press("open_pr", t.id);
    await press("push_followup", t.id);
    await press("push_followup", `${t.id}:nope`);
    await press("push_followup", `${t.id}:${"b".repeat(40)}`);
    const older = "This button is from an older post. Reply in the thread for a fresh one.";
    expect(replies).toEqual([
      older,
      older,
      older,
      "A newer follow-up replaced this one. Use the newest post in the thread.",
    ]);
    expect(dispatched).toEqual([]);
  });

  it("opens the PR on a lead's press of Open the PR, once publish left its title and body", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "pr_open",
      branch: "hotfix/faq-x-abc123",
      channel: HOTFIX,
      thread_ts: "800.000",
    });
    const { deps, dispatched, settle, calls } = makeDeps(s);
    const replies: string[] = [];
    deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(deps);
    const commit = "d".repeat(40);
    const press = async (user: string) => {
      const p = {
        type: "block_actions",
        user: { id: user },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id: "open_pr", value: `${t.id}:${commit}` }],
      };
      await app.fetch(await slackRequest("/slack/interactions", interaction(p)));
      await settle();
    };
    await press(LEAD);
    expect(replies).toEqual(["There's no PR waiting to be opened."]);
    await s.setSetting(`pr:${t.id}`, JSON.stringify({ title: "fix: x", body: "y" }));
    await press(MEMBER);
    expect(replies.at(-1)).toBe("Only leads can do that.");
    await press(LEAD);
    expect(dispatched).toEqual([
      { type: "open_pr", payload: { ticket_id: t.id, target: T, commit } },
    ]);
    expect(calls.find((c) => c.method === "chat.postMessage")?.args.text).toBe(
      `<@${LEAD}> is opening the PR.`,
    );
    await s.updateTicket(t.id, { pr_number: 77, pr_url: "https://github.com/x/pull/77" });
    await press(LEAD);
    expect(replies.at(-1)).toBe("The PR is already open: <https://github.com/x/pull/77|#77>.");
    expect(dispatched).toHaveLength(1);
  });

  it("answers /hotfix status, pause and frames refresh, with the lead check and the cooldown", async () => {
    const s = store();
    await newTicket(s, {
      ...base,
      message_id: "m",
      state: "pr_open",
      summary: "faq <!channel> overflow",
      section: "faq",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const cmd = async (text: string, user = LEAD) =>
      (
        (await (
          await app.fetch(
            await slackRequest(
              "/slack/commands",
              new URLSearchParams({
                command: "/hotfix",
                text,
                user_id: user,
                channel_id: HOTFIX,
              }).toString(),
            ),
          )
        ).json()) as { text: string }
      ).text;
    const st = await cmd("status");
    expect(st).toContain("1 pr_open");
    expect(st).toContain("&lt;!channel&gt;");
    expect(await cmd("pause", MEMBER)).toContain("Only leads");
    expect(await cmd("pause")).toContain("Paused");
    expect(await s.getSetting(`paused:${T}`)).toBe("1");
    expect(await cmd("frames refresh", MEMBER)).toContain("Only leads");
    expect(await cmd("frames refresh")).toContain("Refreshing");
    expect(await cmd("frames refresh")).toContain("last hour");
    await settle();
    expect(dispatched).toEqual([{ type: "frames", payload: { target: T, force: true } }]);
  });

  it("puts parked tickets back in the queue on resume, oldest first", async () => {
    const s = store();
    await s.setSetting(`paused:${T}`, "1");
    const a = await newTicket(s, { ...base, message_id: "a", state: "triaged" });
    const b = await newTicket(s, { ...base, message_id: "b", state: "queued" });
    await s.updateTicket(b.id, { state: "failed", error: "the bot is paused" });
    const { deps, dispatched, settle } = makeDeps(s);
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/commands",
        new URLSearchParams({ text: "resume", user_id: LEAD, channel_id: HOTFIX }).toString(),
      ),
    );
    await settle();
    expect(dispatched.map((x) => x.payload.ticket_id)).toEqual([a.id, b.id]);
  });
});

describe("done tickets", () => {
  async function setup() {
    const s = store();
    const make = (message_id: string, post_ts: string, state: Ticket["state"]) =>
      newTicket(s, {
        ...base,
        message_id,
        state,
        channel: HOTFIX,
        thread_ts: post_ts,
        post_ts,
        section: "faq",
        summary: "faq title cut off",
      });
    const t = await make(`${QA}-50.000`, "500.000", "routed");
    const made = makeDeps(s);
    const replies: string[] = [];
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(made.deps);
    const press = async (action_id: string) => {
      const p = {
        type: "block_actions",
        user: { id: LEAD },
        channel: { id: HOTFIX },
        message: { ts: "500.000" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id, value: t.id }],
      };
      await app.fetch(await slackRequest("/slack/interactions", interaction(p)));
      await made.settle();
    };
    const updates = () => made.calls.filter((c) => c.method === "chat.update");
    return { s, t, app, make, press, replies, updates, ...made };
  }

  it("redraws the post when Not a bug closes it: no buttons, who closed it, the summary and source link kept", async () => {
    const { press, updates, calls } = await setup();
    await press("not_a_bug");
    expect(updates()).toHaveLength(1);
    const u = updates()[0]?.args as {
      blocks: { type: string; text?: { text: string }; elements?: { text: string }[] }[];
    };
    // Unfurls stay on and no attachments go out, so the report's preview card stays.
    expect(u).toMatchObject({ channel: HOTFIX, ts: "500.000", unfurl_links: true });
    expect(u).not.toHaveProperty("attachments");
    expect(u.blocks.map((b) => b.type)).toEqual(["section", "context"]);
    expect(u.blocks[0]?.text?.text).toMatch(
      new RegExp(`\n> faq title cut off<https://slack\\.test/archives/${QA}/p50000\\|​>$`),
    );
    expect(u.blocks[1]?.elements?.[0]?.text).toBe(`Closed as not a bug by <@${LEAD}>`);
    const notes = calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text);
    expect(notes).toContain(`Closed as not a bug by <@${LEAD}>.`);
  });

  it("answers a press on a done ticket's old buttons instead of acting twice", async () => {
    const { press, replies, updates, dispatched } = await setup();
    await press("not_a_bug");
    await press("not_a_bug");
    await press("fix_anyway");
    await press("fix_subscription");
    expect(replies).toEqual(Array(3).fill("This ticket is already closed."));
    expect(updates()).toHaveLength(1);
    expect(dispatched).toEqual([]);
  });

  it("says who closed it, by reaction or from a QA reply, and Live once it's live", async () => {
    const { app, make, updates, settle } = await setup();
    const e = {
      type: "reaction_added",
      user: LEAD,
      reaction: "white_check_mark",
      item: { type: "message", channel: HOTFIX, ts: "500.000" },
    };
    await app.fetch(await slackRequest("/slack/events", event(e)));
    await settle();
    const fromQa = await make(`${QA}-60.000`, "600.000", "routed");
    const merged = await make(`${QA}-70.000`, "700.000", "merged");
    const patch = (id: string, body: object) =>
      app.fetch(api(`/tickets/${id}`, { method: "PATCH", body: JSON.stringify(body) }));
    await patch(fromQa.id, { state: "closed", outcome: `Closed by <@${MEMBER}>` });
    await patch(merged.id, { state: "live" });
    await settle();
    const outcome = (ts: string) => {
      const blocks = updates().find((u) => u.args.ts === ts)?.args.blocks as
        | { type: string; elements?: { text: string }[] }[]
        | undefined;
      return blocks?.find((b) => b.type === "context")?.elements?.[0]?.text.split(" · ")[0];
    };
    expect([outcome("500.000"), outcome("600.000"), outcome("700.000")]).toEqual([
      `Closed by <@${LEAD}>`,
      `Closed by <@${MEMBER}>`,
      "Live",
    ]);
  });
});

describe("a thread with several tickets", () => {
  async function setup(user = MEMBER) {
    const s = store();
    await message(s, `${QA}-50.000`, MEMBER);
    const make = (summary: string) =>
      newTicket(s, {
        ...base,
        summary,
        message_id: `${QA}-50.000`,
        state: "pr_open",
        channel: HOTFIX,
        thread_ts: "200.000",
        post_ts: `20${summary.length}.000`,
      });
    const one = await make("first");
    const two = await make("second one");
    const made = makeDeps(s);
    const app = createApp(made.deps);
    const reply = async (text: string, ts = "301.000", from = user) => {
      await app.fetch(
        await slackRequest(
          "/slack/events",
          event({ type: "message", channel: HOTFIX, ts, thread_ts: "200.000", user: from, text }),
        ),
      );
      await made.settle();
    };
    const posts = () =>
      made.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args);
    return { s, one, two, app, reply, posts, ...made };
  }

  it("sends a reply that starts with a number to that ticket", async () => {
    const { s, two, reply, posts, dispatched } = await setup();
    for (const text of ["2 still broken", "#2 still broken", "2. still broken"]) {
      await s.deleteSetting(`followup_at:${two.id}`);
      dispatched.length = 0;
      await reply(text);
      expect(dispatched).toEqual([
        { type: "followup", payload: { ticket_id: two.id, ts: "301.000", target: T } },
      ]);
      expect(posts().some((p) => p.text === "Which one is this about?")).toBe(false);
    }
  });

  it("asks which one a reply with no number is about", async () => {
    const { one, two, reply, posts, dispatched } = await setup();
    await reply("still broken");
    expect(dispatched).toEqual([]);
    const ask = posts().find((p) => p.text === "Which one is this about?");
    expect(ask).toMatchObject({ channel: HOTFIX, thread_ts: "200.000" });
    type Btn = { action_id: string; value: string; text: { text: string } };
    const blocks = (ask?.blocks ?? []) as { type: string; elements?: Btn[] }[];
    const buttons = blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements ?? []);
    expect(buttons.map((b) => [b.action_id, b.value, b.text.text])).toEqual([
      ["pick_ticket", `${one.id}:301.000`, "1. first"],
      ["pick_ticket", `${two.id}:301.000`, "2. second one"],
    ]);
  });

  it("ignores a reply from someone who isn't the reporter, a lead or a claimer", async () => {
    const { reply, posts, dispatched } = await setup();
    await reply("still broken", "301.000", "U0RANDOM01");
    expect(posts()).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it("asks rather than guessing when the number is bigger than the thread", async () => {
    const { reply, posts } = await setup();
    await reply("12 things");
    expect(posts().some((p) => p.text === "Which one is this about?")).toBe(true);
  });

  it("routes the stored reply on a press, once", async () => {
    const { s, one, reply } = await setup();
    await reply("still broken");
    const replies: string[] = [];
    const made = makeDeps(s);
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const second = createApp(made.deps);
    const press = async () => {
      await second.fetch(
        await slackRequest(
          "/slack/interactions",
          interaction({
            type: "block_actions",
            user: { id: MEMBER },
            channel: { id: HOTFIX },
            message: { ts: "1" },
            response_url: "https://hooks.slack.test/r",
            actions: [{ action_id: "pick_ticket", value: `${one.id}:301.000` }],
          }),
        ),
      );
      await made.settle();
    };
    await press();
    expect(made.dispatched).toEqual([
      { type: "followup", payload: { ticket_id: one.id, ts: "301.000", target: T } },
    ]);
    await press();
    expect(made.dispatched).toHaveLength(1);
    expect(replies).toEqual(["Sent to 1.", "That reply already went to a ticket."]);
  });

  it("lets only the reply's author or a lead pick", async () => {
    const { s, one, reply } = await setup();
    await reply("still broken");
    const made = makeDeps(s);
    const replies: string[] = [];
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    await createApp(made.deps).fetch(
      await slackRequest(
        "/slack/interactions",
        interaction({
          type: "block_actions",
          user: { id: OWNER },
          channel: { id: HOTFIX },
          message: { ts: "1" },
          response_url: "https://hooks.slack.test/r",
          actions: [{ action_id: "pick_ticket", value: `${one.id}:301.000` }],
        }),
      ),
    );
    await made.settle();
    expect(replies).toEqual(["Only the person who wrote it or a lead can pick."]);
    expect(made.dispatched).toEqual([]);
  });

  it("keeps a ticket's number on its post when another closes", async () => {
    const { two, app, settle, calls } = await setup();
    await app.fetch(
      api(`/tickets/${two.id}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) }),
    );
    await settle();
    const u = calls.find((c) => c.method === "chat.update")?.args as {
      blocks: { text: { text: string } }[];
    };
    expect(u.blocks[0]?.text.text.startsWith("*2.* ")).toBe(true);
  });
});

describe("slack client", () => {
  it("turns unfurls off on posts and updates unless the call asks for them", async () => {
    const sent: Record<string, string>[] = [];
    const client = slackClient("xoxb-test", async (_u, init) => {
      sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
      return Response.json({ ok: true });
    });
    await client.call("chat.postMessage", { channel: HOTFIX, text: "x" });
    await client.call("chat.update", { channel: HOTFIX, ts: "1.000", text: "x" });
    await client.call("chat.update", { channel: HOTFIX, ts: "1.000", unfurl_links: true });
    await client.call("users.info", { user: LEAD });
    expect(sent.map((b) => [b.unfurl_links, b.unfurl_media])).toEqual([
      ["false", "false"],
      ["false", "false"],
      ["true", "false"],
      [undefined, undefined],
    ]);
  });
});

describe("fixes off (risk never)", () => {
  const OFF = "Fixes are off for this site right now.";
  async function setup(state: Ticket["state"], over: Partial<Ticket> = {}) {
    const s = store();
    await message(s, `${QA}-50.000`, MEMBER);
    let t = await newTicket(s, {
      ...base,
      message_id: `${QA}-50.000`,
      state: "queued",
      channel: HOTFIX,
      thread_ts: "900.000",
      ...over,
    });
    if (state !== "queued") t = (await s.updateTicket(t.id, { state })) as Ticket;
    const made = makeDeps(s);
    made.deps.targets = [noFixes];
    made.deps.planOwners = [LEAD];
    const replies: string[] = [];
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(made.deps);
    const press = async (action_id: string, value = t.id) => {
      const p = {
        type: "block_actions",
        user: { id: LEAD },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        response_url: "https://hooks.slack.test/r",
        actions: [{ action_id, value }],
      };
      await app.fetch(await slackRequest("/slack/interactions", interaction(p)));
      await made.settle();
    };
    const say = async (ts: string, thread_ts: string) => {
      const e = { type: "message", channel: HOTFIX, ts, thread_ts, user: MEMBER, text: "x" };
      await app.fetch(await slackRequest("/slack/events", event(e)));
      await made.settle();
    };
    return { s, t, app, press, say, replies, ...made };
  }

  it("refuses Fix it anyway, Retry and plan presses with a note", async () => {
    const routed = await setup("routed");
    await routed.press("fix_anyway");
    await routed.press("fix_subscription");
    expect(routed.replies).toEqual([OFF, OFF]);
    expect((await routed.s.getTicket(routed.t.id))?.state).toBe("routed");
    const failed = await setup("failed");
    await failed.press("retry");
    await failed.press("followup_subscription", `${failed.t.id}|901.000`);
    expect(failed.replies).toEqual([OFF, OFF]);
    expect([...routed.dispatched, ...failed.dispatched]).toEqual([]);
  });

  it("never dispatches a fix or follow-up: not from the queue, the cron or a reply", async () => {
    const { s, deps, dispatched, say } = await setup("queued", { force: 1 });
    await drainQueue(deps, noFixes);
    await tick(deps);
    expect(dispatched).toEqual([]);
    // A reply under an open fix starts no follow-up; an answer to a question still goes to triage.
    await newTicket(s, {
      ...base,
      message_id: `${QA}-50.000`,
      state: "pr_open",
      channel: HOTFIX,
      thread_ts: "910.000",
    });
    await newTicket(s, {
      ...base,
      message_id: `${QA}-60.000`,
      state: "needs_info",
      channel: HOTFIX,
      thread_ts: "920.000",
    });
    await say("911.000", "910.000");
    await say("921.000", "920.000");
    expect(dispatched).toEqual([{ type: "triage", payload: { message_id: `${HOTFIX}-921.000` } }]);
  });

  it("promises no fix in the digest or the status line", async () => {
    const { s, app } = await setup("routed");
    const op = await newTicket(s, {
      ...base,
      kind: "opinion",
      message_id: "m",
      state: "routed",
      summary: "sticky navbar",
    });
    expect(digestText(noFixes, [op], true)?.text).not.toContain("Fix it anyway");
    expect(digestText(target, [op], true)?.text).toContain("Fix it anyway");
    // No key in the Worker: Fix it anyway can't run, so the digest doesn't promise it.
    expect(digestText(target, [op], false)?.text).not.toContain("Fix it anyway");
    const res = await app.fetch(
      await slackRequest(
        "/slack/commands",
        new URLSearchParams({ text: "status", user_id: LEAD, channel_id: HOTFIX }).toString(),
      ),
    );
    expect(((await res.json()) as { text: string }).text).toContain(", fixes off)");
  });
});

describe("queue and cron", () => {
  it("starts the watcher every tick while a fix is out, and not otherwise", async () => {
    const s = store();
    const { deps, dispatched } = makeDeps(s);
    const watches = () => dispatched.filter((x) => x.type === "watch");
    await newTicket(s, { ...base, message_id: "m1", state: "routed" });
    await tick(deps);
    expect(watches()).toEqual([]);
    // Pushed under pr_gate none, no PR yet: the watcher is what finds the one a lead opens.
    const t = await newTicket(s, {
      ...base,
      message_id: "m2",
      state: "pr_open",
      branch: "hotfix/x-abc123",
    });
    await tick(deps);
    expect(watches()).toEqual([{ type: "watch", payload: { target: T } }]);
    await s.updateTicket(t.id, { state: "merged", pr_number: 5 });
    await tick(deps);
    expect(watches()).toHaveLength(2);
    await s.updateTicket(t.id, { state: "live" });
    await tick(deps);
    expect(watches()).toHaveLength(2);
  });

  it("counts the budget's day in Vancouver, so it resets at local midnight", () => {
    // BC stays on daylight time from 2026, so its midnight is 07:00 UTC all year.
    expect(today(new Date("2026-11-27T06:59:00Z"))).toBe("2026-11-26");
    expect(today(new Date("2026-11-27T07:01:00Z"))).toBe("2026-11-27");
  });

  it("runs at most 3 fixes at once and holds the rest", async () => {
    const s = store();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await newTicket(s, { ...base, message_id: `m${i}`, state: "queued" })).id);
    const { deps, dispatched } = makeDeps(s);
    await drainQueue(deps, target);
    expect(dispatched.map((x) => x.payload.ticket_id)).toEqual(ids.slice(0, 3));
    await s.updateTicket(ids[0] as string, { state: "running" });
    await s.updateTicket(ids[0] as string, { state: "pr_open" });
    await drainQueue(deps, target);
    expect(dispatched).toHaveLength(4);
  });

  it("holds new fixes while paused or past the day's budget, unless forced", async () => {
    const s = store();
    await s.setSetting(`paused:${T}`, "1");
    await newTicket(s, { ...base, message_id: "a", state: "queued" });
    const forced = await newTicket(s, { ...base, message_id: "b", state: "queued", force: 1 });
    const { deps, dispatched } = makeDeps(s);
    await drainQueue(deps, target);
    expect(dispatched.map((x) => x.payload.ticket_id)).toEqual([forced.id]);
  });

  it("fails jobs past their time limit, revokes their grant and posts Retry", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "queued",
      channel: HOTFIX,
      thread_ts: "9.9",
    });
    await s.updateTicket(t.id, { state: "running" });
    await env.DB.prepare("update tickets set running_at = ?")
      .bind(new Date(Date.now() - 131 * 60_000).toISOString())
      .run();
    await s.createGrant({
      hash: "h",
      ticket: t.id,
      run_id: "1",
      run_attempt: "1",
      expires: Date.now() + GRANT_MS,
      cap: 3,
      spent: 0,
      uploads_left: 12,
      revoked: 0,
      inflight: 0,
    });
    const { deps, calls } = makeDeps(s);
    await tick(deps);
    expect((await s.getTicket(t.id))?.state).toBe("failed");
    expect((await s.getGrant("h"))?.revoked).toBe(1);
    const retry = calls.find(
      (c) =>
        c.method === "chat.postMessage" && JSON.stringify(c.args.blocks ?? "").includes("retry"),
    );
    expect(retry).toBeTruthy();
  });

  it("sends a follow-up past its time limit back to its PR, fails a fix, and gives both 130 minutes", async () => {
    const s = store();
    const running = async (id: string, mode: string, minutes: number) => {
      const t = await newTicket(s, { ...base, message_id: id, state: "queued" });
      await s.updateTicket(t.id, { state: "running" });
      await s.setInputs(t.id, JSON.stringify({ mode }));
      await env.DB.prepare("update tickets set running_at = ? where id = ?")
        .bind(new Date(Date.now() - minutes * 60_000).toISOString(), t.id)
        .run();
      return t.id;
    };
    const followup = await running("a", "followup", 131);
    const redo = await running("b", "redo", 131);
    const fix = await running("c", "fix", 131);
    const slow = await running("d", "followup", 120);
    const { deps } = makeDeps(s);
    await tick(deps);
    const state = async (id: string) => (await s.getTicket(id))?.state;
    expect([await state(followup), await state(redo)]).toEqual(["pr_open", "pr_open"]);
    expect((await s.getTicket(followup))?.error).toBe("the job ran past its time limit");
    expect(await state(fix)).toBe("failed");
    expect(await state(slow)).toBe("running");
  });

  it("posts the digest once a day, escaped", async () => {
    const s = store();
    await newTicket(s, {
      ...base,
      kind: "opinion",
      message_id: "m",
      state: "routed",
      summary: "<!here> sticky navbar",
      section: "navbar",
    });
    const two = {
      ...target,
      // A second listed channel is only for intake: nothing posts there.
      slack: { ...target.slack, channels: [HOTFIX, QA] },
    };
    const { deps, calls } = makeDeps(s);
    deps.targets = [two];
    const at = new Date("2026-12-01T17:02:00Z");
    await tick(deps, at);
    await tick(deps, at);
    const posts = calls
      .filter((c) => c.method === "chat.postMessage")
      .map((c) => String(c.args.text));
    expect(posts.filter((p) => p.includes("digest"))).toHaveLength(1);
    expect(posts.find((p) => p.includes("digest"))).toContain("&lt;!here&gt; sticky navbar");
    expect(calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.channel)).toEqual(
      [HOTFIX],
    );
    expect(digestText(target, [], true)).toBeNull();
  });
});

describe("token reminders", () => {
  const at = new Date("2026-12-01T17:02:00Z");
  const ago = (days: number) => new Date(at.getTime() - days * 86_400_000).toISOString();
  const posted = (calls: { method: string; args: Record<string, unknown> }[]) =>
    calls
      .filter((c) => c.method === "chat.postMessage")
      .map((c) => ({ channel: c.args.channel, text: String(c.args.text) }));
  const planKey = `claude-plan-${LEAD}/CLAUDE_CODE_OAUTH_TOKEN`;

  it("reminds a plan owner 14, 7 and 1 days before their token is a year old, in one hotfix channel", async () => {
    const { deps, calls, github } = makeDeps(store());
    deps.planOwners = [LEAD];
    const days = async (n: number) => {
      calls.length = 0;
      github.secrets[planKey] = ago(n);
      await daily(deps, at);
      return posted(calls);
    };
    expect(await days(350)).toEqual([]);
    expect(await days(351)).toEqual([
      { channel: HOTFIX, text: expect.stringContaining(`<@${LEAD}>`) },
    ]);
    expect((await days(351))[0]?.text).toContain("/hotfix connect");
    expect(await days(358)).toHaveLength(1);
    expect(await days(364)).toHaveLength(1);
    expect(await days(365)).toEqual([]);
  });

  it("skips a plan owner with no date, and carries on when GitHub fails", async () => {
    const s = store();
    await newTicket(s, {
      ...base,
      kind: "opinion",
      message_id: "m",
      state: "routed",
      summary: "sticky navbar",
      section: "navbar",
    });
    const { deps, calls, github } = makeDeps(s);
    deps.planOwners = [LEAD];
    await tick(deps, at);
    expect(posted(calls)).toHaveLength(1);
    expect(posted(calls)[0]?.text).toContain("digest");
    github.fail = true;
    github.secrets[planKey] = ago(351);
    github.secrets.FIGMA_TOKEN = ago(76);
    calls.length = 0;
    await newTicket(s, {
      ...base,
      message_id: "n",
      state: "routed",
      kind: "opinion",
      summary: "x",
    });
    await tick(deps, new Date(at.getTime() + 86_400_000));
    expect(posted(calls).filter((p) => p.text.includes("digest"))).toHaveLength(1);
    expect(posted(calls).filter((p) => !p.text.includes("digest"))).toEqual([]);
  });

  it("keeps going when a post fails: the next target's digest still goes out, and the failed one retries", async () => {
    const s = store();
    const other = { ...target, id: "other", slack: { channels: ["C0OTHER001"], leads: [LEAD] } };
    const mk = (tg: string, m: string) =>
      newTicket(s, { ...base, target: tg, kind: "opinion", message_id: m, state: "routed" });
    const first = await mk(T, "m1");
    await mk("other", "m2");
    const { deps, calls } = makeDeps(s);
    deps.targets = [target, other];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = deps.slack.call;
    deps.slack = {
      call: async (method, args) => {
        if (method === "chat.postMessage" && args.channel === HOTFIX) throw new Error("slack down");
        return call(method, args);
      },
    };
    await daily(deps, at);
    expect(posted(calls).map((p) => p.channel)).toEqual(["C0OTHER001"]);
    expect((await s.getTicket(first.id))?.digested_at).toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("reminds the leads before FIGMA_TOKEN is 90 days old, for targets with Figma set", async () => {
    const s = store();
    const { deps, calls, github } = makeDeps(s);
    const area = target.areas.find((a) => a.design);
    if (!area) throw new Error("fixture needs a design area");
    const days = async (n: number) => {
      calls.length = 0;
      github.secrets.FIGMA_TOKEN = ago(n);
      await daily(deps, at);
      return posted(calls);
    };
    expect(await days(76)).toEqual([]);
    await s.setSetting(`design:${target.id}:${area.id}`, JSON.stringify({ file: "K" }));
    expect(await days(75)).toEqual([]);
    const one = await days(76);
    expect(one).toEqual([{ channel: HOTFIX, text: expect.stringContaining(`<@${LEAD}>`) }]);
    expect(one[0]?.text).toContain(`gh secret set FIGMA_TOKEN --repo ${OIDC.repo}`);
    expect(await days(83)).toHaveLength(1);
    expect(await days(89)).toHaveLength(1);
    expect(await days(90)).toEqual([]);
  });
});

describe("ticket API", () => {
  it("creates tickets idempotently on their key and refuses bad or same-state moves", async () => {
    const s = store();
    const app = createApp(makeDeps(s).deps);
    const post = () =>
      app.fetch(
        api("/tickets", {
          method: "POST",
          body: JSON.stringify({
            message_id: "m",
            ticket_key: "m#0",
            target: T,
            kind: "site-bug",
            state: "triaged",
            summary: "x",
            section: "faq",
            nonsense: 1,
          }),
        }),
      );
    const first = await post();
    expect(first.status).toBe(201);
    const t = (await first.json()) as Ticket & { created: boolean };
    expect(t.section).toBe("faq");
    const again = await post();
    expect(again.status).toBe(200);
    expect(((await again.json()) as Ticket).id).toBe(t.id);

    const patch = (b: unknown) =>
      app.fetch(api(`/tickets/${t.id}`, { method: "PATCH", body: JSON.stringify(b) }));
    expect((await patch({ state: "merged" })).status).toBe(409);
    expect((await patch({ state: "routed" })).status).toBe(200);
    expect((await patch({ state: "routed" })).status).toBe(409);
  });

  it("only reads and writes the settings jobs need", async () => {
    const s = store();
    await s.setSetting("gh_token", JSON.stringify({ token: "ghs_secret" }));
    await s.setSetting(`frames:${T}`, JSON.stringify({ labels: {} }));
    const app = createApp(makeDeps(s).deps);
    expect((await app.fetch(api("/settings/gh_token"))).status).toBe(403);
    expect(
      (await app.fetch(api("/settings/oidc_jwks", { method: "PUT", body: "{}" }))).status,
    ).toBe(403);
    expect(
      (await app.fetch(api(`/settings/paused:${T}`, { method: "PUT", body: "1" }))).status,
    ).toBe(403);
    expect((await app.fetch(api(`/settings/frames:${T}`))).status).toBe(200);
    // The watcher's note on a ticket whose PR closed.
    const closed = "/settings/pr_closed:abc234";
    const put = await app.fetch(api(closed, { method: "PUT", body: JSON.stringify({ n: 5 }) }));
    expect(put.status).toBe(204);
    expect(await (await app.fetch(api(closed))).json()).toEqual({ n: 5 });
    expect((await app.fetch(api(closed, { method: "DELETE" }))).status).toBe(204);
    expect((await app.fetch(api(closed))).status).toBe(404);
    expect((await app.fetch(api("/settings/pr_closing:abc234"))).status).toBe(403);
    // The watcher's note that a ticket's PR reached staging.
    const staged = "/settings/staged:abc234";
    const at = JSON.stringify({ at: "2026-12-12T00:00:00.000Z" });
    expect((await app.fetch(api(staged, { method: "PUT", body: at }))).status).toBe(204);
    expect(await (await app.fetch(api(staged))).json()).toEqual({ at: "2026-12-12T00:00:00.000Z" });
    expect((await app.fetch(api(staged, { method: "DELETE" }))).status).toBe(204);
    expect((await app.fetch(api(staged))).status).toBe(404);
    expect((await app.fetch(api("/settings/staging:abc234"))).status).toBe(403);
    // The Figma settings a lead saves from Slack.
    const design = `/settings/design:${T}:site`;
    expect((await app.fetch(api(design, { method: "PUT", body: "{}" }))).status).toBe(204);
    expect(
      (await app.fetch(api("/settings/designer:x", { method: "PUT", body: "{}" }))).status,
    ).toBe(403);
  });

  it("hands out the Figma render lease to one holder at a time", async () => {
    const app = createApp(makeDeps(store()).deps);
    const take = () =>
      app.fetch(
        api(`/leases/figma-render:${T}`, {
          method: "POST",
          body: JSON.stringify({ seconds: 600 }),
        }),
      );
    expect((await take()).status).toBe(204);
    expect((await take()).status).toBe(409);
    await app.fetch(api(`/leases/figma-render:${T}`, { method: "DELETE" }));
    expect((await take()).status).toBe(204);
    expect((await app.fetch(api("/leases/gh_token", { method: "POST", body: "{}" }))).status).toBe(
      403,
    );
  });
});

describe("github webhooks", () => {
  const repository = { full_name: "nwplus/external-templates" };

  it("dispatches watch for the target's own hotfix PRs and bot comments only", async () => {
    const s = store();
    await newTicket(s, { ...base, message_id: "m", state: "pr_open", pr_number: 42 });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const send = async (e: string, p: unknown) => app.fetch(await githubRequest(e, p));
    await send("pull_request", {
      action: "closed",
      repository,
      pull_request: { number: 42, head: { ref: "hotfix/faq-x", repo: repository } },
    });
    await send("pull_request", {
      action: "closed",
      repository,
      pull_request: {
        number: 42,
        head: { ref: "hotfix/faq-x", repo: { full_name: "fork/external-templates" } },
      },
    });
    await send("pull_request", {
      action: "closed",
      repository,
      pull_request: { number: 42, head: { ref: "feature/x", repo: repository } },
    });
    await send("issue_comment", {
      action: "created",
      repository,
      issue: { number: 42, pull_request: {} },
      comment: { user: { login: "someone" } },
    });
    await send("issue_comment", {
      action: "created",
      repository,
      issue: { number: 42, pull_request: {} },
      comment: { user: { login: "github-actions[bot]" } },
    });
    await send("workflow_run", {
      action: "completed",
      repository,
      workflow_run: {
        conclusion: "success",
        head_branch: "nwhacks2027_dev",
        head_repository: { full_name: "fork/x" },
      },
    });
    const unsigned = await app.fetch(
      new Request("https://bot.test/github/webhooks", { method: "POST", body: "{}" }),
    );
    await settle();
    expect(unsigned.status).toBe(401);
    expect(dispatched).toEqual([
      { type: "watch", payload: { target: T } },
      { type: "watch", payload: { target: T } },
    ]);
  });

  it("learns a PR number when a lead opens the PR for a pushed branch", async () => {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "pr_open",
      branch: "hotfix/faq-x-abc123",
      channel: HOTFIX,
      thread_ts: "600.000",
    });
    const { deps, settle, calls } = makeDeps(s);
    await createApp(deps).fetch(
      await githubRequest("pull_request", {
        action: "opened",
        repository,
        pull_request: {
          number: 77,
          html_url: "https://github.com/nwplus/external-templates/pull/77",
          head: { ref: "hotfix/faq-x-abc123", repo: repository },
        },
      }),
    );
    await settle();
    expect((await s.getTicket(t.id))?.pr_number).toBe(77);
    expect(calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args)).toEqual([
      expect.objectContaining({
        channel: HOTFIX,
        thread_ts: "600.000",
        text: "PR: <https://github.com/nwplus/external-templates/pull/77|#77>",
      }),
    ]);
  });
});

describe("OIDC grants", () => {
  async function setup(state = "running") {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      message_id: "m",
      state: "queued",
      channel: HOTFIX,
      thread_ts: "600.000",
    });
    const other = await newTicket(s, {
      ...base,
      message_id: "n",
      state: "queued",
      channel: HOTFIX,
      thread_ts: "601.000",
    });
    if (state === "running") {
      await s.updateTicket(t.id, { state: "running" });
      await s.updateTicket(other.id, { state: "running" });
    }
    const inputs = {
      mode: "fix",
      files: [
        {
          name: "shot.png",
          source: "slack",
          url: "https://files.slack.com/files-pri/T1-F1/shot.png",
        },
        { name: "evil", source: "slack", url: "https://evil.test/x" },
        {
          name: "hop",
          source: "slack",
          url: "https://files.slack.com/files-pri/T1-F2/redirect.png",
        },
      ],
    };
    await s.setInputs(t.id, JSON.stringify(inputs));
    await s.setInputs(other.id, JSON.stringify(inputs));
    const kit = await oidcKit();
    const made = makeDeps(s);
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    let sse = "";
    let down = false;
    made.deps.fetcher = async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (down && url.startsWith("https://api.anthropic.com")) throw new TypeError("fetch failed");
      if (url === "https://jwks.test/keys") return Response.json(kit.jwks);
      if (url.endsWith("/redirect.png"))
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.test/steal" },
        });
      if (url.startsWith("https://files.slack.com/"))
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "content-type": "image/png" },
        });
      if (url.startsWith("https://api.anthropic.com/v1/messages"))
        return new Response(sse, {
          headers: { "content-type": "text/event-stream", "request-id": "req_1" },
        });
      return new Response("ok");
    };
    made.deps.slack = {
      async call(method, args) {
        made.calls.push({ method, args });
        return (
          method === "files.getUploadURLExternal"
            ? { upload_url: "https://files.slack.test/u", file_id: "F0ABCDEF1" }
            : {}
        ) as never;
      },
    };
    const app = createApp(made.deps);
    const exchange = async (jwt: string, ticket_id = t.id) =>
      app.fetch(
        new Request("https://bot.test/oidc/exchange", {
          method: "POST",
          headers: { authorization: `Bearer ${jwt}` },
          body: JSON.stringify({ ticket_id }),
        }),
      );
    const grant = async () =>
      ((await (await exchange(await kit.sign())).json()) as { token: string }).token;
    return {
      s,
      t,
      other,
      kit,
      app,
      exchange,
      grant,
      seen,
      setSse: (v: string) => {
        sse = v;
      },
      setDown: () => {
        down = true;
      },
      ...made,
    };
  }

  it("refuses tokens that aren't from ticket.yml on main in this repo", async () => {
    const { kit, exchange } = await setup();
    for (const over of [
      { repository: "someone/fork" },
      { ref: "refs/heads/feature" },
      { workflow_ref: "nwplus/hotfix-bot/.github/workflows/ci.yml@refs/heads/main" },
      { aud: "something-else" },
      { exp: Math.floor(Date.now() / 1000) - 10 },
      { event_name: "pull_request" },
      { runner_environment: "self-hosted" },
    ]) {
      expect((await exchange(await kit.sign(over))).status, JSON.stringify(over)).toBe(401);
    }
    expect((await exchange(await kit.sign({}, "unknown-kid"))).status).toBe(401);
    const forged = `${(await kit.sign()).split(".").slice(0, 2).join(".")}.${btoa("nope")}`;
    expect((await exchange(forged)).status).toBe(401);
  });

  it("gives one grant per run attempt, one ticket per run, and a re-run only after a revoke", async () => {
    const { s, t, other, kit, exchange } = await setup();
    expect((await exchange(await kit.sign({ run_id: "1001" }))).status).toBe(200);
    expect((await exchange(await kit.sign({ run_id: "1001" }))).status).toBe(409);
    expect((await exchange(await kit.sign({ run_id: "1001" }), other.id)).status).toBe(409);
    expect((await exchange(await kit.sign({ run_id: "2002" }), t.id)).status).toBe(409);
    expect((await exchange(await kit.sign({ run_id: "1001", run_attempt: "2" }))).status).toBe(409);
    await env.DB.prepare("update grants set revoked = 1 where ticket = ?").bind(t.id).run();
    expect((await exchange(await kit.sign({ run_id: "1001", run_attempt: "2" }))).status).toBe(200);
    expect(await s.getGrant("nope")).toBeNull();
  });

  it("only grants prepared, running tickets, and a grant dies when the ticket leaves running", async () => {
    const { s, t, app, kit, exchange, grant } = await setup();
    const token = await grant();
    const inputs = () =>
      app.fetch(
        new Request("https://bot.test/grant/inputs", {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
    expect((await inputs()).status).toBe(200);
    await app.fetch(
      api(`/tickets/${t.id}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "failed", error: "x" }),
      }),
    );
    expect((await inputs()).status).toBe(401);
    await s.updateTicket(t.id, { state: "queued" });
    expect((await exchange(await kit.sign({ run_id: "3003" }))).status).toBe(409);
  });

  it("serves only the listed Slack files, with the bot token added and never sent on a redirect", async () => {
    const { app, grant, seen } = await setup();
    const auth = { authorization: `Bearer ${await grant()}` };
    const file = await app.fetch(new Request("https://bot.test/grant/files/0", { headers: auth }));
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(
      seen.find((x) => x.url.startsWith("https://files.slack.com/"))?.headers.authorization,
    ).toBe("Bearer xoxb-test");
    expect(
      (await app.fetch(new Request("https://bot.test/grant/files/1", { headers: auth }))).status,
    ).toBe(404);
    expect(
      (await app.fetch(new Request("https://bot.test/grant/files/2", { headers: auth }))).status,
    ).toBe(502);
    expect(seen.some((x) => x.url.startsWith("https://evil.test"))).toBe(false);
  });

  it("posts only real PNGs to the ticket's thread, with a fixed name and escaped text", async () => {
    const { app, grant, calls } = await setup();
    const token = await grant();
    const upload = (bytes: Uint8Array) =>
      app.fetch(
        new Request("https://bot.test/grant/upload/file?name=../../evil.html", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "image/png",
            "content-length": String(bytes.length),
          },
          body: bytes,
        }),
      );
    expect((await upload(new Uint8Array([60, 104, 116, 109, 108, 62, 0, 0]))).status).toBe(400);
    const ok = await upload(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]));
    expect(await ok.json()).toEqual({ file_id: "F0ABCDEF1" });
    expect(calls.find((c) => c.method === "files.getUploadURLExternal")?.args.filename).toMatch(
      /^shot-\d+\.png$/,
    );
    const done = await app.fetch(
      new Request("https://bot.test/grant/upload/complete", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          files: [{ id: "F0ABCDEF1", title: "After" }],
          comment: "<!channel> Before / After",
        }),
      }),
    );
    expect(done.status).toBe(204);
    expect(calls.find((c) => c.method === "files.completeUploadExternal")?.args).toMatchObject({
      channel_id: HOTFIX,
      thread_ts: "600.000",
      initial_comment: "&lt;!channel&gt; Before / After",
    });
  });

  it("posts a run's shots to the thread once per grant", async () => {
    const { app, grant, calls } = await setup();
    const token = await grant();
    const complete = (files: { id: string; title: string }[]) =>
      app.fetch(
        new Request("https://bot.test/grant/upload/complete", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ files, comment: "Before / After" }),
        }),
      );
    // A bad request doesn't use up the one post.
    expect((await complete([])).status).toBe(400);
    expect((await complete([{ id: "F0ABCDEF1", title: "After" }])).status).toBe(204);
    expect((await complete([{ id: "F0ABCDEF2", title: "After" }])).status).toBe(429);
    expect(calls.filter((c) => c.method === "files.completeUploadExternal")).toHaveLength(1);
  });

  it("takes the fix result with the grant and gives it to publish with the API secret", async () => {
    const { t, app, grant } = await setup();
    const token = await grant();
    const put = (body: string) =>
      app.fetch(
        new Request("https://bot.test/grant/result", {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          body,
        }),
      );
    expect((await put("x".repeat(300 * 1024))).status).toBe(413);
    expect((await put('{"patch":""}')).status).toBe(204);
    expect(await (await app.fetch(api(`/tickets/${t.id}/result`))).text()).toBe('{"patch":""}');
  });

  describe("Anthropic proxy", () => {
    const stream = (inTok: number, outTok: number, model = "claude-opus-5-5", end = true) =>
      `event: message_start\ndata: {"type":"message_start","message":{"model":"${model}","stop_reason":null,"usage":{"input_tokens":${inTok},"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}\n\n` +
      (end
        ? `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":${outTok}}}\n\n`
        : "");
    const call = (
      app: ReturnType<typeof createApp>,
      token: string,
      body: Record<string, unknown> = {},
    ) =>
      app.fetch(
        new Request("https://bot.test/anthropic/v1/messages?beta=true", {
          method: "POST",
          headers: {
            "x-api-key": token,
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: "claude-opus-5-5",
            max_tokens: 1000,
            stream: true,
            ...body,
          }),
        }),
      );

    it("forwards with the real key, charges by the model message_start names, and settles", async () => {
      const { s, t, app, grant, seen, settle, setSse } = await setup();
      setSse(stream(100_000, 50_000));
      const res = await call(app, await grant());
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("message_delta");
      await settle();
      const up = seen.find((x) => x.url.startsWith("https://api.anthropic.com"));
      expect(up?.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
      expect(up?.headers["x-api-key"]).toBe("sk-ant-real");
      // 100k in at $4/M plus 50k out at $20/M is $1.40.
      expect((await s.getTicket(t.id))?.cost_usd).toBeCloseTo(1.4);
      const g = (await env.DB.prepare("select spent, inflight from grants").first()) as {
        spent: number;
        inflight: number;
      };
      expect(g.spent).toBeCloseTo(1.4);
      expect(g.inflight).toBe(0);
    });

    it("keeps the whole reservation when the stream ends without its final usage", async () => {
      const { app, grant, settle, setSse } = await setup();
      setSse(stream(1000, 0, "claude-opus-5-5", false));
      await (await call(app, await grant(), { max_tokens: 10_000 })).text();
      await settle();
      const g = (await env.DB.prepare("select spent from grants").first()) as { spent: number };
      // 10k max tokens at $20/M plus the body's bytes / 3 at $4/M.
      expect(g.spent).toBeGreaterThan(0.2);
    });

    it("charges the whole reservation for a stream cut off after message_start and a few pings", async () => {
      const { app, grant, settle, setSse } = await setup();
      const ping = 'event: ping\ndata: {"type": "ping"}\n\n';
      setSse(stream(1000, 0, "claude-opus-5-5", false) + ping.repeat(3));
      await (await call(app, await grant(), { max_tokens: 10_000 })).text();
      await settle();
      const g = (await env.DB.prepare("select spent from grants").first()) as { spent: number };
      expect(g.spent).toBeGreaterThan(0.2);
    });

    it("reserves a fixed amount per screenshot, not its base64's length", async () => {
      const { app, grant, settle, setSse } = await setup();
      // No final usage, so the whole reservation is what gets charged.
      setSse(stream(1000, 0, "claude-opus-5-5", false));
      const image = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "A".repeat(300_000) },
      };
      await (
        await call(app, await grant(), {
          max_tokens: 1000,
          messages: [
            {
              role: "user",
              content: [image, { type: "tool_result", tool_use_id: "t1", content: [image] }],
            },
          ],
        })
      ).text();
      await settle();
      const g = (await env.DB.prepare("select spent from grants").first()) as { spent: number };
      // By length the two images alone reserve 200k tokens ($0.80). At 5000 each it's $0.04, plus
      // $0.02 of output.
      expect(g.spent).toBeGreaterThan(0.06);
      expect(g.spent).toBeLessThan(0.1);
    });

    it("still proxies a body whose messages are malformed", async () => {
      const { app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      const token = await grant();
      const bad = [
        "nope",
        null,
        { x: 1 },
        [
          null,
          "a",
          { content: "a" },
          { content: [null, { type: "image" }, { type: "image", source: null }] },
        ],
        [
          {
            content: [
              { type: "tool_result", content: "text" },
              { type: "tool_result", content: null },
            ],
          },
        ],
      ];
      for (const messages of bad) {
        const res = await call(app, token, { messages });
        expect(res.status).toBe(200);
        await res.text();
      }
    });

    it("refuses calls that would pass the cap, a third concurrent call, and unknown models or server tools", async () => {
      const { app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      const token = await grant();
      expect((await call(app, token, { max_tokens: 200_000 })).status).toBe(200); // clamped to 32k
      expect((await call(app, token, { model: "claude-fable-5-2" })).status).toBe(400);
      expect(
        (await call(app, token, { tools: [{ type: "web_search_20260209", name: "web_search" }] }))
          .status,
      ).toBe(400);
      expect((await call(app, token, { tools: [{ name: "Bash", input_schema: {} }] })).status).toBe(
        200,
      );
      await env.DB.prepare("update grants set inflight = 2").run();
      expect((await call(app, token)).status).toBe(403);
      await env.DB.prepare("update grants set inflight = 0, spent = 2.99").run();
      expect((await call(app, token)).status).toBe(403);
    });

    it("refuses a max_tokens that isn't a positive integer and leaves the grant's spend alone", async () => {
      const { app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      const token = await grant();
      for (const max_tokens of [-1_000_000_000, 0, 1.5, "1000", null])
        expect((await call(app, token, { max_tokens })).status, String(max_tokens)).toBe(400);
      const g = (await env.DB.prepare("select spent, inflight from grants").first()) as {
        spent: number;
        inflight: number;
      };
      expect(g).toEqual({ spent: 0, inflight: 0 });
    });

    it("refuses fields that raise the price or hide what's billed, and lets their defaults through", async () => {
      const { app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      const token = await grant();
      for (const extra of [
        { speed: "fast" },
        { inference_geo: "us" },
        { fallbacks: "default" },
        { fallbacks: [{ model: "claude-opus-4-8", max_tokens: 128_000 }] },
        { thread: { type: "create" } },
      ])
        expect((await call(app, token, extra)).status, JSON.stringify(extra)).toBe(400);
      for (const extra of [{ speed: "standard" }, { inference_geo: "global" }]) {
        const res = await call(app, token, extra);
        expect(res.status, JSON.stringify(extra)).toBe(200);
        await res.text();
      }
    });

    it("refuses a plan run's grant, since those runs call Anthropic on the lead's own plan", async () => {
      const { s, t, app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      await s.setAuth(t.id, "subscription");
      expect((await call(app, await grant())).status).toBe(403);
    });

    it("stops while paused or past the day's budget", async () => {
      const { s, app, grant, setSse } = await setup();
      setSse(stream(10, 10));
      const token = await grant();
      await s.setSetting(`paused:${T}`, "1");
      expect((await call(app, token)).status).toBe(403);
      await s.setSetting(`paused:${T}`, "0");
      await s.addCost("x", T, 40);
      expect((await call(app, token)).status).toBe(403);
    });

    it("counts a call in flight against the day's budget, then settles the day to what it cost", async () => {
      const { s, app, grant, settle, setSse } = await setup();
      setSse(stream(100, 100));
      const token = await grant();
      await s.addCost("x", T, 39.7);
      // About $0.20 reserved each, so a second one doesn't fit while the first is out.
      const first = await call(app, token, { max_tokens: 10_000 });
      expect(first.status).toBe(200);
      expect((await call(app, token, { max_tokens: 10_000 })).status).toBe(403);
      await first.text();
      await settle();
      const again = await call(app, token, { max_tokens: 10_000 });
      expect(again.status).toBe(200);
      await again.text();
      await settle();
      // Each cost 100 in at $4/M and 100 out at $20/M.
      expect(await s.spentToday(T)).toBeCloseTo(39.7 + 2 * 0.0024, 6);
    });

    it("answers 529 when Anthropic can't be reached, so Claude Code waits and retries", async () => {
      const { app, grant, setDown } = await setup();
      const token = await grant();
      setDown();
      const res = await call(app, token);
      expect(res.status).toBe(529);
      expect(await res.json()).toMatchObject({ error: { type: "overloaded_error" } });
      const g = (await env.DB.prepare("select spent, inflight from grants").first()) as {
        spent: number;
        inflight: number;
      };
      expect(g).toEqual({ spent: 0, inflight: 0 });
    });

    it("clamps max_tokens on what it forwards", async () => {
      const { app, grant, seen, setSse } = await setup();
      setSse(stream(10, 10));
      await (await call(app, await grant(), { max_tokens: 200_000 })).text();
      const up = seen.find((x) => x.url.startsWith("https://api.anthropic.com"));
      expect(JSON.parse(up?.body ?? "{}").max_tokens).toBe(32000);
    });
  });
});

describe("github dispatch", () => {
  it("signs an App JWT with a PKCS#8 key, caches the installation token and sends ids only", async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const der = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    );
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`;
    const { dispatcher } = await import("../src/github.ts");
    const calls: { url: string; auth: string; body?: string }[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        auth: new Headers(init?.headers).get("authorization") ?? "",
        body: init?.body as string | undefined,
      });
      if (url.endsWith("/installation")) return Response.json({ id: 99 });
      if (url.endsWith("/access_tokens"))
        return Response.json({
          token: "ghs_installation",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const s = store();
    const send = dispatcher(
      { BOT_REPO: "nwplus/hotfix-bot", GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: pem },
      s,
      fetcher,
    );
    await send("fix", { ticket_id: "abc123" });
    await send("watch", { target: T });

    const jwt = calls[0]?.auth.replace("Bearer ", "") ?? "";
    const [h, p, sig] = jwt.split(".") as [string, string, string];
    const bytes = (x: string) =>
      Uint8Array.from(
        atob(
          x
            .replace(/-/g, "+")
            .replace(/_/g, "/")
            .padEnd(Math.ceil(x.length / 4) * 4, "="),
        ),
        (c) => c.charCodeAt(0),
      );
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        pair.publicKey,
        bytes(sig),
        new TextEncoder().encode(`${h}.${p}`),
      ),
    ).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(bytes(p)))).toMatchObject({ iss: "123" });
    // Minted once, then reused from the cache for the second dispatch.
    expect(calls.filter((c) => c.url.endsWith("/access_tokens"))).toHaveLength(1);
    const dispatches = calls.filter((c) => c.url.endsWith("/dispatches"));
    expect(dispatches.map((c) => c.auth)).toEqual([
      "Bearer ghs_installation",
      "Bearer ghs_installation",
    ]);
    expect(JSON.parse(dispatches[0]?.body ?? "{}")).toEqual({
      event_type: "fix",
      client_payload: { ticket_id: "abc123" },
    });
  });
});

describe("read-only GitHub checks", () => {
  const requests: { method: string; url: string }[] = [];
  const json = (body: unknown) => Response.json(body);
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/repos/nwplus/nwPatch", "");
    requests.push({ method: init?.method ?? "GET", url: path });
    if (path === "/environments/claude-plan-B")
      return json({
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      });
    if (path === "/environments/claude-plan-B/deployment-branch-policies")
      return json({ branch_policies: [{ name: "main", type: "branch" }] });
    if (path === "/environments/claude-plan-C") return json({ deployment_branch_policy: null });
    if (path === "/environments/claude-plan-B/secrets/CLAUDE_CODE_OAUTH_TOKEN")
      return json({ updated_at: "2026-12-01T00:00:00Z" });
    if (path === "/actions/secrets/FIGMA_TOKEN")
      return json({ updated_at: "2026-11-01T00:00:00Z" });
    if (path === "/environments/claude-plan-D") return new Response("no", { status: 500 });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const reads = async () => {
    const { githubReads } = await import("../src/github.ts");
    return githubReads(
      { BOT_REPO: "nwplus/nwPatch", GITHUB_DISPATCH_TOKEN: "t" },
      store(),
      fakeFetch,
    );
  };

  it("reads whether a plan's environment exists and is limited to main", async () => {
    const r = await reads();
    expect(await r.environment("claude-plan-A")).toBe("missing");
    expect(await r.environment("claude-plan-B")).toBe("main-only");
    expect(await r.environment("claude-plan-C")).toBe("open");
    await expect(r.environment("claude-plan-D")).rejects.toThrow();
  });

  it("reads when a secret last changed, and never asks for more than a GET", async () => {
    const r = await reads();
    expect(await r.secretUpdatedAt("CLAUDE_CODE_OAUTH_TOKEN", "claude-plan-B")).toBe(
      "2026-12-01T00:00:00Z",
    );
    expect(await r.secretUpdatedAt("FIGMA_TOKEN")).toBe("2026-11-01T00:00:00Z");
    expect(await r.secretUpdatedAt("FIGMA_TOKEN", "claude-plan-A")).toBeNull();
    expect(requests.every((q) => q.method === "GET")).toBe(true);
  });
});

describe("fixes on a lead's own Claude plan", () => {
  const press = (user: string, action_id: string, value: string) =>
    interaction({
      type: "block_actions",
      user: { id: user },
      channel: { id: HOTFIX },
      message: { ts: "1" },
      response_url: "https://hooks.slack.test/r",
      actions: [{ action_id, value }],
    });

  async function setup(
    state = "routed",
    auth: "api" | "subscription" = "api",
    on: string = base.target,
  ) {
    const s = store();
    await message(s, `${QA}-50.000`, MEMBER);
    let t = await newTicket(s, {
      ...base,
      target: on,
      message_id: `${QA}-50.000`,
      state: "queued",
      channel: HOTFIX,
      thread_ts: "700.000",
    });
    if (state !== "queued")
      t = (await s.updateTicket(t.id, { state: state as "routed" })) as Ticket;
    if (auth === "subscription") await s.setAuth(t.id, "subscription");
    const made = makeDeps(s);
    made.deps.targets = [target, privateTarget];
    made.deps.planOwners = [OWNER, OWNER2];
    const replies: string[] = [];
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(made.deps);
    const click = async (user: string, action: string, value = t.id) => {
      await app.fetch(await slackRequest("/slack/interactions", press(user, action, value)));
      await made.settle();
    };
    const claim = (run: string, kind = "fix") =>
      app.fetch(
        api(`/tickets/${t.id}/claim-press`, {
          method: "POST",
          body: JSON.stringify({ run_id: run, kind }),
        }),
      );
    const noPlanRuns = () => made.dispatched.every((x) => x.payload.auth === undefined);
    return { s, t, app, click, claim, replies, noPlanRuns, ...made };
  }

  it("keeps plan owners in the database, counting only leads of targets that aren't frozen", async () => {
    const s = store();
    expect(await s.addPlanOwner(LEAD, "2026-12-11T00:00:00Z")).toBe(true);
    expect(await s.addPlanOwner(LEAD, "2026-12-12T00:00:00Z")).toBe(false);
    await s.addPlanOwner(MEMBER, "2026-12-11T00:00:00Z"); // not a lead anywhere
    expect(await loadPlanOwners(s, [target])).toEqual([LEAD]);
    expect(await loadPlanOwners(s, [{ ...target, phase: "frozen" }])).toEqual([]);
    expect((await s.planOwnerRows()).find((r) => r.user === LEAD)?.connected_at).toBe(
      "2026-12-12T00:00:00Z",
    );
    expect(await s.removePlanOwner(LEAD)).toBe(true);
    expect(await s.removePlanOwner(LEAD)).toBe(false);
  });

  it("points someone who hasn't connected a plan to /hotfix connect", async () => {
    const { click, replies, dispatched } = await setup();
    await click(LEAD, "fix_subscription");
    expect(replies).toEqual([expect.stringContaining("/hotfix connect")]);
    expect(dispatched).toEqual([]);
  });

  it("runs on the presser's own plan: the claim names them, and no one else", async () => {
    const { s, t, click, claim, dispatched } = await setup();
    await click(OWNER2, "fix_subscription");
    // The dispatch carries no owner; the run learns it only from the claim.
    expect(dispatched).toEqual([
      { type: "fix", payload: { ticket_id: t.id, target: T, auth: "subscription" } },
    ]);
    const res = await claim("r1");
    expect(await res.json()).toEqual({ owner: OWNER2 });
    expect((await s.getTicket(t.id))?.plan_owner).toBe(OWNER2);
  });

  it("never falls back to another connected plan when the presser's is gone", async () => {
    const { deps, click, claim } = await setup();
    await click(OWNER2, "fix_subscription");
    deps.planOwners = [OWNER];
    expect((await claim("r1")).status).toBe(409);
  });

  it("lets each press start exactly one run", async () => {
    const { click, claim } = await setup();
    expect((await claim("r0")).status).toBe(409);
    await click(OWNER, "fix_subscription");
    expect((await claim("r1")).status).toBe(200);
    expect((await claim("r2")).status).toBe(409);
  });

  it("holds plan presses to the target's limit of 3 fix jobs at once, with API runs", async () => {
    const { s, click, replies, dispatched } = await setup();
    for (let i = 0; i < 3; i++) {
      const x = await newTicket(s, { ...base, message_id: `busy${i}`, state: "queued" });
      await s.updateTicket(x.id, { state: "running" });
    }
    await click(OWNER, "fix_subscription");
    expect(replies).toEqual([
      "3 fixes are already running for this site. Press again when one finishes.",
    ]);
    expect(dispatched).toEqual([]);
  });

  it("starts one run for a double-click on a plan button", async () => {
    const { s, t, click, replies, dispatched } = await setup("queued", "subscription");
    await s.updateTicket(t.id, { state: "running" });
    await s.updateTicket(t.id, { state: "pr_open" });
    await click(OWNER, "followup_subscription", `${t.id}|701.000`);
    await click(OWNER, "followup_subscription", `${t.id}|701.000`);
    expect(dispatched.map((x) => x.type)).toEqual(["followup"]);
    expect(replies).toEqual(["Already starting."]);
  });

  it("puts the ticket back and says so when GitHub doesn't take a plan fix", async () => {
    const { s, t, deps, click, replies, dispatched } = await setup("routed");
    const send = deps.dispatch;
    deps.dispatch = async () => {
      throw new Error("github dispatch: 502");
    };
    await click(OWNER, "fix_subscription");
    const after = await s.getTicket(t.id);
    expect([after?.state, after?.dispatched_at, after?.auth]).toEqual(["routed", null, "api"]);
    expect(replies).toEqual([
      "GitHub didn't take the job, so the fix didn't start. Press again in a minute.",
    ]);
    // The press that didn't start holds nothing up.
    deps.dispatch = send;
    await click(OWNER, "fix_subscription");
    expect(dispatched.map((x) => x.type)).toEqual(["fix"]);
  });

  it("frees the ticket and says so when GitHub doesn't take a plan follow-up", async () => {
    const { s, t, deps, click, replies, dispatched } = await setup("queued", "subscription");
    await s.updateTicket(t.id, { state: "running" });
    await s.updateTicket(t.id, { state: "pr_open" });
    const send = deps.dispatch;
    deps.dispatch = async () => {
      throw new Error("github dispatch: 502");
    };
    await click(OWNER, "followup_subscription", `${t.id}|701.000`);
    expect(replies).toEqual([
      "GitHub didn't take the job, so the follow-up didn't start. Press again in a minute.",
    ]);
    deps.dispatch = send;
    await click(OWNER, "followup_subscription", `${t.id}|701.000`);
    expect(dispatched.map((x) => x.type)).toEqual(["followup"]);
  });

  it("lets two presses use the same person's plan at once", async () => {
    const { s, click, dispatched } = await setup();
    const other = await newTicket(s, { ...base, message_id: "m2", state: "routed" });
    await click(OWNER, "fix_subscription");
    await click(OWNER, "fix_subscription", other.id);
    expect(dispatched.filter((x) => x.payload.auth === "subscription")).toHaveLength(2);
  });

  it("points to /hotfix connect when nobody has connected a plan", async () => {
    const { deps, click, replies, dispatched } = await setup();
    deps.planOwners = [];
    await click(OWNER, "fix_subscription");
    expect(replies[0]).toContain("/hotfix connect");
    expect(dispatched).toEqual([]);
  });

  it("never starts from the queue, resume, Retry, the cron, triage or a follow-up reply", async () => {
    const { s, t, deps, app, click, noPlanRuns, dispatched, settle } = await setup(
      "queued",
      "subscription",
    );
    await drainQueue(deps, target);
    await tick(deps);
    expect(dispatched).toEqual([]);
    await s.updateTicket(t.id, { state: "triaged" });
    await app.fetch(
      await slackRequest(
        "/slack/commands",
        new URLSearchParams({ text: "resume", user_id: LEAD, channel_id: HOTFIX }).toString(),
      ),
    );
    await settle();
    expect(dispatched).toEqual([]);
    await s.updateTicket(t.id, { state: "queued" });
    await s.updateTicket(t.id, { state: "failed", error: "x" });
    await click(LEAD, "retry");
    expect(dispatched.map((x) => x.type)).toEqual(["fix"]);
    expect((await s.getTicket(t.id))?.auth).toBe("api");
    await app.fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: HOTFIX,
          ts: "800.000",
          user: MEMBER,
          text: "new report",
        }),
      ),
    );
    await settle();
    expect(noPlanRuns()).toBe(true);
  });

  it("asks before a follow-up on a plan-made fix, and starts it on a connected lead's press", async () => {
    const { s, t, app, click, calls, dispatched, settle, claim } = await setup(
      "queued",
      "subscription",
    );
    await s.updateTicket(t.id, { state: "running" });
    await s.updateTicket(t.id, { state: "pr_open" });
    await app.fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: HOTFIX,
          ts: "701.000",
          thread_ts: "700.000",
          user: MEMBER,
          text: "still off",
        }),
      ),
    );
    await settle();
    expect(dispatched).toEqual([]);
    expect(
      calls.some((c) =>
        JSON.stringify(c.args.blocks ?? "").includes("Run the follow-up with my Claude plan"),
      ),
    ).toBe(true);
    await click(LEAD, "followup_subscription", `${t.id}|701.000`);
    expect(dispatched).toEqual([]);
    await click(OWNER, "followup_subscription", `${t.id}|701.000`);
    expect(dispatched).toEqual([
      {
        type: "followup",
        payload: { ticket_id: t.id, ts: "701.000", target: T, auth: "subscription" },
      },
    ]);
    expect(await (await claim("r9", "followup")).json()).toEqual({ owner: OWNER });
  });

  it("asks for the plan follow-up once a reply that came in during the run can start", async () => {
    const { s, t, app, deps, calls, dispatched, settle } = await setup("queued", "subscription");
    await s.updateTicket(t.id, { state: "running" });
    await app.fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: HOTFIX,
          ts: "701.000",
          thread_ts: "700.000",
          user: MEMBER,
          text: "still off",
        }),
      ),
    );
    await settle();
    const asks = () =>
      calls.filter((c) => JSON.stringify(c.args.blocks ?? "").includes("followup_subscription"));
    expect(asks()).toEqual([]);
    await app.fetch(
      api(`/tickets/${t.id}`, { method: "PATCH", body: JSON.stringify({ state: "pr_open" }) }),
    );
    await settle();
    // The cron looks at waiting follow-ups every 5 minutes, and mustn't ask again.
    await tick(deps);
    expect(asks()).toHaveLength(1);
    expect(JSON.stringify(asks()[0]?.args.blocks)).toContain(`"${t.id}|701.000"`);
    expect(dispatched.filter((x) => x.type === "followup")).toEqual([]);
  });

  it("redoes a conflicting PR on a connected lead's press, once the watcher saw the conflict", async () => {
    const { s, t, click, claim, replies, dispatched } = await setup("queued", "subscription");
    await s.updateTicket(t.id, { state: "running" });
    await s.updateTicket(t.id, { state: "pr_open" });
    await click(OWNER, "redo_subscription");
    expect(replies.at(-1)).toBe("This PR has no conflict to redo.");
    await s.setSetting(`conflict:${t.id}`, JSON.stringify({ head: "a".repeat(40) }));
    await click(LEAD, "redo_subscription");
    expect(dispatched).toEqual([]);
    await click(OWNER, "redo_subscription");
    expect(dispatched).toEqual([
      { type: "redo", payload: { ticket_id: t.id, target: T, auth: "subscription" } },
    ]);
    expect(await (await claim("r10", "redo")).json()).toEqual({ owner: OWNER });
  });

  it("waits with the plan button when the API path can't run", async () => {
    const { s, t, deps, calls, dispatched } = await setup("queued");
    deps.secrets.anthropic = "";
    await drainQueue(deps, target);
    expect(dispatched).toEqual([]);
    expect((await s.getTicket(t.id))?.state).toBe("routed");
    const waiting = calls.find((c) =>
      JSON.stringify(c.args.blocks ?? "").includes("Fix with my Claude plan"),
    );
    // Only they can press it, so the owners get pinged and can mute the channel.
    expect(waiting?.args.text).toMatch(
      new RegExp(`^<@${OWNER}> <@${OWNER2}>, this waits for your Claude plan\\. `),
    );
  });

  it("treats a private target as having no key: the queue sends it to the plan button", async () => {
    const { s, t, deps, calls, dispatched } = await setup("queued", "api", "platform");
    expect(deps.secrets.anthropic).not.toBe("");
    await drainQueue(deps, privateTarget);
    expect(dispatched).toEqual([]);
    expect((await s.getTicket(t.id))?.state).toBe("routed");
    const waiting = calls.find((c) =>
      JSON.stringify(c.args.blocks ?? "").includes("Fix with my Claude plan"),
    );
    expect(waiting?.args.text).toContain("Fixes only run on a lead's Claude plan right now");
  });

  it("leaves Retry off a stopped private ticket even with a key", async () => {
    const { t, app, deps, calls, settle } = await setup("running", "api", "platform");
    expect(deps.secrets.anthropic).not.toBe("");
    const body = JSON.stringify({ state: "failed", error: "the agent stopped" });
    await app.fetch(api(`/tickets/${t.id}`, { method: "PATCH", body }));
    await settle();
    const stopped = calls.find((c) => String(c.args.text).includes("This one stopped"));
    const blocks = JSON.stringify(stopped?.args.blocks);
    expect(blocks).toContain("fix_subscription");
    expect(blocks).not.toContain('"retry"');
    expect(blocks).not.toContain("fix_anyway");
  });

  it("tells the jobs whether the plan buttons are on, who has them, and whether the Worker holds a key", async () => {
    const { app, deps } = await setup();
    expect(await (await app.fetch(api("/plans"))).json()).toEqual({
      on: true,
      api: true,
      owners: [OWNER, OWNER2],
    });
    deps.planOwners = [];
    expect(await (await app.fetch(api("/plans"))).json()).toEqual({
      on: false,
      api: true,
      owners: [],
    });
    deps.secrets.anthropic = "";
    expect(await (await app.fetch(api("/plans"))).json()).toEqual({
      on: false,
      api: false,
      owners: [],
    });
  });

  it("leaves Retry off a stopped note without a key, and keeps the plan button", async () => {
    const { t, app, deps, calls, settle } = await setup("running");
    deps.secrets.anthropic = "";
    const body = JSON.stringify({ state: "failed", error: "the agent stopped" });
    await app.fetch(api(`/tickets/${t.id}`, { method: "PATCH", body }));
    await settle();
    const stopped = calls.find((c) => String(c.args.text).includes("This one stopped"));
    const blocks = JSON.stringify(stopped?.args.blocks);
    expect(blocks).toContain("fix_subscription");
    expect(blocks).not.toContain('"retry"');
  });

  it("sends Fix it anyway on an older post back to the plan button without a key, saying so once", async () => {
    const { s, t, click, deps, calls, dispatched } = await setup("routed");
    deps.secrets.anthropic = "";
    await click(LEAD, "fix_anyway");
    expect(dispatched).toEqual([]);
    expect((await s.getTicket(t.id))?.state).toBe("routed");
    const notes = calls.filter((c) => c.method === "chat.postMessage");
    expect(notes.map((c) => c.args.text)).toEqual([
      `<@${OWNER}> <@${OWNER2}>, this waits for your Claude plan. Fixes only run on a lead's Claude plan right now, so this waits for Fix with my Claude plan.`,
    ]);
    expect(JSON.stringify(notes[0]?.args.blocks)).toContain("fix_subscription");
  });
});

describe("connecting a Claude plan", () => {
  const SECRET = `claude-plan-${LEAD}/CLAUDE_CODE_OAUTH_TOKEN`;

  function setup() {
    const s = store();
    const made = makeDeps(s);
    const replies: string[] = [];
    made.deps.fetcher = async (_u, init) => {
      replies.push(JSON.parse(String(init?.body)).text);
      return new Response("ok");
    };
    const app = createApp(made.deps);
    const cmd = async (text: string, user = LEAD) =>
      (await (
        await app.fetch(
          await slackRequest(
            "/slack/commands",
            new URLSearchParams({ text, user_id: user, channel_id: OUTSIDE }).toString(),
          ),
        )
      ).json()) as { text: string; blocks?: unknown[] };
    const press = async (user: string, action_id: string, value: string) => {
      await app.fetch(
        await slackRequest(
          "/slack/interactions",
          interaction({
            type: "block_actions",
            user: { id: user },
            channel: { id: OUTSIDE },
            message: { ts: "1" },
            response_url: "https://hooks.slack.test/r",
            actions: [{ action_id, value }],
          }),
        ),
      );
      await made.settle();
    };
    return { s, cmd, press, replies, ...made };
  }

  it("gives a lead the commands to connect their plan, with the environment step only when it's needed", async () => {
    const { cmd, github } = setup();
    const body = await cmd("connect");
    const blocks = JSON.stringify(body.blocks);
    expect(body.text + blocks).toContain("claude setup-token");
    expect(blocks).toContain(`gh api -X PUT repos/${OIDC.repo}/environments/claude-plan-${LEAD}`);
    expect(blocks).toContain(
      `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-${LEAD} --repo ${OIDC.repo}`,
    );
    expect(blocks).toContain('"action_id":"plan_check"');
    github.envs[`claude-plan-${LEAD}`] = "main-only";
    const done = JSON.stringify((await cmd("connect")).blocks);
    expect(done).not.toContain("gh api");
    expect(done).toContain("gh secret set");
  });

  it("only lets leads connect a plan", async () => {
    const { cmd } = setup();
    expect((await cmd("connect", MEMBER)).text).toContain("Only leads");
  });

  it("records a plan on Check once the environment and the token are there, and says so once in the hotfix channel", async () => {
    const { s, press, github, calls } = setup();
    github.envs[`claude-plan-${LEAD}`] = "main-only";
    github.secrets[SECRET] = "2026-12-11T00:00:00Z";
    await press(LEAD, "plan_check", LEAD);
    await press(LEAD, "plan_check", LEAD);
    expect(await s.planOwnerRows()).toEqual([{ user: LEAD, connected_at: "2026-12-11T00:00:00Z" }]);
    const posts = calls.filter(
      (c) =>
        c.method === "chat.postMessage" &&
        String(c.args.text).includes(`<@${LEAD}> connected their Claude plan`),
    );
    expect(posts.map((c) => c.args.channel)).toEqual([HOTFIX]);
  });

  it("says which step is missing on Check, and records nothing", async () => {
    const { s, press, github, replies } = setup();
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Step 2");
    expect(replies.at(-1)).toContain("may not be able to see it");
    github.envs[`claude-plan-${LEAD}`] = "open";
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Step 2");
    github.envs[`claude-plan-${LEAD}`] = "main-only";
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Step 3");
    expect(replies.at(-1)).toContain("may not be able to see it");
    expect(await s.planOwnerRows()).toEqual([]);
  });

  it("says to try again when GitHub doesn't answer, and records nothing", async () => {
    const { s, cmd, press, github, replies } = setup();
    github.fail = true;
    expect((await cmd("connect")).text).toContain("Try again");
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Try again");
    expect(await s.planOwnerRows()).toEqual([]);
  });

  it("says the bot's GitHub token can't read it on a 401 or 403, names the permission, and records nothing", async () => {
    const { s, cmd, press, github, replies } = setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    github.status = 403;
    expect((await cmd("connect")).text).toContain("Actions read");
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Actions read");
    expect(replies.at(-1)).not.toContain("Try again");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("github"), expect.anything());
    github.status = 0;
    github.envs[`claude-plan-${LEAD}`] = "main-only";
    github.secretStatus = 401;
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Environments read");
    github.status = 500;
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Try again");
    expect(await s.planOwnerRows()).toEqual([]);
    err.mockRestore();
  });

  it("tells them how to store the token without admin, and where to see a missing step", async () => {
    const { cmd, press, replies } = setup();
    expect(JSON.stringify((await cmd("connect")).blocks)).toContain("--no-store");
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("repo admin");
    expect(replies.at(-1)).not.toContain("Mackenzie");
  });

  it("posts nothing for a TBD hotfix channel, still replies, and replies even if the post fails", async () => {
    const { s, press, github, calls, deps, replies } = setup();
    github.envs[`claude-plan-${LEAD}`] = "main-only";
    github.secrets[SECRET] = "2026-12-11T00:00:00Z";
    deps.targets = [{ ...target, slack: { channels: ["CHANNEL_ID_TBD"], leads: [LEAD] } }];
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Connected.");
    expect(calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
    await s.removePlanOwner(LEAD);
    deps.targets = [target];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = deps.slack.call;
    deps.slack = {
      call: async (method, args) => {
        if (method === "chat.postMessage") throw new Error("slack down");
        return call(method, args);
      },
    };
    await press(LEAD, "plan_check", LEAD);
    expect(replies.at(-1)).toContain("Connected.");
    err.mockRestore();
  });

  it("says a plan wasn't connected on a second Disconnect press, and to revoke it in Claude settings", async () => {
    const { s, press, replies } = setup();
    await s.addPlanOwner(MEMBER, "2026-12-11T00:00:00Z");
    await press(MEMBER, "plan_disconnect", MEMBER);
    expect(replies.at(-1)).toContain("Claude settings");
    await press(MEMBER, "plan_disconnect", MEMBER);
    expect(replies.at(-1)).toContain("wasn't connected");
    expect(replies.at(-1)).not.toContain("gh secret delete");
  });

  it("lets a lead disconnect any plan and anyone else only their own, with the gh line to delete the token", async () => {
    const { s, cmd, press, replies } = setup();
    await s.addPlanOwner(LEAD, "2026-12-11T00:00:00Z");
    await s.addPlanOwner(MEMBER, "2026-12-11T00:00:00Z");
    const buttons = (b: { blocks?: unknown[] }) =>
      JSON.stringify(b.blocks).match(/"action_id":"plan_disconnect"/g)?.length;
    const lead = await cmd("disconnect");
    expect(buttons(lead)).toBe(2);
    expect(JSON.stringify(lead.blocks)).toContain(`<@${LEAD}>`);
    expect(JSON.stringify(lead.blocks)).toContain(`<@${MEMBER}>`);
    const own = await cmd("disconnect", MEMBER);
    expect(buttons(own)).toBe(1);
    expect(JSON.stringify(own.blocks)).toContain(`<@${MEMBER}>`);
    expect(JSON.stringify(own.blocks)).not.toContain(`<@${LEAD}>`);
    await press(MEMBER, "plan_disconnect", LEAD);
    expect(replies.at(-1)).toContain("Only leads");
    expect((await s.planOwnerRows()).length).toBe(2);
    await press(MEMBER, "plan_disconnect", MEMBER);
    expect(replies.at(-1)).toContain(
      `gh secret delete CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-${MEMBER} --repo ${OIDC.repo}`,
    );
    expect((await s.planOwnerRows()).map((r) => r.user)).toEqual([LEAD]);
  });
});

describe("Figma settings from Slack", () => {
  const LINK = "https://www.figma.com/design/AbC123/Site?node-id=12-34";
  const site = target.areas[0] as (typeof target.areas)[number];
  const withThread = (slack_thread: string) => ({
    ...target,
    areas: [
      {
        ...site,
        ...(site.design && {
          design: { ...site.design, frame_pack: { ...site.design.frame_pack, slack_thread } },
        }),
      },
    ],
  });
  const key = `design:${T}:site`;

  function setup(t = withThread("TBD"), channel = HOTFIX) {
    const s = store();
    const made = makeDeps(s);
    made.deps.targets = [t];
    const app = createApp(made.deps);
    const cmd = async (text: string, user = LEAD, ch = channel) => {
      const res = await app.fetch(
        await slackRequest(
          "/slack/commands",
          new URLSearchParams({ text, user_id: user, channel_id: ch }).toString(),
        ),
      );
      await made.settle();
      return ((await res.json()) as { text: string }).text;
    };
    const saved = async (k = key) => JSON.parse((await s.getSetting(k)) ?? "{}");
    return { s, app, cmd, saved, ...made };
  }

  it("counts the shipped target file's TBD file and page as unset, and keeps its thread", async () => {
    const { deps } = setup(withThread("1796176525.099519"));
    expect(await designOf(deps, target, site)).toEqual({
      file: null,
      page: null,
      thread: "1796176525.099519",
    });
  });

  it("doesn't throw on a stored null", async () => {
    const t = withThread("TBD");
    const { s, deps } = setup(t);
    await s.setSetting(key, "null");
    expect(await designOf(deps, t, t.areas[0] as typeof site)).toEqual({
      file: null,
      page: null,
      thread: null,
    });
  });

  it("saves the Figma file and page from a link, keeping the key's case", async () => {
    const { s, cmd } = setup();
    await cmd(`figma ${LINK}`);
    expect(JSON.parse((await s.getSetting(key)) ?? "{}")).toMatchObject({
      file: "AbC123",
      page: "12:34",
    });
  });

  it("refuses a link that isn't to a Figma page, and saves nothing", async () => {
    const { s, cmd } = setup();
    for (const bad of ["https://www.figma.com/design/AbC123/Site", "https://example.com/x"]) {
      expect(await cmd(`figma ${bad}`)).toContain("isn't a link to a Figma page");
    }
    expect(await s.getSetting(key)).toBeNull();
  });

  it("makes the frames thread once, and not at all when the target file has one", async () => {
    const { cmd, saved, calls } = setup();
    const posts = () => calls.filter((c) => c.method === "chat.postMessage");
    await cmd(`figma ${LINK}`);
    await cmd(`figma ${LINK}`);
    expect(posts().length).toBe(1);
    expect(posts()[0]?.args.channel).toBe(HOTFIX);
    expect(String(posts()[0]?.args.text)).toContain("Frame pack");
    expect((await saved()).thread).toBe("1790000000.000100");

    const shipped = setup(withThread("1796176525.099519"));
    await shipped.cmd(`figma ${LINK}`);
    expect(shipped.calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
  });

  it("asks for FIGMA_TOKEN when it isn't set, and starts one refresh when it is", async () => {
    const { cmd, github, dispatched } = setup();
    const text = await cmd(`figma ${LINK}`);
    expect(text).toContain(`gh secret set FIGMA_TOKEN --repo ${OIDC.repo}`);
    expect(dispatched.filter((x) => x.type === "frames")).toEqual([]);
    github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z";
    await cmd(`figma ${LINK}`);
    await cmd(`figma ${LINK}`);
    expect(dispatched.filter((x) => x.type === "frames")).toEqual([
      { type: "frames", payload: { target: T, force: false } },
    ]);
  });

  it("tells them how to make a Figma token when FIGMA_TOKEN isn't set", async () => {
    const { cmd } = setup();
    const text = await cmd(`figma ${LINK}`);
    for (const part of ["Personal access tokens", "file_content:read", "file_metadata:read"])
      expect(text).toContain(part);
  });

  it("names the Secrets read permission when GitHub refuses the FIGMA_TOKEN check", async () => {
    const { cmd, github, saved } = setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    github.status = 403;
    const text = await cmd(`figma ${LINK}`);
    expect(text).toContain("Secrets read");
    expect(await saved()).toMatchObject({ file: "AbC123" });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("refuses a node-id the target file wouldn't accept, and saves nothing", async () => {
    const { s, cmd } = setup();
    expect(await cmd("figma https://www.figma.com/design/AbC123/Site?node-id=12-34!")).toContain(
      "isn't a link to a Figma page",
    );
    expect(await s.getSetting(key)).toBeNull();
  });

  it("reads nothing from GitHub for a bad link", async () => {
    const { cmd, deps } = setup();
    let reads = 0;
    deps.github.secretUpdatedAt = async () => {
      reads++;
      return null;
    };
    await cmd("figma https://example.com/x");
    expect(reads).toBe(0);
  });

  it("answers before the dispatch finishes, and still dispatches", async () => {
    const { app, deps, github, dispatched, settle } = setup();
    github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z";
    let release = () => {};
    deps.dispatch = async (type, payload) => {
      await new Promise<void>((r) => {
        release = r;
      });
      dispatched.push({ type, payload });
    };
    const res = await app.fetch(
      await slackRequest(
        "/slack/commands",
        new URLSearchParams({
          text: `figma ${LINK}`,
          user_id: LEAD,
          channel_id: HOTFIX,
        }).toString(),
      ),
    );
    expect(((await res.json()) as { text: string }).text).toContain("Refreshing");
    expect(dispatched).toEqual([]);
    release();
    await settle();
    expect(dispatched.filter((x) => x.type === "frames")).toHaveLength(1);
  });

  it("frees the hourly lease when the dispatch fails, so the next save dispatches", async () => {
    const { cmd, deps, github, dispatched } = setup();
    github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = deps.dispatch;
    deps.dispatch = async () => {
      throw new Error("dispatch frames: 500");
    };
    await cmd(`figma ${LINK}`);
    deps.dispatch = ok;
    expect(await cmd(`figma ${LINK}`)).toContain("Refreshing");
    expect(dispatched.filter((x) => x.type === "frames")).toHaveLength(1);
    err.mockRestore();
  });

  it("forces a render when the saved page changes, even inside the hour", async () => {
    const { cmd, github, dispatched } = setup();
    github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z";
    const frames = () => dispatched.filter((x) => x.type === "frames").map((x) => x.payload.force);
    await cmd(`figma ${LINK}`);
    await cmd("figma https://www.figma.com/design/AbC123/Site?node-id=56-78");
    expect(frames()).toHaveLength(2);
    expect(frames()[1]).toBe(true);
  });

  it("still saves the link when GitHub can't be read, and says the token check failed", async () => {
    const { cmd, github, saved, dispatched } = setup();
    github.fail = true;
    expect(await cmd(`figma ${LINK}`)).toContain("Couldn't check FIGMA_TOKEN");
    expect(await saved()).toMatchObject({ file: "AbC123", page: "12:34" });
    expect(dispatched.filter((x) => x.type === "frames")).toEqual([]);
  });

  it("shows what's saved, and when FIGMA_TOKEN last changed, for /hotfix figma with no link", async () => {
    const { s, cmd, github } = setup();
    await s.setSetting(key, JSON.stringify({ file: "AbC123", page: "12:34", thread: "111.222" }));
    github.secrets.FIGMA_TOKEN = "2026-11-01T00:00:00Z";
    const text = await cmd("figma");
    for (const part of ["AbC123", "12:34", "2026-11-01"]) expect(text).toContain(part);
  });

  it("needs the area when a target has more than one design area", async () => {
    const two = { ...withThread("1.1"), areas: [site, { ...site, id: "app" }] };
    const { cmd, saved } = setup(two);
    const text = await cmd(`figma ${LINK}`);
    expect(text).toContain("site");
    expect(text).toContain("app");
    expect(await saved()).toEqual({});
    await cmd(`figma app ${LINK}`);
    expect(await saved(`design:${T}:app`)).toMatchObject({ file: "AbC123" });
    expect(await saved()).toEqual({});
  });

  it("only lets leads set up Figma, in a target's channel", async () => {
    const { s, cmd } = setup();
    expect(await cmd(`figma ${LINK}`, MEMBER)).toContain("Only leads");
    expect(await cmd(`figma ${LINK}`, LEAD, OUTSIDE)).toContain(
      "Run this in a target's hotfix channel.",
    );
    expect(await s.getSetting(key)).toBeNull();
  });

  it("doesn't take a reply in the saved frames thread in as a report", async () => {
    const { s, app, settle } = setup(withThread("TBD"));
    await s.setSetting(key, JSON.stringify({ thread: "111.222" }));
    await s.insertMessage({
      id: `${HOTFIX}-111.222`,
      channel: HOTFIX,
      ts: "111.222",
      thread_ts: null,
      user: LEAD,
      text: "t",
      files: "[]",
      target: T,
      source: "channel",
      ticket: null,
    });
    const e = {
      type: "message",
      channel: HOTFIX,
      ts: "111.333",
      thread_ts: "111.222",
      user: MEMBER,
      text: "x",
    };
    await app.fetch(await slackRequest("/slack/events", event(e)));
    await settle();
    expect(await s.getMessage(`${HOTFIX}-111.333`)).toBeNull();
  });
});

describe("the read token and baselines", () => {
  const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const TOKEN = `ghs_${"a".repeat(36)}`;
  const PATH = "e2e/baselines/a/b.png";

  async function setup(running = true, on = "platform") {
    const s = store();
    const t = await newTicket(s, {
      ...base,
      target: on,
      message_id: "p",
      state: "queued",
      channel: HOTFIX,
      thread_ts: "700.000",
    });
    if (running) await s.updateTicket(t.id, { state: "running" });
    await s.setInputs(t.id, JSON.stringify({ mode: "fix" }));
    const kit = await oidcKit();
    const made = makeDeps(s);
    made.deps.targets = [target, privateTarget];
    made.deps.fetcher = async () => Response.json(kit.jwks);
    const app = createApp(made.deps);
    const token = running
      ? (
          (await (
            await app.fetch(
              new Request("https://bot.test/oidc/exchange", {
                method: "POST",
                headers: { authorization: `Bearer ${await kit.sign()}` },
                body: JSON.stringify({ ticket_id: t.id }),
              }),
            )
          ).json()) as { token: string }
        ).token
      : "";
    const send = (path: string, init: RequestInit = {}, auth = token) =>
      app.fetch(
        new Request(`https://bot.test${path}`, {
          ...init,
          headers: { ...(auth && { authorization: `Bearer ${auth}` }), ...init.headers },
        }),
      );
    const putBaseline = (path: string, body: BodyInit = PNG, headers: HeadersInit = {}) =>
      send(`/grant/baselines/${path}`, { method: "PUT", body, headers });
    const putToken = (token: string, id = t.id) =>
      app.fetch(
        api(`/tickets/${id}/read-token`, { method: "PUT", body: JSON.stringify({ token }) }),
      );
    return { s, t, app, made, send, putBaseline, putToken, token };
  }

  it("hands the read token over once, only for a running private ticket", async () => {
    const { t, send, putToken, app } = await setup();
    expect((await putToken("ghs_short")).status).toBe(400);
    expect((await putToken("nope")).status).toBe(400);
    expect((await send("/grant/read-token")).status).toBe(404);
    expect((await putToken(TOKEN)).status).toBe(204);
    const got = await send("/grant/read-token");
    expect(await got.json()).toEqual({ token: TOKEN });
    expect((await send("/grant/read-token")).status).toBe(404);
    expect((await send("/grant/read-token", {}, "f".repeat(48))).status).toBe(401);
    expect((await send("/grant/read-token", {}, "")).status).toBe(401);
    expect(await store().getSetting(`read_token:${t.id}`)).toBeNull();
    expect(
      (await app.fetch(api("/tickets/nope/read-token", { method: "PUT", body: "{}" }))).status,
    ).toBe(404);
  });

  it("refuses a read token for a public target or a ticket that isn't running", async () => {
    expect((await (await setup(true, T)).putToken(TOKEN)).status).toBe(409);
    expect((await (await setup(false)).putToken(TOKEN)).status).toBe(409);
  });

  it("protects the new api routes with the api secret", async () => {
    const { t, app } = await setup();
    const routes = [
      ["PUT", `/api/tickets/${t.id}/read-token`],
      ["GET", `/api/tickets/${t.id}/baselines/${PATH}?run=1`],
      ["DELETE", `/api/tickets/${t.id}/baselines?run=1`],
    ];
    for (const [method, path] of routes) {
      const bare = await app.fetch(new Request(`https://bot.test${path}`, { method }));
      expect(bare.status, `${method} ${path}`).toBe(401);
      const wrong = await app.fetch(
        new Request(`https://bot.test${path}`, {
          method,
          headers: { authorization: "Bearer nope" },
        }),
      );
      expect(wrong.status, `${method} ${path}`).toBe(401);
    }
  });

  it("stores a baseline under ticket/run/path and serves it back to the api", async () => {
    const { t, made, putBaseline, app } = await setup();
    const run = (await made.deps.store.getTicket(t.id))?.run_id as string;
    expect((await putBaseline(PATH)).status).toBe(204);
    expect(await made.deps.blobs.get(baselineKey(t.id, run, PATH))).toEqual(PNG);
    const got = await app.fetch(api(`/tickets/${t.id}/baselines/${PATH}?run=${run}`));
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);
    expect((await app.fetch(api(`/tickets/${t.id}/baselines/${PATH}?run=${run}x`))).status).toBe(
      400,
    );
    expect((await app.fetch(api(`/tickets/${t.id}/baselines/${PATH}`))).status).toBe(400);
    expect(
      (await app.fetch(api(`/tickets/${t.id}/baselines/e2e/baselines/zz.png?run=${run}`))).status,
    ).toBe(404);
    const gone = await app.fetch(
      api(`/tickets/${t.id}/baselines?run=${run}`, { method: "DELETE" }),
    );
    expect(gone.status).toBe(204);
    expect(await made.deps.blobs.list(`${t.id}/${run}/`)).toEqual([]);
    expect((await app.fetch(api(`/tickets/${t.id}/baselines/${PATH}?run=${run}`))).status).toBe(
      404,
    );
  });

  it("refuses bad baseline paths, non-PNG bodies and big files", async () => {
    const { s, t, putBaseline, send, made, token } = await setup();
    for (const p of [
      "e2e/baselines/../x.png",
      "/etc/x.png",
      "docs/x.png",
      "e2e/baselines/a.txt",
      "e2e/baselines//a.png",
      "e2e/baselines/%2e%2e/x.png",
      "e2e/baselines/a%2F..%2Fb.png",
    ]) {
      expect((await putBaseline(p)).status, p).toBe(400);
    }
    expect(
      (await send("/grant/baselines/e2e/baselines/%E0%A4%A.png", { method: "PUT", body: PNG }))
        .status,
    ).toBe(400);
    expect((await putBaseline(PATH, new Uint8Array([1, 2, 3, 4]))).status).toBe(400);
    const big = await putBaseline(PATH, PNG, { "content-length": String(10 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
    const over = new Uint8Array(10 * 1024 * 1024 + 1);
    over.set(PNG);
    expect((await putBaseline(PATH, over)).status).toBe(413);
    // Nothing stored, and none of them used up any of the grant's 120.
    expect(await made.deps.blobs.list(`${t.id}/`)).toEqual([]);
    const count = `baselines:${await sha256(token)}`;
    expect(await s.getSetting(count)).toBeNull();
    // The counter really is that key: the first good one counts there.
    expect((await putBaseline(PATH)).status).toBe(204);
    expect(await s.getSetting(count)).toBe("1");
  });

  it("needs a grant for a baseline", async () => {
    const { send } = await setup();
    expect((await send(`/grant/baselines/${PATH}`, { method: "PUT", body: PNG }, "")).status).toBe(
      401,
    );
  });

  it("needs a target with a stack for a baseline", async () => {
    expect((await (await setup(true, T)).putBaseline(PATH)).status).toBe(404);
  });

  it("caps a grant at 120 baselines", async () => {
    const { putBaseline } = await setup();
    for (let i = 0; i < 120; i++)
      expect((await putBaseline(`e2e/baselines/${i}.png`)).status).toBe(204);
    expect((await putBaseline("e2e/baselines/over.png")).status).toBe(429);
  });

  it("gives grants 95 minutes and the cron 130 before it fails a job", () => {
    expect(GRANT_MS).toBe(95 * 60_000);
    expect(BASELINE_TTL_S).toBe(7 * 86_400);
  });
});
