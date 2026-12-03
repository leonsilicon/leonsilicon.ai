import {
  beeperDataRetention,
  isDeadline,
  isRecord,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { OlmMachine } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import { encodeKey } from "@-/com.npmjs.react-native-indexeddb-sqlite";
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types/index.ts";
import type { CryptoStorage } from "#crypto-device";
import { loadMatrixCrypto } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";

export const storeName = "crypto";
const database = storeName + "::matrix-sdk-crypto";
const schemaVersion = 107;
const inbound = "inbound_group_sessions3";
const outbound = "outbound_group_sessions";
const separator = "\u001d";
const batchSize = 24;

export interface KeyRetentionOptions {
  now?: number;
  retentionMs?: number;
  /** Timestamp of a still-retained event waiting on an exact session. */
  pendingSince?: (roomId: string, sessionId: string) => number | undefined;
  limit?: number;
  deadlineAt?: number;
}

export interface KeyRetentionStats {
  windowMs: number;
  indexed: number;
  checked: number;
  removed: number;
  protected: number;
  more: boolean;
}

interface AgeRecord extends Record<string, SqlStorageValue> {
  primary_key: string;
  room_id: string;
  session_id: string;
  store: number;
}

export function roomStores(sql: SqlStorage) {
  const { schema } = sql
    .exec<{ schema: string }>("SELECT schema FROM idb_database WHERE name = ?", database)
    .one();
  const layout: unknown = JSON.parse(schema);
  if (isRecord(layout) && layout.version === schemaVersion && Array.isArray(layout.stores)) {
    const stores: unknown[] = layout.stores;
    const id = (name: string) => {
      for (const store of stores) {
        if (
          isRecord(store) &&
          store.name === name &&
          typeof store.id === "number" &&
          store.keyPath === null &&
          store.autoIncrement === false
        )
          return store.id;
      }
    };
    const incoming = id(inbound);
    const outgoing = id(outbound);
    if (incoming !== undefined && outgoing !== undefined)
      return { inbound: incoming, outbound: outgoing };
  }
  throw new Error("Unsupported Matrix crypto store schema");
}

type RoomStores = ReturnType<typeof roomStores>;

export function initializeRoomKeyAges(storage: CryptoStorage, stores: RoomStores) {
  storage.transactionSync(() => {
    const { sql } = storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS room_key_age (
      store INTEGER NOT NULL, primary_key TEXT NOT NULL, room_id TEXT NOT NULL, session_id TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, backup_verified INTEGER NOT NULL DEFAULT 0,
      next_check_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (store, primary_key)
    ) WITHOUT ROWID`);
    sql.exec("CREATE INDEX IF NOT EXISTS room_key_expiry ON room_key_age (last_used_at)");
    sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_age_progress (
      store INTEGER PRIMARY KEY, last_key TEXT NOT NULL, done INTEGER NOT NULL
    ) WITHOUT ROWID`);
    const now = Date.now();
    backfill(sql, stores.inbound, batchSize, now, false);
    backfill(sql, stores.outbound, batchSize, now, true);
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

export function recordRoomKey(
  sql: SqlStorage,
  store: number,
  key: string,
  now: number,
  outgoing: boolean,
) {
  const ids =
    outgoing && key.startsWith("s!")
      ? { roomId: key.slice(1), sessionId: "" }
      : decodePrimaryKey(key);
  if (ids === null) return;
  sql.exec(
    `INSERT INTO room_key_age (store, primary_key, room_id, session_id, first_seen_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(store, primary_key) DO NOTHING`,
    store,
    key,
    ids.roomId,
    ids.sessionId,
    now,
    now,
  );
}

export function markRoomKeyUsed(
  sql: SqlStorage,
  store: number,
  roomId: string,
  sessionId: string,
  at: number,
) {
  if (at > Date.now()) return;
  sql.exec(
    "UPDATE room_key_age SET last_used_at = MAX(last_used_at, ?) WHERE store = ? AND primary_key = ?",
    at,
    store,
    sessionId ? keyFor(roomId, sessionId) : encodeKey(roomId),
  );
}

function backfill(sql: SqlStorage, store: number, limit: number, now: number, outgoing: boolean) {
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
      recordRoomKey(sql, store, key, now, outgoing);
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
      if (
        db.version === schemaVersion &&
        db.objectStoreNames.contains(inbound) &&
        db.objectStoreNames.contains(outbound)
      )
        resolve(db);
      else {
        db.close();
        reject(new Error("Unsupported Matrix crypto store schema"));
      }
    };
  });
}

function removeKey(db: IDBDatabase, store: string, primary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Matrix key eviction transaction aborted"));
    tx.objectStore(store).delete(primary.slice(1));
  });
}

export async function pruneRoomStore(
  machine: OlmMachine,
  factory: IDBFactory,
  stores: RoomStores,
  storage: CryptoStorage,
  {
    now = Date.now(),
    retentionMs = beeperDataRetention.journalMs,
    limit = batchSize,
    deadlineAt = Date.now() + 10_000,
    pendingSince,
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
  const { sql } = storage;
  const incoming = storage.transactionSync(() => backfill(sql, stores.inbound, limit, now, false));
  const outgoing = storage.transactionSync(() => backfill(sql, stores.outbound, limit, now, true));
  const stats: KeyRetentionStats = {
    windowMs: retentionMs,
    indexed: incoming.indexed + outgoing.indexed,
    more: incoming.more || outgoing.more,
    checked: 0,
    removed: 0,
    protected: 0,
  };
  const cutoff = now - retentionMs;
  const candidates = sql
    .exec<AgeRecord>(
      `SELECT store, primary_key, room_id, session_id FROM room_key_age
       WHERE last_used_at <= ? ORDER BY last_used_at LIMIT ?`,
      cutoff,
      limit + 1,
    )
    .toArray();
  if (!candidates.length) return stats;
  stats.more ||= candidates.length > limit;
  const db = await openStore(factory);
  try {
    for (const { store, room_id: room, session_id: session, primary_key: key } of candidates.slice(
      0,
      limit,
    )) {
      if (Date.now() >= deadlineAt) {
        stats.more = true;
        break;
      }
      stats.checked++;
      if (store === stores.inbound) {
        const pending = pendingSince?.(room, session);
        if (pending !== undefined && pending > cutoff) {
          markRoomKeyUsed(sql, store, room, session, pending);
          stats.protected++;
          continue;
        }
        await removeKey(db, inbound, key);
      } else {
        const c = loadMatrixCrypto();
        using roomId = new c.RoomId(room);
        // Invalidate the SDK's warm copy before deleting its persistent row.
        await machine.invalidateGroupSession(roomId);
        await removeKey(db, outbound, key);
        storage.transactionSync(() => {
          sql.exec("DELETE FROM beeper_crypto_room WHERE room_id = ?", room);
          sql.exec("DELETE FROM beeper_crypto_share WHERE room_id = ?", room);
        });
      }
      stats.removed++;
    }
  } finally {
    db.close();
  }
  return stats;
}
