import { createHash } from "node:crypto";
import {
  beeperDataRetention,
  isRecord,
  type JsonObject,
  type UploadReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { InboxToolError } from "#args";
import type { InboxDatabase } from "#ports";

export const retryWindowMs = 30 * 60_000;
export const derivedWindowMs = 15 * 60_000;
export type SendKind = "text" | "file" | "reaction";
export type SendStatus = "pending" | "sent" | "failed" | "unknown";
export type SendRecord = {
  key: string;
  derived: number;
  room_id: string;
  kind: SendKind;
  payload_hash: string;
  txn_id: string;
  status: SendStatus;
  event_id: string | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
};

type SendAttempt = {
  key: string;
  device_id: string;
  phase: "reserved" | "prepared" | "put" | "finished";
  event_type: string | null;
  wire_payload: string | null;
  media_ref: string | null;
  membership_digest: string | null;
  first_put_at: number | null;
};

export type FrozenSend = {
  eventType: string;
  content: JsonObject;
  policy: string;
  mediaRef: string | null;
};
export interface Reservation {
  row: SendRecord;
  attempt: SendAttempt | null;
  deduplicated: boolean;
}

export function payloadHash(...parts: string[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part.length + ":" + part);
  return hash.digest("hex");
}

export function txnIdFor(key: string, generation = 0) {
  const digest = createHash("sha256")
    .update(generation + ":" + key)
    .digest("base64url");
  return (generation ? "bi" + generation + "." : "bi") + digest.slice(0, 26);
}

export function keyFor(explicit: string | undefined, room: string, kind: SendKind, hash: string) {
  if (explicit === undefined) return "h:" + room + ":" + kind + ":" + hash;
  const value = explicit.trim();
  if (!/^[\w.:@!#+=-]{1,128}$/.test(value)) {
    throw new InboxToolError(
      "bad_argument",
      "idempotency_key must be 1-128 characters of letters, digits and . : @ ! # + = _ -",
    );
  }
  return "k2:" + JSON.stringify([room, value]);
}

function unknownDelivery(row: SendRecord) {
  return new InboxToolError(
    "delivery_unknown",
    "An earlier attempt may have been delivered. Check list_messages or have the original device reconcile it.",
    { txn_id: row.txn_id, status: row.status },
  );
}

/** One account owns this schema. It uses the existing Go sends columns for import/export. */
export class SendLedger {
  private readonly db: InboxDatabase;

  constructor(db: InboxDatabase) {
    this.db = db;
    db.transactionSync(() => {
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_send_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)",
      );
      const [version] = db.sql.exec<{ version: number }>(
        "SELECT version FROM inbox_send_schema WHERE id = 1",
      );
      if (version && version.version !== 1) throw new Error("unsupported send ledger version");
      db.sql.exec("INSERT OR IGNORE INTO inbox_send_schema VALUES (1, 1)");
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS sends (key TEXT PRIMARY KEY, derived INTEGER NOT NULL, room_id TEXT NOT NULL, kind TEXT NOT NULL, payload_hash TEXT NOT NULL, txn_id TEXT NOT NULL, status TEXT NOT NULL, event_id TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
      );
      db.sql.exec(
        "CREATE INDEX IF NOT EXISTS sends_content ON sends (room_id, kind, payload_hash, created_at DESC)",
      );
      db.sql.exec("CREATE INDEX IF NOT EXISTS sends_time ON sends (updated_at)");
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS send_attempt (key TEXT PRIMARY KEY, device_id TEXT NOT NULL, phase TEXT NOT NULL, event_type TEXT, wire_payload TEXT, media_ref TEXT, membership_digest TEXT, first_put_at INTEGER)",
      );
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_send_alias (key TEXT PRIMARY KEY, send_key TEXT NOT NULL)",
      );
      db.sql.exec(
        "CREATE INDEX IF NOT EXISTS inbox_send_alias_source ON inbox_send_alias (send_key)",
      );
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_send_derived_alias (key TEXT PRIMARY KEY, send_key TEXT NOT NULL)",
      );
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_send_media (id TEXT, principal_hash TEXT, filename TEXT NOT NULL, content_type TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (id, principal_hash))",
      );
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_scoped_send (key TEXT PRIMARY KEY, scope TEXT NOT NULL, digest TEXT NOT NULL, generation INTEGER NOT NULL, at INTEGER NOT NULL)",
      );
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS inbox_codex_intent (key TEXT PRIMARY KEY, team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL)",
      );
    });
  }

  get(key: string) {
    const [row] = this.db.sql.exec<SendRecord>("SELECT * FROM sends WHERE key = ?", key);
    return row ?? null;
  }

  private attempt(key: string) {
    const [row] = this.db.sql.exec<SendAttempt>("SELECT * FROM send_attempt WHERE key = ?", key);
    return row ?? null;
  }

  rememberCodex(
    roomId: string,
    explicit: string,
    team: string,
    channel: string,
    root: string,
    digest: string,
    at: number,
  ) {
    const key = keyFor(explicit, roomId, "text", digest);
    const [record] = this.db.sql.exec<{
      team: string;
      channel: string;
      root: string;
      digest: string;
    }>("SELECT team, channel, root, digest FROM inbox_codex_intent WHERE key = ?", key);
    if (
      record &&
      (record.team !== team ||
        record.channel !== channel ||
        record.root !== root ||
        record.digest !== digest)
    ) {
      throw new InboxToolError(
        "bad_argument",
        "the idempotency key already names another Codex intent",
      );
    }
    if (!record) {
      this.db.sql.exec(
        "INSERT INTO inbox_codex_intent VALUES (?, ?, ?, ?, ?, ?)",
        key,
        team,
        channel,
        root,
        digest,
        at,
      );
    }
  }

  codexReceipt(roomId: string, explicit: string, team: string, channel: string, root: string) {
    const key = keyFor(explicit, roomId, "text", "");
    const [record] = this.db.sql.exec<SendRecord>(
      "SELECT s.* FROM inbox_codex_intent i LEFT JOIN inbox_send_alias a ON i.key = a.key JOIN sends s ON s.key = COALESCE(a.send_key, i.key) WHERE i.key IN (?,?) AND s.room_id = ? AND i.team = ? AND i.channel = ? AND i.root = ? AND i.digest = s.payload_hash AND s.status = 'sent'",
      key,
      "k:" + roomId + ":" + explicit.trim(),
      roomId,
      team,
      channel,
      root,
    );
    return record ?? null;
  }

  scopedIntent(
    room: string,
    explicit: string,
    scope: string,
    digest: string,
    generation: number,
    at?: number,
  ) {
    const key = keyFor(explicit, room, "text", digest);
    const [binding] = this.db.sql.exec<{ scope: string; digest: string; generation: number }>(
      "SELECT scope,digest,generation FROM inbox_scoped_send WHERE key=?",
      key,
    );
    const legacy = "k:" + room + ":" + explicit.trim();
    const [row] = this.db.sql.exec<SendRecord>(
      `SELECT s.* FROM sends s LEFT JOIN inbox_send_alias a ON s.key=a.send_key
       WHERE s.room_id=? AND (s.key IN (?,?) OR a.key IN (?,?)) LIMIT 1`,
      room,
      key,
      legacy,
      key,
      legacy,
    );
    if (at !== undefined && !binding && !row) {
      this.db.sql.exec(
        "INSERT INTO inbox_scoped_send VALUES (?,?,?,?,?)",
        key,
        scope,
        digest,
        generation,
        at,
      );
      return { state: "unresolved" } as const;
    }
    if (!binding) {
      if (row && at !== undefined)
        throw new InboxToolError("refused", "The operation key has no exact scoped receipt");
      return { state: row ? "unresolved" : "absent" } as const;
    }
    if (binding.scope !== scope || binding.digest !== digest || binding.generation !== generation) {
      if (at !== undefined) throw new InboxToolError("refused", "The scoped operation changed");
      return { state: "unresolved" } as const;
    }
    if (row?.status !== "sent" || !row.event_id || row.payload_hash !== digest)
      return { state: "unresolved" } as const;
    return {
      state: "sent",
      receipt: {
        status: "sent",
        room_id: row.room_id,
        event_id: row.event_id,
        txn_id: row.txn_id,
        deduplicated: true,
        bridge_status: { status: "not_observed" },
      },
    } as const;
  }

  find(room: string, kind: SendKind, hash: string, explicit: string | undefined, now: number) {
    const key = keyFor(explicit, room, kind, hash);
    const legacy = explicit === undefined ? key : "k:" + room + ":" + explicit.trim();
    const [rowByKey] = this.db.sql.exec<SendRecord>(
      `SELECT s.* FROM sends s LEFT JOIN inbox_send_alias a ON s.key=a.send_key
        WHERE s.room_id=? AND (s.key IN (?,?) OR a.key IN (?,?))
        ORDER BY CASE WHEN s.key=? OR a.key=? THEN 0 ELSE 1 END LIMIT 1`,
      room,
      key,
      legacy,
      key,
      legacy,
      key,
      key,
    );
    let row = rowByKey;
    if (row && (row.payload_hash !== hash || row.kind !== kind)) {
      throw new InboxToolError(
        "bad_argument",
        "this idempotency_key was already used for different content; use a new key",
      );
    }
    if (
      !row ||
      (explicit === undefined &&
        row.created_at < now - derivedWindowMs &&
        row.status !== "pending" &&
        row.status !== "unknown")
    ) {
      const [recent] = this.db.sql.exec<SendRecord>(
        "SELECT * FROM sends WHERE room_id = ? AND kind = ? AND payload_hash = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
        room,
        kind,
        hash,
        now - derivedWindowMs,
      );
      row = recent;
    }
    return row ?? null;
  }

  reserve(input: {
    room: string;
    kind: SendKind;
    hash: string;
    explicit?: string;
    deviceId: string;
    now: number;
  }): Reservation {
    const { room, kind, hash, explicit, deviceId, now } = input;
    const key = keyFor(explicit, room, kind, hash);
    return this.db.transactionSync(() => {
      const existing = this.find(room, kind, hash, explicit, now);
      if (existing) {
        const attempt = this.attempt(existing.key);
        if (existing.key !== key && explicit !== undefined) {
          this.db.sql.exec(
            "INSERT OR IGNORE INTO inbox_send_alias VALUES (?, ?)",
            key,
            existing.key,
          );
        }
        if (
          existing.key !== key &&
          explicit === undefined &&
          existing.created_at >= now - derivedWindowMs
        )
          this.db.sql.exec(
            "INSERT OR REPLACE INTO inbox_send_derived_alias VALUES (?,?)",
            key,
            existing.key,
          );
        if (existing.status === "sent" && existing.event_id) {
          return { row: existing, attempt, deduplicated: true };
        }
        if (
          (existing.status === "pending" || existing.status === "unknown") &&
          (!attempt ||
            attempt.device_id !== deviceId ||
            now - (attempt.first_put_at ?? existing.updated_at) > retryWindowMs ||
            (attempt.first_put_at !== null && !attempt.wire_payload))
        ) {
          throw unknownDelivery(existing);
        }
        this.db.sql.exec(
          "UPDATE sends SET attempts = attempts + 1, updated_at = ?, status = 'pending', error = NULL WHERE key = ?",
          now,
          existing.key,
        );
        if (
          !attempt ||
          (existing.status === "failed" &&
            attempt.first_put_at === null &&
            attempt.device_id !== deviceId)
        ) {
          this.db.sql.exec(
            "INSERT OR REPLACE INTO send_attempt (key, device_id, phase) VALUES (?, ?, 'reserved')",
            existing.key,
            deviceId,
          );
        }
        return {
          row: this.get(existing.key)!,
          attempt: this.attempt(existing.key),
          deduplicated: false,
        };
      }
      const prior = this.get(key);
      const retired = prior
        ? [prior]
        : [
            ...this.db.sql.exec<SendRecord>(
              "SELECT * FROM sends WHERE room_id = ? AND kind = ? AND payload_hash = ? AND derived = 1 AND key GLOB ? ORDER BY created_at DESC LIMIT 1",
              room,
              kind,
              hash,
              "h:*#retired@*",
            ),
          ];
      const generation = retired[0]
        ? Number(/^bi(\d+)\./.exec(retired[0].txn_id)?.[1] ?? 0) + 1
        : 0;
      if (prior) {
        const retiredKey = key + "#retired@" + now;
        this.db.sql.exec("UPDATE sends SET key = ? WHERE key = ?", retiredKey, key);
        this.db.sql.exec("UPDATE send_attempt SET key = ? WHERE key = ?", retiredKey, key);
        this.db.sql.exec(
          "UPDATE inbox_send_alias SET send_key = ? WHERE send_key = ?",
          retiredKey,
          key,
        );
        this.db.sql.exec(
          "UPDATE inbox_send_derived_alias SET send_key=? WHERE send_key=?",
          retiredKey,
          key,
        );
      }
      this.db.sql.exec(
        "INSERT INTO sends (key, derived, room_id, kind, payload_hash, txn_id, status, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)",
        key,
        explicit === undefined ? 1 : 0,
        room,
        kind,
        hash,
        txnIdFor(key, generation),
        now,
        now,
      );
      this.db.sql.exec(
        "INSERT INTO send_attempt (key, device_id, phase) VALUES (?, ?, 'reserved')",
        key,
        deviceId,
      );
      return { row: this.get(key)!, attempt: this.attempt(key), deduplicated: false };
    });
  }

  frozen(reservation: Reservation): FrozenSend | null {
    const attempt = reservation.attempt;
    if (!attempt?.wire_payload || !attempt.event_type || !attempt.membership_digest) return null;
    const content: unknown = JSON.parse(attempt.wire_payload);
    if (!isRecord(content)) throw unknownDelivery(reservation.row);
    return {
      eventType: attempt.event_type,
      content: content as JsonObject,
      policy: attempt.membership_digest,
      mediaRef: attempt.media_ref,
    };
  }

  prepare(key: string, wire: FrozenSend) {
    this.db.sql.exec(
      "UPDATE send_attempt SET phase = 'prepared', event_type = ?, wire_payload = ?, media_ref = ?, membership_digest = ? WHERE key = ? AND first_put_at IS NULL",
      wire.eventType,
      JSON.stringify(wire.content),
      wire.mediaRef,
      wire.policy,
      key,
    );
  }

  dispatched(key: string, now: number) {
    this.db.sql.exec(
      "UPDATE send_attempt SET phase = 'put', first_put_at = COALESCE(first_put_at, ?) WHERE key = ?",
      now,
      key,
    );
  }

  finish(
    key: string,
    status: Exclude<SendStatus, "pending">,
    now: number,
    eventId: string | null,
    reason: string | null,
  ) {
    this.db.transactionSync(() => {
      this.db.sql.exec(
        "UPDATE sends SET status = ?, updated_at = ?, event_id = ?, error = ? WHERE key = ?",
        status,
        now,
        eventId,
        reason,
        key,
      );
      if (status !== "unknown") {
        this.db.sql.exec(
          "UPDATE send_attempt SET phase = 'finished', wire_payload = NULL, first_put_at = CASE WHEN ? = 'failed' THEN NULL ELSE first_put_at END WHERE key = ?",
          status,
          key,
        );
      }
    });
  }

  rememberUpload(info: UploadReceipt, capability: string) {
    this.db.sql.exec(
      "INSERT OR IGNORE INTO inbox_send_media VALUES (?, ?, ?, ?, ?, ?, ?)",
      info.upload_id,
      payloadHash(capability),
      info.filename,
      info.content_type,
      info.bytes,
      info.sha256,
      info.expires_at,
    );
  }

  rememberedUpload(upload_id: string, capability: string): UploadReceipt | null {
    if (!capability) return null;
    const [row] = this.db.sql.exec<Omit<UploadReceipt, "upload_id">>(
      "SELECT filename, content_type, bytes, sha256, expires_at FROM inbox_send_media WHERE id = ? AND principal_hash = ?",
      upload_id,
      payloadHash(capability),
    );
    return row ? { upload_id, ...row } : null;
  }

  recent(limit = 20) {
    return Array.from(
      this.db.sql.exec<SendRecord>(
        "SELECT * FROM sends ORDER BY updated_at DESC LIMIT ?",
        Math.min(100, Math.max(1, limit)),
      ),
    );
  }

  ambiguousOperations() {
    return Array.from(
      this.db.sql.exec<{ txn_id: string }>(
        "SELECT txn_id FROM sends WHERE status IN ('pending', 'unknown') LIMIT 1000",
      ),
      (row) => row.txn_id,
    );
  }

  unsettled(txnId: string, deviceId: string): Reservation | null {
    const rows = [
      ...this.db.sql.exec<SendRecord>(
        "SELECT * FROM sends WHERE txn_id=? AND status IN ('pending','unknown') LIMIT 2",
        txnId,
      ),
    ];
    if (rows.length !== 1) return null;
    const row = rows[0];
    const attempt = this.attempt(row.key);
    return attempt?.device_id === deviceId ? { row, attempt, deduplicated: false } : null;
  }

  retireUnstarted(deviceId: string, now: number) {
    const rows = [
      ...this.db.sql.exec<{ key: string }>(
        `SELECT s.key FROM sends s JOIN send_attempt a USING(key) WHERE s.status='pending'
       AND a.device_id=? AND a.phase IN ('reserved','prepared') AND a.first_put_at IS NULL
       ORDER BY s.created_at LIMIT 100`,
        deviceId,
      ),
    ];
    for (const { key } of rows) this.finish(key, "failed", now, null, "fenced_before_put");
  }

  prune(now: number) {
    this.db.sql.exec(
      "DELETE FROM inbox_scoped_send WHERE rowid IN (SELECT rowid FROM inbox_scoped_send WHERE at<? LIMIT 500)",
      now - beeperDataRetention.journalMs,
    );
    const cutoff = now - beeperDataRetention.sendLedgerMs;
    this.db.transactionSync(() => {
      this.db.sql.exec(
        "DELETE FROM inbox_send_derived_alias WHERE send_key NOT IN (SELECT key FROM sends WHERE created_at >= ?)",
        now - derivedWindowMs,
      );
      this.db.sql.exec(
        "DELETE FROM inbox_send_alias WHERE send_key IN (SELECT key FROM sends WHERE updated_at < ? AND status IN ('sent','failed'))",
        cutoff,
      );
      this.db.sql.exec(
        "DELETE FROM send_attempt WHERE key IN (SELECT key FROM sends WHERE updated_at < ? AND status IN ('sent','failed'))",
        cutoff,
      );
      this.db.sql.exec(
        "DELETE FROM sends WHERE updated_at < ? AND status IN ('sent','failed')",
        cutoff,
      );
      this.db.sql.exec("DELETE FROM inbox_send_media WHERE expires_at < ?", cutoff);
      this.db.sql.exec("DELETE FROM inbox_codex_intent WHERE at < ?", cutoff);
    });
  }
}
