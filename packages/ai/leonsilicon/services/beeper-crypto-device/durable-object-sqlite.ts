import type { SyncSqlite } from "@-/com.npmjs.react-native-indexeddb-sqlite";
import { recordRoomKey, type roomStores } from "#room-store";
import type { CryptoStorage } from "#crypto-device";

/** The adapter's synchronous SQL transactions have no reads or awaits between writes. */
export function durableObjectSqlite(storage: CryptoStorage) {
  const sql = storage.sql;
  let buffered: { source: string; params: unknown[] }[] | undefined;
  const bindings = (params: unknown[]) => params.map((p) => p ?? null);
  let rooms: ReturnType<typeof roomStores> | undefined;
  const bytes =
    "length(CAST(key AS BLOB)) + length(CAST(value AS BLOB)) + coalesce(length(blob), 0)";
  const rows = (where = "", params: unknown[] = []) =>
    sql
      .exec<{ records: number; size: number }>(
        `SELECT count(*) AS records, coalesce(sum(${bytes}), 0) AS size FROM idb_record ${where}`,
        ...params,
      )
      .one();

  function run(source: string, params: unknown[]) {
    const [store, key] = params;
    const put = source.startsWith("INSERT OR REPLACE INTO idb_record");
    const remove = source.startsWith("DELETE FROM idb_record WHERE store = ?");
    if (!rooms || typeof store !== "number" || (!put && !remove)) {
      sql.exec(source, ...params);
      return;
    }
    const where = typeof key === "string" ? "WHERE store = ? AND key = ?" : "WHERE store = ?";
    const scope = typeof key === "string" ? [store, key] : [store];
    const before = rows(where, scope);
    sql.exec(source, ...params);
    const after = put ? rows(where, scope) : { records: 0, size: 0 };
    sql.exec(
      "UPDATE beeper_crypto_totals SET records = records + ?, record_bytes = record_bytes + ? WHERE id = 1",
      after.records - before.records,
      after.size - before.size,
    );
    if (store !== rooms.inbound && store !== rooms.outbound) return;
    if (put && typeof key === "string")
      recordRoomKey(sql, store, key, Date.now(), store === rooms.outbound);
    if (remove)
      sql.exec("DELETE FROM room_key_age " + where.replace("AND key", "AND primary_key"), ...scope);
  }

  return {
    trackRecords(stores: ReturnType<typeof roomStores>) {
      storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_totals (
          id INTEGER PRIMARY KEY, records INTEGER NOT NULL, record_bytes INTEGER NOT NULL
        )`);
        // Account for pre-existing records and writes before initialization completed.
        const { records, size } = rows();
        sql.exec("INSERT OR REPLACE INTO beeper_crypto_totals VALUES (1, ?, ?)", records, size);
      });
      rooms = stores;
    },
    liveRecordBytes() {
      return rows().size;
    },
    exec(source) {
      switch (source.trim().toUpperCase()) {
        case "BEGIN":
          buffered = [];
          return;
        case "ROLLBACK":
          buffered = undefined;
          return;
        case "COMMIT": {
          const writes = buffered;
          buffered = undefined;
          if (!writes) throw new Error("SQLite adapter COMMIT without BEGIN");
          storage.transactionSync(() => {
            for (const write of writes) run(write.source, write.params);
          });
          return;
        }
      }
      for (const command of source.split(";").map((statement) => statement.trim())) {
        // The Durable Object owns the journal and durability settings.
        if (!command || /^PRAGMA\s+(journal_mode|synchronous)\b/i.test(command)) continue;
        sql.exec(command);
      }
    },
    prepare(source) {
      return {
        run(params) {
          if (buffered) buffered.push({ source, params: bindings(params) });
          else storage.transactionSync(() => run(source, bindings(params)));
        },
        all(params) {
          return sql
            .exec(source, ...bindings(params))
            .toArray()
            .map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  value instanceof ArrayBuffer ? new Uint8Array(value) : value,
                ]),
              ),
            );
        },
      };
    },
  } satisfies SyncSqlite & {
    trackRecords(stores: ReturnType<typeof roomStores>): void;
    liveRecordBytes(): number;
  };
}
