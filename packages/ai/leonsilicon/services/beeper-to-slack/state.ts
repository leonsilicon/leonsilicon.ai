import {
  isDeadline,
  isRecord,
  type JournalEntry,
  type JournalWake,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { REASONS, type Verdict } from "#decisions";
import { cut, MAX_TEXT } from "#format";
import { validRoomId, type NetworkFeed } from "#settings";
import { slackTimestamp } from "#transport";

export type SqlValue = string | number | null | ArrayBuffer;
export interface FeedDatabase {
  sql: {
    exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): Iterable<T>;
  };
  transactionSync<T>(run: () => T): T;
}

export type FeedRow = {
  enabled: number;
  since_ms: number | null;
  cursor: number;
  posted: number;
  expired: number;
  generation: number;
  head: number;
  directory_revision: number;
  wake_at: number | null;
  sweep_at: number;
  cycle_at: number;
  next_refresh: number;
  last_tick: number | null;
  problem: string | null;
  gap_from: number | null;
  gap_floor: number | null;
  imported_digest: string | null;
  configured: number;
  allowed_rooms: number | null;
  invite_count: number;
};

export interface Pending {
  message: JournalEntry;
  queuedAt: number;
  retryAt: number;
  attempts: number;
  screenAttempts: number;
  shortRetry: boolean;
  verdict?: Verdict;
}

export type Delivery = {
  key: string;
  event_id: string;
  room_id: string;
  rev: number;
  phase: "reserved" | "parked" | "sent";
  channel: string;
  parent_ts: string | null;
  slack_ts: string | null;
  digest: string;
  started_at: number;
  retry_at: number | null;
};

export type Provisioning = {
  operation: "open" | "purpose" | "invite";
  phase: "reserved" | "sent" | "parked";
  channel: string | null;
  started_at: number;
};

type Root = { channel: string; ts: string };

export interface LegacyFeedState {
  since: number;
  cursor: number;
  posted: number;
  expired: number;
  pending: Record<string, Omit<Pending, "screenAttempts" | "shortRetry">>;
  threads?: Record<string, Root>;
}

const schema = `
  CREATE TABLE feed_schema(version INTEGER PRIMARY KEY);
  INSERT INTO feed_schema VALUES (1);
  CREATE TABLE feed(
    id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, since_ms INTEGER,
    cursor INTEGER NOT NULL DEFAULT 0, posted INTEGER NOT NULL DEFAULT 0,
    expired INTEGER NOT NULL DEFAULT 0, destination TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT -1, head INTEGER NOT NULL DEFAULT 0,
    directory_revision INTEGER NOT NULL DEFAULT 0, wake_at INTEGER,
    sweep_at INTEGER NOT NULL DEFAULT 0, cycle_at INTEGER NOT NULL DEFAULT 0,
    next_refresh INTEGER NOT NULL DEFAULT 0, last_tick INTEGER, problem TEXT,
    gap_from INTEGER, gap_floor INTEGER, imported_digest TEXT,
    configured INTEGER NOT NULL DEFAULT 0, allowed_rooms INTEGER, invite_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE pending(
    event_id TEXT NOT NULL UNIQUE, room_id TEXT NOT NULL, rev INTEGER NOT NULL,
    queued_at INTEGER NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL,
    screen_attempts INTEGER NOT NULL, short_retry INTEGER NOT NULL,
    message TEXT NOT NULL, verdict TEXT
  );
  CREATE INDEX pending_due ON pending(due_at);
  CREATE INDEX pending_age ON pending(queued_at);
  CREATE INDEX pending_room ON pending(room_id);
  CREATE TABLE slack_thread(room_id TEXT PRIMARY KEY, channel TEXT NOT NULL, parent_ts TEXT NOT NULL);
  CREATE TABLE delivery(
    key TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, room_id TEXT NOT NULL, rev INTEGER NOT NULL,
    phase TEXT NOT NULL, channel TEXT NOT NULL, parent_ts TEXT, slack_ts TEXT, digest TEXT NOT NULL,
    started_at INTEGER NOT NULL, retry_at INTEGER
  );
  CREATE INDEX delivery_due ON delivery(retry_at);
  CREATE INDEX delivery_room ON delivery(room_id, phase);
  CREATE INDEX delivery_retention ON delivery(phase, started_at);
  CREATE TABLE channel_provision(
    operation TEXT PRIMARY KEY, phase TEXT NOT NULL, channel TEXT, started_at INTEGER NOT NULL
  );
  CREATE TABLE channel_lookup(
    id INTEGER PRIMARY KEY CHECK(id = 1), cursor TEXT NOT NULL DEFAULT '', pages INTEGER NOT NULL DEFAULT 0, channel TEXT
  );
`;

type PendingRow = {
  message: string;
  verdict: string | null;
  queued_at: number;
  due_at: number;
  attempts: number;
  screen_attempts: number;
  short_retry: number;
};

function pendingFrom(row: PendingRow): Pending {
  return {
    message: JSON.parse(row.message) as JournalEntry,
    queuedAt: row.queued_at,
    retryAt: row.due_at,
    attempts: row.attempts,
    screenAttempts: row.screen_attempts,
    shortRetry: !!row.short_retry,
    ...(row.verdict ? { verdict: JSON.parse(row.verdict) as Verdict } : {}),
  };
}

export function checkEntry(value: unknown): value is JournalEntry {
  return (
    isRecord(value) &&
    typeof value.seq === "number" &&
    isDeadline(value.seq) &&
    typeof value.rev === "number" &&
    isDeadline(value.rev) &&
    value.seq > 0 &&
    value.rev >= value.seq &&
    validRoomId(value.roomId) &&
    typeof value.eventId === "string" &&
    value.eventId.startsWith("$") &&
    value.eventId.length <= 1024 &&
    typeof value.sender === "string" &&
    value.sender.length <= 1024 &&
    typeof value.type === "string" &&
    value.type.length <= 256 &&
    typeof value.text === "string" &&
    (value.html === null || typeof value.html === "string") &&
    (value.replyTo === null ||
      (typeof value.replyTo === "string" && value.replyTo.length <= 1024)) &&
    typeof value.ts === "number" &&
    isDeadline(value.ts) &&
    typeof value.receivedAt === "number" &&
    isDeadline(value.receivedAt) &&
    typeof value.isMe === "boolean" &&
    typeof value.edited === "boolean" &&
    typeof value.redacted === "boolean" &&
    typeof value.attachments === "number" &&
    isDeadline(value.attachments)
  );
}

function checkVerdict(value: unknown): value is Verdict {
  return (
    isRecord(value) &&
    ["safe", "unsafe", "spam"].includes(String(value.route)) &&
    [...REASONS, "screener_unavailable", "screener_refused"].some(
      (reason) => reason === value.reason,
    ) &&
    ["model", "rules", "fail-closed"].includes(String(value.by)) &&
    typeof value.wake === "boolean" &&
    [value.pUnsafe, value.pWake].every(
      (p) => p === undefined || (typeof p === "number" && p >= 0 && p <= 1),
    )
  );
}

const counter = (value: unknown): value is number => typeof value === "number" && isDeadline(value);

export function parseLegacyState(value: unknown): LegacyFeedState {
  if (
    !isRecord(value) ||
    !counter(value.since) ||
    !counter(value.cursor) ||
    !counter(value.posted) ||
    !counter(value.expired) ||
    !isRecord(value.pending) ||
    (value.threads != null && !isRecord(value.threads))
  )
    throw new Error("invalid feed state");
  const pending: LegacyFeedState["pending"] = {};
  const threads: Record<string, Root> = {};
  const rows = Object.entries(value.pending);
  const roots = Object.entries(value.threads ?? {});
  if (rows.length > 10_000 || roots.length > 10_000) throw new Error("feed import is too large");
  for (const [key, item] of rows) {
    if (
      !isRecord(item) ||
      !checkEntry(item.message) ||
      item.message.eventId !== key ||
      item.message.rev > value.cursor ||
      item.message.redacted ||
      !counter(item.queuedAt) ||
      !counter(item.attempts) ||
      !counter(item.retryAt) ||
      (item.verdict != null && !checkVerdict(item.verdict))
    )
      throw new Error("invalid pending feed entry");
    const { message, queuedAt, attempts, retryAt } = item;
    pending[key] = {
      message: { ...message, text: cut(message.text, MAX_TEXT), html: null },
      queuedAt,
      attempts,
      retryAt,
      ...(item.verdict ? { verdict: item.verdict } : {}),
    };
  }
  for (const [key, root] of roots) {
    if (
      !validRoomId(key) ||
      !isRecord(root) ||
      typeof root.channel !== "string" ||
      !/^[CG][A-Z0-9]{6,}$/.test(root.channel) ||
      typeof root.ts !== "string" ||
      !slackTimestamp.test(root.ts)
    )
      throw new Error("invalid feed thread");
    threads[key] = { channel: root.channel, ts: root.ts };
  }
  return {
    since: value.since,
    cursor: value.cursor,
    posted: value.posted,
    expired: value.expired,
    pending,
    ...(roots.length ? { threads } : {}),
  };
}

export class FeedStore {
  readonly #db: FeedDatabase;

  constructor(db: FeedDatabase, config: NetworkFeed) {
    this.#db = db;
    db.transactionSync(() => {
      const table = this.first(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feed_schema'",
      );
      if (!table) this.exec(schema);
      const version = this.first<{ version: number }>("SELECT version FROM feed_schema");
      if (version?.version !== 1) throw new Error("unsupported SlackFeed schema version");
      this.exec(
        "INSERT OR IGNORE INTO feed(id, destination) VALUES (?,?)",
        config.name,
        config.destination,
      );
    });
  }

  exec(query: string, ...values: SqlValue[]): void {
    this.#db.sql.exec(query, ...values);
  }

  rows<T extends Record<string, SqlValue>>(query: string, ...values: SqlValue[]): T[] {
    return Array.from(this.#db.sql.exec<T>(query, ...values));
  }

  first<T extends Record<string, SqlValue>>(query: string, ...values: SqlValue[]): T | undefined {
    for (const row of this.#db.sql.exec<T>(query, ...values)) return row;
    return undefined;
  }

  feed(): FeedRow {
    const feed = this.first<FeedRow>("SELECT * FROM feed");
    if (!feed) throw new Error("missing feed row");
    return feed;
  }

  wake(hint: JournalWake, now: number): boolean {
    const feed = this.feed();
    if (hint.generation < feed.generation) return false;
    if (
      hint.generation > feed.generation ||
      hint.head > feed.head ||
      hint.directoryRevision > feed.directory_revision
    ) {
      this.exec(
        `UPDATE feed SET generation = ?,
        head = CASE WHEN generation = ? THEN max(head, ?) ELSE ? END,
        directory_revision = CASE WHEN generation = ? THEN max(directory_revision, ?) ELSE ? END,
        wake_at = ?`,
        hint.generation,
        hint.generation,
        hint.head,
        hint.head,
        hint.generation,
        hint.directoryRevision,
        hint.directoryRevision,
        now,
      );
    }
    return true;
  }

  collect(entries: JournalEntry[], cursor: number, now: number): void {
    this.#db.transactionSync(() => {
      for (const message of entries) {
        if (message.redacted) {
          this.exec("DELETE FROM pending WHERE event_id = ?", message.eventId);
          continue;
        }
        if (this.delivery(message.eventId)) continue;
        const previous = this.first<{ queued_at: number; rev: number }>(
          "SELECT queued_at, rev FROM pending WHERE event_id = ?",
          message.eventId,
        );
        if (previous && previous.rev >= message.rev) continue;
        this.put({
          message: { ...message, text: cut(message.text, MAX_TEXT), html: null },
          queuedAt: previous?.queued_at ?? now,
          attempts: 0,
          retryAt: 0,
          screenAttempts: 0,
          shortRetry: false,
        });
      }
      this.exec("UPDATE feed SET cursor = ?", cursor);
    });
  }

  pending(eventId: string): boolean {
    return !!this.first("SELECT 1 FROM pending WHERE event_id = ?", eventId);
  }

  put(item: Pending): void {
    const { message } = item;
    this.exec(
      `INSERT INTO pending VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(event_id) DO UPDATE SET room_id=excluded.room_id, rev=excluded.rev,
      due_at=excluded.due_at, attempts=excluded.attempts, screen_attempts=excluded.screen_attempts,
      short_retry=excluded.short_retry, message=excluded.message, verdict=excluded.verdict`,
      message.eventId,
      message.roomId,
      message.rev,
      item.queuedAt,
      item.retryAt,
      item.attempts,
      item.screenAttempts,
      Number(item.shortRetry),
      JSON.stringify(message),
      item.verdict ? JSON.stringify(item.verdict) : null,
    );
  }

  remove(eventId: string, expired = false): void {
    this.#db.transactionSync(() => {
      this.exec("DELETE FROM pending WHERE event_id = ?", eventId);
      if (expired) this.exec("UPDATE feed SET expired = expired + 1");
    });
  }

  ready(now: number): Pending[] {
    return this.rows<PendingRow>(
      `SELECT * FROM pending WHERE due_at <= ? AND NOT EXISTS
      (SELECT 1 FROM delivery WHERE phase != 'sent' AND delivery.room_id = pending.room_id)
      ORDER BY pending.rowid LIMIT 10`,
      now,
    ).map(pendingFrom);
  }

  expire(now: number, lifetime: number): void {
    this.#db.transactionSync(() => {
      const expired = this.rows<{ event_id: string }>(
        "SELECT event_id FROM pending WHERE queued_at <= ? ORDER BY queued_at LIMIT 100",
        now - lifetime,
      );
      for (const row of expired) this.exec("DELETE FROM pending WHERE event_id = ?", row.event_id);
      this.exec("UPDATE feed SET expired = expired + ?", expired.length);
    });
  }

  pendingAt(lifetime: number): number | null {
    return (
      this.first<{ at: number | null }>(
        `SELECT min(
        CASE WHEN EXISTS (SELECT 1 FROM delivery WHERE phase != 'sent' AND delivery.room_id = pending.room_id)
        THEN queued_at + ? ELSE min(due_at, queued_at + ?) END) AS at FROM pending`,
        lifetime,
        lifetime,
      )?.at ?? null
    );
  }

  root(room: string): Root | undefined {
    return this.first<Root>(
      "SELECT channel, parent_ts AS ts FROM slack_thread WHERE room_id = ?",
      room,
    );
  }

  clearRoot(room: string, channel: string, ts: string): void {
    this.exec(
      "DELETE FROM slack_thread WHERE room_id = ? AND channel = ? AND parent_ts = ?",
      room,
      channel,
      ts,
    );
  }

  delivery(eventId: string): Delivery | undefined {
    return this.first<Delivery>("SELECT * FROM delivery WHERE event_id = ?", eventId);
  }

  blocked(room: string): boolean {
    return !!this.first(
      "SELECT 1 FROM delivery WHERE room_id = ? AND phase != 'sent' LIMIT 1",
      room,
    );
  }

  reserve(record: Delivery): void {
    this.exec(
      "INSERT INTO delivery VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      record.key,
      record.event_id,
      record.room_id,
      record.rev,
      record.phase,
      record.channel,
      record.parent_ts,
      record.slack_ts,
      record.digest,
      record.started_at,
      record.retry_at,
    );
  }

  rejected(record: Delivery, missingRoot: boolean): void {
    this.#db.transactionSync(() => {
      this.exec("DELETE FROM delivery WHERE key = ? AND phase = 'reserved'", record.key);
      if (missingRoot && record.parent_ts)
        this.clearRoot(record.room_id, record.channel, record.parent_ts);
    });
  }

  clearAbsent(record: Delivery): void {
    this.exec("DELETE FROM delivery WHERE key = ? AND phase != 'sent'", record.key);
  }

  receipt(record: Delivery, ts: string): void {
    this.#db.transactionSync(() => {
      if (this.delivery(record.event_id)?.phase === "sent") return;
      this.exec(
        "UPDATE delivery SET phase = 'sent', slack_ts = ?, retry_at = NULL WHERE key = ?",
        ts,
        record.key,
      );
      if (record.parent_ts === null) this.saveRoot(record.room_id, { channel: record.channel, ts });
      this.exec("DELETE FROM pending WHERE event_id = ?", record.event_id);
      this.exec("UPDATE feed SET posted = posted + 1");
    });
  }

  saveRoot(room: string, root: Root): void {
    this.exec("INSERT OR REPLACE INTO slack_thread VALUES (?,?,?)", room, root.channel, root.ts);
  }

  validateLegacy(state: LegacyFeedState, head: number, floor: number, digest: string): void {
    const feed = this.feed();
    if (!feed.enabled && feed.imported_digest === digest) return;
    if (
      feed.enabled ||
      feed.since_ms !== null ||
      state.cursor > head ||
      state.cursor < floor ||
      feed.posted !== 0 ||
      feed.expired !== 0 ||
      this.first("SELECT 1 FROM pending LIMIT 1") ||
      this.first("SELECT 1 FROM slack_thread LIMIT 1")
    )
      throw new Error("feed import requires a fresh paused consumer and a covered cursor");
  }

  abortLegacy(dataset: string): void {
    this.#db.transactionSync(() => {
      const feed = this.feed();
      this.exec("CREATE TABLE IF NOT EXISTS feed_import_owner (dataset TEXT PRIMARY KEY)");
      if (!this.first("SELECT 1 FROM feed_import_owner WHERE dataset=?", dataset)) return;
      if (feed.enabled) throw new Error("Disable the feed before aborting migration");
      this.exec(
        "DELETE FROM pending; DELETE FROM slack_thread; DELETE FROM feed_import_owner; UPDATE feed SET since_ms=NULL,cursor=0,posted=0,expired=0,imported_digest=NULL",
      );
    });
  }

  importLegacy(
    state: LegacyFeedState,
    head: number,
    floor: number,
    digest: string,
    dataset?: string,
  ): void {
    this.#db.transactionSync(() => {
      const feed = this.feed();
      this.validateLegacy(state, head, floor, digest);
      if (!feed.enabled && feed.imported_digest === digest) return;
      if (dataset) {
        this.exec("CREATE TABLE IF NOT EXISTS feed_import_owner (dataset TEXT PRIMARY KEY)");
        this.exec("INSERT INTO feed_import_owner VALUES (?)", dataset);
      }
      for (const item of Object.values(state.pending))
        this.put({ ...item, screenAttempts: 0, shortRetry: false });
      for (const [room, root] of Object.entries(state.threads ?? {})) this.saveRoot(room, root);
      this.exec(
        "UPDATE feed SET since_ms = ?, cursor = ?, posted = ?, expired = ?, imported_digest = ?",
        state.since,
        state.cursor,
        state.posted,
        state.expired,
        digest,
      );
    });
  }

  snapshot(): LegacyFeedState | null {
    const feed = this.feed();
    if (feed.since_ms === null) return null;
    const pending = Object.fromEntries(
      this.rows<PendingRow>("SELECT * FROM pending ORDER BY rowid LIMIT 10001").map((row) => {
        const { message, queuedAt, retryAt, attempts, verdict } = pendingFrom(row);
        return [
          message.eventId,
          { message, queuedAt, retryAt, attempts, ...(verdict ? { verdict } : {}) },
        ];
      }),
    );
    const threads = Object.fromEntries(
      this.rows<Root & { room: string }>(
        "SELECT room_id AS room, channel, parent_ts AS ts FROM slack_thread LIMIT 10001",
      ).map(({ room, channel, ts }) => [room, { channel, ts }]),
    );
    if (Object.keys(pending).length > 10000 || Object.keys(threads).length > 10000)
      throw new Error("feed export is too large");
    return {
      since: feed.since_ms,
      cursor: feed.cursor,
      pending,
      posted: feed.posted,
      expired: feed.expired,
      ...(Object.keys(threads).length ? { threads } : {}),
    };
  }
}
