import {
  bridgeReceipt,
  hasConfirmedRedaction,
  isEncryptedEnvelope,
  type DecryptionResult,
  type JsonObject,
  type MatrixBridgeReceipt,
  type MatrixCryptoDevice,
  type MatrixEnvelope,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  MatrixError,
  MatrixUnknownTokenError,
  type MatrixClient,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import type { Directory } from "#directory";
import {
  type Journal,
  matrixEventId,
  object,
  pendingAttempts,
  pendingCadence,
  readMessage,
} from "#journal";
import { selectOne, type AccountStorage } from "#storage";

type PendingRow = {
  room_id: string;
  event_id: string;
  sender: string;
  session_id: string;
  due_at: number;
  attempts: number;
  key_wake: number;
};

export interface RunContext {
  client: MatrixClient;
  crypto: MatrixCryptoDevice;
  userId: string;
  now(): number;
  signal: AbortSignal;
  requests: number;
  backups: Set<string>;
  cryptoWork<T>(work: () => Promise<T>): Promise<T>;
}

export class RetryReceive extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export class Events {
  private readonly storage: AccountStorage;
  private readonly journal: Journal;
  private readonly directory: Directory;

  constructor(storage: AccountStorage, journal: Journal, directory: Directory) {
    this.storage = storage;
    this.journal = journal;
    this.directory = directory;
  }

  async #decrypt(
    event: MatrixEnvelope<"m.room.encrypted">,
    ctx: RunContext,
  ): Promise<DecryptionResult> {
    const result = await ctx.crypto.decrypt(event);
    if (result.kind !== "missing_key") return result;
    const { sessionId } = result;
    const sid = JSON.stringify([event.roomId, sessionId]);
    if (ctx.backups.has(sid)) return result;
    ctx.backups.add(sid);
    try {
      const restored = await ctx.crypto.restoreFromBackup(event.roomId, sessionId, (version) => {
        ctx.requests++;
        return ctx.client.backupSession(event.roomId, sessionId, version, ctx.signal);
      });
      if (restored) return await ctx.crypto.decrypt(event);
    } catch (error) {
      if (error instanceof MatrixUnknownTokenError) throw error;
      this.storage.sql.exec("UPDATE journal_meta SET value=value+1 WHERE key='backup_error'");
      this.storage.sql.exec("INSERT OR IGNORE INTO journal_meta VALUES ('backup_error',1)");
      return result;
    }
    this.storage.sql.exec("UPDATE journal_meta SET value=value+1 WHERE key='backup_miss'");
    this.storage.sql.exec("INSERT OR IGNORE INTO journal_meta VALUES ('backup_miss',1)");
    return result;
  }

  async apply(
    event: MatrixEnvelope,
    ctx: RunContext,
    finish: () => void,
    retry = false,
  ): Promise<void> {
    if (!retry && this.journal.seen(event.roomId, event.eventId)) {
      this.storage.transactionSync(finish);
      return;
    }
    let result: DecryptionResult | null = null;
    let payload: JsonObject | null = null;
    let redaction: string | null = null;
    let receipt: MatrixBridgeReceipt | null = null;
    if (isEncryptedEnvelope(event)) {
      result = await ctx.cryptoWork(() => this.#decrypt(event, ctx));
      if (result.kind === "retryable") throw new RetryReceive(result.reason);
      if (result.kind === "message") payload = result.message.body;
    } else if (event.outerType === "m.room.message" && event.stateKey === undefined) {
      payload = event.content;
    } else if (event.outerType === "m.room.redaction" && event.stateKey === undefined) {
      const targetId = matrixEventId(event.content.redacts ?? event.redacts);
      if (targetId) {
        ctx.requests++;
        const target = await ctx.client
          .event(event.roomId, targetId, ctx.signal)
          .catch((error: unknown) => {
            if (error instanceof MatrixError && error.status === 404) return null;
            throw error;
          });
        if (target && hasConfirmedRedaction(event, target)) redaction = targetId;
      }
    } else if (event.outerType === "com.beeper.message_send_status") {
      const candidate = matrixEventId(object(event.content["m.relates_to"]).event_id);
      if (candidate) {
        const trusted = selectOne(
          this.storage.sql.exec<{ bridge_sender: string }>(
            "SELECT bridge_sender FROM sent_watch WHERE room_id=? AND event_id=?",
            event.roomId,
            candidate,
          ),
        );
        if (trusted)
          receipt = bridgeReceipt(event, {
            roomId: event.roomId,
            bridgeSender: trusted.bridge_sender,
            sentEventId: candidate,
          });
      }
    }
    if (event.unsigned?.redacted_because && payload) payload = null;
    let message = payload ? readMessage(event, payload, ctx.userId) : null;
    const original = message;
    let replacement: MatrixEnvelope | null = null;
    let replacementMissing: string | null = null;
    const bundled = object(event.unsigned?.["m.relations"])["m.replace"];
    if (message && !message.replaces && bundled !== undefined) {
      const id = matrixEventId(object(bundled).event_id);
      if (!id || id === event.eventId) throw new RetryReceive("unresolved_replacement");
      ctx.requests++;
      replacement = await ctx.client.event(event.roomId, id, ctx.signal);
      if (
        replacement.sender !== event.sender ||
        replacement.stateKey !== undefined ||
        replacement.unsigned?.redacted_because
      )
        throw new RetryReceive("unresolved_replacement");
      if (isEncryptedEnvelope(replacement)) {
        const encrypted = replacement;
        const decoded = await ctx.cryptoWork(() => this.#decrypt(encrypted, ctx));
        if (decoded.kind === "missing_key") replacementMissing = decoded.sessionId;
        message =
          decoded.kind === "message"
            ? readMessage(replacement, decoded.message.body, ctx.userId)
            : null;
      } else {
        message =
          replacement.outerType === "m.room.message"
            ? readMessage(replacement, replacement.content, ctx.userId)
            : null;
      }
      if (!replacementMissing && message?.replaces !== event.eventId)
        throw new RetryReceive("unresolved_replacement");
    }
    if (message?.replaces && !replacement) {
      let owner = this.journal.owner(event.roomId, message.replaces);
      if (!owner) {
        ctx.requests++;
        const original = await ctx.client
          .event(event.roomId, message.replaces, ctx.signal)
          .catch((error: unknown) => {
            if (error instanceof MatrixError && error.status === 404) return null;
            throw error;
          });
        if (
          original &&
          original.stateKey === undefined &&
          !original.unsigned?.redacted_because &&
          (original.outerType === "m.room.message" || original.outerType === "m.room.encrypted")
        )
          owner = original.sender;
      }
      if (owner !== event.sender) message = null;
    }
    this.storage.transactionSync(() => {
      const now = ctx.now();
      if (!retry) this.journal.markSeen(event, now, result?.kind ?? event.outerType);
      if (redaction) this.journal.redact(event.roomId, redaction, now);
      if (replacement && replacementMissing)
        this.journal.pending(replacement, replacementMissing, now);
      if (message) {
        if (replacement && original) {
          this.journal.record({ ...original, ts: original.ts || now }, now);
          this.journal.markSeen(replacement, now, "bundled_replacement");
        }
        this.directory.touch(event);
        this.journal.record({ ...message, ts: message.ts || now }, now);
      }
      if (result?.kind === "missing_key" && !retry)
        this.journal.pending(event, result.sessionId, now);
      if (receipt) this.#recordReceipt(event.roomId, receipt);
      if (retry && result?.kind !== "missing_key") this.journal.discardPending(event.eventId);
      finish();
    });
  }

  #recordReceipt(roomId: string, receipt: MatrixBridgeReceipt): void {
    this.storage.sql.exec(
      `INSERT INTO bridge_receipt VALUES (?,?,?,?,?,?)
      ON CONFLICT(event_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,message=excluded.message,at=excluded.at
      WHERE excluded.at>=bridge_receipt.at`,
      receipt.eventId,
      roomId,
      receipt.status,
      receipt.reason ?? null,
      receipt.message ?? null,
      receipt.at,
    );
    this.storage.sql.exec(`UPDATE account SET send_until=COALESCE((
      SELECT MAX(until_at) FROM sent_watch WHERE NOT EXISTS (
        SELECT 1 FROM bridge_receipt WHERE bridge_receipt.event_id=sent_watch.event_id
      )),0) WHERE id=1`);
  }

  receipt(roomId: string, eventId: string): MatrixBridgeReceipt | null {
    const row = selectOne(
      this.storage.sql.exec<{
        status: string;
        reason: string | null;
        message: string | null;
        at: number;
      }>(
        "SELECT status,reason,message,at FROM bridge_receipt WHERE room_id=? AND event_id=?",
        roomId,
        eventId,
      ),
    );
    return row
      ? {
          eventId,
          status: row.status,
          at: row.at,
          ...(row.reason === null ? {} : { reason: row.reason }),
          ...(row.message === null ? {} : { message: row.message }),
        }
      : null;
  }

  keyArrived(): void {
    // Olm envelopes leave the affected Megolm session private. Use a bounded durable scan.
    this.storage.sql.exec(
      `UPDATE pending_key SET key_wake=1 WHERE attempts<? AND key_wake=0`,
      pendingAttempts,
    );
  }

  get pendingDueAt(): number | null {
    return (
      selectOne(
        this.storage.sql.exec<{ at: number | null }>(
          "SELECT MIN(CASE WHEN key_wake=1 THEN 0 ELSE due_at END) AS at FROM pending_key WHERE attempts<?",
          pendingAttempts,
        ),
      )?.at ?? null
    );
  }

  async retryPending(ctx: RunContext): Promise<void> {
    const now = ctx.now();
    const items = [
      ...this.storage.sql.exec<PendingRow>(
        `SELECT * FROM pending_key
      WHERE attempts<? AND (key_wake=1 OR due_at<=?) ORDER BY key_wake DESC,due_at,event_id LIMIT 5`,
        pendingAttempts,
        now,
      ),
    ];
    for (const row of items) {
      if (ctx.signal.aborted || ctx.requests >= 16) break;
      const countAttempt = Number(row.due_at <= now);
      const nextDue = countAttempt ? now + pendingCadence : row.due_at;
      ctx.requests++;
      try {
        const event = await ctx.client.event(row.room_id, row.event_id, ctx.signal);
        if (
          !isEncryptedEnvelope(event) ||
          event.sender !== row.sender ||
          (typeof event.content.session_id === "string" &&
            event.content.session_id !== row.session_id)
        ) {
          this.storage.transactionSync(() => this.journal.discardPending(row.event_id));
          continue;
        }
        await this.apply(
          event,
          ctx,
          () => {
            this.storage.sql.exec(
              "UPDATE pending_key SET attempts=attempts+?,due_at=?,key_wake=0 WHERE event_id=?",
              countAttempt,
              nextDue,
              row.event_id,
            );
            this.storage.sql.exec(
              "UPDATE journal SET attempts=attempts+? WHERE event_id=? AND pending=1",
              countAttempt,
              row.event_id,
            );
          },
          true,
        );
      } catch (error) {
        if (error instanceof MatrixUnknownTokenError) throw error;
        const missing = error instanceof MatrixError && error.status === 404;
        this.storage.transactionSync(() => {
          this.storage.sql.exec(
            `UPDATE pending_key SET attempts=attempts+?,due_at=?,key_wake=0 WHERE event_id=?`,
            missing ? countAttempt : 0,
            now + pendingCadence,
            row.event_id,
          );
          if (missing && countAttempt)
            this.storage.sql.exec(
              "UPDATE journal SET attempts=attempts+1 WHERE event_id=? AND pending=1",
              row.event_id,
            );
        });
      }
    }
  }
}
