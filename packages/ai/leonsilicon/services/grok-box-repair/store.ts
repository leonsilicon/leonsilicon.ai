import type { Alarm } from "@-/ai.leonsilicon.services.beeper-contracts";

export interface BoxStorage extends Alarm {
  sql: {
    exec(
      query: string,
      ...bindings: (string | number | null)[]
    ): {
      toArray(): Record<string, unknown>[];
    };
  };
  transactionSync<T>(run: () => T): T;
}

export class BoxStore {
  constructor(readonlyStorage: BoxStorage) {
    this.storage = readonlyStorage;
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS box_schema (version INTEGER PRIMARY KEY)");
      const [schema] = sql.exec("SELECT version FROM box_schema").toArray();
      if (schema) {
        if (schema.version !== 1) throw new Error("Unknown Grok box storage version");
        return;
      }
      sql.exec("CREATE TABLE box_repair (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
      sql.exec(`CREATE TABLE box_ledger (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      )`);
      sql.exec("CREATE INDEX box_ledger_expiry ON box_ledger(expires_at)");
      sql.exec("INSERT INTO box_schema VALUES (1)");
    });
  }

  readonly storage: BoxStorage;

  get<T>(id: string): T | undefined {
    const row = this.storage.sql.exec("SELECT value FROM box_repair WHERE id = ?", id).toArray()[0];
    return row && (JSON.parse(String(row.value)) as T);
  }

  put(id: string, value: unknown) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO box_repair VALUES (?, ?)",
      id,
      JSON.stringify(value),
    );
  }

  remove(id: string) {
    this.storage.sql.exec("DELETE FROM box_repair WHERE id = ?", id);
  }

  lookup<T>(kind: string, id: string): T | undefined {
    const row = this.storage.sql
      .exec("SELECT value FROM box_ledger WHERE kind = ? AND id = ?", kind, id)
      .toArray()[0];
    return row && (JSON.parse(String(row.value)) as T);
  }

  remember(kind: string, id: string, expiresAt: number, value: unknown) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO box_ledger VALUES (?, ?, ?, ?)",
      kind,
      id,
      expiresAt,
      JSON.stringify(value),
    );
  }

  prune(now: number) {
    this.storage.sql.exec(
      `DELETE FROM box_ledger WHERE rowid IN (
      SELECT rowid FROM box_ledger WHERE expires_at <= ? ORDER BY expires_at LIMIT 128
    )`,
      now,
    );
  }
}
