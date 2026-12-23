import { OPEN_STATES, type State, type Ticket } from "@nwplus/hotfix-targets/shared";

export type { Ticket };

export type Message = {
  id: string;
  channel: string;
  ts: string;
  thread_ts: string | null;
  user: string;
  text: string;
  files: string;
  target: string;
  source: "qa_thread" | "channel" | "shortcut";
  ticket: string | null;
  triaged_at: string | null;
  dispatched_at: string | null;
  resent: number;
  created_at: string;
};

export type Grant = {
  hash: string;
  ticket: string;
  run_id: string;
  run_attempt: string;
  expires: number;
  cap: number;
  spent: number;
  uploads_left: number;
  revoked: number;
  inflight: number;
};

// Which plan button a press was: each one allows exactly one run of that kind.
export type PressKind = "fix" | "followup" | "redo";
export type QaThread = { channel: string; ts: string; target: string; registered_by: string };

export const TICKET_FIELDS = [
  "area",
  "kind",
  "state",
  "section",
  "device",
  "browser",
  "viewport",
  "summary",
  "item",
  "duplicate_of",
  "force",
  "channel",
  "thread_ts",
  "post_ts",
  "claimed_by",
  "branch",
  "pr_number",
  "pr_url",
  "pr_opened_at",
  "error",
  "also",
  "dispatched_at",
] as const satisfies (keyof Ticket)[];

export type TicketPatch = Partial<Pick<Ticket, (typeof TICKET_FIELDS)[number]>>;
export type NewTicket = Pick<Ticket, "message_id" | "target" | "kind" | "state" | "summary"> &
  TicketPatch & { ticket_key?: string | null };

// A ticket with who reported it.
export type ReportedTicket = Ticket & { reporter: string };
// since: open tickets, plus any that changed after it.
export type TicketQuery = { target?: string; open?: boolean; since?: string; message_id?: string };
export type NewMessage = Omit<Message, "triaged_at" | "dispatched_at" | "resent" | "created_at">;

// The one storage seam: D1 now, Postgres later when this moves onto the platform box.
export interface Store {
  insertMessage(m: NewMessage): Promise<boolean>;
  getMessage(id: string): Promise<Message | null>;
  markTriaged(id: string): Promise<void>;
  markDispatched(id: string): Promise<void>;
  undispatched(olderThan: string, newerThan: string, holdSince: string): Promise<Message[]>;
  held(id: string, holdSince: string): Promise<boolean>;
  untriaged(sentBefore: string, newerThan: string): Promise<Message[]>;
  markResent(id: string): Promise<void>;
  failedTriage(sentBefore: string, agedBefore: string, newerThan: string): Promise<Message[]>;
  addQaThread(t: QaThread): Promise<void>;
  getQaThread(channel: string, ts: string): Promise<QaThread | null>;
  createTicket(t: NewTicket): Promise<{ ticket: Ticket; created: boolean }>;
  getTicket(id: string): Promise<Ticket | null>;
  updateTicket(id: string, patch: TicketPatch, from?: State): Promise<Ticket | null>;
  listTickets(q: TicketQuery): Promise<Ticket[]>;
  ticketsInThread(channel: string, threadTs: string): Promise<Ticket[]>;
  ticketsReportedIn(channel: string, threadTs: string): Promise<ReportedTicket[]>;
  ticketsForItem(channel: string, ts: string): Promise<Ticket[]>;
  ticketByPr(target: string, pr: number): Promise<Ticket | null>;
  staleRunning(before: string): Promise<Ticket[]>;
  addCost(id: string, target: string, usd: number): Promise<void>;
  spentToday(target: string): Promise<number>;
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  deleteSetting(key: string): Promise<void>;
  settingKeys(prefix: string): Promise<string[]>;
  lease(key: string, until: number, now: number): Promise<boolean>;
  setInputs(ticket: string, inputs: string): Promise<void>;
  putResult(ticket: string, body: string): Promise<void>;
  getResult(ticket: string): Promise<string | null>;
  bindRun(runId: string, ticket: string): Promise<boolean>;
  liveGrants(ticket: string, now: number): Promise<number>;
  createGrant(g: Grant): Promise<boolean>;
  getGrant(hash: string): Promise<Grant | null>;
  reserve(hash: string, usd: number): Promise<boolean>;
  settle(hash: string, reserved: number, actual: number): Promise<void>;
  useUpload(hash: string): Promise<boolean>;
  setAuth(ticket: string, auth: Ticket["auth"]): Promise<void>;
  addPress(p: { ticket: string; user: string; kind: PressKind }): Promise<void>;
  claimPress(ticket: string, kind: PressKind, runId: string, since: string): Promise<string | null>;
  setPlanOwner(ticket: string, owner: string): Promise<void>;
  pressBy(ticket: string, runId: string): Promise<string | null>;
}

const now = () => new Date().toISOString();
// shortcut: one time zone for every target (nwPlus runs in Vancouver); add one to the target file
// when a site isn't.
const DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Vancouver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
// The budget's day, which ends at midnight in Vancouver like the messages say.
export const today = (at = new Date()) => {
  const p = Object.fromEntries(DAY.formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};

// An earlier message from the same person in the same thread (or the post the thread hangs off)
// that triage hasn't finished. This one waits for it (up to the hold), so its triage sees the
// ticket that one made. The + keeps SQLite off the channel's index: few messages are untriaged, and a
// channel can hold thousands.
const HELD =
  "exists (select 1 from messages e where +e.channel = m.channel and (e.thread_ts is m.thread_ts or e.ts = m.thread_ts) and e.user = m.user and e.ts < m.ts and e.triaged_at is null and e.created_at > ?)";

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");
}

const pickFields = (patch: TicketPatch) =>
  Object.keys(patch).filter((k) => (TICKET_FIELDS as readonly string[]).includes(k));

// Lists leave out inputs, a whole thread per ticket: over many tickets, reading them would use up the
// 10 ms of CPU a request gets.
const LISTED = [
  ...TICKET_FIELDS,
  ...["id", "ticket_key", "message_id", "target", "cost_usd", "run_id", "running_at", "auth"],
  ...["plan_owner", "created_at", "updated_at", "null as inputs"],
].join(", ");
const OPEN = `state in (${OPEN_STATES.map((s) => `'${s}'`).join(", ")})`;

export class D1Store implements Store {
  private db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async insertMessage(m: NewMessage) {
    const r = await this.db
      .prepare(
        "insert or ignore into messages (id, channel, ts, thread_ts, user, text, files, target, source, ticket, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        m.id,
        m.channel,
        m.ts,
        m.thread_ts,
        m.user,
        m.text,
        m.files,
        m.target,
        m.source,
        m.ticket,
        now(),
      )
      .run();
    return r.meta.changes > 0;
  }

  getMessage(id: string) {
    return this.db.prepare("select * from messages where id = ?").bind(id).first<Message>();
  }

  async markTriaged(id: string) {
    await this.db.prepare("update messages set triaged_at = ? where id = ?").bind(now(), id).run();
  }

  async markDispatched(id: string) {
    await this.db
      .prepare("update messages set dispatched_at = ? where id = ?")
      .bind(now(), id)
      .run();
  }

  async undispatched(olderThan: string, newerThan: string, holdSince: string) {
    return (
      await this.db
        .prepare(
          `select * from messages m where dispatched_at is null and created_at < ? and created_at > ? and not ${HELD} limit 50`,
        )
        .bind(olderThan, newerThan, holdSince)
        .all<Message>()
    ).results;
  }

  async held(id: string, holdSince: string) {
    const r = await this.db
      .prepare(`select ${HELD} as held from messages m where m.id = ?`)
      .bind(holdSince, id)
      .first<{ held: number }>();
    return !!r?.held;
  }

  // Sent, but triage never finished (the job failed). The cron sends these again, 3 times at most.
  async untriaged(sentBefore: string, newerThan: string) {
    return (
      await this.db
        .prepare(
          "select * from messages where triaged_at is null and dispatched_at < ? and created_at > ? and resent < 3 limit 50",
        )
        .bind(sentBefore, newerThan)
        .all<Message>()
    ).results;
  }

  async markResent(id: string) {
    await this.db
      .prepare("update messages set dispatched_at = ?, resent = resent + 1 where id = ?")
      .bind(now(), id)
      .run();
  }

  // Out of resends (or too old for them) and still untriaged. Taken in one statement, and resent
  // goes to 4, so each one comes back exactly once. newerThan leaves out ones from before this ran.
  async failedTriage(sentBefore: string, agedBefore: string, newerThan: string) {
    return (
      await this.db
        .prepare(
          "update messages set resent = 4 where triaged_at is null and dispatched_at < ? and resent < 4 and (resent = 3 or created_at < ?) and created_at > ? returning *",
        )
        .bind(sentBefore, agedBefore, newerThan)
        .all<Message>()
    ).results;
  }

  async addQaThread(t: QaThread) {
    await this.db
      .prepare(
        "insert or replace into qa_threads (channel, ts, target, registered_by, created_at) values (?, ?, ?, ?, ?)",
      )
      .bind(t.channel, t.ts, t.target, t.registered_by, now())
      .run();
  }

  getQaThread(channel: string, ts: string) {
    return this.db
      .prepare("select * from qa_threads where channel = ? and ts = ?")
      .bind(channel, ts)
      .first<QaThread>();
  }

  // Columns come from TICKET_FIELDS, never from the caller's keys. A repeated key returns the first.
  async createTicket(t: NewTicket) {
    const fields = pickFields(t);
    const row: Record<string, unknown> = Object.fromEntries(
      fields.map((k) => [k, t[k as keyof TicketPatch]]),
    );
    Object.assign(row, {
      id: newId(),
      ticket_key: t.ticket_key ?? null,
      message_id: t.message_id,
      target: t.target,
      kind: t.kind,
      state: t.state,
      summary: t.summary,
      created_at: now(),
      updated_at: now(),
    });
    const cols = Object.keys(row);
    const r = await this.db
      .prepare(
        `insert or ignore into tickets (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`,
      )
      .bind(...Object.values(row).map((v) => v ?? null))
      .run();
    if (r.meta.changes > 0)
      return { ticket: (await this.getTicket(row.id as string)) as Ticket, created: true };
    const existing = await this.db
      .prepare("select * from tickets where ticket_key = ?")
      .bind(t.ticket_key ?? null)
      .first<Ticket>();
    return { ticket: existing as Ticket, created: false };
  }

  getTicket(id: string) {
    return this.db.prepare("select * from tickets where id = ?").bind(id).first<Ticket>();
  }

  // Leaving running revokes the ticket's grants; entering it starts the job clock; queued means not dispatched yet.
  // from: only if the ticket is still in this state, or null. Of two moves at once (a double-click, a
  // reaction while the watcher runs), one goes through and gets announced.
  async updateTicket(id: string, patch: TicketPatch, from?: State) {
    const cols = pickFields(patch);
    if (cols.length) {
      const sets = [...cols.map((c) => `${c} = ?`), "updated_at = ?"];
      const values: unknown[] = [...cols.map((c) => patch[c as keyof TicketPatch] ?? null), now()];
      if (patch.state === "running") {
        sets.push("running_at = ?");
        values.push(now());
      }
      if (patch.state === "queued" && !cols.includes("dispatched_at"))
        sets.push("dispatched_at = null");
      const only = from ? " and state = ?" : "";
      const args = from ? [...values, id, from] : [...values, id];
      const stmts = [
        this.db.prepare(`update tickets set ${sets.join(", ")} where id = ?${only}`).bind(...args),
      ];
      if (patch.state && patch.state !== "running") {
        stmts.push(
          this.db
            .prepare(
              "update grants set revoked = 1 where ticket = ? and exists (select 1 from tickets where id = ticket and state != 'running')",
            )
            .bind(id),
        );
      }
      const [r] = await this.db.batch(stmts);
      if (from && !r?.meta.changes) return null;
    }
    return this.getTicket(id);
  }

  async listTickets(q: TicketQuery) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.target) {
      where.push("target = ?");
      args.push(q.target);
    }
    if (q.message_id) {
      where.push("message_id = ?");
      args.push(q.message_id);
    }
    if (q.open) where.push(OPEN);
    if (q.since) {
      where.push(`(${OPEN} or updated_at > ?)`);
      args.push(q.since);
    }
    const sql = `select ${LISTED} from tickets ${where.length ? `where ${where.join(" and ")}` : ""} order by created_at limit 500`;
    return (
      await this.db
        .prepare(sql)
        .bind(...args)
        .all<Ticket>()
    ).results;
  }

  async ticketsInThread(channel: string, threadTs: string) {
    return (
      await this.db
        .prepare("select * from tickets where channel = ? and thread_ts = ? order by rowid")
        .bind(channel, threadTs)
        .all<Ticket>()
    ).results;
  }

  // Made from a post or from a reply under it, wherever their cards are.
  async ticketsReportedIn(channel: string, threadTs: string) {
    return (
      await this.db
        .prepare(
          "select t.*, m.user as reporter from messages m join tickets t on t.message_id = m.id where m.id = ? or (m.channel = ? and m.thread_ts = ?) order by t.rowid",
        )
        .bind(`${channel}-${threadTs}`, channel, threadTs)
        .all<ReportedTicket>()
    ).results;
  }

  async ticketsForItem(channel: string, ts: string) {
    return (
      await this.db
        .prepare("select * from tickets where (channel = ? and post_ts = ?) or message_id = ?")
        .bind(channel, ts, `${channel}-${ts}`)
        .all<Ticket>()
    ).results;
  }

  ticketByPr(target: string, pr: number) {
    return this.db
      .prepare("select * from tickets where target = ? and pr_number = ?")
      .bind(target, pr)
      .first<Ticket>();
  }

  async staleRunning(before: string) {
    return (
      await this.db
        .prepare("select * from tickets where state = 'running' and running_at < ?")
        .bind(before)
        .all<Ticket>()
    ).results;
  }

  async addCost(id: string, target: string, usd: number) {
    await this.db.batch([
      this.db
        .prepare("update tickets set cost_usd = cost_usd + ?, updated_at = ? where id = ?")
        .bind(usd, now(), id),
      this.db
        .prepare(
          "insert into spend (day, target, usd) values (?, ?, ?) on conflict (day, target) do update set usd = usd + excluded.usd",
        )
        .bind(today(), target, usd),
    ]);
  }

  async spentToday(target: string) {
    const r = await this.db
      .prepare("select usd from spend where day = ? and target = ?")
      .bind(today(), target)
      .first<{ usd: number }>();
    return r?.usd ?? 0;
  }

  async getSetting(key: string) {
    const r = await this.db
      .prepare("select value from settings where key = ?")
      .bind(key)
      .first<{ value: string }>();
    return r?.value ?? null;
  }

  async setSetting(key: string, value: string) {
    await this.db
      .prepare("insert or replace into settings (key, value) values (?, ?)")
      .bind(key, value)
      .run();
  }

  async deleteSetting(key: string) {
    await this.db.prepare("delete from settings where key = ?").bind(key).run();
  }

  // A plain prefix match, since LIKE would read the _ in a prefix as a wildcard.
  async settingKeys(prefix: string) {
    const r = await this.db
      .prepare("select key from settings where substr(key, 1, ?) = ?")
      .bind(prefix.length, prefix)
      .all<{ key: string }>();
    return r.results.map((x) => x.key);
  }

  // Taken if free or expired, in one statement, so two callers can't both win.
  async lease(key: string, until: number, at: number) {
    const r = await this.db
      .prepare(
        "insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value where cast(settings.value as integer) < ?",
      )
      .bind(key, String(until), at)
      .run();
    return r.meta.changes > 0;
  }

  // A new prepare clears the old run's claim, so a Retry's run can take the ticket.
  async setInputs(ticket: string, inputs: string) {
    await this.db.batch([
      this.db
        .prepare("update tickets set inputs = ?, run_id = null, updated_at = ? where id = ?")
        .bind(inputs, now(), ticket),
      this.db.prepare("delete from results where ticket = ?").bind(ticket),
    ]);
  }

  async putResult(ticket: string, body: string) {
    await this.db
      .prepare("insert or replace into results (ticket, body) values (?, ?)")
      .bind(ticket, body)
      .run();
  }

  async getResult(ticket: string) {
    const r = await this.db
      .prepare("select body from results where ticket = ?")
      .bind(ticket)
      .first<{ body: string }>();
    return r?.body ?? null;
  }

  // First claim wins: a run gets one ticket and a ticket one run.
  async bindRun(runId: string, ticket: string) {
    await this.db
      .prepare("insert or ignore into runs (run_id, ticket) values (?, ?)")
      .bind(runId, ticket)
      .run();
    const bound = await this.db
      .prepare("select ticket from runs where run_id = ?")
      .bind(runId)
      .first<{ ticket: string }>();
    if (bound?.ticket !== ticket) return false;
    const r = await this.db
      .prepare("update tickets set run_id = ? where id = ? and (run_id is null or run_id = ?)")
      .bind(runId, ticket, runId)
      .run();
    return r.meta.changes > 0;
  }

  async liveGrants(ticket: string, at: number) {
    const r = await this.db
      .prepare("select count(*) as n from grants where ticket = ? and revoked = 0 and expires > ?")
      .bind(ticket, at)
      .first<{ n: number }>();
    return r?.n ?? 0;
  }

  // The unique (run_id, run_attempt) index makes a second grant for the same attempt fail here.
  async createGrant(g: Grant) {
    const r = await this.db
      .prepare(
        "insert or ignore into grants (hash, ticket, run_id, run_attempt, expires, cap, spent, uploads_left, revoked, inflight) values (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)",
      )
      .bind(g.hash, g.ticket, g.run_id, g.run_attempt, g.expires, g.cap, g.spent, g.uploads_left)
      .run();
    return r.meta.changes > 0;
  }

  getGrant(hash: string) {
    return this.db.prepare("select * from grants where hash = ?").bind(hash).first<Grant>();
  }

  // Held before forwarding, so concurrent calls can't all squeeze under the cap.
  async reserve(hash: string, usd: number) {
    const r = await this.db
      .prepare(
        "update grants set spent = spent + ?, inflight = inflight + 1 where hash = ? and revoked = 0 and spent + ? <= cap and inflight < 2",
      )
      .bind(usd, hash, usd)
      .run();
    return r.meta.changes > 0;
  }

  async settle(hash: string, reserved: number, actual: number) {
    await this.db
      .prepare(
        "update grants set spent = spent - ? + ?, inflight = max(inflight - 1, 0) where hash = ?",
      )
      .bind(reserved, actual, hash)
      .run();
  }

  async useUpload(hash: string) {
    const r = await this.db
      .prepare(
        "update grants set uploads_left = uploads_left - 1 where hash = ? and uploads_left > 0 and revoked = 0",
      )
      .bind(hash)
      .run();
    return r.meta.changes > 0;
  }

  // Not in TICKET_FIELDS, so only the Worker's own button handlers can change how a ticket runs.
  async setAuth(ticket: string, auth: Ticket["auth"]) {
    await this.db
      .prepare("update tickets set auth = ?, updated_at = ? where id = ?")
      .bind(auth, now(), ticket)
      .run();
  }

  async addPress(p: { ticket: string; user: string; kind: PressKind }) {
    await this.db
      .prepare("insert into presses (id, ticket, user, kind, at) values (?, ?, ?, ?, ?)")
      .bind(newId(), p.ticket, p.user, p.kind, now())
      .run();
  }

  // One press, one run: the newest unused press is spent by the first run that claims it, and
  // the run learns who pressed (whose plan it is), never anyone else.
  async claimPress(ticket: string, kind: PressKind, runId: string, since: string) {
    const r = await this.db
      .prepare(
        "update presses set used_run = ? where id = (select id from presses where ticket = ? and kind = ? and used_run is null and at > ? order by at desc limit 1) returning user",
      )
      .bind(runId, ticket, kind, since)
      .first<{ user: string }>();
    return r?.user ?? null;
  }

  async setPlanOwner(ticket: string, owner: string) {
    await this.db
      .prepare("update tickets set plan_owner = ?, updated_at = ? where id = ?")
      .bind(owner, now(), ticket)
      .run();
  }

  // Whose press this very run claimed.
  async pressBy(ticket: string, runId: string) {
    const r = await this.db
      .prepare("select user from presses where ticket = ? and used_run = ?")
      .bind(ticket, runId)
      .first<{ user: string }>();
    return r?.user ?? null;
  }
}
