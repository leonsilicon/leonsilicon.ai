import type { Alarm } from "@-/ai.leonsilicon.services.beeper-contracts";

export type SqlValue = string | number | null;
export interface RelayStorage extends Alarm {
  exec(sql: string, ...values: SqlValue[]): { toArray(): Record<string, unknown>[] };
  transaction<T>(callback: () => T): T;
}

type Table =
  | "relay_meta"
  | "route"
  | "retired"
  | "mirror"
  | "outbox"
  | "budget_send"
  | "budget_extension"
  | "paperclip_sent"
  | "operation"
  | "jobs";

export interface Stored<T> {
  id: string;
  scope: string;
  at: number;
  value: T;
}

export class RelayStore {
  readonly storage: RelayStorage;
  constructor(storage: RelayStorage) {
    this.storage = storage;
    storage.transaction(() => {
      storage.exec("CREATE TABLE IF NOT EXISTS relay_schema (version INTEGER PRIMARY KEY)");
      const [schema] = storage.exec("SELECT version FROM relay_schema").toArray();
      if (schema) {
        if (schema.version !== 1) throw new Error("Unsupported Grok relay schema");
        return;
      }
      const tables: Table[] = [
        "relay_meta",
        "route",
        "retired",
        "mirror",
        "outbox",
        "budget_send",
        "budget_extension",
        "paperclip_sent",
        "operation",
        "jobs",
      ];
      for (const table of tables) {
        storage.exec(
          `CREATE TABLE ${table} (id TEXT PRIMARY KEY, scope TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL)`,
        );
        storage.exec(`CREATE INDEX ${table}_scope ON ${table}(scope, at, id)`);
        storage.exec(`CREATE INDEX ${table}_time ON ${table}(at, id)`);
      }
      storage.exec("CREATE UNIQUE INDEX route_room ON route(scope)");
      storage.exec(
        "CREATE UNIQUE INDEX route_thread ON route(json_extract(value, '$.thread.team'), json_extract(value, '$.thread.channel'), json_extract(value, '$.thread.root'))",
      );
      storage.exec("INSERT INTO relay_schema VALUES (1)");
    });
  }

  get<T>(table: Table, id: string): T | undefined {
    const [row] = this.storage.exec(`SELECT value FROM ${table} WHERE id = ?`, id).toArray();
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }

  put<T>(table: Table, id: string, value: T, scope = "", at = 0) {
    this.storage.exec(
      `INSERT INTO ${table} VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope, at=excluded.at, value=excluded.value`,
      id,
      scope,
      at,
      JSON.stringify(value),
    );
  }

  delete(table: Table, id: string) {
    this.storage.exec(`DELETE FROM ${table} WHERE id = ?`, id);
  }

  deadline(table: Table, id: string): number | undefined {
    const [row] = this.storage.exec(`SELECT at FROM ${table} WHERE id = ?`, id).toArray();
    return row ? Number(row.at) : undefined;
  }

  count(table: Table, scope: string): number {
    return Number(
      this.storage.exec(`SELECT count(*) AS n FROM ${table} WHERE scope = ?`, scope).toArray()[0].n,
    );
  }

  rows<T>(
    table: Table,
    { scope, through, limit }: { scope?: string; through?: number; limit: number },
  ): Stored<T>[] {
    const scopeCondition = scope === undefined ? "" : "scope = ? AND ";
    const args = scope === undefined ? [] : [scope];
    return this.storage
      .exec(
        `SELECT id, scope, at, value FROM ${table} WHERE ${scopeCondition}at <= ? ORDER BY at, id LIMIT ?`,
        ...args,
        through ?? Number.MAX_SAFE_INTEGER,
        limit,
      )
      .toArray()
      .map((row) => ({
        id: String(row.id),
        scope: String(row.scope),
        at: Number(row.at),
        value: JSON.parse(String(row.value)) as T,
      }));
  }

  prune(table: Table, before: number) {
    this.storage.exec(
      `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE at < ? ORDER BY at LIMIT 1000)`,
      before,
    );
  }

  expirePayloads(cutoff: number) {
    this.atomic(() => {
      this.storage.exec(
        `INSERT OR IGNORE INTO operation
         SELECT 'expired-queue:' || id,'queue-expired',at,json_object('room',scope,'at',at) FROM outbox
         WHERE id IN (SELECT id FROM outbox WHERE at<=? ORDER BY at LIMIT 50)`,
        cutoff,
      );
      this.storage.exec(
        "DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE at<=? ORDER BY at LIMIT 50)",
        cutoff,
      );
      this.storage.exec(
        `UPDATE operation SET scope='tool-expired',
           value=json_object('fingerprint',json_extract(value,'$.fingerprint'),'name',json_extract(value,'$.name'),
             'generation',json_extract(value,'$.generation'),'eventId',json_extract(value,'$.reply.eventId'),
             'result',json_object('ok',json('false'),'error',json_object('code','payload_expired','message','The Grok operation payload expired.')))
         WHERE id IN (SELECT id FROM operation WHERE at<=? AND scope IN ('tool-pending','tool-wait','tool-done') ORDER BY at LIMIT 50)`,
        cutoff,
      );
      this.storage.exec(
        `UPDATE operation SET scope='batch-expired',value=json_remove(value,'$.text','$.upkeep')
         WHERE id IN (SELECT id FROM operation WHERE at<=? AND scope='batch-pending' ORDER BY at LIMIT 50)`,
        cutoff,
      );
      this.storage.exec(
        `UPDATE operation SET scope='matrix-parked',
            value=json_set(json_remove(value,'$.text'),'$.state','parked','$.error','The Grok operation payload expired.')
         WHERE id IN (SELECT id FROM operation WHERE at<=? AND scope='matrix-pending' ORDER BY at LIMIT 50)`,
        cutoff,
      );
    });
  }

  trimPaperclipSent() {
    this.storage.exec(
      "DELETE FROM paperclip_sent WHERE id IN (SELECT id FROM paperclip_sent ORDER BY at DESC, id DESC LIMIT 100 OFFSET 2000)",
    );
  }

  atomic<T>(callback: () => T): T {
    return this.storage.transaction(callback);
  }
}
