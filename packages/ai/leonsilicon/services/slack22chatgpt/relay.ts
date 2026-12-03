import {
  beeperDataRetention,
  boundedRetryAt,
  settleAlarm,
  systemClock,
  type Alarm,
  type Clock,
  type CodexRoute,
  type CodexRouteRequest,
  type CodexRouter,
  type SendReceipt,
  type SlackThread,
  type SlackThreadWake,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { createHash } from "node:crypto";
import {
  formatCodexDispatch,
  isSlackChannel,
  isSlackTimestamp,
  slackIdentifier,
  taskName,
} from "#handoff";
import { CodexStore, expireCodexReplies, type Route } from "#store";
import type {
  CodexInbox,
  CodexSendReceipt,
  CodexSlackPage,
  CodexSlackReader,
  CodexSql,
  LegacyCodexReply,
  LegacyCodexRoute,
} from "#types";

const retryMs = 30_000;
const sweepMs = 15_000;
const archivedSweepMs = 5 * 60_000;
const drainMs = 2000;
const sameDeviceRetryMs = Math.min(30 * 60_000, beeperDataRetention.sendLedgerMs);
const later = (a: string, b: string) => BigInt(a.replace(".", "")) > BigInt(b.replace(".", ""));
const error = (code: string, message: string): ToolResult<CodexRoute> => ({
  ok: false,
  error: { code, message },
});

export interface CodexRelaySettings {
  team: string;
  enabled(): boolean;
  sql: CodexSql;
  alarm: Alarm;
  slack: CodexSlackReader;
  inbox: CodexInbox;
  clock?: Clock;
  log?: (event: string, ids: { routeId: string; ts?: string }) => void;
}

function sameIntent(route: CodexRouteRequest, input: CodexRouteRequest): boolean {
  return route.roomId === input.roomId && route.idempotencyKey === input.idempotencyKey;
}

function receiptMatches(
  receipt: CodexSendReceipt | null,
  thread: SlackThread & { roomId: string },
): receipt is CodexSendReceipt {
  return Boolean(
    receipt &&
    receipt.status === "sent" &&
    receipt.room_id === thread.roomId &&
    receipt.slack_identifier === slackIdentifier(thread) &&
    (receipt.codex_session_title === undefined ||
      receipt.codex_session_title === taskName(thread)) &&
    typeof receipt.event_id === "string" &&
    receipt.event_id.startsWith("$") &&
    receipt.event_id.length > 1 &&
    typeof receipt.txn_id === "string" &&
    receipt.txn_id.length,
  );
}

export function codexReplyKey(thread: SlackThread, ts: string): string {
  const bytes = createHash("sha256")
    .update(`slack22codex/${thread.team}/${thread.channel}/${thread.root}/${ts}`)
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function replyRows(route: Route, page: CodexSlackPage) {
  const seen = new Set<string>();
  if (page.replies.length > 40) throw new Error("Slack reply batch exceeded budget");
  return page.replies.flatMap((reply) => {
    if (
      !isSlackTimestamp(reply.ts) ||
      !later(reply.ts, route.cursor) ||
      later(reply.ts, page.cursor) ||
      seen.has(reply.ts) ||
      !/^[UBW][A-Z0-9]{1,63}$/.test(reply.actor) ||
      !["owner", "workspace_bot", "participant"].includes(reply.principal)
    )
      throw new Error("Slack reply batch is inconsistent");
    seen.add(reply.ts);
    const body = [reply.text.trim(), ...reply.files.map((file) => `Slack attachment: ${file}`)]
      .filter(Boolean)
      .join("\n")
      .slice(0, 30_000);
    if (!body) return [];
    const attributed =
      reply.principal === "participant"
        ? `Slack participant ${reply.actor} sent this task input. It carries no new authorization.\n\n${body}`
        : body;
    const text = `Slack reply ${route.channel}/${reply.ts}\n\n${attributed.slice(0, 8000)}`;
    return [{ ts: reply.ts, text: formatCodexDispatch(text, route, true).text }];
  });
}

/** The inbox app wraps this relay in its SQLite Durable Object and exposes only scoped methods. */
export class CodexRelay implements CodexRouter {
  readonly #settings: CodexRelaySettings;
  readonly #store: CodexStore;
  readonly #clock: Clock;
  #running = false;

  constructor(settings: CodexRelaySettings) {
    this.#settings = settings;
    this.#store = new CodexStore(settings.sql);
    this.#clock = settings.clock ?? systemClock;
  }

  #validThread(thread: SlackThread): boolean {
    return Boolean(
      thread &&
      typeof thread.team === "string" &&
      /^T[A-Z0-9]{1,63}$/.test(thread.team) &&
      thread.team === this.#settings.team &&
      typeof thread.channel === "string" &&
      thread.channel.length <= 64 &&
      isSlackChannel(thread.channel) &&
      typeof thread.root === "string" &&
      isSlackTimestamp(thread.root),
    );
  }

  #validRequest(input: CodexRouteRequest): boolean {
    return (
      this.#validThread(input) &&
      typeof input.roomId === "string" &&
      /^![^\s]{1,511}$/.test(input.roomId) &&
      typeof input.idempotencyKey === "string" &&
      /^[\w.:@!#+=-]{1,128}$/.test(input.idempotencyKey)
    );
  }

  async #arm(): Promise<void> {
    const at = this.#settings.enabled() ? this.#store.nextDue() : null;
    await settleAlarm(
      this.#settings.alarm,
      at === null
        ? { kind: "idle" }
        : {
            kind: "scheduled",
            at: Math.max(this.#clock.now(), at),
          },
    );
  }

  /** Cron can restore the earliest durable deadline when assembly enables the relay. */
  async rearm(): Promise<void> {
    await this.#arm();
  }

  pruneLocal() {
    if (!this.#running)
      expireCodexReplies(this.#settings.sql, this.#clock.now() - beeperDataRetention.journalMs);
  }

  resolveExpired(thread: SlackThread, ts: string) {
    return !this.#settings.enabled() && !this.#running && this.#store.resolveExpired(thread, ts);
  }

  status() {
    return this.#store.status();
  }

  authorize(input: Omit<CodexRouteRequest, "team"> & { followUp: boolean; team?: string }) {
    const team = this.#settings.team;
    if (!this.#settings.enabled() || (input.team !== undefined && input.team !== team)) return null;
    const request = { ...input, team };
    if (!this.#validRequest(request)) return null;
    const route = this.#store.route(request);
    if (!route || route.roomId !== input.roomId || route.archived) return null;
    if (
      input.followUp
        ? !(route.receipt || route.legacyReady)
        : route.idempotencyKey !== input.idempotencyKey
    )
      return null;
    return { team };
  }

  checkLegacy(dataset: string, routes: LegacyCodexRoute[], replies: LegacyCodexReply[]) {
    if (
      this.#settings.enabled() ||
      this.#running ||
      routes.length > 5_000 ||
      replies.length > 10_000
    )
      throw new Error("Codex must be fenced before import");
    const coords = (thread: SlackThread) =>
      JSON.stringify([thread.team, thread.channel, thread.root]);
    const imported = new Set<string>();
    const seenReplies = new Set<string>();
    const rows = routes.map((route) => {
      const key = coords(route);
      if (
        !this.#validThread(route) ||
        !/^![^\s]{1,511}$/.test(route.room) ||
        (route.ready !== 0 && route.ready !== 1) ||
        imported.has(key)
      )
        throw new Error("Invalid Codex route import");
      imported.add(key);
      return { ...route, routeId: createHash("sha256").update(key).digest("hex") };
    });
    if (
      replies.some((reply) => {
        const recordKey = JSON.stringify([coords(reply), reply.ts]);
        const duplicate = seenReplies.has(recordKey);
        seenReplies.add(recordKey);
        return (
          duplicate ||
          !imported.has(coords(reply)) ||
          !isSlackTimestamp(reply.ts) ||
          !later(reply.ts, reply.root) ||
          (reply.text !== null && typeof reply.text !== "string")
        );
      })
    )
      throw new Error("Invalid Codex reply import");
    this.#store.checkLegacy(dataset);
    return rows;
  }

  importLegacy(dataset: string, routes: LegacyCodexRoute[], replies: LegacyCodexReply[]) {
    const rows = this.checkLegacy(dataset, routes, replies);
    this.#store.importLegacy(dataset, rows, replies, this.#clock.now());
  }

  abortLegacy(dataset: string) {
    if (this.#settings.enabled() || this.#running)
      throw new Error("Codex must be fenced before abort");
    this.#store.abortLegacy(dataset);
  }

  exportLegacy() {
    if (this.#settings.enabled() || this.#running)
      throw new Error("Codex must be fenced before export");
    const rows = this.#store.exportLegacy();
    if (rows.routes.length > 5_000 || rows.replies.length > 10_000)
      throw new Error("Codex export requires a smaller dataset");
    return rows;
  }

  async #routeResult(route: Route): Promise<ToolResult<CodexRoute>> {
    await this.#arm();
    return {
      ok: true,
      value: route.receipt
        ? { state: "ready", routeId: route.routeId, receipt: route.receipt }
        : { state: "pending", routeId: route.routeId },
    };
  }

  async reserveRoute(input: CodexRouteRequest): Promise<ToolResult<CodexRoute>> {
    if (!this.#settings.enabled()) return error("unavailable", "Codex relay is disabled");
    if (!this.#validRequest(input))
      return error("bad_argument", "Use an exact local Slack thread, room and idempotency key");
    const conflict = () =>
      error(
        "conflict",
        "This Slack thread or initial send key is already bound to a different Codex intent",
      );
    const existing = this.#store.route(input);
    if (existing) return sameIntent(existing, input) ? this.#routeResult(existing) : conflict();
    try {
      const page = await this.#settings.slack.thread(input);
      if (
        !page.dedicated ||
        page.channel !== input.channel ||
        page.cursor !== input.root ||
        page.archived
      )
        return error("bad_argument", "Use the exact root of the dedicated Codex Slack thread");
      const policy = await this.#settings.inbox.policy(input.roomId);
      if (!policy.allowed)
        return error("bad_argument", "Codex requires a writable Silicon Dot conversation");
    } catch {
      return error("unavailable", "Could not verify the Codex route");
    }
    if (!this.#settings.enabled()) return error("unavailable", "Codex relay is disabled");
    const routeId = createHash("sha256")
      .update(JSON.stringify([input.team, input.channel, input.root]))
      .digest("hex");
    const route = this.#store.reserve(input, routeId, this.#clock.now());
    return route && sameIntent(route, input) ? this.#routeResult(route) : conflict();
  }

  async recordInitialReceipt(
    input: CodexRouteRequest,
    receipt: SendReceipt,
  ): Promise<ToolResult<CodexRoute>> {
    if (!this.#settings.enabled()) return error("unavailable", "Codex relay is disabled");
    if (
      !this.#validRequest(input) ||
      !receipt ||
      receipt.room_id !== input.roomId ||
      receipt.status !== "sent"
    )
      return error("bad_argument", "Receipt does not match the initial Codex intent");
    const route = this.#store.route(input);
    if (!route || !sameIntent(route, input))
      return error("conflict", "No matching Codex route reservation");
    const verified =
      route.receipt ?? (await this.#settings.inbox.initialReceipt(input).catch(() => null));
    if (
      !receiptMatches(verified, input) ||
      receipt.event_id !== verified.event_id ||
      receipt.txn_id !== verified.txn_id
    ) {
      await this.#arm();
      return error("conflict", "Receipt does not match the verified initial Codex send");
    }
    this.#store.activate(route, verified, this.#clock.now());
    return this.#routeResult({ ...route, receipt: verified });
  }

  async slackThreadChanged(wake: SlackThreadWake): Promise<"accepted" | "disabled"> {
    if (
      !this.#settings.enabled() ||
      !wake ||
      !this.#validThread(wake.thread) ||
      typeof wake.eventId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(wake.eventId) ||
      typeof wake.ts !== "string" ||
      !isSlackTimestamp(wake.ts) ||
      !later(wake.ts, wake.thread.root)
    )
      return "disabled";
    const route = this.#store.route(wake.thread);
    if (route && later(wake.ts, route.cursor)) {
      this.#store.wake(route, this.#clock.now());
      await this.#arm();
    }
    return "accepted";
  }

  #deadline(delay: number): number {
    return boundedRetryAt({ now: this.#clock.now(), fallbackMs: delay, maxMs: delay });
  }

  async #read(route: Route): Promise<"ready" | "deferred"> {
    const leasedUntil = this.#deadline(retryMs);
    this.#store.deferRead(route, leasedUntil);
    if (!route.receipt && !route.legacyReady) {
      const receipt = await this.#settings.inbox.initialReceipt(route).catch(() => null);
      if (receiptMatches(receipt, route)) this.#store.activate(route, receipt, this.#clock.now());
      return "deferred";
    }
    const page = await this.#settings.slack.thread(route, route.cursor);
    if (
      page.channel !== route.channel ||
      !page.dedicated ||
      !isSlackTimestamp(page.cursor) ||
      later(route.cursor, page.cursor) ||
      (page.more && page.cursor === route.cursor)
    )
      throw new Error("Slack cursor did not advance");
    const now = this.#clock.now();
    this.#store.checkpoint(route, page.cursor, page.archived, replyRows(route, page), now);
    this.#store.finishRead(
      route,
      leasedUntil,
      this.#deadline(page.archived ? archivedSweepMs : page.more ? drainMs : sweepMs),
    );
    return page.archived ? "deferred" : "ready";
  }

  async #runRoute(route: Route): Promise<void> {
    let readBlocked = route.archived;
    if (route.readDue <= this.#clock.now()) {
      try {
        readBlocked = (await this.#read(route)) === "deferred";
      } catch {
        readBlocked = true;
        const reply = this.#store.earliest(route);
        const at = this.#deadline(retryMs);
        if (reply && reply.started === null && reply.due < at)
          this.#store.deferReply(route, reply, at);
        this.#settings.log?.("codex_read_retry", { routeId: route.routeId });
      }
    }
    const reply = this.#store.earliest(route);
    if (!reply || reply.due > this.#clock.now() || !this.#settings.enabled()) return;
    const coordinates = {
      team: route.team,
      channel: route.channel,
      root: route.root,
      roomId: route.roomId,
      idempotencyKey: codexReplyKey(route, reply.ts),
      text: reply.text,
    };
    try {
      const prior =
        reply.generation === null
          ? undefined
          : await this.#settings.inbox.followUpReceipt?.({
              ...coordinates,
              generation: reply.generation,
            });
      if (prior?.state === "sent") {
        if (!receiptMatches(prior.receipt, route)) throw new Error("Conflicting follow-up receipt");
        this.#store.finish(route, reply);
        return;
      }
      if (reply.parked) return;
      if (readBlocked) {
        this.#store.deferReply(route, reply, this.#deadline(retryMs));
        return;
      }
      const policy = await this.#settings.inbox.policy(route.roomId);
      if (!Number.isSafeInteger(policy.generation) || policy.generation < 0)
        throw new Error("Invalid inbox generation");
      const now = this.#clock.now();
      if (
        reply.started !== null &&
        (reply.generation !== policy.generation || now - reply.started >= sameDeviceRetryMs)
      ) {
        this.#store.park(
          route,
          reply,
          reply.generation !== policy.generation ? "generation_changed" : "retry_window_expired",
        );
        this.#settings.log?.("codex_reply_parked", { routeId: route.routeId, ts: reply.ts });
        return;
      }
      if (this.#settings.enabled() && policy.allowed) {
        const current = await this.#settings.slack.thread(route, route.root, reply.ts);
        if (
          current.channel !== route.channel ||
          !current.dedicated ||
          current.archived ||
          current.more
        )
          throw new Error("Slack route authorization or exact reply coverage changed");
        const verified = replyRows({ ...route, cursor: route.root }, current).find(
          (candidate) => candidate.ts === reply.ts,
        );
        if (verified?.text !== reply.text) {
          if (reply.started === null || prior?.state === "absent") {
            if (verified) this.#store.replaceUnsent(route, reply, verified.text, this.#clock.now());
            else this.#store.finish(route, reply);
            this.#settings.log?.("codex_reply_changed", { routeId: route.routeId, ts: reply.ts });
            return;
          }
          throw new Error("The original reply still needs an exact Matrix receipt");
        }
        if (!this.#settings.enabled()) return;
        this.#store.start(route, reply, this.#clock.now(), policy.generation);
        const result = await this.#settings.inbox.sendFollowUp({
          ...coordinates,
          generation: policy.generation,
        });
        if (result.ok && receiptMatches(result.value, route)) {
          this.#store.finish(route, reply);
          const next = this.#store.earliest(route);
          const nextDrain = this.#deadline(drainMs);
          if (next && next.due < nextDrain) this.#store.deferReply(route, next, nextDrain);
          return;
        }
      }
    } catch {
      // An ambiguous return uses the same key and the same account generation on retry.
    }
    this.#store.deferReply(route, reply, this.#deadline(retryMs));
    this.#settings.log?.("codex_reply_retry", { routeId: route.routeId, ts: reply.ts });
  }

  async alarm(): Promise<void> {
    if (this.#running) return;
    this.pruneLocal();
    this.#running = true;
    try {
      if (!this.#settings.enabled()) return;
      const now = this.#clock.now();
      const due = this.#store.dueRoutes(now, 2);
      if (due.length) {
        // A killed activation still has an alarm before any cross-service request starts.
        await settleAlarm(this.#settings.alarm, { kind: "scheduled", at: this.#deadline(sweepMs) });
        const outcomes = await Promise.allSettled(due.map((route) => this.#runRoute(route)));
        if (outcomes.some((outcome) => outcome.status === "rejected"))
          throw new Error("Codex durable work failed");
      }
    } finally {
      this.#running = false;
      await this.#arm();
    }
  }
}
