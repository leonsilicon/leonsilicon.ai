import {
  beeperDataRetention,
  boundedRetryAt,
  isDeadline,
  settleAlarm,
  systemClock,
  type Alarm,
  type Clock,
  type FeedDeliveryRequest,
  type FeedDeliverySnapshot,
  type InboxService,
  type JournalEntry,
  type JournalPage,
  type JournalWake,
  type JournalWakeSink,
  type RoomInfo,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { FeedChannel } from "#channel";
import { FAIL_CLOSED, ruleVerdict, verdictFrom, type ScreenInput } from "#decisions";
import { mirrorText } from "#format";
import type { FeedSettings, NetworkFeed } from "#settings";
import {
  checkEntry,
  FeedStore,
  parseLegacyState,
  type Delivery,
  type FeedDatabase,
  type Pending,
  type Provisioning,
} from "#state";
import {
  decide,
  DecisionFailure,
  FeedSlack,
  SlackFailure,
  slackTimestamp,
  type Transport,
} from "#transport";

const sweepMs = 60_000;
const cycleMs = 5_000;
const screenMs = 15 * 60_000;
const lifetime = beeperDataRetention.journalMs;
const pageSize = 100;

export type FeedInbox = Pick<
  InboxService,
  "journalHead" | "changes" | "rooms" | "senderNames" | "mode" | "callInbox"
> & {
  journalRetentionFloor?(): Promise<number>;
  deliverySnapshot(input: FeedDeliveryRequest): Promise<FeedDeliverySnapshot>;
};
interface EngineOptions {
  config: NetworkFeed;
  settings: FeedSettings | null;
  inbox: FeedInbox;
  database: FeedDatabase;
  alarm: Alarm;
  slack: FeedSlack | null;
  decisionsURL: string;
  fetch: Transport;
  clock?: Clock;
}

const unique = (ids: string[]) => [...new Set(ids)];
const validHint = (hint: JournalWake) =>
  hint?.version === 1 && [hint.generation, hint.head, hint.directoryRevision].every(isDeadline);

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validatePage(page: JournalPage, after: number, limit: number, room?: string): void {
  if (
    ![page.cursor, page.head, page.floor, page.coveredSince].every(isDeadline) ||
    page.cursor < after ||
    page.head < page.cursor ||
    page.floor > page.head ||
    typeof page.more !== "boolean" ||
    !Array.isArray(page.entries) ||
    page.entries.length > limit
  )
    throw new Error("invalid feed journal page");
  let prior = after;
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const row of page.entries) {
    if (
      !checkEntry(row) ||
      row.rev <= prior ||
      row.rev > page.cursor ||
      (room && row.roomId !== room)
    )
      throw new Error("invalid feed journal entry");
    bytes += encoder.encode(JSON.stringify(row)).length;
    if (bytes > 4 * 1024 * 1024) throw new Error("feed journal page too large");
    prior = row.rev;
  }
}

export class FeedEngine implements JournalWakeSink {
  readonly #options: EngineOptions;
  readonly #store: FeedStore;
  readonly #clock: Clock;
  readonly #channel: FeedChannel | null;
  readonly #roomIds: ReadonlySet<string> | null;
  #running: Promise<void> | undefined;
  #effect: Promise<unknown> | undefined;
  #alarmWrites = Promise.resolve();
  #epoch = 0;

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#store = new FeedStore(options.database, options.config);
    this.#clock = options.clock ?? systemClock;
    this.#channel = options.slack && new FeedChannel(this.#store, options.slack, options.config);
    this.#roomIds = options.settings?.roomIds ? new Set(options.settings.roomIds) : null;
    const saved = this.#store.feed();
    const configured = Number(!!options.settings);
    const allowedRooms = this.#roomIds?.size ?? null;
    const invites = options.settings?.invite.length ?? 0;
    if (
      saved.configured !== configured ||
      saved.allowed_rooms !== allowedRooms ||
      saved.invite_count !== invites
    )
      this.#store.exec(
        "UPDATE feed SET configured = ?, allowed_rooms = ?, invite_count = ?",
        configured,
        allowedRooms,
        invites,
      );
  }

  #now = (): number => this.#clock.now();

  #active(): boolean {
    return !!(this.#options.settings && this.#options.slack && this.#store.feed().enabled);
  }

  #allowed(roomId: string): boolean {
    return this.#roomIds === null || this.#roomIds.has(roomId);
  }

  #future(delay: number): number {
    return boundedRetryAt({ now: this.#now(), fallbackMs: delay, maxMs: delay });
  }

  #log(reason: string, event?: string): void {
    console.info("beeper feed", {
      feed: this.#options.config.name,
      reason,
      ...(event ? { event } : {}),
    });
  }

  #scheduled(recovery = false): Promise<void> {
    const task = this.#alarmWrites.then(async () => {
      const { alarm } = this.#options;
      if (!this.#active()) return settleAlarm(alarm, { kind: "idle" });
      const now = this.#now();
      const feed = this.#store.feed();
      const deliveryAt = this.#store.first<{ at: number | null }>(
        "SELECT min(retry_at) AS at FROM delivery WHERE phase != 'sent'",
      )?.at;
      const next = Math.min(
        feed.sweep_at,
        feed.wake_at ?? Infinity,
        this.#store.pendingAt(lifetime) ?? Infinity,
        deliveryAt ?? Infinity,
      );
      const at = recovery ? this.#future(8000) : Math.max(now, feed.cycle_at, next);
      await settleAlarm(alarm, { kind: "scheduled", at });
    });
    this.#alarmWrites = task.catch(() => {});
    return task;
  }

  async journalChanged(wake: JournalWake): ReturnType<JournalWakeSink["journalChanged"]> {
    if (!validHint(wake)) throw new Error("invalid journal wake");
    if (!this.#active()) return "disabled";
    // A future or delayed generation is evaluated against the account before touching the cursor.
    if (!this.#store.wake(wake, this.#now())) return "superseded";
    await this.#scheduled();
    return "accepted";
  }

  watchdog(): Promise<void> {
    return this.#scheduled();
  }

  async setEnabled(enabled: boolean) {
    if (typeof enabled !== "boolean") throw new Error("invalid feed switch");
    if (enabled && (!this.#options.settings || !this.#options.slack))
      throw new Error("feed settings unavailable");
    this.#epoch++;
    this.#store.exec(
      "UPDATE feed SET enabled = ?, wake_at = ?, cycle_at = 0",
      Number(enabled),
      enabled ? this.#now() : null,
    );
    await this.#scheduled();
    if (!enabled) await this.#effect;
    return this.status();
  }

  status() {
    const feed = this.#store.feed();
    const unresolved = this.#store.rows<
      Pick<
        Delivery,
        "event_id" | "room_id" | "channel" | "parent_ts" | "phase" | "key" | "started_at"
      >
    >(
      "SELECT event_id, room_id, channel, parent_ts, phase, key, started_at FROM delivery WHERE phase != 'sent' ORDER BY started_at LIMIT 100",
    );
    const provisioning = this.#store.rows<Pick<Provisioning, "operation" | "channel" | "phase">>(
      "SELECT operation, channel, phase FROM channel_provision WHERE phase != 'sent' ORDER BY started_at",
    );
    const pending =
      this.#store.first<{ count: number }>("SELECT count(*) AS count FROM pending")?.count ?? 0;
    const unresolvedCount =
      this.#store.first<{ count: number }>(
        "SELECT count(*) AS count FROM delivery WHERE phase != 'sent'",
      )?.count ?? 0;
    return {
      feed: this.#options.config.name,
      destination: this.#options.config.destination,
      configured: Boolean(feed.configured),
      allowlistedRooms: feed.allowed_rooms,
      inviteCount: feed.invite_count,
      enabled: Boolean(feed.enabled),
      cursor: feed.cursor,
      startAt: feed.since_ms,
      lastTickAt: feed.last_tick,
      problem: feed.problem,
      posted: feed.posted,
      expired: feed.expired,
      pending,
      gap: feed.gap_from !== null ? { from: feed.gap_from, floor: feed.gap_floor } : null,
      unresolved,
      unresolvedCount,
      provisioning,
    };
  }

  async importLegacy(
    value: unknown,
    staged?: { head: number; floor: number; dataset: string },
  ): Promise<void> {
    const state = parseLegacyState(value);
    const fingerprint = await digest(JSON.stringify(state));
    const { inbox } = this.#options;
    const mode = await inbox.mode();
    if (mode.mode === "live") throw new Error("feed state import requires fenced account");
    const head = await inbox.journalHead();
    const floor =
      staged?.floor ??
      (inbox.journalRetentionFloor
        ? await inbox.journalRetentionFloor()
        : (await inbox.changes({ after: 0, limit: 1 })).floor);
    const targetHead = staged?.head ?? head.head;
    if (!isDeadline(floor) || floor > targetHead) throw new Error("invalid retention floor");
    const current = await inbox.mode();
    if (
      current.mode === "live" ||
      current.generation !== mode.generation ||
      head.generation !== mode.generation
    )
      throw new Error("feed import generation changed");
    this.#store.importLegacy(state, targetHead, floor, fingerprint, staged?.dataset);
  }

  async checkLegacy(value: unknown, head: number, floor: number) {
    const state = parseLegacyState(value);
    const fingerprint = await digest(JSON.stringify(state));
    if ((await this.#options.inbox.mode()).mode === "live")
      throw new Error("Feed import requires fenced account");
    this.#store.validateLegacy(state, head, floor, fingerprint);
  }

  async abortLegacy(dataset: string) {
    if ((await this.#options.inbox.mode()).mode === "live")
      throw new Error("Feed abort requires fenced account");
    this.#store.abortLegacy(dataset);
  }

  exportLegacy() {
    if (this.#active() || this.#effect || this.status().unresolvedCount)
      throw new Error("feed export requires a fenced and reconciled consumer");
    return this.#store.snapshot();
  }

  async resolve(eventId: string, ts: string | null): Promise<void> {
    if (this.#store.feed().enabled || this.#effect || this.#running)
      throw new Error("feed must be fenced before resolution");
    if (ts !== null && !slackTimestamp.test(ts)) throw new Error("invalid Slack receipt");
    const record = this.#store.delivery(eventId);
    if (!record || record.phase === "sent") throw new Error("no unresolved Slack delivery");
    if (ts === null) this.#store.clearAbsent(record);
    else this.#store.receipt(record, ts);
    await this.#scheduled();
  }

  alarm(): Promise<void> {
    this.#running ??= this.#run().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    await this.#scheduled(true);
    if (!this.#active()) return;
    const epoch = this.#epoch;
    try {
      const now = this.#now();
      const feed = this.#store.feed();
      if (feed.cycle_at <= now) await this.#tick(epoch);
    } catch {
      if (epoch === this.#epoch) {
        this.#store.exec(
          "UPDATE feed SET problem = 'cycle_retry', wake_at = 0, cycle_at = ?",
          this.#future(cycleMs),
        );
        this.#log("cycle_retry");
      }
    }
    await this.#scheduled();
  }

  async #tick(epoch: number): Promise<void> {
    const { inbox } = this.#options;
    const started = this.#now();
    const deadline = this.#future(25_000);
    const mode = await inbox.mode();
    if (epoch !== this.#epoch || !this.#active()) return;
    if (mode.mode !== "live") {
      this.#store.exec(
        "UPDATE feed SET problem = 'account_fenced', cycle_at = ?",
        this.#future(sweepMs),
      );
      return;
    }
    this.#store.exec("UPDATE feed SET cycle_at = 0, problem = NULL");
    const feed = this.#store.feed();
    if (mode.generation < feed.generation) {
      this.#store.exec(
        "UPDATE feed SET cycle_at = ?, problem = 'generation_pending'",
        this.#future(cycleMs),
      );
      return;
    }
    if (
      mode.generation !== feed.generation ||
      feed.since_ms === null ||
      feed.sweep_at <= started ||
      feed.wake_at !== null
    ) {
      await this.#collect(epoch, mode.generation);
    }
    if (epoch !== this.#epoch || !this.#active()) return;
    this.#store.expire(this.#now(), lifetime);
    this.#store.exec(
      `DELETE FROM delivery WHERE key IN (
      SELECT key FROM delivery WHERE phase = 'sent' AND started_at < ? ORDER BY started_at LIMIT 100)`,
      started - beeperDataRetention.sendLedgerMs,
    );
    const toReconcile = this.#store.first<Delivery>(
      "SELECT * FROM delivery WHERE phase != 'sent' AND retry_at <= ? ORDER BY retry_at LIMIT 1",
      this.#now(),
    );
    if (toReconcile) await this.#reconcile(toReconcile);
    const ready = this.#store.ready(this.#now());
    if (ready.length && this.#now() < deadline && epoch === this.#epoch)
      await this.#deliver(ready, mode.generation, epoch, deadline);
    if (epoch === this.#epoch) this.#store.exec("UPDATE feed SET last_tick = ?", this.#now());
  }

  async #collect(epoch: number, generation: number): Promise<void> {
    const { inbox, config } = this.#options;
    const start = this.#now();
    const head = await inbox.journalHead();
    if (epoch !== this.#epoch || !this.#active()) return;
    if (!validHint(head) || head.generation !== generation)
      throw new Error("journal generation changed");
    // Consume only the hint observed before the read. Hints arriving during changes/rooms are retained.
    const seen = this.#store.feed();
    if (seen.generation > generation) return;
    this.#store.wake(head, start);
    this.#store.exec("UPDATE feed SET wake_at = NULL, sweep_at = ?", this.#future(sweepMs));
    if (seen.since_ms === null) {
      this.#store.exec("UPDATE feed SET since_ms = ?, cursor = ?", start, head.head);
      if (seen.head > head.head)
        this.#store.exec("UPDATE feed SET wake_at = ?", this.#future(cycleMs));
      return;
    }
    if (head.head < seen.cursor) throw new Error("journal cursor ahead of head");
    const page = await inbox.changes({ after: seen.cursor, limit: pageSize });
    validatePage(page, seen.cursor, pageSize);
    const floor = page.roomFloor ?? page.floor;
    const scanned = page.scannedThrough ?? page.cursor;
    if (
      ![floor, scanned].every(isDeadline) ||
      floor > page.head ||
      scanned < page.cursor ||
      scanned > page.head ||
      (page.more && scanned !== page.cursor)
    )
      throw new Error("invalid feed scope checkpoint");
    if (scanned === seen.cursor && (page.more || page.head > scanned))
      throw new Error("journal cursor made no progress");
    if (epoch !== this.#epoch || !this.#active() || this.#store.feed().generation !== generation)
      return;
    if (floor > seen.cursor) {
      this.#store.exec(
        "UPDATE feed SET gap_from = coalesce(gap_from, ?), gap_floor = ?",
        seen.cursor,
        floor,
      );
      this.#log("retention_gap");
    }
    const candidates = page.entries.filter(
      (entry) =>
        entry.redacted ||
        (this.#allowed(entry.roomId) &&
          entry.ts >= seen.since_ms! &&
          (!entry.edited || entry.seq > seen.cursor || this.#store.pending(entry.eventId))),
    );
    const ids = unique(candidates.filter((entry) => !entry.redacted).map((entry) => entry.roomId));
    const rooms = await this.#rooms(ids);
    if (epoch !== this.#epoch || !this.#active() || this.#store.feed().generation !== generation)
      return;
    const entries = candidates.filter((entry) => {
      const room = rooms.get(entry.roomId);
      return entry.redacted || !room || room.network === config.network;
    });
    this.#store.collect(entries, scanned, this.#now());
    if (page.more || scanned < Math.max(page.head, this.#store.feed().head))
      this.#store.exec("UPDATE feed SET wake_at = ?", this.#now());
  }

  async #rooms(ids: string[]): Promise<Map<string, RoomInfo>> {
    const rooms = ids.length ? await this.#options.inbox.rooms(ids) : [];
    const requested = new Set(ids);
    const byId = new Map<string, RoomInfo>();
    for (const room of rooms) {
      if (!requested.has(room.roomId) || byId.has(room.roomId))
        throw new Error("inconsistent feed directory");
      byId.set(room.roomId, room);
    }
    return byId;
  }

  async #deliveryRooms(items: Pending[]): Promise<Map<string, RoomInfo>> {
    const ids = unique(
      items.map(({ message }) => message.roomId).filter((id) => this.#allowed(id)),
    );
    const rooms = await this.#rooms(ids);
    if (rooms.size === ids.length || this.#store.feed().next_refresh > this.#now()) return rooms;
    this.#store.exec("UPDATE feed SET next_refresh = ?", this.#future(sweepMs));
    try {
      const result = await this.#options.inbox.callInbox("list_conversations", {
        refresh: true,
        limit: 1,
      });
      if (result.ok) return await this.#rooms(ids);
    } catch {
      // An independent message with a known room can continue.
    }
    this.#log("directory_refresh_retry");
    return rooms;
  }

  async #deliver(
    items: Pending[],
    generation: number,
    epoch: number,
    deadline: number,
  ): Promise<void> {
    const rooms = await this.#deliveryRooms(items);
    const senders = unique(
      items
        .filter(
          ({ message }) =>
            !message.isMe && rooms.get(message.roomId)?.network === this.#options.config.network,
        )
        .map(({ message }) => message.sender),
    );
    const names = senders.length ? await this.#senderNames(senders, deadline) : {};
    for (const item of items) {
      if (this.#now() >= deadline || epoch !== this.#epoch || !this.#active()) break;
      const { message } = item;
      if (this.#store.blocked(message.roomId)) continue;
      const room = rooms.get(message.roomId);
      if (
        !this.#allowed(message.roomId) ||
        (room && room.network !== this.#options.config.network)
      ) {
        this.#store.remove(message.eventId);
        continue;
      }
      if (!room) {
        this.#retry(item);
        continue;
      }
      try {
        const from = message.isMe
          ? "Leon"
          : Object.hasOwn(names, message.sender) && names[message.sender]
            ? names[message.sender]
            : message.sender;
        await this.#deliverOne(item, room, from, generation, epoch, deadline);
      } catch {
        this.#retry(item);
        this.#log("delivery_retry", message.eventId);
      }
    }
  }

  async #senderNames(senders: string[], deadline: number): Promise<Record<string, string>> {
    const budget = Math.min(1_000, deadline - this.#now());
    if (budget <= 0) return {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#options.inbox.senderNames(senders).catch(() => ({})),
        new Promise<Record<string, string>>((resolve) => {
          timer = setTimeout(() => resolve({}), budget);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #deliverOne(
    item: Pending,
    room: RoomInfo,
    from: string,
    generation: number,
    epoch: number,
    deadline: number,
  ): Promise<void> {
    const { settings, slack, config } = this.#options;
    const { message } = item;
    if (!settings || !slack || !this.#channel) return;
    const fresh = () => this.#fresh(message, generation, epoch);
    if (!item.verdict) {
      const screeningInput = (currentRoom: RoomInfo): ScreenInput => ({
        chat: {
          title: currentRoom.name ?? "Beeper conversation",
          network: config.network,
          type: currentRoom.isDirect ? "direct" : "room",
        },
        // Go screens the single author message as contact content even when Leon wrote it.
        messages: [{ from, owner: false, text: message.text, type: message.type }],
      });
      let input = screeningInput(room);
      const local = ruleVerdict(input);
      if (!local) {
        const currentRoom = await fresh();
        if (!currentRoom) return;
        input = screeningInput(currentRoom);
      }
      if (epoch !== this.#epoch || !this.#active() || this.#now() >= deadline) return;
      if (!(await this.#screen(item, input, local, epoch, deadline))) return;
    }
    const pin = settings.destination;
    const channel = await (
      pin
        ? this.#channel.verify(pin).then(() => pin.channel)
        : this.#channel.get({
            now: this.#now,
            invite: settings.invite,
            fresh: async () => !!(await fresh()),
            track: this.#track,
          })
    ).catch((error: unknown) => {
      this.#retry(item, error);
      this.#log("destination_retry", message.eventId);
      return null;
    });
    if (channel === false) {
      this.#store.put({ ...item, retryAt: this.#now() });
      return;
    }
    if (!channel) {
      // A setup call may already have installed a more specific retry time.
      if (item.retryAt <= this.#now()) this.#retry(item);
      return;
    }
    const key =
      "bf_" + (await digest(JSON.stringify([config.name, message.roomId, message.eventId])));
    if (!item.verdict) return;
    const text = mirrorText(message, room, from, item.verdict);
    const hash = await digest(text);
    const root = this.#store.root(message.roomId);
    if (pin && root && root.channel !== channel)
      throw new Error("Migrated feed root belongs to another destination");
    let parent = root?.channel === channel ? root.ts : null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (pin && parent) {
        const writer = await this.#channel.verify(pin);
        const rootState = await slack.verifyRoot(channel, parent, writer);
        if (rootState === "unavailable")
          throw new Error("Slack feed root is unavailable or belongs to another writer");
        if (rootState === "missing") {
          this.#store.clearRoot(message.roomId, channel, parent);
          parent = null;
        }
      }
      if (pin) await this.#channel.verify(pin);
      const currentRoom = await fresh();
      if (epoch !== this.#epoch || !this.#active() || this.#now() >= deadline) return;
      if (!currentRoom || text !== mirrorText(message, currentRoom, from, item.verdict)) {
        this.#retry(item);
        return;
      }
      const record: Delivery = {
        key,
        event_id: message.eventId,
        room_id: message.roomId,
        rev: message.rev,
        phase: "reserved",
        channel,
        parent_ts: parent,
        slack_ts: null,
        digest: hash,
        started_at: this.#now(),
        retry_at: this.#future(cycleMs),
      };
      this.#store.reserve(record);
      const replacement = await this.#track(async () => {
        let ts: string;
        try {
          ts = await slack.post(channel, text, parent, key);
        } catch (error) {
          return this.#postFailed(item, record, error);
        }
        this.#store.receipt(record, ts);
        return false;
      });
      if (!replacement) return;
      parent = null;
    }
  }

  #postFailed(item: Pending, record: Delivery, error: unknown): boolean {
    if (error instanceof SlackFailure && error.definite) {
      const replace =
        record.parent_ts !== null && ["thread_not_found", "message_not_found"].includes(error.code);
      this.#store.rejected(record, replace);
      if (!replace) {
        this.#channel?.invalidate();
        this.#retry(item, error);
        this.#log("slack_retry", item.message.eventId);
      }
      return replace;
    }
    this.#log("receipt_unknown", item.message.eventId);
    return false;
  }

  async #fresh(message: JournalEntry, generation: number, epoch: number): Promise<RoomInfo | null> {
    if (epoch !== this.#epoch || !this.#active() || !this.#allowed(message.roomId)) return null;
    const { inbox, config } = this.#options;
    const current = await inbox.deliverySnapshot({
      roomId: message.roomId,
      eventId: message.eventId,
      revision: message.rev,
    });
    if (epoch !== this.#epoch || !this.#active() || generation !== this.#store.feed().generation)
      return null;
    if (
      current?.generation === generation &&
      current.room.roomId === message.roomId &&
      current.room.network === config.network &&
      current.entry.roomId === message.roomId &&
      current.entry.eventId === message.eventId &&
      current.entry.rev === message.rev &&
      !current.entry.redacted &&
      current.entry.sender === message.sender &&
      current.entry.isMe === message.isMe
    )
      return current.room;
    if ((await inbox.journalHead()).head > this.#store.feed().cursor)
      this.#store.exec("UPDATE feed SET wake_at = ?", this.#now());
    return null;
  }

  async #screen(
    item: Pending,
    input: ScreenInput,
    local: ReturnType<typeof ruleVerdict>,
    epoch: number,
    deadline: number,
  ): Promise<boolean> {
    const { settings, decisionsURL, fetch: fetcher } = this.#options;
    if (!settings) return false;
    try {
      item.verdict =
        local ??
        verdictFrom(
          await this.#track(() =>
            decide(input, {
              fetch: fetcher,
              baseURL: decisionsURL,
              key: settings.openAIKey,
              now: this.#now,
              attempt: item.screenAttempts,
              timeoutMs: Math.min(10_000, deadline - this.#now()),
            }),
          ),
        );
    } catch (error) {
      if (epoch !== this.#epoch || !this.#active()) return false;
      if (this.#now() - item.queuedAt < screenMs) {
        if (error instanceof DecisionFailure && error.retryable && item.screenAttempts < 2) {
          item.screenAttempts++;
          item.retryAt = error.retryAt;
          this.#store.put(item);
        } else this.#retry(item);
        this.#log("screening_retry", item.message.eventId);
        return false;
      }
      item.verdict = FAIL_CLOSED;
    }
    if (epoch !== this.#epoch || !this.#active()) return false;
    item.attempts = 0;
    item.screenAttempts = 0;
    item.retryAt = 0;
    this.#store.put(item);
    return true;
  }

  #retry(item: Pending, error?: unknown): void {
    if (error instanceof SlackFailure && error.code === "ratelimited" && !item.shortRetry) {
      const seconds = Number(error.retryAfter);
      if (Number.isFinite(seconds) && seconds <= 10) {
        item.shortRetry = true;
        item.retryAt = this.#future(Math.max(1, Math.ceil(seconds * 1000)));
        this.#store.put(item);
        return;
      }
    }
    const fallback = Math.min(600_000, 30_000 * 2 ** Math.min(item.attempts, 5));
    item.retryAt = boundedRetryAt({
      now: this.#now(),
      retryAfter: error instanceof SlackFailure ? error.retryAfter : undefined,
      fallbackMs: fallback,
      minMs: fallback,
      maxMs: 600_000,
    });
    item.attempts++;
    item.screenAttempts = 0;
    item.shortRetry = false;
    this.#store.put(item);
  }

  async #reconcile(record: Delivery): Promise<void> {
    const { slack } = this.#options;
    if (!slack) return;
    const pin = this.#options.settings?.destination;
    if (pin && (record.channel !== pin.channel || !this.#channel)) return;

    const sinceMs = Math.max(0, record.started_at - 1000);
    const since = (sinceMs / 1000).toFixed(6);
    let ts: string | null;
    try {
      const writer = pin && (await this.#channel?.verify(pin));
      ts = await slack.findMarker(
        {
          channel: record.channel,
          threadTs: record.parent_ts ?? undefined,
          key: record.key,
          since,
        },
        writer,
      );
    } catch {
      ts = null;
    }
    if (this.#store.delivery(record.event_id)?.phase === "sent") return;
    if (ts) this.#store.receipt(record, ts);
    else {
      this.#store.exec(
        "UPDATE delivery SET phase = 'parked', retry_at = ? WHERE key = ?",
        this.#now() - record.started_at < lifetime ? this.#future(600_000) : null,
        record.key,
      );
      this.#log("receipt_parked", record.event_id);
    }
  }

  #track = <T>(call: () => Promise<T>): Promise<T> => {
    const inflight = call().finally(() => {
      this.#effect = undefined;
    });
    this.#effect = inflight;
    return inflight;
  };
}
