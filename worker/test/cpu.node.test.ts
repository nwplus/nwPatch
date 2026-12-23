import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApp, tick } from "../src/app.ts";
import { D1Store } from "../src/store.ts";
import {
  api,
  event,
  HOTFIX,
  interaction,
  LEAD,
  MEMBER,
  makeDeps,
  newTicket,
  oidcKit,
  QA,
  slackRequest,
  target,
} from "./helpers.ts";

// Just enough of D1 on node:sqlite to run D1Store; sqlite here is in-process, so this
// overcounts the CPU the real Worker spends (D1 runs elsewhere).
function d1(db = new DatabaseSync(":memory:")): D1Database {
  const dir = join(import.meta.dirname, "../migrations");
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => statement(sql, a),
    first: async () => (db.prepare(sql).get(...(args as never[])) as unknown) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    run: async () => ({
      meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) },
    }),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: { run(): Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
}

const RUNS = 10;
const BATCHES = 5;

// The quickest of a few batches: a busy CI runner only ever adds time, never takes any off.
async function cpuMs(fn: (i: number) => Promise<unknown>) {
  let i = 0;
  await fn(i++); // warm up the JIT once, like a warm isolate
  const batches: number[] = [];
  for (let b = 0; b < BATCHES; b++) {
    const start = process.cpuUsage();
    for (let r = 0; r < RUNS; r++) await fn(i++);
    const used = process.cpuUsage(start);
    batches.push((used.user + used.system) / 1000 / RUNS);
  }
  return Math.min(...batches);
}

// A model response cut into 10,000 small chunks, usage at both ends.
function chunkedStream() {
  const parts = [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":1}}}\n\n',
    ...Array.from(
      { length: 9998 },
      () => 'data: {"type":"content_block_delta","delta":{"text":"ab"}}\n\n',
    ),
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2000}}\n\n',
  ];
  const enc = new TextEncoder();
  let n = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      const p = parts[n++];
      if (p === undefined) ctl.close();
      else ctl.enqueue(enc.encode(p));
    },
  });
}

describe("CPU per request", () => {
  it("stays well under the 10 ms Workers Free limit for every handler", async () => {
    const store = new D1Store(d1());
    await store.addQaThread({
      channel: QA,
      ts: "100.000",
      target: target.id,
      registered_by: LEAD,
    });
    // Rows as triage and prepare leave them: an item with its screenshots, and a follow-up's inputs.
    const item = JSON.stringify({
      kind: "site-bug",
      area: "site",
      section: "faq",
      device: "phone",
      browser: "Safari",
      viewport_words: "on my phone",
      state: null,
      summary: "FAQ answer text overflows its card at 393 px and the last line is cut off",
      images: [0, 1],
      duplicate_of: null,
      question: null,
      same_cause: null,
      viewport: "393x852",
      sections: ["faq"],
      image_files: [0, 1].map((n) => ({
        name: `IMG_10${n}.png`,
        url: `https://files.slack.com/files-pri/T0NWPLUS-F0${n}ABCDEFGH/download/img_10${n}.png`,
      })),
    });
    for (let i = 0; i < 40; i++) {
      const t = await newTicket(store, {
        message_id: `m${i}`,
        target: target.id,
        kind: "site-bug",
        state: "pr_open",
        summary: `FAQ answer text overflows its card at 393 px, ticket ${i}`,
        section: "faq",
        item,
      });
      await store.setInputs(
        t.id,
        JSON.stringify({
          mode: "followup",
          ticket: { ...t, inputs: null },
          base: "nwhacks2027_dev",
          branch: `hotfix/faq-faq-answer-overflows-${t.id}`,
          repo: "nwplus/external-templates",
          text: "the faq answer is cut off on my phone, screenshot attached ".repeat(4),
          thread: Array.from({ length: 12 }, (_, n) => ({
            author: n % 3 ? "member" : "lead",
            text: "still cut off at the bottom on an iphone 15, can you check the padding ".repeat(
              2,
            ),
          })),
          files: JSON.parse(item).image_files.map((f: object) => ({ ...f, source: "slack" })),
          images: [0, 1],
          hashes: ["a", "b"].map((c) => c.repeat(64)),
        }),
      );
    }
    const { deps, settle } = makeDeps(store);
    const kit = await oidcKit();
    // Each exchange needs its own running ticket and run, so they're made (and signed) up front.
    const total = 1 + BATCHES * RUNS + 1;
    const jobs: { id: string; jwt: string }[] = [];
    for (let i = 0; i < total; i++) {
      const t = await newTicket(store, {
        message_id: `j${i}`,
        target: target.id,
        kind: "site-bug",
        state: "queued",
        summary: "job",
      });
      await store.updateTicket(t.id, { state: "running" });
      await store.setInputs(t.id, JSON.stringify({ mode: "fix", files: [] }));
      jobs.push({ id: t.id, jwt: await kit.sign({ run_id: String(5000 + i) }) });
    }
    deps.fetcher = async (input) => {
      if (String(input) === "https://jwks.test/keys") return Response.json(kit.jwks);
      return new Response(chunkedStream(), { headers: { "content-type": "text/event-stream" } });
    };
    const app = createApp(deps);
    const exchange = (i: number) =>
      app.fetch(
        new Request("https://bot.test/oidc/exchange", {
          method: "POST",
          headers: { authorization: `Bearer ${jobs[i]?.jwt}` },
          body: JSON.stringify({ ticket_id: jobs[i]?.id }),
        }),
      );
    const last = jobs.length - 1;
    const { token } = (await (await exchange(last)).json()) as { token: string };
    // 50 measured calls would pass the real $3 cap; the cap isn't what's measured here.
    await (store as unknown as { db: D1Database }).db.prepare("update grants set cap = 1000").run();
    // A late agent turn: about 600 KB of conversation in the request.
    const body = JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 32000,
      stream: true,
      messages: [{ role: "user", content: "x".repeat(600_000) }],
    });
    let n = 0;

    const handlers: Record<string, (i: number) => Promise<unknown>> = {
      event: async () => {
        n++;
        await app.fetch(
          await slackRequest(
            "/slack/events",
            event({
              type: "message",
              channel: QA,
              ts: `${200 + n}.000`,
              thread_ts: "100.000",
              user: MEMBER,
              text: "the faq tanks overlap at 393 wide ".repeat(20),
            }),
          ),
        );
        await settle();
      },
      reaction: async () => {
        await app.fetch(
          await slackRequest(
            "/slack/events",
            event({
              type: "reaction_added",
              user: LEAD,
              reaction: "eyes",
              item: { type: "message", channel: QA, ts: "201.000" },
            }),
          ),
        );
        await settle();
      },
      shortcut: async () => {
        await app.fetch(
          await slackRequest(
            "/slack/interactions",
            interaction({
              type: "message_action",
              callback_id: "track_qa_thread",
              user: { id: LEAD },
              channel: { id: QA },
              message: { ts: "100.000" },
            }),
          ),
        );
        await settle();
      },
      command: async () =>
        app.fetch(
          await slackRequest(
            "/slack/commands",
            new URLSearchParams({ text: "status", user_id: LEAD, channel_id: HOTFIX }).toString(),
          ),
        ),
      api: async () => app.fetch(api(`/tickets?target=${target.id}&open=1`)),
      "oidc exchange": async (i) => {
        const res = await exchange(i);
        if (res.status !== 200) throw new Error(`exchange ${res.status}`);
      },
      "anthropic proxy (600 KB in, 10k chunks out)": async () => {
        const res = await app.fetch(
          new Request("https://bot.test/anthropic/v1/messages", {
            method: "POST",
            headers: { "x-api-key": token, "content-type": "application/json" },
            body,
          }),
        );
        if (res.status !== 200) throw new Error(`proxy ${res.status}`);
        await res.text();
        await settle();
      },
    };

    // Node's web streams are JavaScript, so pumping 10k chunks costs CPU here that workerd's
    // native streams don't. Measure that pump alone and count only what the proxy adds on top.
    const pump = await cpuMs(() => new Response(chunkedStream()).text());
    for (const [name, fn] of Object.entries(handlers)) {
      const total = await cpuMs(fn);
      const ms = name.startsWith("anthropic") ? total - pump : total;
      console.log(
        `${name}: ${ms.toFixed(2)} ms CPU${ms === total ? "" : ` (${total.toFixed(2)} with Node's stream pump)`}`,
      );
      expect(ms, name).toBeLessThan(8);
    }
  }, 60_000);
});

// D1's free plan counts every row a query reads, and the cron runs 288 times a day, so it looks up
// what's waiting and never reads through a table that only grows.
it("never reads through all the messages or tickets from the cron", async () => {
  const db = new DatabaseSync(":memory:");
  const store = new D1Store(d1(db));
  const queries = new Set<string>();
  const raw = (store as unknown as { db: D1Database }).db;
  const prepare = raw.prepare.bind(raw);
  raw.prepare = (sql: string) => {
    queries.add(sql);
    return prepare(sql);
  };
  await tick(makeDeps(store).deps, new Date("2026-12-23T10:00:00Z"));
  expect(queries.size).toBeGreaterThan(5);
  const scans = [...queries].flatMap((sql) =>
    (db.prepare(`explain query plan ${sql}`).all() as { detail: string }[])
      .filter((r) => /^SCAN (?!settings)/.test(r.detail))
      .map((r) => `${r.detail}: ${sql.slice(0, 80)}`),
  );
  expect(scans).toEqual([]);
});
