import {
  isRecord,
  type Clock,
  type JsonObject,
  type MessageSendReceipt,
  type SendReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { InboxToolError } from "#args";
import type { InboxHistory } from "#history";
import { SendLedger, payloadHash, type FrozenSend, type SendKind } from "#ledger";
import { httpStatus, roomPath } from "#matrix";
import type { InboxAccount, InboxCrypto, InboxEncryptionRoom, InboxMatrix } from "#ports";

export type SendPurpose = "inbox" | "grok" | "codex";
type Route = NonNullable<Awaited<ReturnType<InboxAccount["sendRoom"]>>>;

export type SendIntent = {
  roomId: string;
  kind: SendKind;
  purpose: SendPurpose;
  expectedNetwork: string;
  explicit?: string;
  hash: string;
  target?: string;
  mediaRef?: string;
  recheck?: () => Promise<void>;
  expectedGeneration?: number;
  requireEncryption?: boolean;
  content(encrypted: boolean): Promise<JsonObject>;
};

type Delivery = {
  base: Omit<SendReceipt, "bridge_status">;
  route: Route;
  encrypted: boolean;
  resent: boolean;
  generation: number;
};

const grokRefusal =
  "Grok Bot requests must use grok_bot_send with slack_channel and slack_thread_ts. Use the task's Slack thread, or the ts of Leon's message when there is no thread. For a task bot already talking to you in Slack, answer it in that thread.";

export class InboxSend {
  private queue = Promise.resolve();

  private readonly matrix: InboxMatrix;
  private readonly crypto: InboxCrypto;
  private readonly account: InboxAccount;
  private readonly ledger: SendLedger;
  private readonly history: InboxHistory;
  private readonly clock: Clock;
  private readonly withCrypto: <T>(run: () => Promise<T>) => Promise<T>;

  constructor(
    matrix: InboxMatrix,
    crypto: InboxCrypto,
    account: InboxAccount,
    ledger: SendLedger,
    history: InboxHistory,
    clock: Clock,
    withCrypto: <T>(run: () => Promise<T>) => Promise<T>,
  ) {
    this.matrix = matrix;
    this.crypto = crypto;
    this.account = account;
    this.ledger = ledger;
    this.history = history;
    this.clock = clock;
    this.withCrypto = withCrypto;
  }

  async route(roomId: string, kind: SendKind, purpose: SendPurpose) {
    const route = await this.account.sendRoom(roomId);
    if (!route) {
      throw new InboxToolError(
        "unavailable",
        "Couldn't identify the network for " +
          roomId +
          "; try again after the conversation appears in list_conversations.",
      );
    }
    if (
      purpose === "grok" &&
      (route.network !== "grok" || !route.isDirect || !route.bridgeSender)
    ) {
      throw new InboxToolError("refused", "Grok sends require a joined direct Grok room");
    }
    if (purpose === "codex" && route.network !== "chatgpt") {
      throw new InboxToolError("refused", "Codex sends require a joined Silicon Dot room");
    }
    if (purpose !== "grok" && kind !== "reaction" && route.network === "grok") {
      throw new InboxToolError("refused", grokRefusal);
    }
    return route;
  }

  private async policy(intent: SendIntent) {
    const route = await this.route(intent.roomId, intent.kind, intent.purpose);
    if (route.network !== intent.expectedNetwork)
      throw new InboxToolError("refused", "room network changed");
    const joined = await this.history.requireJoined(intent.roomId);
    if (route.bridgeSender && !joined.includes(route.bridgeSender)) {
      throw new InboxToolError("unavailable", "the expected bridge recipient is absent");
    }
    const encryption =
      intent.kind === "reaction" ? null : await this.matrix.encryption(intent.roomId);
    if (
      (intent.requireEncryption || (route.bridgeSender && intent.kind !== "reaction")) &&
      !encryption
    )
      throw new InboxToolError("refused", "this operation requires verified room encryption");
    if (
      intent.kind !== "reaction" &&
      route.encrypted !== undefined &&
      route.encrypted !== Boolean(encryption)
    )
      throw new InboxToolError("unavailable", "Matrix encryption state is inconsistent");
    const room: InboxEncryptionRoom | null = encryption && {
      ...encryption,
      joinedUsers: joined,
      ...(route.ownerSelfSigningKey ? { ownerSelfSigningKey: route.ownerSelfSigningKey } : {}),
      ...(route.bridgeSender ? { expectedBridgeUserId: route.bridgeSender } : {}),
    };
    const revision = this.account.deviceRevision(intent.roomId, joined);
    const digest = payloadHash(
      route.network,
      route.bridgeSender ?? "",
      String(route.isDirect),
      JSON.stringify(room),
      JSON.stringify(joined),
      String(revision),
    );
    return { route, room, digest, joined, revision };
  }

  run(intent: SendIntent) {
    // Keep the send executor separate from the account's sync/crypto executor. Release it before
    // event readback, bridge checks or a reply wait. SQLite is the durable source after eviction.
    const work = this.queue.then(() => this.dispatch(intent));
    this.queue = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  private async dispatch(intent: SendIntent): Promise<Delivery> {
    const { roomId, kind, purpose } = intent;
    const writer = this.account.writer(purpose);
    if (
      intent.expectedGeneration !== undefined &&
      writer.generation !== intent.expectedGeneration
    ) {
      throw new InboxToolError("refused", "writer generation changed");
    }
    const route = await this.route(roomId, kind, purpose);
    if (route.network !== intent.expectedNetwork)
      throw new InboxToolError("refused", "room network changed");
    const existing = this.ledger.find(roomId, kind, intent.hash, intent.explicit, this.clock.now());
    const alreadySent = existing?.status === "sent" && existing.event_id;
    if (!alreadySent) this.assertWriter(writer, purpose);

    const reservation = this.ledger.reserve({
      room: roomId,
      kind,
      hash: intent.hash,
      explicit: intent.explicit,
      deviceId: writer.deviceId,
      now: this.clock.now(),
    });
    const { row, attempt, deduplicated } = reservation;
    const firstPut = attempt?.first_put_at;
    const base = { status: "sent" as const, room_id: roomId, txn_id: row.txn_id, deduplicated };
    if (deduplicated && row.event_id) {
      // Current encryption can change; the original wire type is authoritative for known sends.
      const encrypted = attempt?.event_type
        ? attempt.event_type === "m.room.encrypted"
        : kind !== "reaction" && Boolean(await this.matrix.encryption(roomId).catch(() => null));
      return {
        base: { ...base, event_id: row.event_id },
        route,
        encrypted,
        resent: false,
        generation: writer.generation,
      };
    }

    let wire: FrozenSend | null = null;
    let latestRoute = route;
    try {
      wire = this.ledger.frozen(reservation);
      if (intent.target) await this.history.envelope(roomId, intent.target);
      const current = await this.policy(intent);
      const refreshRoom = async () => {
        const fresh = await this.policy(intent);
        if (!fresh.room || fresh.digest !== current.digest) {
          throw new InboxToolError("unavailable", "room policy changed before encryption or send");
        }
        this.assertWriter(writer, purpose);
        return fresh.room;
      };
      const guardedCryptoTransport: InboxMatrix["request"] = (method, path, body) => {
        this.assertWriter(writer, purpose);
        return this.matrix.request(method, path, body);
      };
      if (firstPut != null && (!wire || wire.policy !== current.digest)) {
        throw new InboxToolError(
          "delivery_unknown",
          "Room policy changed after a possible send. Check history to reconcile delivery.",
        );
      }
      if (!wire || wire.policy !== current.digest) {
        const body = await intent.content(Boolean(current.room));
        const room = current.room;
        let content = body;
        if (room) {
          content = await this.withCrypto(async () => {
            return this.crypto.encryptMessage({
              room: await refreshRoom(),
              content: body,
              transport: guardedCryptoTransport,
              refreshRoom,
            });
          });
          if (
            content.algorithm !== room.algorithm ||
            typeof content.session_id !== "string" ||
            !content.session_id ||
            typeof content.ciphertext !== "string" ||
            !content.ciphertext
          ) {
            throw new InboxToolError("unavailable", "room encryption did not return ciphertext");
          }
        }
        wire = {
          eventType:
            kind === "reaction" ? "m.reaction" : room ? "m.room.encrypted" : "m.room.message",
          content,
          policy: current.digest,
          mediaRef: intent.mediaRef ?? null,
        };
        this.ledger.prepare(row.key, wire);
      }
      await intent.recheck?.();
      const session = wire.content.session_id;
      const final = await this.policy(intent);
      if (final.digest !== wire.policy)
        throw new InboxToolError("unavailable", "room policy changed before sending");
      latestRoute = final.route;
      if (current.room && typeof session === "string") {
        const room = current.room;
        await this.withCrypto(() =>
          this.crypto.assertOutboundCurrent(room, session, guardedCryptoTransport, refreshRoom),
        );
      }
      if (this.account.deviceRevision(roomId, final.joined) !== final.revision)
        throw new InboxToolError("unavailable", "recipient devices changed before sending");
      this.assertWriter(writer, purpose);
    } catch (error) {
      const unknown = firstPut != null;
      if (unknown && wire) {
        const eventId = await this.history.findSent(roomId, row.txn_id, wire).catch(() => null);
        if (eventId) {
          this.ledger.finish(row.key, "sent", this.clock.now(), eventId, null);
          return {
            base: { ...base, event_id: eventId, deduplicated: true },
            route: latestRoute,
            encrypted: wire.eventType === "m.room.encrypted",
            resent: false,
            generation: writer.generation,
          };
        }
      }
      this.ledger.finish(
        row.key,
        unknown ? "unknown" : "failed",
        this.clock.now(),
        null,
        unknown ? "reconciliation_required" : "preflight_failed",
      );
      if (unknown) throw this.deliveryError(row.txn_id, 0, true);
      if (
        error instanceof InboxToolError &&
        ["bad_argument", "not_found", "refused"].includes(error.code)
      )
        throw error;
      throw new InboxToolError(
        "send_failed",
        "The " + kind + " could not be prepared for sending.",
        { txn_id: row.txn_id, reached_homeserver: false, http_status: httpStatus(error) },
      );
    }

    this.ledger.dispatched(row.key, this.clock.now());
    let response: unknown;
    try {
      response = await this.matrix.request(
        "PUT",
        roomPath(roomId) + "/send/" + wire.eventType + "/" + encodeURIComponent(row.txn_id),
        wire.content,
      );
      if (
        !isRecord(response) ||
        typeof response.event_id !== "string" ||
        !response.event_id.startsWith("$") ||
        response.event_id.length > 512
      ) {
        throw new Error("Matrix did not return a receipt");
      }
    } catch (error) {
      const status = httpStatus(error);
      // A refusal of a replay cannot rule out acceptance of the first request.
      const unknown = firstPut != null || status < 400 || status >= 500 || status === 429;
      this.ledger.finish(
        row.key,
        unknown ? "unknown" : "failed",
        this.clock.now(),
        null,
        unknown ? "ambiguous_put" : "matrix_refusal",
      );
      throw this.deliveryError(row.txn_id, status, unknown);
    }
    this.ledger.finish(row.key, "sent", this.clock.now(), response.event_id, null);
    return {
      base: { ...base, event_id: response.event_id },
      route: latestRoute,
      encrypted: wire.eventType === "m.room.encrypted",
      resent: firstPut != null,
      generation: writer.generation,
    };
  }

  private assertWriter(expected: ReturnType<InboxAccount["writer"]>, purpose: SendPurpose) {
    const writer = this.account.writer(purpose);
    if (
      !expected.enabled ||
      expected.mode !== "live" ||
      !expected.verified ||
      !writer.enabled ||
      !writer.verified ||
      writer.mode !== "live" ||
      writer.generation !== expected.generation ||
      writer.deviceId !== expected.deviceId ||
      writer.userId !== expected.userId
    ) {
      throw new InboxToolError("refused", "the account is not the verified live writer");
    }
  }

  private deliveryError(txnId: string, status: number, unknown: boolean) {
    return new InboxToolError(
      unknown ? "delivery_unknown" : "send_failed",
      unknown
        ? "Matrix delivery is unknown. Retry the same arguments or idempotency_key to reconcile the original transaction."
        : "The homeserver did not accept the send.",
      { txn_id: txnId, reached_homeserver: true, http_status: status },
    );
  }

  async bridge(delivery: Delivery, reaction = false): Promise<SendReceipt> {
    const { base, route } = delivery;
    const bridgeSender = route.bridgeSender;
    if (!bridgeSender) {
      const bridge_status = reaction
        ? { status: "not_observed" }
        : {
            status: "not_applicable",
            note: "this is a plain Matrix room with no bridge; the homeserver accepted the event",
          };
      return { ...base, bridge_status };
    }
    const scope = { roomId: base.room_id, eventId: base.event_id, bridgeSender };
    const until = this.clock.now() + 8_000;
    let receipt = base.deduplicated
      ? await this.account.bridgeStatus(scope).catch(() => null)
      : null;
    if (!receipt) {
      await this.account
        .watchBridge({ ...scope, until, generation: delivery.generation })
        .catch(() => undefined);
      receipt = await this.account
        .bridgeStatus({ ...scope, ...(!base.deduplicated ? { until } : {}) })
        .catch(() => null);
    }
    const observed = receipt?.eventId === scope.eventId ? receipt : null;
    const bridge_status = observed
      ? {
          status: observed.status,
          ...(observed.reason ? { reason: observed.reason } : {}),
          ...(!reaction && observed.message ? { message: observed.message } : {}),
        }
      : {
          status: "not_observed",
          ...(!reaction
            ? { note: "no bridge delivery status within 8s; the homeserver accepted the event" }
            : {}),
        };
    return { ...base, bridge_status };
  }

  async readback(delivery: Delivery) {
    const { base, encrypted } = delivery;
    if (encrypted && !base.deduplicated) {
      await this.account.backupOutbound(base.room_id).catch(() => undefined);
    }
    const [receipt, item] = await Promise.all([
      this.bridge(delivery),
      this.history.read(base.room_id, base.event_id, true).catch(() => null),
    ]);
    const sentEncrypted = item?.raw.outerType === "m.room.encrypted";
    const userId = this.account.writer("inbox").userId;
    const readback: MessageSendReceipt["readback"] = item
      ? {
          found: true,
          decrypted: !!item.message,
          sent_encrypted: sentEncrypted,
          encryption_as_expected: !encrypted || sentEncrypted,
          sender_is_me: item.raw.sender === userId,
        }
      : { found: false, error: "couldn't read the sent event" };
    const result: MessageSendReceipt = {
      ...receipt,
      encrypted_room: encrypted,
      readback,
      ...(base.deduplicated
        ? { note: "an identical send with this key already went through; nothing was sent again" }
        : {}),
      ...(delivery.resent ? { resent_after_unknown: true } : {}),
    };
    return { result, message: item?.raw.sender === userId ? item.message : null };
  }
}
