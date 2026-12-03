import {
  beeperDataRetention,
  boundedRetryAt,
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
  verifiedBridgeSender,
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
import { decodeStored, selectOne, type AccountStorage } from "#storage";

type PendingRow = {
  room_id: string;
  event_id: string;
  sender: string;
  session_id: string;
  due_at: number;
  attempts: number;
  key_wake: number;
  received_at: number;
};

export interface RunContext {
  client: MatrixClient;
  crypto: MatrixCryptoDevice;
  userId: string;
  now(): number;
  signal: AbortSignal;
  requests: number;
  backups: Set<string>;
  bridgeSenders: Map<string, string | undefined>;
  cryptoWork<T>(work: () => Promise<T>): Promise<T>;
}

export class RetryReceive extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

class VerificationUnavailable extends RetryReceive {
  readonly upstream: unknown;

  constructor(upstream?: unknown) {
    super("unresolved_event_verification");
    this.upstream = upstream;
  }
}

const bridgeWakeMigration = "bridge_pending_rechecked";
const bridgeReplayAt = "bridge_replay_at";
const mismatchReplayCutoff = "bridge_mismatch_replay_cutoff";
type ApplyOptions = {
  replay?: "pending" | "legacy_bridge";
  verification?: { replacement?: string | null };
};

const verificationLimit = 5;

function retryAt(now: number, error: unknown, fallbackMs = pendingCadence): number {
  const cause = error instanceof VerificationUnavailable ? error.upstream : error;
  const matrix = cause instanceof MatrixError ? cause : undefined;
  return boundedRetryAt({
    now,
    fallbackMs,
    minMs: 1_000,
    maxMs: 300_000,
    retryAfter: matrix?.retryAfter,
    matrixRetryAfterMs: matrix?.retryAfterMs,
  });
}

function replacementLocator(event: MatrixEnvelope) {
  const bundled = object(event.unsigned?.["m.relations"])["m.replace"];
  return bundled === undefined ? undefined : matrixEventId(object(bundled).event_id);
}

export class Events {
  private readonly storage: AccountStorage;
  private readonly journal: Journal;
  private readonly directory: Directory;

  constructor(storage: AccountStorage, journal: Journal, directory: Directory) {
    this.storage = storage;
    this.journal = journal;
    this.directory = directory;
    // Rows previously exhausted may already have a directly delivered key in the SDK store.
    storage.transactionSync(() => {
      if (!this.journal.position(bridgeWakeMigration)) {
        storage.sql.exec(
          "UPDATE pending_key SET key_wake=1,due_at=0 WHERE attempts>=?",
          pendingAttempts,
        );
        storage.sql.exec("INSERT INTO journal_meta VALUES (?,1)", bridgeWakeMigration);
      }
      // Snapshot the old journal dispositions once. Fresh, proven mismatches do not enter this migration.
      storage.sql.exec(
        `INSERT OR IGNORE INTO journal_meta
        SELECT ?,COALESCE(MAX(ts),0) FROM event_seen`,
        mismatchReplayCutoff,
      );
    });
  }

  async #decrypt(
    event: MatrixEnvelope<"m.room.encrypted">,
    ctx: RunContext,
    requireComplete = false,
  ): Promise<DecryptionResult> {
    const result = await this.#decryptBound(event, ctx);
    if (result.kind !== "missing_key") return result;
    const { sessionId } = result;
    const sid = JSON.stringify([event.roomId, sessionId]);
    if (ctx.backups.has(sid)) return result;
    if (ctx.requests >= 16 || ctx.signal.aborted) {
      if (requireComplete) throw new VerificationUnavailable();
      return result;
    }
    try {
      const restored = await ctx.crypto.restoreFromBackup(event.roomId, sessionId, (version) => {
        ctx.requests++;
        return ctx.client.backupSession(event.roomId, sessionId, version, ctx.signal);
      });
      ctx.backups.add(sid);
      if (restored) return await this.#decryptBound(event, ctx);
    } catch (error) {
      if (error instanceof MatrixUnknownTokenError || error instanceof VerificationUnavailable)
        throw error;
      this.storage.sql.exec("UPDATE journal_meta SET value=value+1 WHERE key='backup_error'");
      this.storage.sql.exec("INSERT OR IGNORE INTO journal_meta VALUES ('backup_error',1)");
      if (requireComplete) throw new VerificationUnavailable(error);
      return result;
    }
    this.storage.sql.exec("UPDATE journal_meta SET value=value+1 WHERE key='backup_miss'");
    this.storage.sql.exec("INSERT OR IGNORE INTO journal_meta VALUES ('backup_miss',1)");
    return result;
  }

  async #decryptBound(event: MatrixEnvelope<"m.room.encrypted">, ctx: RunContext) {
    const { roomId } = event;
    const result = await ctx.crypto.decrypt(event, ctx.bridgeSenders.get(roomId));
    if (result.kind !== "invalid" || result.reason !== "sender_mismatch") return result;
    try {
      if (!ctx.bridgeSenders.has(roomId)) {
        if (ctx.signal.aborted || ctx.requests >= 16) throw new VerificationUnavailable();
        ctx.requests++;
        const bridge = await verifiedBridgeSender(ctx.client, roomId, ctx.signal);
        ctx.bridgeSenders.set(roomId, bridge);
      }
      return await ctx.crypto.decrypt(
        event,
        ctx.bridgeSenders.get(roomId),
        (method, path, body) => {
          if (ctx.signal.aborted || ctx.requests >= 16) throw new VerificationUnavailable();
          ctx.requests++;
          return ctx.client.request(method, path, body, ctx.signal);
        },
      );
    } catch (error) {
      if (error instanceof MatrixUnknownTokenError) throw error;
      throw new VerificationUnavailable(error);
    }
  }

  async apply(
    event: MatrixEnvelope,
    receivedAt: number,
    ctx: RunContext,
    finish: () => void,
    options: ApplyOptions = {},
  ): Promise<boolean> {
    if (receivedAt <= ctx.now() - beeperDataRetention.journalMs) return false;
    try {
      return await this.#apply(event, receivedAt, ctx, finish, options);
    } catch (error) {
      if (!(error instanceof RetryReceive) || options.replay || options.verification) throw error;
      return this.storage.transactionSync(() => {
        const now = ctx.now();
        if (receivedAt <= now - beeperDataRetention.journalMs) return false;
        this.storage.sql.exec(
          "INSERT OR IGNORE INTO coverage_verification(room_id,event_id,payload,opened_at,due_at) VALUES (?,?,?,?,?)",
          event.roomId,
          event.eventId,
          JSON.stringify([
            event.roomId,
            event.eventId,
            event.sender,
            event.outerType,
            ...[replacementLocator(event)].filter((id) => id !== undefined),
          ]),
          receivedAt,
          retryAt(now, error),
        );
        finish();
        return true;
      });
    }
  }

  async #target(roomId: string, eventId: string, ctx: RunContext) {
    if (ctx.signal.aborted || ctx.requests >= 16) throw new VerificationUnavailable();
    ctx.requests++;
    try {
      return await ctx.client.event(roomId, eventId, ctx.signal);
    } catch (error) {
      if (error instanceof MatrixUnknownTokenError) throw error;
      throw new VerificationUnavailable(error);
    }
  }

  async #apply(
    event: MatrixEnvelope,
    receivedAt: number,
    ctx: RunContext,
    finish: () => void,
    { replay, verification }: ApplyOptions,
  ) {
    const savedReplacement = verification?.replacement;
    // The existing exact verification owns this event and its capture deadline.
    if (!replay && this.journal.seen(event.roomId, event.eventId, !verification)) {
      this.storage.transactionSync(finish);
      return true;
    }
    let result: DecryptionResult | null = null;
    let payload: JsonObject | null = null;
    let redaction: string | null = null;
    let redactionBase: ReturnType<typeof readMessage> = null;
    let candidate: string | null = null;
    if (isEncryptedEnvelope(event) && event.unsigned?.redacted_because === undefined) {
      result = await ctx.cryptoWork(() =>
        this.#decrypt(event, ctx, Boolean(replay) || savedReplacement !== undefined),
      );
      if (result.kind === "retryable") throw new RetryReceive(result.reason);
      if (result.kind === "missing_key" && savedReplacement !== undefined)
        throw new VerificationUnavailable();
      if (result.kind === "message") payload = result.message.body;
    } else if (event.outerType === "m.room.message" && event.stateKey === undefined) {
      payload = event.content;
    } else if (event.outerType === "m.room.redaction" && event.stateKey === undefined) {
      const targetId = matrixEventId(event.content.redacts ?? event.redacts);
      if (targetId) {
        const target = await this.#target(event.roomId, targetId, ctx);
        if (target && hasConfirmedRedaction(event, target)) {
          redaction = targetId;
          const base = this.journal.missingRedactionBase(event.roomId, targetId, ctx.now());
          if (base) {
            const source = await this.#target(event.roomId, base.event_id, ctx);
            if (source.sender !== base.sender || source.stateKey !== undefined)
              throw new VerificationUnavailable();
            if (
              !source.unsigned?.redacted_because &&
              this.journal.canCacheReadback(
                source.roomId,
                source.eventId,
                source.originServerTs,
                ctx.now(),
              )
            ) {
              if (isEncryptedEnvelope(source)) {
                const decoded = await ctx.cryptoWork(() => this.#decrypt(source, ctx, true));
                if (decoded.kind !== "message") throw new VerificationUnavailable();
                redactionBase = readMessage(source, decoded.message.body, ctx.userId);
              } else if (source.outerType === "m.room.message") {
                redactionBase = readMessage(source, source.content, ctx.userId);
              }
              if (!redactionBase || redactionBase.replaces) throw new VerificationUnavailable();
            }
          }
        }
      }
    } else if (event.outerType === "com.beeper.message_send_status") {
      candidate = matrixEventId(object(event.content["m.relates_to"]).event_id);
    }
    if (event.unsigned?.redacted_because && payload) payload = null;
    const pendingSession =
      result?.kind === "missing_key"
        ? result.sessionId
        : result?.kind === "invalid" &&
            result.retrySenderProof &&
            typeof event.content.session_id === "string"
          ? event.content.session_id
          : undefined;
    let message = payload ? readMessage(event, payload, ctx.userId) : null;
    const original = message;
    let editBase: ReturnType<typeof readMessage> = null;
    let replacement: MatrixEnvelope | null = null;
    let replacementMissing: string | null = null;
    const currentReplacement = replacementLocator(event);
    if (
      message &&
      !message.replaces &&
      (savedReplacement !== undefined || currentReplacement !== undefined)
    ) {
      if (
        savedReplacement &&
        currentReplacement !== undefined &&
        currentReplacement !== savedReplacement
      )
        throw new VerificationUnavailable();
      const id = savedReplacement ?? currentReplacement;
      if (!id || id === event.eventId) throw new VerificationUnavailable();
      replacement = await this.#target(event.roomId, id, ctx);
      if (
        replacement.sender !== event.sender ||
        replacement.stateKey !== undefined ||
        replacement.unsigned?.redacted_because
      )
        throw new VerificationUnavailable();
      if (isEncryptedEnvelope(replacement)) {
        const encrypted = replacement;
        const decoded = await ctx.cryptoWork(() => this.#decrypt(encrypted, ctx, true));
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
      if (replacementMissing) throw new VerificationUnavailable();
      if (message?.replaces !== event.eventId) throw new VerificationUnavailable();
    }
    if (message?.replaces && !replacement) {
      let owner = this.journal.owner(event.roomId, message.replaces);
      if (!owner) {
        const original = await this.#target(event.roomId, message.replaces, ctx);
        if (
          original &&
          original.stateKey === undefined &&
          !original.unsigned?.redacted_because &&
          (original.outerType === "m.room.message" || original.outerType === "m.room.encrypted")
        ) {
          owner = original.sender;
          if (owner === event.sender && original.outerType === "m.room.message")
            editBase = readMessage(original, original.content, ctx.userId);
        }
      }
      if (owner !== event.sender) message = null;
    }
    return this.storage.transactionSync(() => {
      const now = ctx.now();
      if (receivedAt <= now - beeperDataRetention.journalMs) return false;
      const disposition =
        result?.kind === "invalid"
          ? `invalid:${result.reason}`
          : result?.kind === "missing_key"
            ? "missing_key:pending"
            : (result?.kind ?? event.outerType);
      if (!replay) this.journal.markSeen(event, receivedAt, disposition);
      else
        this.storage.sql.exec(
          "UPDATE event_seen SET disposition=? WHERE room_id=? AND event_id=?",
          disposition,
          event.roomId,
          event.eventId,
        );
      if (
        redactionBase &&
        this.journal.canCacheReadback(
          redactionBase.roomId,
          redactionBase.eventId,
          redactionBase.ts,
          now,
        )
      )
        this.journal.rememberSource(redactionBase);
      if (redaction) this.journal.redact(event, redaction, now);

      if (message) {
        if (
          editBase &&
          !editBase.replaces &&
          this.journal.canCacheReadback(editBase.roomId, editBase.eventId, editBase.ts, now)
        )
          this.journal.rememberSource(editBase);
        if (replacement && original) {
          this.journal.record({ ...original, ts: original.ts || now }, receivedAt, now);
          this.journal.markSeen(replacement, receivedAt, "bundled_replacement");
        }
        this.directory.touch(event);
        this.journal.record({ ...message, ts: message.ts || now }, receivedAt, now);
      }
      if (pendingSession && replay !== "pending")
        this.journal.pending(event, pendingSession, now, receivedAt);
      if (candidate) this.#acceptCandidate(event, candidate, now);
      if (replay === "pending" && !pendingSession) this.journal.discardPending(event.eventId);
      finish();
      return true;
    });
  }

  verificationDueAt(now: number): number | null {
    return (
      selectOne(
        this.storage.sql.exec<{ at: number | null }>(
          "SELECT MIN(due_at) AS at FROM coverage_verification WHERE parked=0 AND opened_at>?",
          now - beeperDataRetention.journalMs,
        ),
      )?.at ?? null
    );
  }

  reopenVerification(roomId: string, eventId: string, now: number): boolean {
    return Boolean(
      selectOne(
        this.storage.sql.exec(
          "UPDATE coverage_verification SET parked=0,attempts=0,due_at=? WHERE room_id=? AND event_id=? AND parked=1 AND opened_at>? RETURNING id",
          now,
          roomId,
          eventId,
          now - beeperDataRetention.journalMs,
        ),
      ),
    );
  }

  async retryVerification(ctx: RunContext) {
    const now = ctx.now();
    const row = selectOne(
      this.storage.sql.exec<{ id: number; payload: string; attempts: number; opened_at: number }>(
        "SELECT id,payload,attempts,opened_at FROM coverage_verification WHERE parked=0 AND due_at<=? AND opened_at>? ORDER BY due_at,id LIMIT 1",
        now,
        now - beeperDataRetention.journalMs,
      ),
    );
    if (!row) return;
    try {
      const [roomId, eventId, sender, type, replacement] = decodeStored<
        [string, string, string, string, (string | null)?]
      >(row.payload);
      const source = await this.#target(roomId, eventId, ctx);
      if (source.sender !== sender || source.outerType !== type)
        throw new VerificationUnavailable();
      await this.apply(
        source,
        row.opened_at,
        ctx,
        () => {
          this.storage.sql.exec("DELETE FROM coverage_verification WHERE id=?", row.id);
        },
        { verification: { replacement } },
      );
    } catch (error) {
      if (error instanceof MatrixUnknownTokenError) throw error;
      this.storage.sql.exec(
        "UPDATE coverage_verification SET due_at=?,attempts=attempts+1,parked=? WHERE id=?",
        retryAt(ctx.now(), error, Math.min(300_000, 5_000 * 2 ** row.attempts)),
        Number(row.attempts + 1 >= verificationLimit),
        row.id,
      );
    }
  }

  #acceptCandidate(event: MatrixEnvelope, candidate: string, now: number) {
    const watch = selectOne(
      this.storage.sql.exec<{ bridge_sender: string }>(
        "SELECT bridge_sender FROM sent_watch WHERE room_id=? AND event_id=?",
        event.roomId,
        candidate,
      ),
    );
    const verdict = bridgeReceipt(event, {
      roomId: event.roomId,
      bridgeSender: watch?.bridge_sender ?? event.sender,
      sentEventId: candidate,
    });
    if (!verdict) return;
    if (watch) {
      this.#recordReceipt(event.roomId, verdict);
      return;
    }
    this.storage.sql.exec(
      `INSERT INTO bridge_candidate VALUES (?,?,?,?,?,?)
       ON CONFLICT(room_id,event_id,sender) DO UPDATE SET
       expires_at=excluded.expires_at,payload=excluded.payload,ts=excluded.ts
       WHERE excluded.ts>=bridge_candidate.ts`,
      event.roomId,
      candidate,
      event.sender,
      now + 15 * pendingCadence,
      JSON.stringify(event),
      verdict.at,
    );
    this.storage.sql.exec(
      `DELETE FROM bridge_candidate WHERE rowid IN (
        SELECT rowid FROM bridge_candidate ORDER BY expires_at DESC LIMIT -1 OFFSET 1024
      )`,
    );
  }

  matchBridgeWatch(roomId: string, eventId: string, sender: string, now: number) {
    const row = selectOne(
      this.storage.sql.exec<{ payload: string }>(
        "SELECT payload FROM bridge_candidate WHERE room_id=? AND event_id=? AND sender=? AND expires_at>?",
        roomId,
        eventId,
        sender,
        now,
      ),
    );
    if (row) this.#acceptCandidate(decodeStored<MatrixEnvelope>(row.payload), eventId, now);
    this.storage.sql.exec(
      "DELETE FROM bridge_candidate WHERE room_id=? AND event_id=?",
      roomId,
      eventId,
    );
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

  keyArrived(now: number): void {
    // Olm envelopes leave the affected Megolm session private. Use a bounded durable scan.
    this.storage.sql.exec(
      `UPDATE pending_key SET key_wake=1,due_at=MIN(due_at,?) WHERE key_wake=0`,
      now,
    );
  }

  pendingDueAt(now: number): number | null {
    const pending =
      selectOne(
        this.storage.sql.exec<{ at: number | null }>(
          `SELECT MIN(p.due_at) AS at FROM pending_key p JOIN journal j USING(event_id)
           WHERE j.received_at>? AND (p.key_wake=1 OR p.attempts<?)`,
          now - beeperDataRetention.journalMs,
          pendingAttempts,
        ),
      )?.at ?? null;
    const legacy = this.#legacyRows(now, 1)[0];
    if (!legacy) return pending;
    return Math.min(
      pending ?? Number.MAX_SAFE_INTEGER,
      Math.max(now, this.journal.position(bridgeReplayAt)),
    );
  }

  #legacyRows(now: number, limit: number) {
    return [
      ...this.storage.sql.exec<{ room_id: string; event_id: string; ts: number }>(
        `
      SELECT room_id,event_id,ts FROM event_seen AS seen
      WHERE (disposition IN ('invalid','missing_key') OR (disposition='invalid:sender_mismatch' AND bridge_replayed=0 AND ts<=?)) AND ts>=?
        AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.event_id=seen.event_id)
        AND NOT EXISTS (SELECT 1 FROM pending_key p WHERE p.event_id=seen.event_id)
        AND NOT EXISTS (SELECT 1 FROM journal_message_source src WHERE src.room_id=seen.room_id AND src.source_id=seen.event_id)
      ORDER BY ts, room_id, event_id LIMIT ?`,
        this.journal.position(mismatchReplayCutoff),
        now - beeperDataRetention.journalMs,
        limit,
      ),
    ];
  }

  async #recoverLegacyBridge(ctx: RunContext) {
    const now = ctx.now();
    if (now < this.journal.position(bridgeReplayAt)) return;
    const cutoff = now - beeperDataRetention.journalMs;
    for (const row of this.#legacyRows(now, 3)) {
      if (ctx.signal.aborted || ctx.requests >= 16) return;
      const reviewed = () =>
        this.storage.sql.exec(
          `UPDATE event_seen SET disposition='legacy_crypto_reviewed'
         WHERE room_id=? AND event_id=? AND disposition IN ('invalid','missing_key','invalid:sender_mismatch')`,
          row.room_id,
          row.event_id,
        );
      ctx.requests++;
      try {
        const event = await ctx.client.event(row.room_id, row.event_id, ctx.signal);
        if (
          !isEncryptedEnvelope(event) ||
          event.unsigned?.redacted_because !== undefined ||
          event.originServerTs < cutoff ||
          event.originServerTs > now
        ) {
          reviewed();
          continue;
        }
        const applied = await this.apply(
          event,
          row.ts,
          ctx,
          () =>
            this.storage.sql.exec(
              "UPDATE event_seen SET bridge_replayed=1 WHERE room_id=? AND event_id=?",
              row.room_id,
              row.event_id,
            ),
          { replay: "legacy_bridge" },
        );
        if (!applied) reviewed();
      } catch (error) {
        if (error instanceof MatrixUnknownTokenError) throw error;
        if (error instanceof MatrixError && (error.status === 403 || error.status === 404)) {
          reviewed();
          continue;
        }
        this.storage.sql.exec(
          "INSERT OR REPLACE INTO journal_meta VALUES (?,?)",
          bridgeReplayAt,
          now + pendingCadence,
        );
        return;
      }
    }
  }

  async retryPending(ctx: RunContext): Promise<void> {
    const now = ctx.now();
    const items = [
      ...this.storage.sql.exec<PendingRow>(
        `SELECT p.*,j.received_at FROM pending_key p JOIN journal j USING(event_id)
         WHERE (p.key_wake=1 OR p.attempts<?) AND p.due_at<=? AND j.received_at>?
         ORDER BY p.key_wake DESC,p.due_at,p.event_id LIMIT 5`,
        pendingAttempts,
        now,
        now - beeperDataRetention.journalMs,
      ),
    ];
    for (const row of items) {
      if (ctx.signal.aborted || ctx.requests >= 16) break;
      const countAttempt = Number(row.attempts < pendingAttempts && row.due_at <= now);
      const nextDue = countAttempt ? now + pendingCadence : row.due_at;
      ctx.requests++;
      try {
        const event = await ctx.client.event(row.room_id, row.event_id, ctx.signal);
        const sessionId = event.content.session_id;
        if (
          !isEncryptedEnvelope(event) ||
          event.sender !== row.sender ||
          typeof sessionId !== "string" ||
          !sessionId ||
          (row.session_id !== "" && sessionId !== row.session_id)
        ) {
          throw new RetryReceive("pending_event_identity_changed");
        }
        if (!row.session_id)
          this.storage.sql.exec(
            "UPDATE pending_key SET session_id=? WHERE event_id=?",
            sessionId,
            row.event_id,
          );
        await this.apply(
          event,
          row.received_at,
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
          { replay: "pending" },
        );
      } catch (error) {
        if (error instanceof MatrixUnknownTokenError) throw error;
        this.storage.sql.exec(
          "UPDATE pending_key SET due_at=? WHERE event_id=?",
          retryAt(ctx.now(), error, row.key_wake ? 5_000 : pendingCadence),
          row.event_id,
        );
      }
    }
    await this.#recoverLegacyBridge(ctx);
  }
}
