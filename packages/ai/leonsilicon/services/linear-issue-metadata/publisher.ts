import {
  boundedRetryAt,
  isDeadline,
  settleAlarm,
  systemClock,
  type Clock,
  type JournalWake,
  type JsonObject,
  type MetadataWrite,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type {
  MetadataAccount,
  MetadataDirectory,
  MetadataTarget,
  MetadataWriteOutcome,
} from "#ports";
import {
  CycleFailure,
  encodeRecord,
  publicationPlan,
  slackAddress,
  visibilityType,
  type BridgeRoom,
  type LinearSnapshotSource,
} from "#snapshot";
import { Store, type DirectoryVersion, type LinearMetadataStorage, type Pending } from "#store";

const pollMs = 10_000;
const refreshMs = 60_000;
const batchSize = 4;
const maxPages = 50;
const pageSize = 100;

export interface LinearMetadataOptions {
  directory: MetadataDirectory;
  account: MetadataAccount;
  source?: LinearSnapshotSource;
  clock?: Clock;
  log?: (entry: { reason: string; pending: number; ambiguous: number }) => void;
}

export type LinearMetadataStatus =
  | {
      running: false;
      reason: string;
      ambiguous: number;
      unresolved?: MetadataTarget[];
    }
  | {
      running: true;
      lastSuccess: string | null;
      failure: string | null;
      published: number;
      publishedProjects: number;
      projectVisibilityPublished: boolean;
      unmatched: number;
      unmatchedProjects: number;
      pending: number;
      ambiguous: number;
      nextCycleAt: number;
    };

function newer(
  wake: Pick<JournalWake, "generation" | "directoryRevision">,
  generation: number,
  revision: number,
) {
  return (
    wake.generation > generation ||
    (wake.generation === generation && wake.directoryRevision > revision)
  );
}

function target(record: Pick<Pending, "type" | "room_id">): MetadataTarget {
  return record.type === visibilityType
    ? { type: record.type }
    : { type: record.type, roomId: record.room_id };
}

function write(record: Pending): MetadataWrite {
  return { ...target(record), record: JSON.parse(record.payload) as JsonObject };
}

function retryAt(now: number, attempts: number): number {
  return boundedRetryAt({ now, fallbackMs: pollMs * 2 ** Math.min(attempts, 3), maxMs: refreshMs });
}

async function readDependency<T>(run: () => Promise<T>, reason: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CycleFailure) throw error;
    throw new CycleFailure(reason);
  }
}

/** Alarm and RPC logic for the SQLite Durable Object hosted by beeper-inbox. */
export class LinearMetadata {
  readonly #storage: LinearMetadataStorage;
  readonly #store: Store;
  readonly #options: LinearMetadataOptions;
  readonly #clock: Clock;
  #active: Promise<void> | null = null;

  constructor(storage: LinearMetadataStorage, options: LinearMetadataOptions) {
    this.#storage = storage;
    this.#store = new Store(storage);
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
  }

  status(): LinearMetadataStatus {
    const { enabled, mode, lastSuccess, failure, unmatched, unmatchedProjects, nextCycleAt } =
      this.#store.state();
    const counts = this.#store.counts();
    if (!this.#options.source) return this.#idle("no settings file", counts.ambiguous);
    if (!enabled) return this.#idle("disabled", counts.ambiguous);
    if (mode === "shadow" || mode === "off") return this.#idle(mode, counts.ambiguous);
    return {
      running: true,
      lastSuccess,
      failure,
      unmatched,
      unmatchedProjects,
      nextCycleAt,
      ...counts,
    };
  }

  #idle(reason: string, ambiguous: number): LinearMetadataStatus {
    return ambiguous
      ? { running: false, reason, ambiguous, unresolved: this.#store.unresolved().map(target) }
      : { running: false, reason, ambiguous };
  }

  async setEnabled(enabled: boolean): Promise<LinearMetadataStatus> {
    const state = this.#store.state();
    if (state.enabled !== enabled) {
      this.#store.save({
        ...state,
        enabled,
        epoch: state.epoch + 1,
        nextCycleAt: this.#clock.now(),
      });
    }
    await this.ensureAlarm();
    return this.status();
  }

  inspectAttempts() {
    return this.#store.unresolved().map((row) => ({ ...target(row), signature: row.signature }));
  }

  async resolveAbsent(
    input: MetadataTarget & { signature: string; expectedGeneration: number },
  ): Promise<boolean> {
    const state = this.#store.state();
    if (state.enabled || this.#active || !/^[a-f0-9]{64}$/.test(input.signature)) return false;
    const pending = this.#store
      .unresolved()
      .find(
        (row) =>
          row.type === input.type &&
          row.room_id === (input.roomId ?? "") &&
          row.signature === input.signature,
      );
    const record = pending && this.#store.attemptPayload(pending);
    if (!record) return false;
    const mode = await this.#options.directory.mode();
    if (
      mode.mode !== "off" ||
      mode.generation !== input.expectedGeneration ||
      this.#store.state().epoch !== state.epoch
    )
      return false;
    const cleared = await this.#options.account.resolveAbsentMetadata?.({
      ...write(record),
      expectedGeneration: mode.generation,
    });
    if (!cleared || this.#store.state().epoch !== state.epoch) return false;
    this.#store.removeAttempt(record);
    return true;
  }

  async journalChanged(wake: JournalWake): Promise<"accepted" | "disabled" | "superseded"> {
    const state = this.#store.state();
    if (!state.enabled || !this.#options.source) return "disabled";
    if (wake.version !== 1 || !isDeadline(wake.generation) || !isDeadline(wake.directoryRevision)) {
      throw new RangeError("invalid directory wake");
    }
    const floor = state.wake;
    if (
      (floor && !newer(wake, floor.generation, floor.directoryRevision)) ||
      (state.directory && !newer(wake, state.directory.generation, state.directory.revision))
    ) {
      return "superseded";
    }
    this.#store.save({
      ...state,
      wake: { generation: wake.generation, directoryRevision: wake.directoryRevision },
      nextCycleAt: this.#clock.now(),
    });
    await this.ensureAlarm();
    return "accepted";
  }

  /** App watchdog and enablement can restore a missing alarm from persisted state. */
  async ensureAlarm(): Promise<void> {
    const { enabled, nextCycleAt } = this.#store.state();
    if (!enabled || !this.#options.source) {
      await settleAlarm(this.#storage, { kind: "idle" });
    } else if (!this.#active) {
      await settleAlarm(this.#storage, {
        kind: "scheduled",
        at: Math.max(this.#clock.now(), nextCycleAt),
      });
    }
  }

  async alarm(): Promise<void> {
    if (this.#active) return this.#active;
    const { enabled, nextCycleAt } = this.#store.state();
    const source = this.#options.source;
    if (!enabled || !source || nextCycleAt > this.#clock.now()) return this.ensureAlarm();

    const active = this.#run(source);
    this.#active = active;
    try {
      await active;
    } finally {
      this.#active = null;
      await this.ensureAlarm();
    }
  }

  async #run(source: LinearSnapshotSource): Promise<void> {
    const { epoch, wake } = this.#store.state();
    const now = this.#clock.now();
    await settleAlarm(this.#storage, {
      kind: "scheduled",
      at: boundedRetryAt({
        now,
        fallbackMs: refreshMs,
        maxMs: refreshMs,
      }),
    });

    let failure: string | null = null;
    let retryAfter: string | null = null;
    let current = false;
    try {
      const cycle = await this.#cycle(source, epoch);
      current = cycle !== undefined;
      failure = cycle ?? null;
    } catch (error) {
      if (!(error instanceof CycleFailure)) throw error;
      failure = error.message;
      retryAfter = error.retryAfter;
    }

    const state = this.#store.state();
    if (state.epoch !== epoch) return;
    const counts = this.#store.counts();
    const end = this.#clock.now();
    const hinted =
      state.wake !== null && (!wake || newer(state.wake, wake.generation, wake.directoryRevision));
    const pollAt = boundedRetryAt({
      now: end,
      retryAfter,
      fallbackMs: pollMs,
      minMs: pollMs,
      maxMs: refreshMs,
    });
    const soonestJob = current
      ? Math.min(this.#store.nextWorkAt() ?? pollAt, state.directory?.refreshAt ?? pollAt)
      : pollAt;
    const nextCycleAt = hinted ? end : Math.min(pollAt, Math.max(end + 1_000, soonestJob));
    const settled = current && !failure && counts.pending === 0 && counts.ambiguous === 0;
    const problem =
      failure ??
      (counts.ambiguous ? "unresolved account data writes" : counts.pending ? state.failure : null);
    this.#store.save({
      ...state,
      nextCycleAt,
      failure: problem,
      lastSuccess: settled ? new Date(end).toISOString() : state.lastSuccess,
    });
    if (problem && problem !== state.failure)
      this.#options.log?.({
        reason: problem,
        pending: counts.pending,
        ambiguous: counts.ambiguous,
      });
  }

  async #cycle(source: LinearSnapshotSource, epoch: number): Promise<string | null | undefined> {
    const { directory } = this.#options;
    const mode = await readDependency(() => directory.mode(), "account mode unavailable");
    const state = this.#store.state();
    if (state.epoch !== epoch) return;
    this.#store.save({ ...state, mode: mode.mode });
    if (mode.mode !== "live") return;
    if (!isDeadline(mode.generation)) throw new CycleFailure("invalid account generation");
    const version = await this.#directory(mode.generation);
    const rooms = this.#store.rooms();
    const plan = await this.#plan(source, rooms, version, epoch);
    if (!plan) return;

    const recovered = this.#store.attempts(this.#clock.now(), batchSize);
    const reconciled = await Promise.all(
      recovered.map((record) => this.#reconcile(record, version, source, rooms, epoch)),
    );
    if (!this.#current(version, epoch)) return;
    if (reconciled.includes(true))
      this.#store.apply(plan, version.generation, this.#clock.now(), true);
    const pending = this.#store.desired(this.#clock.now(), batchSize);
    const outcomes = await Promise.all(
      pending.map((record) => this.#inspect(record, version.generation)),
    );
    const ready = pending.filter((_, index) => outcomes[index] === "ready");
    let failed = pending.filter(
      (record, index) => outcomes[index] === "unavailable" && record.type !== visibilityType,
    ).length;
    let visibilityFailed = pending.some(
      (record, index) => outcomes[index] === "unavailable" && record.type === visibilityType,
    );
    let latestFailure = plan.failure;

    if (ready.length) {
      // The readback and the directory calls may have waited. Fetch the authoritative snapshot again.
      const head = await this.#head(version.generation);
      if (head.directoryRevision !== version.revision)
        throw new CycleFailure("Slack directory revision changed");
      const latest = await this.#plan(source, rooms, version, epoch);
      if (!latest) return;
      latestFailure = latest.failure;
      const current = ready.filter((record) => this.#store.isDesired(record));
      const results = await this.#publish(current, version, epoch);
      failed += current.filter(
        (record, index) => results[index] !== "verified" && record.type !== visibilityType,
      ).length;
      visibilityFailed ||= current.some(
        (record, index) => results[index] !== "verified" && record.type === visibilityType,
      );
    }
    if (!this.#current(version, epoch)) return;
    return (
      latestFailure ??
      (visibilityFailed
        ? "project visibility write failed"
        : failed
          ? `${failed} room writes failed`
          : null)
    );
  }

  async #plan(
    source: LinearSnapshotSource,
    rooms: BridgeRoom[],
    version: DirectoryVersion,
    epoch: number,
  ) {
    if (!this.#current(version, epoch)) return null;
    const snapshot = await readDependency(source, "Linear issue snapshot unavailable");
    if (!this.#current(version, epoch)) return null;
    const plan = publicationPlan(snapshot, rooms);
    this.#store.apply(plan, version.generation, this.#clock.now());
    return plan;
  }

  #current(version: DirectoryVersion, epoch: number): boolean {
    const state = this.#store.state();
    return (
      state.enabled &&
      state.epoch === epoch &&
      (!state.wake || !newer(state.wake, version.generation, version.revision))
    );
  }

  async #head(generation: number): Promise<JournalWake> {
    const head = await readDependency(
      () => this.#options.directory.journalHead(),
      "Slack directory unavailable",
    );
    const { wake } = this.#store.state();
    if (
      head.generation !== generation ||
      !isDeadline(head.directoryRevision) ||
      (wake && newer(wake, generation, head.directoryRevision))
    ) {
      throw new CycleFailure("Slack directory revision changed");
    }
    return head;
  }

  async #directory(generation: number): Promise<DirectoryVersion> {
    const head = await this.#head(generation);
    const previous = this.#store.state().directory;
    if (
      previous &&
      (previous.generation > generation ||
        (previous.generation === generation && previous.revision > head.directoryRevision))
    ) {
      throw new CycleFailure("Slack directory revision regressed");
    }
    const now = this.#clock.now();
    const refresh = !previous || previous.generation !== generation || previous.refreshAt <= now;
    if (!refresh && previous.revision === head.directoryRevision) return previous;
    const rooms = await this.#readRooms(refresh);
    const after = await this.#head(generation);
    if (after.directoryRevision !== head.directoryRevision)
      throw new CycleFailure("Slack directory revision changed");
    const version = {
      generation,
      revision: head.directoryRevision,
      refreshAt: refresh
        ? boundedRetryAt({ now: this.#clock.now(), fallbackMs: refreshMs, maxMs: refreshMs })
        : previous.refreshAt,
    };
    this.#store.replaceDirectory(rooms, version);
    return version;
  }

  async #readRooms(refresh: boolean): Promise<BridgeRoom[]> {
    const rooms = new Map<string, BridgeRoom>();
    const deadline = this.#clock.now() + 20_000;
    let offset = 0;
    for (let page = 0; page < maxPages && this.#clock.now() < deadline; page++) {
      const result = await readDependency(
        () =>
          this.#options.directory.callInbox("list_conversations", {
            network: "slack",
            limit: pageSize,
            offset,
            refresh: refresh && page === 0,
          }),
        "Slack directory unavailable",
      );
      if (!result.ok) throw new CycleFailure("Slack directory unavailable");
      const { conversations, next_offset: next } = result.value;
      if (conversations.length > pageSize) throw new CycleFailure("invalid Slack directory page");
      for (const room of conversations) {
        if (
          room.network !== "slack" ||
          !room.bridge ||
          room.is_direct ||
          !room.room_id.startsWith("!") ||
          room.room_id.length > 1_024 ||
          (room.name?.length ?? 0) > 1_024
        )
          continue;
        const { room_type: type, channel_id: channel, network_id: network } = room.bridge;
        if (type === "dm" || type === "group_dm" || type === "space") continue;
        const address = slackAddress(channel, network);
        if (!address) continue;
        if (rooms.has(room.room_id)) throw new CycleFailure("duplicate Slack directory room");
        rooms.set(room.room_id, { roomId: room.room_id, name: room.name, ...address });
      }
      if (next === null) return [...rooms.values()];
      if (!Number.isSafeInteger(next) || next <= offset)
        throw new CycleFailure("invalid Slack directory cursor");
      offset = next;
    }
    throw new CycleFailure("Slack directory scan exceeded budget");
  }

  async #read(record: Omit<Pending, "payload">, generation: number) {
    try {
      const read = await this.#options.account.readMetadata({
        ...target(record),
        expectedGeneration: generation,
      });
      if (read.state !== "found") return { status: read.state, reservation: read.reservation };
      return {
        status: encodeRecord(read.record).signature === record.signature ? "matches" : "different",
        reservation: read.reservation,
      } as const;
    } catch {
      return { status: "unavailable" } as const;
    }
  }

  async #reconcile(
    record: Omit<Pending, "payload">,
    version: DirectoryVersion,
    source: LinearSnapshotSource,
    rooms: BridgeRoom[],
    epoch: number,
  ): Promise<boolean> {
    const { status, reservation } = await this.#read(record, version.generation);
    const now = this.#clock.now();
    if (status === "matches") {
      this.#store.verify(record, version.generation, now);
      return true;
    }
    if (status === "missing" || status === "different") {
      const head = await this.#head(version.generation);
      if (
        head.directoryRevision === version.revision &&
        (await this.#plan(source, rooms, version, epoch))
      ) {
        const desired = this.#store.desiredAttempt(record);
        if (!desired && this.#current(version, epoch)) {
          const payload = this.#store.attemptPayload(record);
          if (
            reservation === "missing" ||
            (payload &&
              (await this.#options.account
                .abandonUnsentMetadata?.({
                  ...write(payload),
                  expectedGeneration: version.generation,
                  expectedDirectoryRevision: version.revision,
                })
                .catch(() => false)))
          ) {
            this.#store.removeAttempt(record);
            return true;
          }
        }
        if (desired && this.#current(version, epoch)) {
          const result = await this.#options.account
            .publishMetadataChecked({
              ...write(desired),
              expectedGeneration: version.generation,
              expectedDirectoryRevision: version.revision,
            })
            .catch(() => "unknown");
          if (result === "verified") {
            this.#store.verify(record, version.generation, this.#clock.now());
            return true;
          }
        }
      }
    }
    this.#store.defer(record, retryAt(now, record.attempts), "write_attempt");
    return false;
  }

  async #inspect(record: Pending, generation: number) {
    const { status: result } = await this.#read(record, generation);
    const now = this.#clock.now();
    if (result === "matches") {
      this.#store.verify(record, generation, now);
      return "verified";
    }
    if (result === "unavailable") {
      this.#store.defer(record, retryAt(now, record.attempts), "desired");
      return "unavailable";
    }
    return "ready";
  }

  async #publish(
    records: Pending[],
    version: DirectoryVersion,
    epoch: number,
  ): Promise<MetadataWriteOutcome[]> {
    if (!records.length) return [];
    this.#store.reserve(records, this.#clock.now());
    await this.#storage.sync();
    const fence = {
      expectedGeneration: version.generation,
      expectedDirectoryRevision: version.revision,
    };
    return Promise.all(
      records.map(async (record) => {
        let outcome: MetadataWriteOutcome = "not_attempted";
        if (this.#current(version, epoch)) {
          try {
            outcome = await this.#options.account.publishMetadataChecked({
              ...write(record),
              ...fence,
            });
          } catch {
            outcome = "unknown";
          }
        }
        const now = this.#clock.now();
        if (outcome === "verified") {
          this.#store.verify(record, version.generation, now);
        } else if (outcome === "not_attempted") {
          this.#store.removeAttempt(record);
          this.#store.defer(record, retryAt(now, record.attempts), "desired");
        } else {
          this.#store.defer(record, retryAt(now, 0), "write_attempt");
        }
        return outcome;
      }),
    );
  }
}
