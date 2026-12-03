import { LegacyMigrationHold, type GrokCard } from "@-/ai.leonsilicon.services.beeper-contracts";
import { keepClosed, maxCardAge, viewMetadata } from "#cards";

export interface ApprovalSql {
  exec(
    sql: string,
    ...values: (string | number | null)[]
  ): { toArray(): Record<string, unknown>[] };
  transaction<T>(callback: () => T): T;
}

const maxOpen = 96; // The roster accepts at most 100 tracked keys.
const sweepLease = 20_000;
const answerLease = 180_000;
const viewLifetime = 30 * 60_000;

export interface CardRecord {
  key: string;
  revision: number;
  card: GrokCard | null;
  digest: string;
  channel: string;
  threadTs?: string;
  ts: string;
  phase: "ready" | "posting" | "parked" | "posted" | "closed";
  startedAt: number;
  dueAt: number;
  expiresAt?: number;
  closedAt?: number;
  outcome?: string;
  dirty?: boolean;
  renderedDigest?: string;
  lock?: { id: string; until: number; refresh?: boolean };
  typed?: boolean;
}

export type Action =
  | { kind: "open"; channel: string; ts: string; digest?: string }
  | { kind: "option"; option: string; slot: number; channel: string; ts: string; digest?: string }
  | { kind: "submit"; opener: string; viewId: string; metadata: string };

export type Reservation =
  | {
      state: "ready";
      card: GrokCard;
      channel: string;
      digest: string;
      formPreviouslySubmitted: boolean;
    }
  | { state: "repeat"; refusal?: string }
  | { state: "busy" | "stale" | "invalid" };

export type Finish =
  | { kind: "opened"; viewId: string }
  | { kind: "denied"; refusal: string }
  | { kind: "closed"; outcome: string }
  | { kind: "uncertain" }
  | { kind: "partial" }
  | { kind: "canceled" };

export type ApprovalResolution =
  | { kind: "post"; key: string; revision: number; startedAt: number; ts: string | null }
  | { kind: "answer"; key: string; revision: number; id: string; applied: boolean };

interface Interaction {
  cardKey: string;
  kind: Action["kind"];
  digest: string;
  at: number;
  option?: string;
  started?: boolean;
  retryAt?: number;
  result?: Finish;
}

export function closedCard(row: CardRecord, at: number, outcome: string): CardRecord {
  return {
    ...row,
    phase: row.ts ? "closed" : row.phase,
    closedAt: at,
    dueAt: at,
    dirty: Boolean(row.ts),
    outcome,
    lock: undefined,
  };
}

/** Runs synchronously inside one SQLite Durable Object. The RPC surface carries metadata only. */
export class ApprovalState {
  private readonly sql: ApprovalSql;

  constructor(sql: ApprovalSql) {
    this.sql = sql;
    sql.transaction(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS approval_schema (version INTEGER PRIMARY KEY)");
      const [schema] = sql.exec("SELECT version FROM approval_schema").toArray();
      if (schema) {
        if (schema.version !== 1) throw new Error("Unsupported approval schema");
        return;
      }
      sql.exec(
        "CREATE TABLE approval (card_key TEXT PRIMARY KEY, due_at INTEGER NOT NULL, closed_at INTEGER, phase TEXT NOT NULL, value TEXT NOT NULL)",
      );
      sql.exec("CREATE INDEX approval_due ON approval (due_at, card_key)");
      sql.exec("CREATE INDEX approval_closed ON approval (closed_at)");
      sql.exec(
        "CREATE TABLE interaction (id TEXT PRIMARY KEY, card_key TEXT NOT NULL, seen_at INTEGER NOT NULL, value TEXT NOT NULL)",
      );
      sql.exec("CREATE INDEX interaction_seen ON interaction (seen_at)");
      sql.exec("CREATE TABLE approval_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      sql.exec("INSERT INTO approval_schema VALUES (1)");
    });
  }

  private read<T>(statement: string, ...values: (string | number)[]): T | undefined {
    const [result] = this.sql.exec(statement, ...values).toArray();
    return result ? (JSON.parse(String(result.value)) as T) : undefined;
  }

  private writeCard(row: CardRecord) {
    const next = { ...row, revision: row.revision + 1 };
    this.sql.exec(
      "INSERT OR REPLACE INTO approval VALUES (?, ?, ?, ?, ?)",
      next.key,
      next.dueAt,
      next.closedAt ?? null,
      next.phase,
      JSON.stringify(next),
    );
    return next;
  }

  private card(key: string) {
    return this.read<CardRecord>("SELECT value FROM approval WHERE card_key = ?", key);
  }

  private interaction(id: string) {
    return this.read<Interaction>("SELECT value FROM interaction WHERE id = ?", id);
  }

  private writeInteraction(id: string, entry: Interaction) {
    this.sql.exec(
      "INSERT OR REPLACE INTO interaction VALUES (?, ?, ?, ?)",
      id,
      entry.cardKey,
      entry.at,
      JSON.stringify(entry),
    );
  }

  claimSweep(id: string, now: number): boolean {
    const lease = this.read<{ id: string; until: number }>(
      "SELECT value FROM approval_meta WHERE key = 'sweep'",
    );
    if (lease && lease.until > now) return false;
    this.sql.exec(
      "INSERT OR REPLACE INTO approval_meta VALUES ('sweep', ?)",
      JSON.stringify({ id, until: now + sweepLease }),
    );
    return true;
  }

  releaseSweep(id: string): void {
    this.sql.exec(
      "DELETE FROM approval_meta WHERE key = 'sweep' AND json_extract(value, '$.id') = ?",
      id,
    );
  }

  snapshot(now: number): CardRecord[] {
    this.sql.exec(
      "DELETE FROM approval WHERE card_key IN (SELECT card_key FROM approval WHERE closed_at < ? AND phase = 'closed' AND json_extract(value, '$.dirty') = 0 LIMIT 256)",
      now - keepClosed,
    );
    this.sql.exec(
      "DELETE FROM interaction WHERE id IN (SELECT id FROM interaction WHERE seen_at < ? LIMIT 256)",
      now - keepClosed,
    );
    const active = this.sql
      .exec("SELECT value FROM approval WHERE phase <> 'closed' ORDER BY due_at, card_key LIMIT 96")
      .toArray();
    const closing = this.sql
      .exec(
        "SELECT value FROM approval WHERE phase = 'closed' AND json_extract(value, '$.dirty') = 1 ORDER BY due_at, card_key LIMIT 12",
      )
      .toArray();
    return [...active, ...closing].map((row) => JSON.parse(String(row.value)) as CardRecord);
  }

  getDm(): string | null {
    return this.read<string>("SELECT value FROM approval_meta WHERE key = 'dm'") ?? null;
  }

  setDm(channel: string): void {
    this.sql.exec("INSERT OR REPLACE INTO approval_meta VALUES ('dm', ?)", JSON.stringify(channel));
  }

  replace(row: CardRecord): CardRecord | null {
    return this.sql.transaction(() => {
      const existing = this.card(row.key);
      if ((existing?.revision ?? 0) !== row.revision) return null;
      if (!existing) {
        const [count] = this.sql
          .exec("SELECT count(*) AS n FROM approval WHERE phase <> 'closed'")
          .toArray();
        if (Number(count.n) >= maxOpen) return null;
      }
      return this.writeCard(row);
    });
  }

  checkLegacy(id: string, rows: CardRecord[]) {
    const prior = this.read<string>("SELECT value FROM approval_meta WHERE key='legacyDataset'");
    if (
      prior !== id &&
      (prior ||
        this.sql.exec("SELECT 1 FROM approval LIMIT 1").toArray().length ||
        rows.length > maxOpen)
    )
      throw new LegacyMigrationHold("Existing or oversized approval state must be reconciled");
    return prior === id;
  }

  importLegacy(id: string, rows: CardRecord[]) {
    this.sql.transaction(() => {
      if (this.checkLegacy(id, rows)) return;
      for (const row of rows) this.writeCard(row);
      this.sql.exec("INSERT INTO approval_meta VALUES ('legacyDataset',?)", JSON.stringify(id));
    });
  }

  abortLegacy(id: string) {
    this.sql.transaction(() => {
      if (this.read<string>("SELECT value FROM approval_meta WHERE key='legacyDataset'") !== id)
        return;
      this.sql.exec("DELETE FROM approval");
      this.sql.exec("DELETE FROM approval_meta WHERE key='legacyDataset'");
    });
  }

  exportLegacy() {
    const rows = this.sql.exec("SELECT value FROM approval ORDER BY card_key LIMIT 2001").toArray();
    if (rows.length > 2000) throw new Error("Approval export exceeds its bound");
    return Object.fromEntries(
      rows.map((entry) => {
        const row = JSON.parse(String(entry.value)) as CardRecord;
        if (row.lock || (row.phase !== "posted" && row.phase !== "closed") || !row.ts || row.dirty)
          throw new Error("Reconcile approval effects before reverse export");
        return [
          row.key,
          {
            channel: row.channel,
            ts: row.ts,
            state: row.phase === "closed" ? "done" : "pending",
            digest: row.digest,
            at: row.startedAt,
            doneAt: row.closedAt ?? 0,
            expiresAt: row.expiresAt ?? 0,
            card: row.card,
          },
        ];
      }),
    );
  }

  reserve(id: string, key: string, action: Action, now: number): Reservation {
    return this.sql.transaction(() => {
      const previous = this.interaction(id);
      if (previous) {
        const result = previous.result;
        return {
          state: "repeat",
          refusal:
            result?.kind === "denied"
              ? result.refusal
              : previous.kind === "submit" &&
                  (result?.kind === "canceled" || (!previous.started && now >= previous.at + 3_000))
                ? "Reopen the card and enter your answer again."
                : undefined,
        };
      }
      const row = this.card(key);
      if (
        !row?.card ||
        row.phase !== "posted" ||
        row.closedAt !== undefined ||
        (row.expiresAt && row.expiresAt <= now)
      )
        return { state: "stale" };
      const card = row.card;
      if (action.kind === "submit") {
        const modal = this.interaction(action.opener);
        if (
          !modal ||
          modal.cardKey !== key ||
          modal.result?.kind !== "opened" ||
          modal.result.viewId !== action.viewId ||
          modal.digest !== row.digest ||
          modal.at < now - viewLifetime ||
          action.metadata !== viewMetadata(card, action.opener)
        )
          return { state: "invalid" };
      } else {
        if (action.channel !== row.channel || action.ts !== row.ts) return { state: "invalid" };
        if (action.kind === "option" && card.options?.[action.slot]?.id !== action.option)
          return { state: "invalid" };
        if (!action.digest || action.digest !== row.digest || row.renderedDigest !== row.digest)
          return { state: "stale" };
        if (action.kind === "open" && !card.fields?.length) return { state: "invalid" };
      }
      if (row.lock) return { state: "busy" };
      this.writeInteraction(id, {
        at: now,
        kind: action.kind,
        cardKey: key,
        digest: row.digest,
        started: false,
        ...(action.kind === "option" ? { option: action.option } : {}),
      });
      if (action.kind !== "open")
        this.writeCard({
          ...row,
          lock: { id, until: now + answerLease },
          typed: row.typed || action.kind === "submit",
        });
      return {
        state: "ready",
        card,
        channel: row.channel,
        digest: row.digest,
        formPreviouslySubmitted: row.typed === true,
      };
    });
  }

  finish(id: string, result: Finish, now: number): void {
    this.sql.transaction(() => {
      const operation = this.interaction(id);
      if (!operation || operation.result) return;
      this.writeInteraction(id, { ...operation, result });
      if (operation.kind === "open") return;
      const row = this.card(operation.cardKey);
      if (row?.lock?.id !== id) return;
      if (result.kind === "closed") {
        this.writeCard(closedCard(row, now, result.outcome));
      } else if (result.kind === "partial") {
        this.writeCard({ ...row, lock: { id, until: now, refresh: true } });
      } else if (result.kind !== "uncertain") {
        this.writeCard({ ...row, lock: undefined });
      }
    });
  }

  readyAnswers(now: number) {
    const queued: {
      id: string;
      option: string;
      reserved: Extract<Reservation, { state: "ready" }>;
    }[] = [];
    const rows = this.sql
      .exec(
        `SELECT id, value FROM interaction
       WHERE json_extract(value, '$.kind') IN ('option','submit')
         AND json_extract(value, '$.result') IS NULL
         AND json_extract(value, '$.started') = 0
         AND coalesce(json_extract(value, '$.retryAt'), 0) <= ?
       ORDER BY seen_at LIMIT 8`,
        now,
      )
      .toArray();
    for (const { id: value, value: encoded } of rows) {
      const id = String(value);
      const entry = JSON.parse(String(encoded)) as Interaction;
      if (entry.kind === "submit" && now < entry.at + 3_000) continue;
      const row = this.card(entry.cardKey);
      if (entry.kind === "option" && entry.option && row?.card && this.mayAct(id, now)) {
        queued.push({
          id,
          option: entry.option,
          reserved: {
            state: "ready",
            card: row.card,
            channel: row.channel,
            digest: entry.digest,
            formPreviouslySubmitted: row.typed === true,
          },
        });
      } else {
        this.finish(id, { kind: "canceled" }, now);
      }
    }
    return queued;
  }

  beginAnswer(id: string, now: number): boolean {
    return this.sql.transaction(() => {
      const entry = this.interaction(id);
      if (!entry || entry.started || entry.kind === "open" || !this.mayAct(id, now)) return false;
      this.writeInteraction(id, { ...entry, started: true });
      return true;
    });
  }

  retryAnswer(id: string, now: number, at: number, provenNotAttempted = false): void {
    this.sql.transaction(() => {
      const entry = this.interaction(id);
      if (
        !entry ||
        entry.result ||
        entry.kind !== "option" ||
        (entry.started && !provenNotAttempted)
      )
        return;
      const row = this.card(entry.cardKey);
      if (row?.lock?.id !== id || row.digest !== entry.digest || row.closedAt !== undefined) return;
      const until = Math.min(now + answerLease, row.expiresAt ?? Infinity, entry.at + maxCardAge);
      if (until <= at) return;
      this.writeInteraction(id, { ...entry, started: false, retryAt: at });
      this.writeCard({ ...row, lock: { id, until } });
    });
  }

  mayAct(id: string, now: number): boolean {
    const entry = this.interaction(id);
    if (!entry || entry.result) return false;
    const row = this.card(entry.cardKey);
    return Boolean(
      row?.phase === "posted" &&
      row.closedAt === undefined &&
      row.digest === entry.digest &&
      (!row.expiresAt || row.expiresAt > now) &&
      (entry.kind === "open" ? !row.lock : row.lock?.id === id && row.lock.until > now),
    );
  }

  status(now = Date.now()): { waiting: number; unresolved: number; inFlight: number } {
    const [counts] = this.sql
      .exec(
        `SELECT
         count(CASE WHEN approval.phase = 'posted' THEN 1 END) AS waiting,
         count(CASE WHEN approval.phase IN ('posting', 'parked') OR json_extract(approval.value, '$.lock') IS NOT NULL THEN 1 END) AS unresolved,
         count(CASE WHEN (approval.phase = 'posting' AND approval.due_at > ?)
           OR (json_extract(approval.value, '$.lock.until') > ?
             AND json_extract(interaction.value, '$.result') IS NULL) THEN 1 END) AS inFlight
       FROM approval LEFT JOIN interaction ON interaction.id = json_extract(approval.value, '$.lock.id')`,
        now,
        now,
      )
      .toArray();
    return {
      waiting: Number(counts.waiting),
      unresolved: Number(counts.unresolved),
      inFlight: Number(counts.inFlight),
    };
  }

  inspectEffects() {
    return this.sql
      .exec(`SELECT value FROM approval WHERE phase IN ('posting','parked')
      OR json_extract(value, '$.lock') IS NOT NULL ORDER BY due_at LIMIT 96`)
      .toArray()
      .map((entry) => {
        const row = JSON.parse(String(entry.value)) as CardRecord;
        return {
          key: row.key,
          revision: row.revision,
          channel: row.channel,
          digest: row.digest,
          phase: row.phase,
          startedAt: row.startedAt,
          ...(row.lock
            ? {
                interaction: row.lock.id,
                answerStarted: this.interaction(row.lock.id)?.started === true,
              }
            : {}),
        };
      });
  }

  resolveEffect(input: ApprovalResolution, now: number): boolean {
    return this.sql.transaction(() => {
      const row = this.card(input.key);
      if (!row || row.revision !== input.revision) return false;
      if (input.kind === "post") {
        if (
          !["posting", "parked"].includes(row.phase) ||
          row.startedAt !== input.startedAt ||
          (row.dueAt > now && row.phase === "posting")
        )
          return false;
        this.writeCard({
          ...row,
          ts: input.ts ?? "",
          dueAt: now,
          phase: row.closedAt !== undefined ? "closed" : input.ts ? "posted" : "ready",
          card: row.closedAt !== undefined && !input.ts ? null : row.card,
          dirty: input.ts !== null,
          renderedDigest: undefined,
        });
        return true;
      }
      const action = this.interaction(input.id);
      if (!action?.started || row.lock?.id !== input.id || (!action.result && row.lock.until > now))
        return false;
      if (action.result && action.result.kind !== "uncertain") return false;
      this.writeInteraction(input.id, {
        ...action,
        result: input.applied
          ? { kind: "closed", outcome: "Confirmed by the operator" }
          : { kind: "canceled" },
      });
      this.writeCard(
        input.applied
          ? closedCard(row, now, "Confirmed by the operator")
          : { ...row, lock: undefined },
      );
      return true;
    });
  }
}

type AsyncMethods<T> = {
  [K in keyof T]: T[K] extends (...args: infer P) => infer R
    ? (...args: P) => R | Promise<R>
    : never;
};
export type ApprovalStatePort = AsyncMethods<ApprovalState>;
