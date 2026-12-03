import {
  beeperDataRetention,
  isJsonObject,
  isRecord,
  type JournalEntry,
  type JournalPage,
  type JsonObject,
  type MatrixEnvelope,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { decodeStored, selectOne, type AccountStorage } from "#storage";

export const pendingAttempts = 5;
export const pendingCadence = 60_000;
const pageBytes = 2 * 1024 * 1024;
const mediaTypes = new Set(["m.image", "m.video", "m.audio", "m.file"]);

export type JournalMessage = Pick<
  JournalEntry,
  | "roomId"
  | "eventId"
  | "sender"
  | "isMe"
  | "type"
  | "text"
  | "html"
  | "ts"
  | "replyTo"
  | "attachments"
> & { replaces: string | null; sourceId: string };

export function readMessage(
  event: MatrixEnvelope,
  payload: JsonObject,
  own: string,
): JournalMessage | null {
  const relation = object(payload["m.relates_to"]);
  const replaces = relation.rel_type === "m.replace" ? matrixEventId(relation.event_id) : null;
  if (relation.rel_type === "m.replace" && (!replaces || !isJsonObject(payload["m.new_content"])))
    return null;
  if (replaces === event.eventId) return null;
  const message = replaces ? object(payload["m.new_content"]) : payload;
  const reply = object(message["m.relates_to"]);
  const replyTo =
    reply.rel_type === "m.thread" && reply.is_falling_back === true
      ? null
      : matrixEventId(object(reply["m.in_reply_to"]).event_id);
  const type = string(message.msgtype);
  let text = string(message.body);
  let html = string(message.formatted_body);
  if (replyTo) {
    text = text.replace(/^> <[^\n]+>[^\n]*\n(?:> [^\n]*\n)*\n/, "");
    html = html.replace(/^<mx-reply>[\s\S]*?<\/mx-reply>/, "");
  }
  return {
    roomId: event.roomId,
    eventId: replaces ?? event.eventId,
    sourceId: event.eventId,
    replaces,
    sender: event.sender,
    isMe: event.sender === own,
    type,
    text,
    html: html || null,
    ts: event.originServerTs,
    replyTo,
    attachments: mediaTypes.has(type) ? 1 : 0,
  };
}

export function object(value: unknown): JsonObject {
  return isRecord(value) ? (value as JsonObject) : {};
}
export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
export function matrixEventId(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("$") && value.length <= 2048 ? value : null;
}

type Row = Omit<JournalEntry, "isMe" | "edited" | "redacted"> & {
  isMe: number;
  edited: number;
  redacted: number;
  pending: number;
  editTs: number | null;
  editId: string | null;
};
const columns = `seq, rev, room_id AS roomId, event_id AS eventId, sender, is_me AS isMe,
  type, text, html, ts, received_at AS receivedAt, edited, redacted, reply_to AS replyTo,
  attachments, pending, edit_ts AS editTs, edit_id AS editId`;

function entry(row: Row): JournalEntry {
  const { pending: _pending, editId: _id, editTs: _ts, edited, isMe, redacted, ...fields } = row;
  return { ...fields, edited: Boolean(edited), isMe: Boolean(isMe), redacted: Boolean(redacted) };
}
export function clampCount(limit: number | undefined, fallback: number, max: number): number {
  return Number.isSafeInteger(limit) && limit ? Math.min(max, Math.max(1, limit)) : fallback;
}

export class Journal {
  private readonly redactText: (text: string) => string;
  private readonly storage: AccountStorage;

  constructor(storage: AccountStorage, redactText: (text: string) => string = (text) => text) {
    this.redactText = redactText;
    this.storage = storage;
  }

  position(key: string): number {
    return (
      selectOne(
        this.storage.sql.exec<{ value: number }>(
          "SELECT value FROM journal_meta WHERE key = ?",
          key,
        ),
      )?.value ?? 0
    );
  }

  #next(): number {
    const value = this.position("head") + 1;
    if (!Number.isSafeInteger(value)) throw new RangeError("Journal position limit");
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO journal_meta(key,value) VALUES ('head',?)",
      value,
    );
    this.storage.sql.exec("UPDATE journal_wake SET head = ? WHERE id = 1", value);
    return value;
  }

  #find(eventId: string): Row | undefined {
    return selectOne(
      this.storage.sql.exec<Row>("SELECT " + columns + " FROM journal WHERE event_id = ?", eventId),
    );
  }

  delivery(roomId: string, eventId: string, revision: number, boundary: number, now: number) {
    const row = this.#find(eventId);
    if (
      !row ||
      row.roomId !== roomId ||
      row.rev !== revision ||
      row.redacted ||
      row.pending ||
      row.ts < boundary ||
      row.receivedAt <= now - beeperDataRetention.journalMs
    )
      return null;
    const unresolved = selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM pending_key WHERE room_id=? AND ts>=? LIMIT 1",
        roomId,
        row.ts,
      ),
    );
    return unresolved ? null : entry(row);
  }

  owner(roomId: string, eventId: string): string | undefined {
    const row = this.#find(eventId);
    return row?.roomId === roomId ? row.sender : undefined;
  }

  #expiredOrigin(roomId: string, eventId: string): boolean {
    return Boolean(
      selectOne(
        this.storage.sql.exec(
          "SELECT 1 FROM journal_expired_origin WHERE room_id=? AND event_id=?",
          roomId,
          eventId,
        ),
      ),
    );
  }

  canCacheReadback(roomId: string, eventId: string, originTs: number, now: number): boolean {
    const cutoff = now - beeperDataRetention.journalMs;
    const local = this.#find(eventId);
    return (
      !this.#expiredOrigin(roomId, eventId) &&
      originTs > cutoff &&
      (local?.roomId !== roomId || local.receivedAt > cutoff)
    );
  }

  seen(roomId: string, eventId: string, includeVerification: boolean): boolean {
    return Boolean(
      selectOne(
        this.storage.sql.exec(
          `SELECT 1 FROM event_seen WHERE room_id=? AND event_id=?
           UNION ALL SELECT 1 FROM coverage_verification WHERE ? AND room_id=? AND event_id=? LIMIT 1`,
          roomId,
          eventId,
          Number(includeVerification),
          roomId,
          eventId,
        ),
      ),
    );
  }

  markSeen(event: MatrixEnvelope, now: number, disposition: string): void {
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO event_seen(room_id,event_id,ts,disposition) VALUES(?,?,?,?)",
      event.roomId,
      event.eventId,
      now,
      disposition,
    );
  }

  rememberSource(message: JournalMessage) {
    const { roomId, eventId, sourceId, ts, replaces } = message;
    const redacted = selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM redaction_target WHERE room_id=? AND event_id IN (?,?)",
        roomId,
        eventId,
        sourceId,
      ),
    );
    if (redacted) return false;
    const data = {
      ...message,
      text: this.redactText(message.text),
      html: message.html === null ? null : this.redactText(message.html),
    };
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO journal_message_source VALUES (?,?,?,?,?,?)",
      roomId,
      eventId,
      sourceId,
      ts,
      Number(Boolean(replaces)),
      JSON.stringify(data),
    );
    const spill = selectOne(
      this.storage.sql.exec(
        "SELECT 1 FROM journal_message_source WHERE room_id=? AND original_id=? AND edited=1 LIMIT 1 OFFSET 12",
        roomId,
        eventId,
      ),
    );
    if (spill) {
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO journal_source_truncated VALUES (?,?)",
        roomId,
        eventId,
      );
      this.storage.sql.exec(
        `DELETE FROM journal_message_source WHERE rowid IN (
        SELECT rowid FROM journal_message_source WHERE room_id=? AND original_id=? AND edited=1
        ORDER BY ts DESC,source_id DESC LIMIT -1 OFFSET 12
      )`,
        roomId,
        eventId,
      );
    }
    return true;
  }

  /** Called in the same transaction as source deduplication and the staged-event checkpoint. */
  record(message: JournalMessage, receivedAt: number, now: number): void {
    const {
      eventId,
      roomId,
      sender,
      sourceId,
      replaces,
      text: originalText,
      type,
      ts,
      html: originalHtml,
      replyTo,
      attachments,
    } = message;
    const text = this.redactText(originalText);
    const html = originalHtml === null ? null : this.redactText(originalHtml);
    let old = this.#find(eventId);
    if (old && (old.roomId !== roomId || old.sender !== sender || old.redacted)) return;
    if (!replaces && this.#expiredOrigin(roomId, eventId)) return;
    if (replaces && old && old.receivedAt <= now - beeperDataRetention.journalMs) {
      // A new edit has its own receipt time even when maintenance has yet to retire its original.
      this.#evict(old, true, this.position("transfer_head"));
      this.#advanceFloor(old.rev);
      old = undefined;
    }
    if (!this.rememberSource(message)) return;
    if (old && receivedAt < old.receivedAt)
      this.storage.sql.exec(
        "UPDATE journal SET received_at=? WHERE event_id=?",
        receivedAt,
        eventId,
      );
    if (old && !old.pending && !replaces) return;
    if (
      replaces &&
      old?.editTs != null &&
      (ts < old.editTs || (ts === old.editTs && sourceId <= (old.editId ?? "")))
    )
      return;
    if (
      selectOne(
        this.storage.sql.exec(
          "SELECT 1 FROM redaction_target WHERE room_id = ? AND event_id = ?",
          roomId,
          eventId,
        ),
      )
    )
      return;
    // A duplicate content update still records the source edit ordering without publishing a new revision.
    if (
      old?.edited &&
      replaces &&
      old.type === type &&
      old.text === text &&
      old.html === html &&
      old.attachments === attachments &&
      (replyTo === null || old.replyTo === replyTo)
    ) {
      this.storage.sql.exec(
        "UPDATE journal SET edit_ts = ?, edit_id = ? WHERE event_id = ?",
        ts,
        sourceId,
        eventId,
      );
      return;
    }
    const rev = this.#next();
    if (old) {
      this.storage.sql.exec(
        `UPDATE journal SET rev=?, type=?, text=?, html=?,
        ts=CASE WHEN pending=1 THEN ? ELSE ts END, edited=?, pending=0, is_me=?,
        reply_to=COALESCE(?,reply_to), attachments=?, edit_ts=?, edit_id=? WHERE event_id=?`,
        rev,
        type,
        text,
        html,
        ts,
        Number(Boolean(replaces)),
        Number(message.isMe),
        replyTo,
        attachments,
        replaces ? ts : null,
        replaces ? sourceId : null,
        eventId,
      );
      if (!replaces) this.storage.sql.exec("DELETE FROM pending_key WHERE event_id = ?", eventId);
    } else {
      this.storage.sql.exec(
        `INSERT INTO journal (seq,rev,room_id,event_id,sender,is_me,type,text,html,
        ts,received_at,edited,reply_to,attachments,edit_ts,edit_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        rev,
        rev,
        roomId,
        eventId,
        sender,
        Number(message.isMe),
        type,
        text,
        html,
        ts,
        receivedAt,
        Number(Boolean(replaces)),
        replyTo,
        attachments,
        replaces ? ts : null,
        replaces ? sourceId : null,
      );
    }
  }

  missingRedactionBase(roomId: string, replacementId: string, now: number) {
    return selectOne(
      this.storage.sql.exec<{ event_id: string; sender: string }>(
        `SELECT j.event_id,j.sender FROM journal j
       WHERE j.room_id=? AND j.edit_id=? AND j.redacted=0 AND j.received_at>?
       AND NOT EXISTS (SELECT 1 FROM journal_expired_origin x WHERE x.room_id=j.room_id
         AND x.event_id=j.event_id)
       AND NOT EXISTS (SELECT 1 FROM journal_message_source s WHERE s.room_id=j.room_id
         AND s.original_id=j.event_id AND s.source_id<>?)
       AND NOT EXISTS (SELECT 1 FROM journal_source_truncated t WHERE t.room_id=j.room_id
         AND t.original_id=j.event_id)`,
        roomId,
        replacementId,
        now - beeperDataRetention.journalMs,
        replacementId,
      ),
    );
  }

  redact(event: MatrixEnvelope, eventId: string, now: number): void {
    const { roomId } = event;
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO redaction_target VALUES (?,?,?)",
      roomId,
      eventId,
      now,
    );
    const active = selectOne(
      this.storage.sql.exec<{ event_id: string; received_at: number }>(
        "SELECT event_id,received_at FROM journal WHERE room_id=? AND edit_id=? AND redacted=0",
        roomId,
        eventId,
      ),
    );
    this.storage.sql.exec(
      "DELETE FROM journal_message_source WHERE room_id=? AND source_id=?",
      roomId,
      eventId,
    );
    if (active) {
      const source =
        active.received_at > now - beeperDataRetention.journalMs
          ? selectOne(
              this.storage.sql.exec<{ payload: string }>(
                `SELECT payload FROM journal_message_source
         WHERE room_id=? AND original_id=? AND (edited=1 OR NOT EXISTS (
          SELECT 1 FROM journal_source_truncated WHERE room_id=? AND original_id=?
         )) ORDER BY edited DESC,ts DESC,source_id DESC LIMIT 1`,
                roomId,
                active.event_id,
                roomId,
                active.event_id,
              ),
            )
          : undefined;
      const message = source ? decodeStored<JournalMessage>(source.payload) : undefined;
      this.storage.sql.exec(
        `UPDATE journal SET rev=?,type=?,text=?,html=?,reply_to=?,attachments=?,edited=?,edit_ts=?,edit_id=?
         WHERE room_id=? AND event_id=?`,
        this.#next(),
        message?.type ?? "",
        message?.text ?? "",
        message?.html ?? null,
        message?.replyTo ?? null,
        message?.attachments ?? 0,
        Number(Boolean(message?.replaces)),
        message?.replaces ? message.ts : null,
        message?.replaces ? message.sourceId : null,
        roomId,
        active.event_id,
      );
    }
    const old = this.#find(eventId);
    if (!old || (old.roomId === roomId && !old.redacted))
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO journal_redaction_source VALUES (?,?,?,?)",
        roomId,
        eventId,
        event.eventId,
        event.originServerTs,
      );
    if (!old || old.redacted || old.roomId !== roomId) return;
    this.storage.sql.exec(
      "UPDATE journal SET rev=?, redacted=1, pending=0, text='', html=NULL WHERE event_id=?",
      this.#next(),
      eventId,
    );
    this.storage.sql.exec("DELETE FROM pending_key WHERE event_id = ?", eventId);
    this.storage.sql.exec(
      "DELETE FROM journal_message_source WHERE room_id=? AND original_id=?",
      roomId,
      eventId,
    );
    this.storage.sql.exec(
      "DELETE FROM journal_source_truncated WHERE room_id=? AND original_id=?",
      roomId,
      eventId,
    );
  }

  pending(event: MatrixEnvelope, sessionId: string, now: number, receivedAt = now): void {
    if (
      this.#find(event.eventId) ||
      selectOne(
        this.storage.sql.exec(
          "SELECT 1 FROM redaction_target WHERE room_id=? AND event_id=?",
          event.roomId,
          event.eventId,
        ),
      )
    )
      return;
    const rev = this.#next();
    this.storage.sql.exec(
      `INSERT INTO journal
      (seq,rev,room_id,event_id,sender,is_me,type,text,ts,received_at,pending)
      VALUES (?,?,?,?,?,0,'','',?,?,1)`,
      rev,
      rev,
      event.roomId,
      event.eventId,
      event.sender,
      now,
      receivedAt,
    );
    this.storage.sql.exec(
      `INSERT INTO pending_key(event_id,room_id,session_id,due_at,sender,ts)
      VALUES (?,?,?,?,?,?)`,
      event.eventId,
      event.roomId,
      sessionId,
      now + pendingCadence,
      event.sender,
      event.originServerTs,
    );
  }

  discardPending(eventId: string): void {
    this.storage.sql.exec("DELETE FROM pending_key WHERE event_id=?", eventId);
    this.storage.sql.exec("DELETE FROM journal WHERE event_id=? AND pending=1", eventId);
  }

  changes(
    input: { after: number; roomId?: string; limit?: number },
    coveredSince: number,
    now: number,
    network?: string,
  ): JournalPage {
    if (!Number.isSafeInteger(input.after) || input.after < 0)
      throw new RangeError("Invalid journal position");
    const limit = clampCount(input.limit, 200, 1_000);
    const room = input.roomId ? " AND room_id = ?" : "";
    const partition = network
      ? " AND COALESCE((SELECT network FROM rooms WHERE room_id=journal.room_id),'unknown') IN (?,'unknown','')"
      : "";
    const cutoff = now - beeperDataRetention.journalMs;
    const scope = [...(input.roomId ? [input.roomId] : []), ...(network ? [network] : [])];
    const expiredRev = this.#expiredRevision(cutoff, room + partition, scope);
    const rows = this.storage.sql.exec<Row>(
      "SELECT " +
        columns +
        " FROM journal WHERE pending=0 AND rev>? AND received_at>?" +
        room +
        partition +
        " ORDER BY rev LIMIT ?",
      input.after,
      cutoff,
      ...scope,
      limit + 1,
    );
    const { entries, more } = boundedEntries(rows, limit);
    const head = this.position("head");
    const cursor = entries.at(-1)?.rev ?? input.after;
    return {
      entries,
      more,
      cursor,
      head,
      floor: this.retentionFloor(now),
      ...(input.roomId
        ? {
            roomFloor: Math.max(
              this.position("room_floor_unknown"),
              expiredRev,
              selectOne(
                this.storage.sql.exec<{ rev: number }>(
                  "SELECT rev FROM journal_room_floor WHERE room_id=?",
                  input.roomId,
                ),
              )?.rev ?? 0,
            ),
          }
        : {}),
      ...(network && !input.roomId
        ? {
            roomFloor: Math.max(
              this.position("room_floor_unknown"),
              expiredRev,
              selectOne(
                this.storage.sql.exec<{ rev: number }>(
                  `SELECT COALESCE(MAX(f.rev),0) AS rev
          FROM journal_room_floor f LEFT JOIN rooms r USING(room_id) WHERE COALESCE(r.network,'unknown') IN (?,'unknown','')`,
                  network,
                ),
              )?.rev ?? 0,
            ),
          }
        : {}),
      scannedThrough: more ? cursor : Math.max(cursor, head),
      coveredSince,
    };
  }

  #expiredRevision(cutoff: number, scope = "", values: string[] = []): number {
    return (
      selectOne(
        this.storage.sql.exec<{ rev: number }>(
          "SELECT COALESCE(MAX(rev),0) AS rev FROM journal WHERE received_at<=?" + scope,
          cutoff,
          ...values,
        ),
      )?.rev ?? 0
    );
  }

  retentionFloor(now: number): number {
    return Math.max(
      this.position("floor"),
      this.#expiredRevision(now - beeperDataRetention.journalMs),
    );
  }

  latest(
    input: { roomId: string; limit: number; sinceMs?: number },
    coveredSince: number,
    now: number,
  ): JournalEntry[] {
    const limit = clampCount(input.limit, 1, 500);
    const rows = this.storage.sql.exec<Row>(
      "SELECT " +
        columns +
        " FROM journal WHERE pending=0 AND room_id=? AND ts>=? AND received_at>? ORDER BY ts DESC,seq DESC LIMIT ?",
      input.roomId,
      Math.max(input.sinceMs ?? 0, coveredSince),
      now - beeperDataRetention.journalMs,
      limit,
    );
    return boundedEntries(rows, limit).entries.reverse();
  }

  #advanceFloor(rev: number) {
    this.storage.sql.exec(
      "INSERT INTO journal_meta VALUES ('floor',?) ON CONFLICT (key) DO UPDATE SET value=MAX(value,excluded.value)",
      rev,
    );
  }

  #evict(
    row: Pick<Row, "seq" | "rev" | "eventId" | "roomId" | "receivedAt">,
    expired: boolean,
    transferHead: number,
  ) {
    const { sql } = this.storage;
    if (expired)
      sql.exec(
        "INSERT OR IGNORE INTO journal_expired_origin VALUES (?,?,?)",
        row.roomId,
        row.eventId,
        row.receivedAt,
      );
    sql.exec(
      `INSERT INTO journal_room_floor VALUES (?,?) ON CONFLICT(room_id)
       DO UPDATE SET rev=MAX(rev,excluded.rev)`,
      row.roomId,
      row.rev,
    );
    sql.exec("DELETE FROM pending_key WHERE event_id=?", row.eventId);
    if (row.seq <= transferHead)
      sql.exec(
        "INSERT OR REPLACE INTO journal_eviction VALUES (?,?,?)",
        row.eventId,
        row.seq,
        row.rev,
      );
    sql.exec("DELETE FROM journal_message_source WHERE original_id=?", row.eventId);
    sql.exec("DELETE FROM journal_source_truncated WHERE original_id=?", row.eventId);
    sql.exec("DELETE FROM journal WHERE seq=?", row.seq);
  }

  prune(now: number): boolean {
    const cutoff = now - beeperDataRetention.journalMs;
    const spill =
      selectOne(
        this.storage.sql.exec<{ seq: number }>(
          "SELECT seq FROM journal ORDER BY seq DESC LIMIT 1 OFFSET ?",
          beeperDataRetention.journalMaxRows,
        ),
      )?.seq ?? 0;
    const rows = [
      ...this.storage.sql.exec<Pick<Row, "seq" | "rev" | "eventId" | "roomId" | "receivedAt">>(
        `SELECT seq,rev,event_id AS eventId,room_id AS roomId,received_at AS receivedAt
         FROM journal WHERE received_at<=? OR seq<=? LIMIT 500`,
        cutoff,
        spill,
      ),
    ];
    let floor = this.position("floor");
    const transferHead = this.position("transfer_head");
    for (const row of rows) {
      this.#evict(row, row.receivedAt <= cutoff, transferHead);
      floor = Math.max(floor, row.rev);
    }
    this.#advanceFloor(floor);
    this.storage.sql.exec(
      "DELETE FROM event_seen WHERE rowid IN (SELECT rowid FROM event_seen WHERE ts<? LIMIT 1000)",
      cutoff,
    );
    this.storage.sql.exec(
      `DELETE FROM journal_redaction_source WHERE (room_id,event_id) IN
       (SELECT room_id,event_id FROM redaction_target WHERE at<? LIMIT 500)`,
      cutoff,
    );
    this.storage.sql.exec(
      "DELETE FROM redaction_target WHERE rowid IN (SELECT rowid FROM redaction_target WHERE at<? LIMIT 500)",
      cutoff,
    );
    return rows.length === 500;
  }
}

function boundedEntries(rows: Iterable<Row>, limit: number) {
  let bytes = 0;
  const entries: JournalEntry[] = [];
  for (const row of rows) {
    const dto = entry(row);
    const size = new TextEncoder().encode(JSON.stringify(dto)).length;
    if (entries.length && (entries.length >= limit || bytes + size > pageBytes))
      return { entries, more: true };
    entries.push(dto);
    bytes += size;
  }
  return { entries, more: false };
}
