import {
  beeperDataRetention,
  boundedRetryAt,
  checkedSweepCadence,
  isDeadline,
  settleAlarm,
  systemClock,
  type AccountMode,
  type AlarmOutcome,
  type Clock,
  type InboxJournal,
  type JournalWake,
  type MatrixBridgeReceipt,
  type MatrixCryptoDevice,
  type MatrixIdentity,
  type MatrixPushReceiver,
  type MatrixWakeHint,
  type SweepCadence,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { CryptoDevice } from "@-/ai.leonsilicon.services.beeper-crypto-device";
import {
  CryptoRequestDeferred,
  CryptoRequestParked,
} from "@-/ai.leonsilicon.services.beeper-crypto-device/errors";
import {
  MatrixError,
  MatrixJsonError,
  MatrixUnknownTokenError,
  type MatrixClient,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { Directory, directoryMaxAge, mutedMaxAge } from "#directory";
import { Events, RetryReceive, type RunContext } from "#events";
import { Journal } from "#journal";
import { Receive } from "#receive";
import { migrate, selectOne, type AccountStorage } from "#storage";

const minute = 60_000;
const continuation = 1_000;
const leaseMs = 45_000;
const activationMs = 25_000;
const pendingIn = 30 * minute;
const maxActive = 10 * minute;
const afterSendWindow = 8_000;
const jobKinds = [
  "sync",
  "pending",
  "verification",
  "gap",
  "wake",
  "directory",
  "mutes",
  "maintenance",
  "replenish",
  "keys",
] as const;
type JobKind = (typeof jobKinds)[number];

export type AccountDevice = MatrixIdentity & {
  client: MatrixClient;
  crypto: MatrixCryptoDevice &
    Partial<
      Pick<
        CryptoDevice,
        | "stats"
        | "flushBackup"
        | "prune"
        | "setBackupKey"
        | "assertOutboundCurrent"
        | "reconcileUpload"
        | "abandonClaim"
      >
    >;
};

export interface AccountOptions {
  loadDevice: (identity: MatrixIdentity) => Promise<AccountDevice | null>;
  enqueue?: (wake: JournalWake) => Promise<void>;
  clock?: Clock;
  cadence?: Partial<SweepCadence>;
  redactText?: (text: string) => string;
  maintain?: () => Promise<void>;
  log?: (record: {
    job: JobKind;
    reason: string;
    attempts: number;
    status?: number | null;
    error?: string;
    aborted?: boolean;
  }) => void;
}

type State = {
  mode: AccountMode["mode"];
  generation: number;
  user_id: string | null;
  device_id: string | null;
  verified_at: number | null;
  last_sync_ok: number | null;
  coverage_anchor: number | null;
  cutoff: number | null;
  last_error: string | null;
  failure_count: number;
  signed_out: number;
  wake: number;
  active_until: number;
  send_until: number;
  recovery: number;
  muted_at: number | null;
  refresh_requested_at: number;
};
type Job = { kind: JobKind; due_at: number; attempts: number; lease_until: number | null };
type Watermark = {
  head: number;
  directory_revision: number;
  sent_head: number;
  sent_directory_revision: number;
  sent_generation: number;
};
type OldestGap = {
  room_id: string;
  event_id: string | null;
  opened_at: number;
  reason: string | null;
  state: string;
};
export type CoverageReport = {
  state: "off" | "bootstrap" | "covered" | "catching_up" | "stale" | "gap" | "signed_out";
  coveredSince: number;
  lastSuccessfulSync: number | null;
  lagMs: number | null;
  missedScheduledService: boolean;
  lastError: string | null;
  failureCount: number;
  oldestGap: {
    roomId: string;
    eventId: string | null;
    openedAt: number;
    reason: string | null;
  } | null;
  /** Rooms with history still to page, by state; `oldestGap` names only one of them. */
  gaps: {
    open: number;
    blocked: number;
    closed: number;
    pages: number;
    blockedBy: Record<string, number>;
  };
  /** Read-only view of what drives the "gap" job; times are relative to now. */
  gapRepair: {
    job: { dueInMs: number; attempts: number; leaseInMs: number | null } | null;
    gapDueInMs: number | null;
    /** Detached jobs of open or closed gaps that the repair query can pick, due now or later. */
    dueNow: number;
    dueLater: number;
    /** Open or closed gaps the repair query cannot see: no job row, not detached, or behind an older gap. */
    unreachable: number;
    /** Gaps the "sync" coverage retry would restart, and open or blocked gaps it cannot (no first page token). */
    retryable: number;
    noInitialToken: number;
  };
  waitingForKeys: number;
  exhaustedKeys: number;
  backupMisses: number;
  backupErrors: number;
};

/** Own one instance per SQLite Durable Object. The app owns credentials and the private RPC wrapper. */
export class BeeperAccount implements InboxJournal, MatrixPushReceiver {
  readonly #clock: Clock;
  readonly #cadence: SweepCadence;
  readonly #journal: Journal;
  readonly #directory: Directory;
  readonly #events: Events;
  readonly #receive: Receive;
  #running = false;
  #activation: AbortController | null = null;
  #cryptoTail: Promise<void> = Promise.resolve();
  #cryptoStats: CryptoDevice["stats"] | undefined;

  private readonly storage: AccountStorage;
  private readonly options: AccountOptions;

  constructor(storage: AccountStorage, options: AccountOptions) {
    this.storage = storage;
    this.options = options;

    migrate(storage);
    this.#clock = options.clock ?? systemClock;
    this.#cadence = checkedSweepCadence(options.cadence);
    this.#journal = new Journal(storage, options.redactText);
    this.#directory = new Directory(storage);
    this.#events = new Events(storage, this.#journal, this.#directory);
    this.#receive = new Receive(storage, this.#directory, this.#events, (record) =>
      this.options.log?.({ job: "gap", ...record }),
    );
  }

  /** Reserve the identity after the authenticated setup path has durably saved the wrapped session. */
  async recordDevice(identity: MatrixIdentity, verifiedAt: number | null): Promise<void> {
    if (
      !identity.userId.startsWith("@") ||
      !identity.deviceId ||
      (verifiedAt !== null && !isDeadline(verifiedAt))
    )
      throw new Error("Invalid Matrix device");
    const state = this.#state();
    if (
      state.user_id !== null &&
      (state.user_id !== identity.userId || state.device_id !== identity.deviceId)
    )
      throw new Error("Matrix device does not match this account");
    const fence = state.signed_out || (state.mode === "live" && verifiedAt === null);
    if (fence) this.#activation?.abort();
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        `UPDATE account SET user_id=?,device_id=?,verified_at=?,signed_out=0,
        failure_count=0,last_error=NULL WHERE id=1`,
        identity.userId,
        identity.deviceId,
        verifiedAt,
      );
      if (fence)
        this.storage.sql.exec(`UPDATE account SET mode='off',generation=generation+1,
        active_until=0,send_until=0,wake=0 WHERE id=1`);
      else if (state.mode !== "off") this.#setJob("sync", this.#clock.now(), 0);
    });
    await this.rearm();
  }

  #state(): State {
    const row = selectOne(this.storage.sql.exec<State>("SELECT * FROM account WHERE id=1"));
    if (!row) throw new Error("Missing Beeper account row");
    return row;
  }

  #watermark(): Watermark {
    const row = selectOne(
      this.storage.sql.exec<Watermark>("SELECT * FROM journal_wake WHERE id=1"),
    );
    if (!row) throw new Error("Missing Beeper wake row");
    return row;
  }

  async mode(): Promise<AccountMode> {
    const { mode, generation } = this.#state();
    return { mode, generation };
  }

  async setMode(
    mode: AccountMode["mode"],
    expectedGeneration: number,
    revokeTransfer?: () => void,
  ): Promise<AccountMode> {
    const current = this.#state();
    if (!["off", "shadow", "live"].includes(mode) || current.generation !== expectedGeneration)
      throw new Error("Account mode conflict");
    if (mode !== "off" && (!current.device_id || current.signed_out))
      throw new Error("Account device unavailable");
    if (mode === "live" && current.verified_at === null)
      throw new Error("Account verification required");
    if (mode !== current.mode || revokeTransfer) {
      this.#activation?.abort();
      const generation = current.generation + 1;
      if (!Number.isSafeInteger(generation)) throw new RangeError("Account generation limit");
      this.storage.transactionSync(() => {
        revokeTransfer?.();
        this.storage.sql.exec(
          `UPDATE account SET mode=?,generation=?,active_until=0,send_until=0,wake=0 WHERE id=1`,
          mode,
          generation,
        );
        const now = this.#clock.now();
        if (mode !== "off") {
          this.#setJob("sync", now, 0);
          this.#scheduleCoverageJobs(now);
          if (mode === "live" && this.options.enqueue) this.#setJob("wake", now, 0);
        }
      });
    }
    await this.rearm();
    return this.mode();
  }

  #setJob(kind: JobKind, dueAt: number, attempts: number): void {
    this.storage.sql.exec(
      `INSERT INTO jobs(kind,scope,due_at,attempts) VALUES (?,'',?,?)
      ON CONFLICT(kind,scope) DO UPDATE SET due_at=excluded.due_at,attempts=excluded.attempts,lease_until=NULL`,
      kind,
      dueAt,
      attempts,
    );
  }

  #job(kind: JobKind): Job | undefined {
    return selectOne(
      this.storage.sql.exec<Job>("SELECT * FROM jobs WHERE kind=? AND scope=''", kind),
    );
  }

  #deleteJob(kind: JobKind): void {
    this.storage.sql.exec("DELETE FROM jobs WHERE kind=? AND scope=''", kind);
  }

  #scheduleCoverageJobs(now: number): void {
    if (!this.#job("maintenance")) this.#setJob("maintenance", now + minute, 0);
    if (!this.#job("keys")) this.#setJob("keys", now + minute, 0);
    if (!this.#job("directory")) {
      const refreshed = this.#directory.meta("refreshed_at");
      this.#setJob(
        "directory",
        refreshed === null ? now + this.#cadence.ordinaryMs : refreshed + directoryMaxAge,
        0,
      );
    }
    if (!this.#job("mutes"))
      this.#setJob("mutes", (this.#state().muted_at ?? now - mutedMaxAge) + mutedMaxAge, 0);
  }

  #reservation(now: number): void {
    this.storage.sql.exec("UPDATE account SET wake=1 WHERE id=1");
    const job = this.#job("sync");
    if (!job || (job.attempts === 0 && !job.lease_until))
      this.#setJob("sync", Math.min(job?.due_at ?? now, now), 0);
  }

  async wakeForPush(_hint: MatrixWakeHint): Promise<void> {
    const state = this.#state();
    if (state.mode === "off" || state.signed_out) return;
    this.storage.transactionSync(() => this.#reservation(this.#clock.now()));
    await this.rearm();
  }

  async requestSync(input: { reason: "grok" | "tool"; activeUntil?: number }): Promise<void> {
    const state = this.#state();
    if (state.mode === "off" || state.signed_out) throw new Error("Account receive is unavailable");
    const now = this.#clock.now();
    this.storage.transactionSync(() => {
      if (
        input.reason === "grok" &&
        input.activeUntil !== undefined &&
        isDeadline(input.activeUntil)
      )
        this.storage.sql.exec(
          "UPDATE account SET active_until=MAX(active_until,?) WHERE id=1",
          Math.min(input.activeUntil, now + maxActive),
        );
      this.#reservation(now);
    });
    await this.runDue();
  }

  /** Register a verified Matrix acceptance under the send service's trusted room and bridge. */
  async afterSend(input: {
    roomId: string;
    eventId: string;
    bridgeSender: string;
    generation: number;
  }): Promise<void> {
    const state = this.#state();
    if (state.mode !== "live" || state.signed_out || state.generation !== input.generation) return;
    const now = this.#clock.now();
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO sent_watch VALUES (?,?,?,?)",
        input.eventId,
        input.roomId,
        input.bridgeSender,
        now + afterSendWindow,
      );
      this.storage.sql.exec(
        `UPDATE account SET send_until=?,sent_room=?,sent_event=?,sent_bridge=? WHERE id=1`,
        now + afterSendWindow,
        input.roomId,
        input.eventId,
        input.bridgeSender,
      );
      this.#events.matchBridgeWatch(input.roomId, input.eventId, input.bridgeSender, now);
      this.#reservation(now);
    });
    await this.rearm();
  }

  bridgeStatus(roomId: string, eventId: string): MatrixBridgeReceipt | null {
    return this.#events.receipt(roomId, eventId);
  }

  /**
   * Activations can run back to back, so an operator action cannot wait for an idle moment.
   * Abort the running one, which yields at its next await, and wait for it to finish.
   */
  async #interrupt(): Promise<boolean> {
    for (let waited = 0; this.#running; waited += 50) {
      if (waited >= 10_000) return false;
      this.#activation?.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  async retryBlockedCoverage(kind: "sync" | "directory" = "sync"): Promise<boolean> {
    if (!(await this.#interrupt())) return false;
    const state = this.#state();
    if (state.mode === "off" || state.signed_out) return false;
    const reserved = this.storage.transactionSync(() => {
      if (!this.#receive.retryBlockedRound(kind)) return false;
      this.#setJob(kind, this.#clock.now(), 0);
      return true;
    });
    await this.rearm();
    return reserved;
  }

  async reopenVerification(roomId: string, eventId: string): Promise<boolean> {
    if (!(await this.#interrupt())) return false;
    const state = this.#state();
    if (state.mode === "off" || state.signed_out) return false;
    const now = this.#clock.now();
    const reopened = this.storage.transactionSync(() => {
      if (!this.#events.reopenVerification(roomId, eventId, now)) return false;
      this.#setJob("verification", now, 0);
      return true;
    });
    await this.rearm();
    return reopened;
  }

  async requestDirectoryRefresh(maxAgeMs = 0): Promise<void> {
    const state = this.#state();
    if (state.mode === "off" || state.signed_out) return;
    const now = this.#clock.now();
    const refreshed =
      this.#directory.meta("refreshed_started_at") ?? this.#directory.meta("refreshed_at");
    if (maxAgeMs > 0 && refreshed !== null && now - refreshed < maxAgeMs) return;
    const job = this.#job("directory");
    if (maxAgeMs === 0)
      this.storage.sql.exec("UPDATE account SET refresh_requested_at=? WHERE id=1", now);
    if (!this.#receive.round("directory") && !job?.attempts && !job?.lease_until)
      this.#setJob("directory", now, 0);
    await this.rearm();
  }

  async requestBackup(): Promise<void> {
    const state = this.#state();
    if (state.mode !== "live" || state.signed_out) return;
    const job = this.#job("keys");
    if (!job?.lease_until && !job?.attempts) this.#setJob("keys", this.#clock.now(), 0);
    await this.rearm();
  }

  async directoryPage(input: { after?: string; limit?: number } = {}) {
    return this.#directory.page(input.after ?? null, input.limit ?? 100);
  }

  roomRecord(roomId: string) {
    return this.#directory.room(roomId);
  }

  searchRooms(input: Parameters<Directory["search"]>[0]) {
    return this.#directory.search(input);
  }

  directoryStatus() {
    return {
      revision: this.#directory.revision,
      refreshedAt: this.#directory.meta("refreshed_at"),
      mutedAt: this.#state().muted_at,
      rebuilding: Boolean(this.#receive.round("directory")),
    };
  }

  deviceRevision(joined: readonly string[]) {
    return (
      selectOne(
        this.storage.sql.exec<{ revision: number }>(
          "SELECT COALESCE(MAX(revision),0) AS revision FROM crypto_device_change JOIN json_each(?) ON user_id=value",
          JSON.stringify(joined),
        ),
      )?.revision ?? 0
    );
  }

  async rooms(roomIds: string[]) {
    if (roomIds.length > 200) throw new RangeError("Too many room lookups");
    return roomIds.flatMap((id) => {
      const found = this.#directory.roomInfo(id);
      return found ? [found] : [];
    });
  }

  async connections() {
    return this.#directory.connections();
  }

  async senderNames(userIds: string[]): Promise<Record<string, string>> {
    if (userIds.length > 200) throw new RangeError("Too many sender lookups");
    const results: [string, string][] = [];
    const state = this.#state();
    let runtime: AccountDevice | undefined;
    let misses = 0;
    for (const id of new Set(userIds)) {
      let name = this.#directory.sender(id, this.#clock.now());
      if (name === undefined && misses < 8 && state.mode !== "off" && !state.signed_out) {
        misses++;
        runtime ??= await this.#loadDevice(state);
        try {
          const profile = await runtime.client.profile(id);
          name =
            typeof profile.displayname === "string"
              ? profile.displayname.slice(0, 2048)
              : undefined;
          if (name) this.#directory.profile(id, name, this.#clock.now());
        } catch (error) {
          if (error instanceof MatrixUnknownTokenError) throw error;
        }
      }
      if (name) results.push([id, name]);
    }
    return Object.fromEntries(results);
  }

  async journalHead(): Promise<JournalWake> {
    const wake = this.#watermark();
    return {
      version: 1,
      generation: this.#state().generation,
      head: wake.head,
      directoryRevision: wake.directory_revision,
    };
  }

  #readBoundary(roomId?: string, network?: string): number {
    const round = this.#receive.round("sync");
    const phase = round?.phase;
    if (
      (phase === "gap_replay" || phase === "timeline" || phase === "commit") &&
      ((!roomId && !network) ||
        selectOne(
          this.storage.sql.exec(
            `SELECT 1 FROM round_room rr LEFT JOIN rooms r USING(room_id) WHERE round_id=?
              AND (? IS NULL OR room_id=?) AND (? IS NULL OR COALESCE(r.network,'unknown') IN (?,'unknown','')) LIMIT 1`,
            round?.id ?? -1,
            roomId ?? null,
            roomId ?? null,
            network ?? null,
            network ?? null,
          ),
        ))
    )
      throw new RetryReceive("sync_applying");
    const state = this.#state();
    if (state.recovery || this.#coverageGap(roomId, network))
      throw new RetryReceive("coverage_gap");
    return state.coverage_anchor ?? 0;
  }

  async changes(input: Parameters<InboxJournal["changes"]>[0], network?: string) {
    return this.storage.transactionSync(() =>
      this.#journal.changes(
        input,
        this.#readBoundary(input.roomId, network),
        this.#clock.now(),
        network,
      ),
    );
  }

  feedDelivery(roomId: string, eventId: string, revision: number, network: string) {
    const room = this.#directory.roomInfo(roomId);
    if (room?.network !== network) return null;
    try {
      const boundary = this.#readBoundary(roomId);
      const round = this.#receive.round("sync");
      if (
        round &&
        selectOne(
          this.storage.sql.exec(
            "SELECT 1 FROM round_room WHERE round_id=? AND room_id=?",
            round.id,
            roomId,
          ),
        )
      )
        return null;
      const entry = this.#journal.delivery(roomId, eventId, revision, boundary, this.#clock.now());
      return entry ? { room, entry } : null;
    } catch (error) {
      if (error instanceof RetryReceive) return null;
      throw error;
    }
  }

  journalRetentionFloor() {
    return this.#journal.retentionFloor(this.#clock.now());
  }

  receiveRounds() {
    return {
      sync: this.#receive.round("sync")?.phase ?? null,
      directory: this.#receive.round("directory")?.phase ?? null,
    };
  }

  pruneLocalRetention(now: number): boolean {
    return this.storage.transactionSync(() => {
      const more = this.#journal.prune(now);
      const moreGaps = this.#receive.pruneGaps(now);
      const moreProfiles = this.#directory.pruneSenderCache(now);
      this.storage.sql.exec(
        "DELETE FROM sent_watch WHERE until_at<=?",
        now - beeperDataRetention.journalMs,
      );
      this.storage.sql.exec(
        "DELETE FROM bridge_receipt WHERE at<=?",
        now - beeperDataRetention.journalMs,
      );
      this.storage.sql.exec("DELETE FROM bridge_candidate WHERE expires_at<=?", now);
      return more || moreGaps || moreProfiles;
    });
  }

  pruneCryptoRetention(now: number) {
    return this.withCrypto(({ crypto }) => this.#pruneCrypto(crypto, now));
  }

  async #pruneCrypto(crypto: AccountDevice["crypto"], now: number) {
    const cutoff = now - beeperDataRetention.journalMs;
    return crypto.prune?.({
      now,
      pendingSince: (roomId, sessionId) =>
        selectOne(
          this.storage.sql.exec<{ at: number | null }>(
            `SELECT MAX(at) AS at FROM (
                  SELECT j.received_at AS at FROM pending_key p JOIN journal j USING (event_id)
                    WHERE p.room_id=?1 AND p.session_id=?2 AND j.received_at>?3
                  UNION ALL
                  SELECT r.captured_at FROM sync_stage s JOIN sync_round r ON r.id=s.round_id
                    WHERE s.room_id=?1 AND r.captured_at>?3 AND r.kind='sync'
                    AND json_extract(s.payload,'$.event.outerType')='m.room.encrypted'
                    AND json_extract(s.payload,'$.event.content.session_id')=?2
                  UNION ALL
                  SELECT e.received_at FROM gap_event e
                    WHERE e.room_id=?1 AND e.received_at>?3
                    AND json_extract(e.payload,'$.outerType')='m.room.encrypted'
                    AND json_extract(e.payload,'$.content.session_id')=?2
                )`,
            roomId,
            sessionId,
            cutoff,
          ),
        )?.at ?? undefined,
    });
  }

  async latest(input: Parameters<InboxJournal["latest"]>[0]) {
    return this.#journal.latest(input, this.#readBoundary(input.roomId), this.#clock.now());
  }

  #coverageGap(roomId?: string, network?: string) {
    return selectOne(
      this.storage.sql.exec<OldestGap>(
        `
      SELECT * FROM (
        SELECT g.room_id,g.event_id,g.opened_at,g.reason,g.state FROM room_gap g
        LEFT JOIN sync_round r ON r.id=g.round_id
        LEFT JOIN coverage_gap_job j USING(round_id,room_id)
        WHERE (j.detached=1 OR (r.phase<>'capture' AND r.kind='sync' AND g.state<>'closed'))
        UNION ALL
        SELECT room_id,event_id,opened_at,CASE WHEN opened_at<=? THEN 'event_payload_expired'
          WHEN parked=1 THEN 'event_verification_parked' ELSE 'unresolved_event_verification' END,'blocked' FROM coverage_verification
      ) gaps WHERE (? IS NULL OR room_id=?)
        AND (? IS NULL OR COALESCE((SELECT network FROM rooms WHERE room_id=gaps.room_id),'unknown') IN (?,'unknown',''))
        ORDER BY opened_at,room_id LIMIT 1`,
        this.#clock.now() - beeperDataRetention.journalMs,
        roomId ?? null,
        roomId ?? null,
        network ?? null,
        network ?? null,
      ),
    );
  }

  coverage(): CoverageReport {
    const state = this.#state();
    const lagMs =
      state.last_sync_ok === null ? null : Math.max(0, this.#clock.now() - state.last_sync_ok);
    const gap = this.#coverageGap();
    let status: CoverageReport["state"] = "covered";
    if (state.signed_out) status = "signed_out";
    else if (state.mode === "off") status = "off";
    else if (gap || state.recovery) status = "gap";
    else if (lagMs === null) status = "bootstrap";
    else if (lagMs >= pendingIn) status = "stale";
    else if (this.#receive.round("sync")) status = "catching_up";
    const pending = selectOne(
      this.storage.sql.exec<{ waiting: number; exhausted: number }>(
        "SELECT COUNT(*) AS waiting, COALESCE(SUM(attempts>=5),0) AS exhausted FROM pending_key",
      ),
    );
    const gaps = selectOne(
      this.storage.sql.exec<{ open: number; blocked: number; closed: number; pages: number }>(
        `SELECT COALESCE(SUM(state='open'),0) AS open, COALESCE(SUM(state='blocked'),0) AS blocked,
          COALESCE(SUM(state='closed'),0) AS closed, COALESCE(SUM(pages),0) AS pages FROM room_gap`,
      ),
    );
    const now = this.#clock.now();
    const gapJob = this.#job("gap");
    const gapDue = this.#receive.gapDueAt;
    const repair = selectOne(
      this.storage.sql.exec<{ due_now: number; due_later: number; reachable: number }>(
        `SELECT COALESCE(SUM(j.due_at<=?),0) AS due_now, COALESCE(SUM(j.due_at>?),0) AS due_later,
          COUNT(*) AS reachable FROM coverage_gap_job j JOIN room_gap g USING(round_id,room_id)
         WHERE j.detached=1 AND g.state IN ('open','closed')
         AND NOT EXISTS (SELECT 1 FROM sync_round r WHERE r.id=g.round_id)
         AND NOT EXISTS (SELECT 1 FROM room_gap older WHERE older.room_id=g.room_id AND older.round_id<g.round_id)`,
        now,
        now,
      ),
    );
    const live = selectOne(
      this.storage.sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM room_gap WHERE state IN ('open','closed')",
      ),
    );
    return {
      state: status,
      coveredSince: state.coverage_anchor ?? 0,
      lastSuccessfulSync: state.last_sync_ok,
      lagMs,
      missedScheduledService:
        (lagMs ?? (state.cutoff === null ? 0 : this.#clock.now() - state.cutoff)) >= 5 * minute,
      lastError: state.last_error,
      failureCount: state.failure_count,
      oldestGap: gap
        ? {
            roomId: gap.room_id,
            eventId: gap.event_id,
            openedAt: gap.opened_at,
            reason: gap.reason,
          }
        : null,
      gaps: {
        open: gaps?.open ?? 0,
        blocked: gaps?.blocked ?? 0,
        closed: gaps?.closed ?? 0,
        pages: gaps?.pages ?? 0,
        blockedBy: Object.fromEntries(
          [
            ...this.storage.sql.exec<{ reason: string; n: number }>(
              "SELECT COALESCE(reason,'unknown') AS reason, COUNT(*) AS n FROM room_gap WHERE state='blocked' GROUP BY 1",
            ),
          ].map((row) => [row.reason, row.n]),
        ),
      },
      gapRepair: {
        job: gapJob
          ? {
              dueInMs: gapJob.due_at - now,
              attempts: gapJob.attempts,
              leaseInMs: gapJob.lease_until === null ? null : gapJob.lease_until - now,
            }
          : null,
        gapDueInMs: gapDue === null ? null : gapDue - now,
        dueNow: repair?.due_now ?? 0,
        dueLater: repair?.due_later ?? 0,
        unreachable: Math.max(0, (live?.n ?? 0) - (repair?.reachable ?? 0)),
        retryable: this.#receive.retryableGaps("sync"),
        noInitialToken:
          selectOne(
            this.storage.sql.exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM coverage_gap_job j JOIN room_gap g USING(round_id,room_id)
               WHERE g.state IN ('open','blocked') AND j.initial_token IS NULL`,
            ),
          )?.n ?? 0,
      },
      waitingForKeys: pending?.waiting ?? 0,
      exhaustedKeys: pending?.exhausted ?? 0,
      backupMisses: this.#journal.position("backup_miss"),
      backupErrors: this.#journal.position("backup_error"),
    };
  }

  cryptoStats() {
    return this.#cryptoStats?.();
  }

  #enabledJob(kind: JobKind, state: State): boolean {
    return (
      jobKinds.includes(kind) &&
      state.mode !== "off" &&
      !state.signed_out &&
      (kind !== "wake" || (state.mode === "live" && Boolean(this.options.enqueue)))
    );
  }

  #alarm(): AlarmOutcome {
    const state = this.#state();
    if (state.signed_out) return { kind: "signed_out" };
    let at = Infinity;
    for (const job of this.storage.sql.exec<Job>("SELECT * FROM jobs WHERE scope=''")) {
      if (this.#enabledJob(job.kind, state))
        at = Math.min(at, Math.max(job.due_at, job.lease_until ?? 0));
    }
    return Number.isFinite(at) ? { kind: "scheduled", at } : { kind: "idle" };
  }

  rearm(): Promise<void> {
    return settleAlarm(this.storage, this.#alarm());
  }

  async #loadDevice(state: State): Promise<AccountDevice> {
    if (!state.user_id || !state.device_id) throw new RetryReceive("device_unavailable");
    const device = await this.options.loadDevice({
      userId: state.user_id,
      deviceId: state.device_id,
    });
    if (!device || device.userId !== state.user_id || device.deviceId !== state.device_id)
      throw new RetryReceive("device_unavailable");
    this.#cryptoStats = device.crypto.stats?.bind(device.crypto);
    return device;
  }

  #recoverJob(job: Job, error: unknown, state: State): void {
    const now = this.#clock.now();
    if (error instanceof MatrixUnknownTokenError) {
      this.storage.sql.exec("UPDATE account SET signed_out=1,last_error='signed_out' WHERE id=1");
      return;
    }
    const matrix = error instanceof MatrixError ? error : null;
    const reason =
      error instanceof RetryReceive
        ? error.reason
        : error instanceof MatrixJsonError
          ? "matrix_json"
          : matrix?.status === 429
            ? "rate_limited"
            : matrix
              ? "matrix_transport"
              : "receive_error";
    const attempts = Math.min(job.attempts + 1, 30);
    const at = boundedRetryAt({
      now,
      fallbackMs: Math.min(30_000, attempts * 2_000),
      maxMs: 300_000,
      minMs: continuation,
      retryAfter: matrix?.retryAfter,
      matrixRetryAfterMs: matrix?.retryAfterMs,
    });
    this.storage.transactionSync(() => {
      this.#setJob(job.kind, at, attempts);
      if (job.kind === "sync" && this.#state().generation === state.generation)
        this.storage.sql.exec(
          "UPDATE account SET last_error=?,failure_count=? WHERE id=1",
          reason,
          attempts,
        );
    });
    this.options.log?.({ job: job.kind, reason, attempts });
  }

  #logicallyDue(now: number): void {
    const pending = this.#events.pendingDueAt(now);
    const retry = this.#job("pending");
    if (
      pending !== null &&
      !retry?.attempts &&
      !retry?.lease_until &&
      (!retry || pending < retry.due_at)
    )
      this.#setJob("pending", Math.max(now, pending), 0);
    const verification = this.#events.verificationDueAt(now);
    if (verification !== null && !this.#job("verification"))
      this.#setJob("verification", Math.max(now, verification), 0);
    const gap = this.#receive.gapDueAt;
    const gapJob = this.#job("gap");
    if (gap !== null && !gapJob?.lease_until && (!gapJob || gap < gapJob.due_at))
      this.#setJob("gap", Math.max(now, gap), 0);
    const mint = this.#watermark();
    const state = this.#state();
    const wake = this.#job("wake");
    const syncPhase = this.#receive.round("sync")?.phase;
    if (
      this.#enabledJob("wake", state) &&
      !wake &&
      syncPhase !== "gap_replay" &&
      syncPhase !== "timeline" &&
      syncPhase !== "commit" &&
      (mint.head > mint.sent_head ||
        mint.directory_revision > mint.sent_directory_revision ||
        mint.sent_generation !== state.generation)
    )
      this.#setJob("wake", now, 0);
  }

  async #enqueue(): Promise<void> {
    const send = this.options.enqueue;
    if (!send) return;
    const wake = await this.journalHead();
    const state = this.#state();
    const previous = this.#watermark();
    if (
      state.mode !== "live" ||
      state.generation !== wake.generation ||
      (previous.sent_generation === wake.generation &&
        previous.sent_head >= wake.head &&
        previous.sent_directory_revision >= wake.directoryRevision)
    )
      return;
    await send(wake);
    this.storage.sql.exec(
      `UPDATE journal_wake SET sent_head=?,sent_directory_revision=?,sent_generation=? WHERE id=1`,
      wake.head,
      wake.directoryRevision,
      wake.generation,
    );
  }

  #nextSweep(now: number, state: State): number {
    if (state.wake) return now;
    if (state.send_until > now) return Math.min(state.send_until, now + this.#cadence.afterSendMs);
    if (state.active_until > now)
      return Math.min(state.active_until, now + this.#cadence.activeGrokMs);
    return now + this.#cadence.ordinaryMs;
  }

  async #execute(job: Job, state: State, ctx: RunContext | null): Promise<void> {
    const now = this.#clock.now();
    if (job.kind === "wake") {
      const phase = this.#receive.round("sync")?.phase;
      if (phase === "gap_replay" || phase === "timeline" || phase === "commit") {
        this.#setJob("wake", now + continuation, 0);
        return;
      }
      await this.#enqueue();
      this.#deleteJob("wake");
      return;
    }
    if (job.kind === "maintenance") {
      const more = this.pruneLocalRetention(now);
      this.#setJob("maintenance", now + (more ? continuation : minute), 0);
      if (state.mode === "live") await this.options.maintain?.();
      return;
    }
    if (!ctx) throw new Error("Account device was not loaded");
    switch (job.kind) {
      case "sync": {
        const complete = await this.#receive.run("sync", ctx);
        const current = this.#state();
        if (state.generation === current.generation)
          this.#setJob(
            "sync",
            complete ? this.#nextSweep(ctx.now(), current) : ctx.now() + continuation,
            0,
          );
        if (
          complete &&
          this.#directory.meta("refreshed_at") === null &&
          !this.#receive.round("directory")
        ) {
          this.storage.sql.exec(
            "INSERT OR IGNORE INTO directory_meta VALUES ('refreshed_at',?)",
            String(ctx.now()),
          );
          this.#setJob("directory", ctx.now() + directoryMaxAge, 0);
        }
        break;
      }
      case "directory": {
        const complete = await this.#receive.run("directory", ctx);
        const started = this.#directory.meta("refreshed_started_at") ?? 0;
        const again = this.#state().refresh_requested_at > started;
        this.#setJob(
          "directory",
          ctx.now() + (complete && !again ? directoryMaxAge : continuation),
          0,
        );
        break;
      }
      case "gap":
        await this.#receive.repairGap(ctx);
        if (this.#receive.gapDueAt !== null)
          this.#setJob("gap", Math.max(ctx.now() + continuation, this.#receive.gapDueAt), 0);
        else this.#deleteJob("gap");
        break;
      case "verification":
        await this.#events.retryVerification(ctx);
        this.#deleteJob("verification");
        break;
      case "pending":
        await this.#events.retryPending(ctx);
        this.#deleteJob("pending");
        break;
      case "mutes":
        if (now - (state.muted_at ?? -mutedMaxAge) >= mutedMaxAge) {
          ctx.requests++;
          const rules = await ctx.client.pushRules(ctx.signal);
          this.storage.transactionSync(() => this.#directory.mutes(rules, ctx.now()));
        }
        this.#setJob("mutes", (this.#state().muted_at ?? ctx.now()) + mutedMaxAge, 0);
        break;
      case "replenish": {
        try {
          await ctx.cryptoWork(() =>
            ctx.crypto.flush((method, path, body) => {
              if (ctx.signal.aborted || ctx.requests >= 16) throw new CryptoRequestDeferred();
              ctx.requests++;
              return ctx.client.request(method, path, body, ctx.signal);
            }),
          );
          this.#deleteJob("replenish");
        } catch (error) {
          if (error instanceof CryptoRequestParked)
            this.#setJob("replenish", ctx.now() + minute, 0);
          else if (error instanceof CryptoRequestDeferred)
            this.#setJob("replenish", ctx.now() + continuation, 0);
          else throw error;
        }
        break;
      }
      case "keys": {
        const crypto = (await this.#loadDevice(state)).crypto;
        const canUpload = () => {
          const current = this.#state();
          return current.mode === "live" && current.generation === state.generation;
        };
        const send: MatrixClient["request"] = (method, path, body) => {
          if (ctx.signal.aborted || ctx.requests >= 16 || (method === "PUT" && !canUpload()))
            throw new CryptoRequestDeferred();
          ctx.requests++;
          return ctx.client.request(method, path, body, ctx.signal);
        };
        const more = await ctx.cryptoWork(async () => {
          const retention = await this.#pruneCrypto(crypto, now);
          if (!canUpload()) return retention?.more;
          if (ctx.requests >= 16) return true;
          try {
            return (await crypto.flushBackup?.(send)) || retention?.more;
          } catch (error) {
            if (!(error instanceof CryptoRequestDeferred)) throw error;
            return true;
          }
        });
        this.#setJob("keys", ctx.now() + (more ? 10_000 : minute), 0);
        break;
      }
    }
  }

  async #run(): Promise<void> {
    let ctx: RunContext | null = null;
    let attempts = 0;
    const activation = new AbortController();
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException("The operation timed out.", "TimeoutError")),
      activationMs,
    );
    this.#activation = activation;
    const signal = AbortSignal.any([deadline.signal, activation.signal]);
    try {
      for (let steps = 0; steps < 12 && !signal.aborted && (ctx?.requests ?? 0) < 16; steps++) {
        const state = this.#state();
        const now = this.#clock.now();
        this.#logicallyDue(now);
        const job = jobKinds.flatMap((kind) => {
          const item = this.#job(kind);
          return item &&
            this.#enabledJob(kind, state) &&
            item.due_at <= now &&
            (item.lease_until ?? 0) <= now &&
            (kind !== "sync" || attempts < 4)
            ? [item]
            : [];
        })[0];
        if (!job) return;
        this.storage.transactionSync(() => {
          this.storage.sql.exec(
            "UPDATE jobs SET lease_until=? WHERE kind=? AND scope=''",
            now + leaseMs,
            job.kind,
          );
          if (job.kind === "sync") this.storage.sql.exec("UPDATE account SET wake=0 WHERE id=1");
        });
        await this.rearm();
        try {
          if (!ctx && job.kind !== "wake" && job.kind !== "maintenance") {
            const device = await this.#loadDevice(state);
            ctx = {
              ...device,
              now: () => this.#clock.now(),
              signal,
              requests: 0,
              backups: new Set(),
              bridgeSenders: new Map(),
              cryptoWork: (work) => this.#exclusiveCrypto(work),
            };
          }
          if (job.kind === "sync") attempts++;
          if (activation.signal.aborted) return;
          const started = Date.now();
          try {
            await this.#execute(job, state, ctx);
          } finally {
            // Wall clock on purpose: the injected clock may be frozen. Names the job that eats the budget.
            const seconds = Math.round((Date.now() - started) / 1000);
            if (seconds >= 10 || signal.aborted)
              this.options.log?.({
                job: job.kind,
                reason: "slow",
                attempts: seconds,
                aborted: signal.aborted,
              });
          }
        } catch (error) {
          if (activation.signal.aborted) return;
          this.#recoverJob(job, error, state);
        }
      }
    } finally {
      clearTimeout(timer);
      this.#activation = null;
      this.#logicallyDue(this.#clock.now());
      await this.rearm();
    }
  }

  #exclusiveCrypto<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#cryptoTail.then(work);
    this.#cryptoTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** Share the crypto executor with trusted send and setup adapters in the same Durable Object. */
  withCrypto<T>(work: (device: AccountDevice) => Promise<T>): Promise<T> {
    return this.#exclusiveCrypto(async () => work(await this.#loadDevice(this.#state())));
  }

  async runDue(): Promise<void> {
    // A concurrent request has already reserved its next wake in SQLite. Re-arm from that state.
    if (this.#running) return this.rearm();
    this.#running = true;
    try {
      await this.#run();
    } finally {
      this.#running = false;
    }
  }

  async alarm(): Promise<void> {
    await this.runDue();
  }
}
