import type { AccountMode, Alarm, JournalWake } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { BridgeRoom, DesiredRecord, PublicationPlan } from "#snapshot";

type Value = string | number | null;

export interface LinearMetadataStorage extends Alarm {
  sql: {
    exec(query: string, ...bindings: Value[]): { toArray(): Record<string, Value | ArrayBuffer>[] };
  };
  transactionSync<T>(run: () => T): T;
  sync(): Promise<void>;
}

export interface DirectoryVersion {
  generation: number;
  revision: number;
  refreshAt: number;
}

interface State {
  enabled: boolean;
  mode: AccountMode["mode"] | null;
  epoch: number;
  nextCycleAt: number;
  directory: DirectoryVersion | null;
  applied: { generation: number; signature: string } | null;
  wake: Pick<JournalWake, "generation" | "directoryRevision"> | null;
  unmatched: number;
  unmatchedProjects: number;
  lastSuccess: string | null;
  failure: string | null;
}

export type Pending = DesiredRecord & { due_at: number; attempts: number };

const key = "type = ? AND room_id = ?";

export class Store {
  readonly #storage: LinearMetadataStorage;

  constructor(storage: LinearMetadataStorage) {
    this.#storage = storage;
    storage.transactionSync(() => {
      this.#exec(
        "CREATE TABLE IF NOT EXISTS publisher_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      const version = this.#exec("SELECT value FROM publisher_state WHERE key = 'version'")[0]
        ?.value;
      if (version === "2") return;
      if (version === "1") {
        this.#exec("ALTER TABLE write_attempt ADD COLUMN payload TEXT");
        this.#exec("UPDATE publisher_state SET value='2' WHERE key='version'");
        return;
      }
      if (version !== undefined) throw new Error("unknown Linear metadata schema");
      this.#exec(`CREATE TABLE slack_room (
        roomId TEXT PRIMARY KEY, name TEXT, team TEXT NOT NULL, channel TEXT NOT NULL
      )`);
      this.#exec(`CREATE TABLE desired (
        type TEXT NOT NULL, room_id TEXT NOT NULL, signature TEXT NOT NULL, payload TEXT NOT NULL,
        due_at INTEGER NOT NULL, attempts INTEGER NOT NULL, present INTEGER NOT NULL,
        PRIMARY KEY (type, room_id)
      )`);
      this.#exec("CREATE INDEX desired_due ON desired (due_at)");
      this.#exec(`CREATE TABLE published (
        type TEXT NOT NULL, room_id TEXT NOT NULL, signature TEXT NOT NULL, verified_at INTEGER NOT NULL,
        generation INTEGER NOT NULL, PRIMARY KEY (type, room_id)
      )`);
      this.#exec(`CREATE TABLE write_attempt (
        type TEXT NOT NULL, room_id TEXT NOT NULL, signature TEXT NOT NULL,
        started_at INTEGER NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL, payload TEXT,
        PRIMARY KEY (type, room_id)
      )`);
      this.#exec("CREATE INDEX write_attempt_due ON write_attempt (due_at)");
      this.#exec("INSERT INTO publisher_state VALUES ('version', '2')");
      this.save({
        enabled: false,
        mode: null,
        epoch: 0,
        nextCycleAt: 0,
        directory: null,
        applied: null,
        wake: null,
        unmatched: 0,
        unmatchedProjects: 0,
        lastSuccess: null,
        failure: null,
      });
    });
  }

  #exec<Row extends Record<string, Value | ArrayBuffer> = Record<string, Value | ArrayBuffer>>(
    query: string,
    ...args: Value[]
  ): Row[] {
    return this.#storage.sql.exec(query, ...args).toArray() as Row[];
  }

  state(): State {
    const row = this.#exec<{ value: string }>(
      "SELECT value FROM publisher_state WHERE key = 'state'",
    )[0];
    return JSON.parse(row.value) as State;
  }

  save(state: State): void {
    this.#exec("INSERT OR REPLACE INTO publisher_state VALUES ('state', ?)", JSON.stringify(state));
  }

  rooms(): BridgeRoom[] {
    return this.#exec<BridgeRoom>("SELECT * FROM slack_room");
  }

  replaceDirectory(rooms: BridgeRoom[], version: DirectoryVersion): void {
    this.#storage.transactionSync(() => {
      this.#exec("DELETE FROM slack_room");
      for (const { roomId, name, team, channel } of rooms)
        this.#exec("INSERT INTO slack_room VALUES (?, ?, ?, ?)", roomId, name, team, channel);
      this.save({ ...this.state(), directory: version });
    });
  }

  apply(plan: PublicationPlan, generation: number, now: number, recheckPublished = false): void {
    const state = this.state();
    const previous = state.applied;
    if (
      !recheckPublished &&
      previous?.generation === generation &&
      previous.signature === plan.signature
    )
      return;
    this.#storage.transactionSync(() => {
      this.#exec("UPDATE desired SET present = 0");
      for (const { type, room_id, signature, payload } of plan.records) {
        this.#exec(
          `INSERT INTO desired
          SELECT ?, ?, ?, ?, ?, 0, 1
          WHERE NOT EXISTS (SELECT 1 FROM published WHERE ${key} AND signature = ? AND generation = ?)
          ON CONFLICT (type, room_id) DO UPDATE SET
            due_at = CASE WHEN desired.signature = excluded.signature THEN desired.due_at ELSE excluded.due_at END,
            attempts = CASE WHEN desired.signature = excluded.signature THEN desired.attempts ELSE 0 END,
            signature = excluded.signature, payload = excluded.payload, present = 1`,
          type,
          room_id,
          signature,
          payload,
          now,
          type,
          room_id,
          signature,
          generation,
        );
      }
      this.#exec("DELETE FROM desired WHERE present = 0");
      this.save({
        ...state,
        applied: { generation, signature: plan.signature },
        unmatched: plan.unmatched,
        unmatchedProjects: plan.unmatchedProjects,
      });
    });
  }

  desired(now: number, limit: number): Pending[] {
    return this.#exec<Pending>(
      `SELECT * FROM desired AS d
      WHERE d.due_at <= ? AND NOT EXISTS (SELECT 1 FROM write_attempt AS a
        WHERE a.type = d.type AND a.room_id = d.room_id)
      ORDER BY due_at, type, room_id LIMIT ?`,
      now,
      limit,
    );
  }

  nextWorkAt(): number | null {
    return this.#exec<{ due: number | null }>(`SELECT min(due_at) AS due FROM (
      SELECT due_at FROM write_attempt
      UNION ALL
      SELECT due_at FROM desired AS d WHERE NOT EXISTS (SELECT 1 FROM write_attempt AS a
        WHERE a.type = d.type AND a.room_id = d.room_id)
    )`)[0].due;
  }

  isDesired(record: DesiredRecord): boolean {
    return (
      this.#exec(
        `SELECT 1 FROM desired WHERE ${key} AND signature = ?`,
        record.type,
        record.room_id,
        record.signature,
      ).length !== 0
    );
  }

  reserve(records: Pending[], now: number): void {
    this.#storage.transactionSync(() => {
      for (const record of records) {
        this.#exec(
          "INSERT INTO write_attempt (type,room_id,signature,started_at,due_at,attempts,payload) VALUES (?, ?, ?, ?, ?, 0, ?)",
          record.type,
          record.room_id,
          record.signature,
          now,
          now,
          record.payload,
        );
      }
    });
  }

  attempts(now: number, limit: number): Omit<Pending, "payload">[] {
    return this.#exec<Omit<Pending, "payload">>(
      `SELECT type, room_id, signature, due_at, attempts FROM write_attempt
      WHERE due_at <= ? ORDER BY due_at, type, room_id LIMIT ?`,
      now,
      limit,
    );
  }

  desiredAttempt(record: Omit<Pending, "payload">): Pending | undefined {
    return this.#exec<Pending>(
      `SELECT * FROM desired WHERE ${key} AND signature = ?`,
      record.type,
      record.room_id,
      record.signature,
    )[0];
  }

  attemptPayload(record: Omit<Pending, "payload">): Pending | undefined {
    return this.#exec<Pending>(
      `SELECT type, room_id, signature, due_at, attempts, payload FROM write_attempt WHERE ${key} AND signature = ? AND payload IS NOT NULL`,
      record.type,
      record.room_id,
      record.signature,
    )[0];
  }

  removeAttempt(record: Pick<Pending, "type" | "room_id">): void {
    this.#exec(`DELETE FROM write_attempt WHERE ${key}`, record.type, record.room_id);
  }

  unresolved(): Omit<Pending, "payload">[] {
    return this.#exec<Omit<Pending, "payload">>(
      "SELECT type, room_id, signature, due_at, attempts FROM write_attempt ORDER BY started_at, type, room_id LIMIT 100",
    );
  }

  verify(record: Omit<Pending, "payload">, generation: number, now: number): void {
    this.#storage.transactionSync(() => {
      this.#exec(
        "INSERT OR REPLACE INTO published VALUES (?, ?, ?, ?, ?)",
        record.type,
        record.room_id,
        record.signature,
        now,
        generation,
      );
      this.#exec(
        `DELETE FROM desired WHERE ${key} AND signature = ?`,
        record.type,
        record.room_id,
        record.signature,
      );
      this.removeAttempt(record);
    });
  }

  defer(record: Omit<Pending, "payload">, dueAt: number, kind: "desired" | "write_attempt"): void {
    this.#exec(
      `UPDATE ${kind} SET due_at = ?, attempts = attempts + 1 WHERE ${key} AND signature = ?`,
      dueAt,
      record.type,
      record.room_id,
      record.signature,
    );
  }

  counts(): {
    published: number;
    publishedProjects: number;
    projectVisibilityPublished: boolean;
    pending: number;
    ambiguous: number;
  } {
    const row = this.#exec(`SELECT
      (SELECT count(*) FROM published WHERE type = 'ai.leonsilicon.linear.issue') AS issues,
      (SELECT count(*) FROM published WHERE type = 'ai.leonsilicon.linear.project') AS projects,
      (SELECT count(*) FROM published WHERE type = 'ai.leonsilicon.linear.project_visibility') AS visibility,
      (SELECT count(*) FROM desired) AS pending,
      (SELECT count(*) FROM write_attempt) AS ambiguous`)[0];
    return {
      published: Number(row.issues),
      publishedProjects: Number(row.projects),
      projectVisibilityPublished: row.visibility === 1,
      pending: Number(row.pending),
      ambiguous: Number(row.ambiguous),
    };
  }
}
