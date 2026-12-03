import {
  beeperDataRetention,
  boundedRetryAt,
  isDeadline,
  isRecord,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { OlmMachine } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import { encodeKey } from "@-/com.npmjs.react-native-indexeddb-sqlite";
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types/index.ts";
import type { CryptoStorage } from "#crypto-device";
import { backupSessionPath, isCurrentBackup, readBackupSession } from "#backup";

export const storeName = "crypto";
const database = storeName + "::matrix-sdk-crypto";
const schemaVersion = 107;
const inbound = "inbound_group_sessions3";
const separator = "\u001d";
const retryMs = 86_400_000;
const batchSize = 24;

export interface KeyRetentionOptions {
  now?: number;
  retentionMs?: number;
  /** Caller supplies the account's pending-key check under the same serial executor. */
  protectedSession?: (roomId: string, sessionId: string) => boolean;
  limit?: number;
  deadlineAt?: number;
}

export interface KeyRetentionStats {
  windowMs: number;
  indexed: number;
  checked: number;
  removed: number;
  protected: number;
  unverified: number;
  unavailable: number;
  more: boolean;
}

interface AgeRecord extends Record<string, SqlStorageValue> {
  primary_key: string;
  room_id: string;
  session_id: string;
  last_used_at: number;
}

export function inboundStore(sql: SqlStorage): number {
  const { schema } = sql
    .exec<{ schema: string }>("SELECT schema FROM idb_database WHERE name = ?", database)
    .one();
  const layout: unknown = JSON.parse(schema);
  if (isRecord(layout) && layout.version === schemaVersion && Array.isArray(layout.stores)) {
    for (const store of layout.stores) {
      if (
        isRecord(store) &&
        store.name === inbound &&
        typeof store.id === "number" &&
        store.keyPath === null &&
        store.autoIncrement === false
      )
        return store.id;
    }
  }
  throw new Error("Unsupported Matrix crypto store schema");
}

export function initializeRoomKeyAges(storage: CryptoStorage, store: number) {
  storage.transactionSync(() => {
    const { sql } = storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS room_key_age (
      store INTEGER NOT NULL, primary_key TEXT NOT NULL, room_id TEXT NOT NULL, session_id TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, backup_verified INTEGER NOT NULL DEFAULT 0,
      next_check_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (store, primary_key)
    ) WITHOUT ROWID`);
    sql.exec(
      "CREATE INDEX IF NOT EXISTS beeper_crypto_key_due ON room_key_age (store, next_check_at, last_used_at)",
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_age_progress (
      store INTEGER PRIMARY KEY, last_key TEXT NOT NULL, done INTEGER NOT NULL
    ) WITHOUT ROWID`);
    backfill(sql, store, batchSize, Date.now());
  });
}

function keyFor(roomId: string, sessionId: string) {
  return encodeKey(roomId.replaceAll(separator, "\u001e" + separator) + separator + sessionId);
}

function decodePrimaryKey(encoded: string) {
  // oxlint-disable-next-line eslint/no-control-regex -- The audited SDK key delimiter is U+001D.
  const match = /^(s!.+)\u001d([A-Za-z0-9+/]{43})$/s.exec(encoded);
  if (!match) return null;
  const part = match[1].slice(1);
  if (part.replaceAll("\u001e" + separator, "").includes(separator)) return null;
  return { roomId: part.replaceAll("\u001e" + separator, separator), sessionId: match[2] };
}

export function recordRoomKey(sql: SqlStorage, store: number, key: string, now: number) {
  const ids = decodePrimaryKey(key);
  if (!ids) return;
  sql.exec(
    `INSERT INTO room_key_age (store, primary_key, room_id, session_id, first_seen_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(store, primary_key) DO UPDATE SET last_used_at = excluded.last_used_at,
      backup_verified = 0, next_check_at = 0`,
    store,
    key,
    ids.roomId,
    ids.sessionId,
    now,
    now,
  );
}

export function markRoomKeyUsed(sql: SqlStorage, store: number, roomId: string, sessionId: string) {
  sql.exec(
    "UPDATE room_key_age SET last_used_at = ? WHERE store = ? AND primary_key = ?",
    Date.now(),
    store,
    keyFor(roomId, sessionId),
  );
}

function backfill(sql: SqlStorage, store: number, limit: number, now: number) {
  const progress = sql
    .exec<{ last_key: string; done: number }>(
      "SELECT last_key, done FROM beeper_crypto_age_progress WHERE store = ?",
      store,
    )
    .toArray()[0];
  if (progress?.done) return { indexed: 0, more: false };

  const keys = sql
    .exec<{ key: string }>(
      "SELECT key FROM idb_record WHERE store = ? AND key > ? ORDER BY key LIMIT ?",
      store,
      progress?.last_key ?? "",
      limit,
    )
    .toArray();
  const last = keys.at(-1)?.key ?? progress?.last_key ?? "";
  const more = keys.length === limit;
  for (const { key } of keys) {
    if (
      !sql
        .exec("SELECT 1 FROM room_key_age WHERE store = ? AND primary_key = ?", store, key)
        .toArray().length
    )
      recordRoomKey(sql, store, key, now);
  }
  sql.exec(
    "INSERT OR REPLACE INTO beeper_crypto_age_progress VALUES (?, ?, ?)",
    store,
    last,
    Number(!more),
  );
  return { indexed: keys.length, more };
}

function openStore(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(database);
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (db.version === schemaVersion && db.objectStoreNames.contains(inbound)) resolve(db);
      else {
        db.close();
        reject(new Error("Unsupported Matrix crypto store schema"));
      }
    };
  });
}

function readKey(db: IDBDatabase, primary: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(inbound).objectStore(inbound).get(primary.slice(1));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function removeKey(db: IDBDatabase, primary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(inbound, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Matrix key eviction transaction aborted"));
    tx.objectStore(inbound).delete(primary.slice(1));
  });
}

/** Compare the exported session with the schema 107 unencrypted vodozemac pickle. */
function matchesSession(
  value: unknown,
  roomId: string,
  remote: NonNullable<Awaited<ReturnType<typeof readBackupSession>>>,
) {
  if (
    !isRecord(value) ||
    typeof value.pickled_session !== "string" ||
    value.pickled_session.length > 65_536
  )
    return false;
  // The pinned SDK serializes the unencrypted pickle as base64 JSON.
  let stored: unknown;
  try {
    const bytes = Uint8Array.from(atob(value.pickled_session), (char) => char.charCodeAt(0));
    stored = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return false;
  }
  if (
    !isRecord(stored) ||
    stored.room_id !== roomId ||
    stored.sender_key !== remote.session.sender_key ||
    !isRecord(stored.signing_key) ||
    !isRecord(remote.session.sender_claimed_keys) ||
    stored.signing_key.ed25519 !== remote.session.sender_claimed_keys.ed25519
  )
    return false;
  const pickle = isRecord(stored.pickle) ? stored.pickle : null;
  const ratchet = pickle && isRecord(pickle.initial_ratchet) ? pickle.initial_ratchet : null;
  if (!ratchet || ratchet.counter !== remote.index || remote.reportedIndex !== remote.index)
    return false;
  const bytes = ratchet.inner;
  return (
    Array.isArray(bytes) &&
    bytes.length === 128 &&
    remote.exported.subarray(5, 133).every((byte, offset) => byte === bytes[offset])
  );
}

export async function pruneRoomStore(
  machine: OlmMachine,
  factory: IDBFactory,
  store: number,
  storage: CryptoStorage,
  send: MatrixTransport["request"],
  {
    now = Date.now(),
    retentionMs = beeperDataRetention.journalMs,
    limit = batchSize,
    deadlineAt = Date.now() + 10_000,
    protectedSession,
  }: KeyRetentionOptions = {},
): Promise<KeyRetentionStats> {
  if (
    !isDeadline(now) ||
    !isDeadline(retentionMs) ||
    !isDeadline(deadlineAt) ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    limit > batchSize
  )
    throw new Error("Invalid Matrix key retention budget");
  const sql = storage.sql;
  const { indexed, more } = storage.transactionSync(() => backfill(sql, store, limit, now));
  const stats: KeyRetentionStats = {
    windowMs: retentionMs,
    indexed,
    more,
    checked: 0,
    removed: 0,
    protected: 0,
    unverified: 0,
    unavailable: 0,
  };
  const candidates = sql
    .exec<AgeRecord>(
      `SELECT primary_key, room_id, session_id, last_used_at
    FROM room_key_age WHERE store = ? AND next_check_at <= ? AND last_used_at <= ?
    ORDER BY next_check_at, last_used_at LIMIT ?`,
      store,
      now,
      now - retentionMs,
      limit + 1,
    )
    .toArray();
  if (!candidates.length) return stats;
  stats.more ||= candidates.length > limit;
  const retryAt = boundedRetryAt({ now, fallbackMs: retryMs, maxMs: retryMs });
  const defer = (entry: AgeRecord) =>
    sql.exec(
      "UPDATE room_key_age SET next_check_at = ? WHERE store = ? AND primary_key = ?",
      retryAt,
      store,
      entry.primary_key,
    );

  using backup = await machine.getBackupKeys();
  using key = backup.decryptionKey;
  const version = backup.backupVersion;
  const current = key && version && (await isCurrentBackup(send, key, version).catch(() => false));
  const db = await openStore(factory);
  try {
    for (const entry of candidates.slice(0, limit)) {
      if (Date.now() >= deadlineAt) {
        stats.more = true;
        break;
      }
      const { room_id: room, session_id: session, primary_key: primary } = entry;
      stats.checked++;
      if (
        protectedSession?.(room, session) ||
        sql
          .exec(
            `SELECT 1 FROM beeper_crypto_room WHERE room_id = ? AND session_id = ?
         UNION ALL SELECT 1 FROM beeper_crypto_share WHERE room_id = ? LIMIT 1`,
            room,
            session,
            room,
          )
          .toArray().length
      ) {
        stats.protected++;
        defer(entry);
        continue;
      }
      if (!current || !key || !version) {
        stats.unavailable++;
        defer(entry);
        continue;
      }
      let remote: Awaited<ReturnType<typeof readBackupSession>>;
      try {
        remote = await readBackupSession(key, session, () =>
          send("GET", backupSessionPath(room, session, version)),
        );
      } catch {
        stats.unavailable++;
        defer(entry);
        continue;
      }
      if (!remote || !matchesSession(await readKey(db, primary), room, remote)) {
        stats.unverified++;
        defer(entry);
        continue;
      }
      if (protectedSession?.(room, session)) {
        stats.protected++;
        defer(entry);
        continue;
      }
      sql.exec(
        "UPDATE room_key_age SET backup_verified = 1 WHERE store = ? AND primary_key = ?",
        store,
        primary,
      );
      await removeKey(db, primary);
      stats.removed++;
    }
  } finally {
    db.close();
  }
  return stats;
}
