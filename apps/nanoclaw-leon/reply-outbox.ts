import type { DatabaseSync } from "node:sqlite";
import { markdownToSlack, passing, splitSlackMrkdwn, type SlackApiResponse } from "#slack-client";

/** The parts of the Slack client the outbox posts with. */
export interface OutboxSlack {
  postMessage(
    params: { channel: string; text: string; thread_ts?: string },
    opts?: { as?: string },
  ): Promise<SlackApiResponse>;
  findOwnPost(where: {
    channel: string;
    thread?: string;
    since: number;
    text: string;
    as: string;
  }): Promise<string | null | undefined>;
}

export interface OutboxMessage {
  /** One message is posted once, however often it is added. */
  id: string;
  platformId: string;
  /** The gateway's thread key: a `thread_ts`, or anything else for the channel's top level. */
  threadId: string | null;
  text: string;
}

interface OutboxRow {
  id: string;
  platform_id: string;
  thread_id: string | null;
  text: string;
  part: number;
  attempts: number;
  due: number;
  began_at: number | null;
  to_owner: number;
  created_at: number;
}

/** How long a message Slack does not take is tried where it belongs, before it goes to the owner. */
const GIVE_UP_MS = 6 * 60 * 60_000;
/** The same, once more, for the owner's DM. */
const GIVE_UP_DM_MS = 24 * 60 * 60_000;
const RETRY_CAP_MS = 10 * 60_000;
/** How long a posted message is remembered, so that it is not posted twice. */
const KEEP_MS = 30 * 86_400_000;
/** Slack's clock against this machine's, when a post is looked for. */
const CLOCK_SECONDS = 60;

/** A Slack thread key of the gateway ("top" for a channel's top level) as a `thread_ts`. */
export function threadTsOf(threadId: string | null): string | undefined {
  return threadId && /^\d+\.\d+$/.test(threadId) ? threadId : undefined;
}

/**
 * The messages the agent sends that answer no turn of the gateway: a scheduled task's result, a
 * post in another channel, a reply that came after its run had ended. A turn's reply is recorded
 * and retried by the gateway; nothing did that for these, so one Slack refused was lost.
 *
 * A message is on disk before NanoClaw is told it was delivered. It is posted in parts, in the
 * order its conversation's messages were added, tried again while Slack is busy or out of reach,
 * and sent to the owner's DM when its channel will not take it.
 */
export class ReplyOutbox {
  private readonly opts: {
    db: DatabaseSync;
    slack: () => OutboxSlack | null;
    ownerUserId: string;
    log: (level: "info" | "warn" | "error", message: string) => void;
    now?: () => number;
  };
  private flushing: Promise<void> | undefined;
  private again = false;
  private stopped = false;

  constructor(opts: ReplyOutbox["opts"]) {
    this.opts = opts;
    opts.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        platform_id TEXT NOT NULL,
        thread_id TEXT,
        text TEXT NOT NULL,
        part INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        due INTEGER NOT NULL DEFAULT 0,
        began_at INTEGER,
        to_owner INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        done_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS outbox_open ON outbox(done_at, created_at);
    `);
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Take a message. It is on disk when this returns, and posted soon after. */
  add(message: OutboxMessage): void {
    const text = message.text.trim();
    if (!text || text === "NO_REPLY") return;
    if (!/^[CDGUW][A-Z0-9]+$/.test(message.platformId)) {
      this.opts.log(
        "info",
        `reply-outbox: ${message.id} is for ${message.platformId}, which is no Slack conversation; it is not posted`,
      );
      return;
    }
    this.opts.db
      .prepare(
        `INSERT OR IGNORE INTO outbox(id, platform_id, thread_id, text, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(message.id, message.platformId, message.threadId, text, this.now());
    void this.flush();
  }

  /** How many messages wait to be posted. */
  waiting(): number {
    const row = this.opts.db
      .prepare(`SELECT COUNT(*) AS n FROM outbox WHERE done_at IS NULL`)
      .get() as { n: number };
    return row.n;
  }

  prune(): void {
    this.opts.db.prepare(`DELETE FROM outbox WHERE done_at < ?`).run(this.now() - KEEP_MS);
  }

  /** Post what is due. One pass at a time; a message added during one is posted by the next. */
  flush(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.flushing ??= (async () => {
      try {
        while (this.again && !this.stopped) {
          this.again = false;
          await this.pass();
        }
      } catch (err) {
        this.opts.log("error", `reply-outbox: a pass failed: ${String(err)}`);
      } finally {
        this.flushing = undefined;
      }
    })();
    return this.flushing;
  }

  /** Ends the pass that is under way. What is left is posted by the next process. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.flushing;
  }

  private async pass(): Promise<void> {
    const slack = this.opts.slack();
    if (!slack) return;
    const rows = this.opts.db
      .prepare(`SELECT * FROM outbox WHERE done_at IS NULL ORDER BY created_at, rowid`)
      .all() as unknown as OutboxRow[];
    const blocked = new Set<string>();
    for (const row of rows) {
      if (this.stopped) return;
      const place = row.to_owner ? "owner" : `${row.platform_id}/${row.thread_id ?? ""}`;
      if (blocked.has(place)) continue;
      if (row.due > this.now() || !(await this.post(slack, row))) blocked.add(place);
    }
  }

  private update(id: string, fields: Partial<OutboxRow> & { done_at?: number }): void {
    const names = Object.keys(fields);
    this.opts.db
      .prepare(`UPDATE outbox SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`)
      .run(...(Object.values(fields) as (string | number | null)[]), id);
  }

  /** Post the parts of one message Slack has not taken yet. True when nothing of it is left. */
  private async post(slack: OutboxSlack, row: OutboxRow): Promise<boolean> {
    const channel = row.to_owner ? this.opts.ownerUserId : row.platform_id;
    const thread = row.to_owner ? undefined : threadTsOf(row.thread_id);
    const intro = row.to_owner
      ? `I couldn't post this in ${row.platform_id.startsWith("D") ? "our DM" : `<#${row.platform_id}>`}:\n\n`
      : "";
    const parts = splitSlackMrkdwn(intro + markdownToSlack(row.text));
    let began = row.began_at;
    for (let part = row.part; part < parts.length; part++) {
      if (this.stopped) return false;
      const text = parts[part]!;
      const as = `outbox:${row.id}:${row.to_owner}:${part}`;
      if (began !== null) {
        // Sent before, without an answer. Slack is asked whether it has it before it is sent again.
        const found = await slack.findOwnPost({
          channel,
          ...(thread && { thread }),
          since: began / 1000 - CLOCK_SECONDS,
          text,
          as,
        });
        if (found === undefined && this.now() - began < RETRY_CAP_MS) {
          this.later(row, "Slack does not say whether it has the message");
          return false;
        }
        began = null;
        if (typeof found === "string") {
          this.update(row.id, { part: part + 1, began_at: null });
          continue;
        }
      }
      this.update(row.id, { began_at: this.now() });
      const res = await slack.postMessage(
        { channel, text, ...(thread && { thread_ts: thread }) },
        { as },
      );
      if (!res.ok) {
        const error = String(res.error ?? "unknown");
        // Only a request without a clear answer leaves it open whether Slack has the message.
        if (error === "ratelimited" || !passing(res)) this.update(row.id, { began_at: null });
        const limit = row.to_owner ? GIVE_UP_DM_MS : GIVE_UP_MS;
        if (passing(res) && this.now() - row.created_at < limit) {
          this.later(row, error, Number(res.retryAfter) * 1000 || 0);
          return false;
        }
        return this.refused(row, error);
      }
      this.update(row.id, { part: part + 1, began_at: null });
    }
    this.update(row.id, { done_at: this.now(), began_at: null });
    if (row.attempts > 0) {
      this.opts.log(
        "info",
        `reply-outbox: ${row.id} was posted after ${row.attempts} failed tries`,
      );
    }
    return true;
  }

  private later(row: OutboxRow, error: string, atLeastMs = 0): void {
    const wait = Math.max(atLeastMs, Math.min(5_000 * 2 ** row.attempts, RETRY_CAP_MS));
    this.update(row.id, { attempts: row.attempts + 1, due: this.now() + wait });
    if (row.attempts === 0) {
      this.opts.log("warn", `reply-outbox: Slack did not take ${row.id} (${error}); trying again`);
    }
  }

  /** The channel will not take the message: it goes to the owner's DM, and there it ends. */
  private refused(row: OutboxRow, error: string): boolean {
    if (row.to_owner || !this.opts.ownerUserId) {
      this.opts.log(
        "error",
        `reply-outbox: ${row.id} for ${row.platform_id} could not be posted (${error}); given up`,
      );
      this.update(row.id, { done_at: this.now(), began_at: null });
      return true;
    }
    this.opts.log(
      "warn",
      `reply-outbox: ${row.platform_id} does not take ${row.id} (${error}); it goes to the owner's DM`,
    );
    this.update(row.id, { to_owner: 1, part: 0, attempts: 0, due: 0, began_at: null });
    this.again = true;
    return true;
  }
}
