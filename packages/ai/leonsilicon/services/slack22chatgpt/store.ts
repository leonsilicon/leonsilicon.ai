import type { CodexRouteRequest, SlackThread } from "@-/ai.leonsilicon.services.beeper-contracts";
import type {
  CodexSendReceipt,
  CodexSql,
  LegacyCodexReply,
  LegacyCodexRoute,
  SqlValue,
} from "#types";

export interface Route extends CodexRouteRequest {
  routeId: string;
  receipt: CodexSendReceipt | null;
  legacyReady: boolean;
  cursor: string;
  readDue: number;
  archived: boolean;
}

export interface Reply {
  ts: string;
  text: string;
  due: number;
  started: number | null;
  generation: number | null;
  parked: boolean;
}
export type ParkReason = "generation_changed" | "retry_window_expired";
const coords = (t: SlackThread) => [t.team, t.channel, t.root] as const;

export function expireCodexReplies(sql: CodexSql, cutoff: number) {
  sql.exec(
    `UPDATE replies SET text=NULL,
       park_reason=CASE WHEN started IS NOT NULL OR parked=1 THEN 'payload_expired' ELSE NULL END,
       parked=CASE WHEN started IS NOT NULL OR parked=1 THEN 1 ELSE 0 END
       WHERE rowid IN (SELECT rowid FROM replies WHERE text IS NOT NULL AND CAST(ts AS REAL)*1000<=? LIMIT 100)`,
    cutoff,
  );
}

export class CodexStore {
  readonly #sql: CodexSql;

  constructor(sql: CodexSql) {
    this.#sql = sql;
    sql.transaction(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS codex_schema (version INTEGER NOT NULL)");
      const version = sql.exec("SELECT version FROM codex_schema")[0]?.version;
      if (version === 2) return;
      if (version === 1) {
        sql.exec("ALTER TABLE routes ADD COLUMN legacy_ready INTEGER NOT NULL DEFAULT 0");
        sql.exec("UPDATE codex_schema SET version=2");
        return;
      }
      if (version !== undefined) throw new Error("Unsupported Codex schema");
      sql.exec(`
        CREATE TABLE routes (
          team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL,
          room TEXT NOT NULL, initial_key TEXT NOT NULL, route_id TEXT NOT NULL,
          receipt TEXT, cursor TEXT NOT NULL, read_due INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
          legacy_ready INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (team, channel, root), UNIQUE (room, initial_key)
        );
        CREATE TABLE replies (
          team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, ts TEXT NOT NULL,
          text TEXT, due INTEGER NOT NULL, started INTEGER, generation INTEGER, parked INTEGER NOT NULL DEFAULT 0,
          park_reason TEXT,
          PRIMARY KEY (team, channel, root, ts)
        );
        CREATE INDEX codex_route_due ON routes(read_due) WHERE archived=0;
        CREATE INDEX codex_reply_order ON replies(team, channel, root, length(ts), ts) WHERE text IS NOT NULL;
        CREATE INDEX codex_reply_due ON replies(due) WHERE text IS NOT NULL AND parked=0;
      `);
      sql.exec("INSERT INTO codex_schema VALUES (2)");
    });
  }

  static #route(row: Record<string, SqlValue>): Route {
    return {
      team: String(row.team),
      channel: String(row.channel),
      root: String(row.root),
      roomId: String(row.room),
      idempotencyKey: String(row.initial_key),
      routeId: String(row.route_id),
      receipt: row.receipt === null ? null : (JSON.parse(String(row.receipt)) as CodexSendReceipt),
      legacyReady: row.legacy_ready === 1,
      cursor: String(row.cursor),
      readDue: Number(row.read_due),
      archived: row.archived === 1,
    };
  }

  route(thread: SlackThread): Route | undefined {
    const [row] = this.#sql.exec(
      "SELECT * FROM routes WHERE team=? AND channel=? AND root=?",
      ...coords(thread),
    );
    return row && CodexStore.#route(row);
  }

  reserve(input: CodexRouteRequest, routeId: string, now: number): Route | undefined {
    this.#sql.exec(
      "INSERT OR IGNORE INTO routes(team, channel, root, room, initial_key, route_id, cursor, read_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ...coords(input),
      input.roomId,
      input.idempotencyKey,
      routeId,
      input.root,
      now,
    );
    return this.route(input);
  }

  activate(route: Route, receipt: CodexSendReceipt, now: number): void {
    this.#sql.exec(
      "UPDATE routes SET receipt=?, read_due=? WHERE team=? AND channel=? AND root=? AND receipt IS NULL",
      JSON.stringify(receipt),
      now,
      ...coords(route),
    );
  }

  importLegacy(
    dataset: string,
    routes: (LegacyCodexRoute & { routeId: string })[],
    replies: LegacyCodexReply[],
    now: number,
  ) {
    this.#sql.transaction(() => {
      this.#sql.exec("CREATE TABLE IF NOT EXISTS codex_migration (id TEXT PRIMARY KEY)");
      if (this.#sql.exec("SELECT 1 FROM codex_migration WHERE id=?", dataset).length) return;
      this.checkLegacy(dataset);
      for (const route of routes)
        this.#sql.exec(
          "INSERT INTO routes(team,channel,root,room,initial_key,route_id,cursor,read_due,legacy_ready,archived) VALUES (?,?,?,?,?,?,?,?,?,?)",
          ...coords(route),
          route.room,
          "legacy:" + route.routeId,
          route.routeId,
          route.root,
          now,
          route.ready,
          Number(!route.ready),
        );
      for (const reply of replies)
        this.#sql.exec(
          "INSERT INTO replies(team,channel,root,ts,text,due,parked,park_reason) VALUES (?,?,?,?,?,?,?,?)",
          ...coords(reply),
          reply.ts,
          reply.text,
          reply.due,
          Number(reply.text !== null),
          reply.text === null ? null : "legacy_effect",
        );
      this.#sql.exec("INSERT INTO codex_migration VALUES (?)", dataset);
    });
  }

  checkLegacy(dataset: string) {
    const known =
      this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name='codex_migration'").length &&
      this.#sql.exec("SELECT 1 FROM codex_migration WHERE id=?", dataset).length;
    if (
      !known &&
      (this.#sql.exec("SELECT 1 FROM routes LIMIT 1").length ||
        this.#sql.exec("SELECT 1 FROM replies LIMIT 1").length)
    )
      throw new Error("Existing Codex routes need reconciliation");
  }

  abortLegacy(dataset: string) {
    this.#sql.transaction(() => {
      if (
        !this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name='codex_migration'").length ||
        !this.#sql.exec("SELECT 1 FROM codex_migration WHERE id=?", dataset).length
      )
        return;
      this.#sql.exec("DELETE FROM replies");
      this.#sql.exec("DELETE FROM routes");
      this.#sql.exec("DELETE FROM codex_migration WHERE id=?", dataset);
    });
  }

  exportLegacy() {
    if (
      this.#sql.exec(
        "SELECT 1 FROM replies WHERE park_reason='payload_expired' OR (text IS NOT NULL AND (started IS NOT NULL OR parked=1)) LIMIT 1",
      ).length
    )
      throw new Error("Reconcile ambiguous Codex replies before rollback");
    return {
      routes: this.#sql.exec(
        "SELECT team,channel,root,room,(receipt IS NOT NULL OR legacy_ready=1) AS ready FROM routes ORDER BY team,channel,root LIMIT 5001",
      ),
      replies: this.#sql.exec(
        "SELECT team,channel,root,ts,text,due FROM replies ORDER BY team,channel,root,ts LIMIT 10001",
      ),
    };
  }

  wake(route: Route, now: number): void {
    this.#sql.exec(
      "UPDATE routes SET read_due=min(read_due, ?), archived=0 WHERE team=? AND channel=? AND root=?",
      now,
      ...coords(route),
    );
  }

  deferRead(route: Route, at: number): void {
    this.#sql.exec(
      "UPDATE routes SET read_due=? WHERE team=? AND channel=? AND root=?",
      at,
      ...coords(route),
    );
  }

  finishRead(route: Route, leasedUntil: number, at: number): void {
    this.#sql.exec(
      "UPDATE routes SET read_due=CASE WHEN read_due=? THEN ? ELSE min(read_due, ?) END WHERE team=? AND channel=? AND root=?",
      leasedUntil,
      at,
      at,
      ...coords(route),
    );
  }

  checkpoint(
    route: Route,
    cursor: string,
    archived: boolean,
    replies: Pick<Reply, "ts" | "text">[],
    now: number,
  ): void {
    this.#sql.transaction(() => {
      for (const reply of replies)
        this.#sql.exec(
          "INSERT OR IGNORE INTO replies(team, channel, root, ts, text, due) VALUES (?, ?, ?, ?, ?, ?)",
          ...coords(route),
          reply.ts,
          reply.text,
          now,
        );
      this.#sql.exec(
        "UPDATE routes SET cursor=?, archived=? WHERE team=? AND channel=? AND root=?",
        cursor,
        Number(archived),
        ...coords(route),
      );
    });
  }

  #replyOrder = `NOT EXISTS (SELECT 1 FROM replies e WHERE e.team=p.team AND e.channel=p.channel
    AND e.root=p.root AND (e.text IS NOT NULL OR e.park_reason='payload_expired') AND (length(e.ts), e.ts)<(length(p.ts), p.ts))`;

  #dueRoutes = `SELECT team, channel, root, read_due AS at FROM routes
    UNION ALL
    SELECT p.team, p.channel, p.root, p.due AS at
    FROM replies p JOIN routes r USING(team, channel, root)
    WHERE r.archived=0 AND (r.receipt IS NOT NULL OR r.legacy_ready=1) AND p.text IS NOT NULL AND p.parked=0 AND ${this.#replyOrder}`;

  resolveExpired(thread: SlackThread, ts: string): boolean {
    return (
      this.#sql.exec(
        "UPDATE replies SET parked=0,park_reason='operator_resolved' WHERE team=? AND channel=? AND root=? AND ts=? AND park_reason='payload_expired' RETURNING ts",
        ...coords(thread),
        ts,
      ).length === 1
    );
  }

  nextDue(): number | null {
    const at = this.#sql.exec(`SELECT min(at) as at FROM (${this.#dueRoutes})`)[0]?.at;
    return typeof at === "number" ? at : null;
  }

  dueRoutes(now: number, limit: number): Route[] {
    return this.#sql
      .exec(
        `
      WITH due AS (${this.#dueRoutes})
      SELECT r.* FROM routes r JOIN (
        SELECT team, channel, root, min(at) AS first_due FROM due WHERE at<=?
        GROUP BY team, channel, root ORDER BY first_due, team, channel, root LIMIT ?
      ) q USING(team, channel, root)
      ORDER BY q.first_due, r.team, r.channel, r.root
    `,
        now,
        limit,
      )
      .map((row) => CodexStore.#route(row));
  }

  earliest(route: Route): Reply | undefined {
    const [row] = this.#sql.exec(
      `SELECT ts, text, due, started, generation, parked FROM replies
       WHERE team=? AND channel=? AND root=? AND (text IS NOT NULL OR park_reason='payload_expired') ORDER BY length(ts), ts LIMIT 1`,
      ...coords(route),
    );
    return (
      row && {
        ts: String(row.ts),
        text: String(row.text),
        due: Number(row.due),
        started: row.started === null ? null : Number(row.started),
        generation: row.generation === null ? null : Number(row.generation),
        parked: row.parked === 1,
      }
    );
  }

  start(route: Route, reply: Reply, now: number, generation: number): void {
    this.#sql.exec(
      `UPDATE replies SET started=?, generation=? WHERE team=? AND channel=? AND root=? AND ts=? AND started IS NULL`,
      now,
      generation,
      ...coords(route),
      reply.ts,
    );
  }

  deferReply(route: Route, reply: Reply, due: number): void {
    this.#sql.exec(
      "UPDATE replies SET due=? WHERE team=? AND channel=? AND root=? AND ts=?",
      due,
      ...coords(route),
      reply.ts,
    );
  }

  replaceUnsent(route: Route, reply: Reply, text: string, due: number): void {
    this.#sql.exec(
      "UPDATE replies SET text=?, due=?, started=NULL, generation=NULL WHERE team=? AND channel=? AND root=? AND ts=? AND text=?",
      text,
      due,
      ...coords(route),
      reply.ts,
      reply.text,
    );
  }

  finish(route: Route, reply: Reply): void {
    this.#sql.exec(
      "UPDATE replies SET text=NULL WHERE team=? AND channel=? AND root=? AND ts=?",
      ...coords(route),
      reply.ts,
    );
  }

  park(route: Route, reply: Reply, reason: ParkReason): void {
    this.#sql.exec(
      "UPDATE replies SET parked=1, park_reason=? WHERE team=? AND channel=? AND root=? AND ts=?",
      reason,
      ...coords(route),
      reply.ts,
    );
  }

  status() {
    return {
      pendingRoutes: Number(
        this.#sql.exec(
          "SELECT count(*) AS count FROM routes WHERE receipt IS NULL AND legacy_ready=0",
        )[0]?.count,
      ),
      activeRoutes: Number(
        this.#sql.exec(
          "SELECT count(*) AS count FROM routes WHERE (receipt IS NOT NULL OR legacy_ready=1) AND archived=0",
        )[0]?.count,
      ),
      pendingReplies: Number(
        this.#sql.exec("SELECT count(*) AS count FROM replies WHERE text IS NOT NULL")[0]?.count,
      ),
      parkedReplies: Number(
        this.#sql.exec("SELECT count(*) AS count FROM replies WHERE parked=1")[0]?.count,
      ),
      parked: this.#sql.exec(`
        SELECT r.route_id AS routeId, p.ts, p.park_reason AS reason
        FROM replies p JOIN routes r USING (team, channel, root)
        WHERE p.parked=1 ORDER BY p.started LIMIT 20
      `),
      nextDue: this.nextDue(),
    };
  }
}
