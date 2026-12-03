import type { DurableObjectStorage } from "@cloudflare/workers-types/index.ts";
import {
  beeperDataRetention,
  checkDecryptedMessage,
  type DecryptionResult,
  type MatrixCryptoDevice,
  type MatrixEnvelope,
  type MatrixIdentity,
  type MatrixTransport,
  type SyncCryptoInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  loadMatrixCrypto,
  wasmMemoryBytes,
  type OlmMachine,
} from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import {
  installPersistentIndexedDB,
  type PersistenceStats,
  type PersistentIndexedDB,
} from "@-/com.npmjs.react-native-indexeddb-sqlite";
import {
  backupSenderMatches,
  enableStoredBackup,
  flushBackup,
  restoreSession,
  saveBackupKey,
} from "#backup";
import { durableObjectSqlite } from "#durable-object-sqlite";
import {
  assertOutboundCurrent,
  encryptOutbound,
  initializeOutbound,
  restoreRecipientTrust,
  type OutboundMessage,
  type OutboundRoom,
} from "#outbound";
import { flushOutgoing, initializeEffects, isJsonObject, settled } from "#outgoing";
import {
  initializeRoomKeyAges,
  pruneRoomStore,
  roomStores,
  markRoomKeyUsed,
  storeName,
  type KeyRetentionOptions,
  type KeyRetentionStats,
} from "#room-store";

type Send = MatrixTransport["request"];
const MiB = 1024 * 1024;
// Reserve V8 and request working space in addition to mirrored crypto records and wasm.
const estimatedBytes = (recordBytes: number, wasmBytes: number) =>
  48 * MiB + recordBytes * 3 + wasmBytes;
export type CryptoStorage = Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync">;
export interface CryptoContext {
  storage: CryptoStorage;
}

export interface CryptoDeviceStats {
  records: number;
  /** Bytes of live IndexedDB record data, excluding SQLite page overhead. */
  recordBytes: number;
  sqliteBytes: number;
  wasmMemoryBytes: number;
  idb: PersistenceStats;
  retention?: KeyRetentionStats;
  /** Guard for the mirrored records plus wasm. The integration profile measures the full isolate. */
  growthGuardReached: boolean;
}

export interface CryptoDevice extends MatrixCryptoDevice {
  setBackupKey(base64: string, version: string, expectedPublicKey: string): Promise<boolean>;
  /** Use a bounded maintenance job; returns true while more backup work may be pending. */
  flushBackup(send: Send): Promise<boolean>;
  prune(options?: KeyRetentionOptions): Promise<KeyRetentionStats>;
  stats(): CryptoDeviceStats;
  reconcileUpload(send: Send): Promise<void>;
  abandonClaim(userId: string, deviceId: string): void;
}

class PersistentCryptoDevice implements CryptoDevice {
  readonly #machine: OlmMachine;
  readonly #idb: PersistentIndexedDB;
  readonly #storage: CryptoStorage;
  readonly #stores: ReturnType<typeof roomStores>;
  readonly #who: MatrixIdentity;

  constructor(
    machine: OlmMachine,
    idb: PersistentIndexedDB,
    storage: CryptoStorage,
    stores: ReturnType<typeof roomStores>,
    who: MatrixIdentity,
  ) {
    this.#machine = machine;
    this.#idb = idb;
    this.#storage = storage;
    this.#stores = stores;
    this.#who = who;
  }

  identity(): ReturnType<CryptoDevice["identity"]> {
    using identity = this.#machine.identityKeys;
    using ed25519 = identity.ed25519;
    using curve25519 = identity.curve25519;
    return { ed25519: ed25519.toBase64(), curve25519: curve25519.toBase64() };
  }

  flush(send: Send): Promise<void> {
    return flushOutgoing(this.#machine, send, this.#storage.sql);
  }

  reconcileUpload(send: Send) {
    return flushOutgoing(this.#machine, send, this.#storage.sql, {
      ...this.#who,
      ...this.identity(),
    });
  }

  abandonClaim(userId: string, deviceId: string) {
    settled(this.#storage.sql, "claim", JSON.stringify([userId, deviceId]));
  }

  async receive(slice: SyncCryptoInput): Promise<void> {
    const encoded = JSON.stringify(slice.toDevice);
    this.#requireStoreCapacity(new TextEncoder().encode(encoded).length * 3);
    const c = loadMatrixCrypto();
    using lists = new c.DeviceLists(
      slice.deviceLists.changed.map((id) => new c.UserId(id)),
      slice.deviceLists.left.map((id) => new c.UserId(id)),
    );
    const processed = await this.#machine.receiveSyncChanges(
      encoded,
      lists,
      new Map(Object.entries(slice.oneTimeKeyCounts)),
      slice.unusedFallbackKeyTypes === undefined
        ? undefined
        : new Set(slice.unusedFallbackKeyTypes),
    );
    for (const event of processed) event.free();
  }

  async decrypt(
    envelope: MatrixEnvelope<"m.room.encrypted">,
    verifiedBridgeSender?: string,
    queryDeviceKeys?: Send,
  ): Promise<DecryptionResult> {
    const { roomId, sender, eventId, content, originServerTs } = envelope;
    if (originServerTs <= Date.now() - beeperDataRetention.journalMs)
      return { kind: "invalid", reason: "retention_expired" };
    const c = loadMatrixCrypto();
    let checkingBackupSender = false;
    try {
      if (
        envelope.outerType !== "m.room.encrypted" ||
        envelope.stateKey !== undefined ||
        content.algorithm !== "m.megolm.v1.aes-sha2" ||
        typeof content.session_id !== "string"
      )
        return { kind: "invalid", reason: "invalid_content" };
      using room = new c.RoomId(roomId);
      using settings = new c.DecryptionSettings(c.TrustRequirement.Untrusted);
      const wire = {
        type: envelope.outerType,
        room_id: roomId,
        sender,
        event_id: eventId,
        origin_server_ts: originServerTs,
        content,
      };
      using decrypted = await this.#machine.decryptRoomEvent(JSON.stringify(wire), room, settings);
      using shield = decrypted.shieldState(false);
      using strictShield = decrypted.shieldState(true);
      const raw: unknown = JSON.parse(decrypted.event);
      if (!isJsonObject(raw)) return { kind: "invalid", reason: "invalid_content" };
      let mismatch = shield.code === c.ShieldStateCode.MismatchedSender;
      if (strictShield.code === c.ShieldStateCode.AuthenticityNotGuaranteed) {
        checkingBackupSender = true;
        mismatch =
          !queryDeviceKeys ||
          !(await backupSenderMatches(
            queryDeviceKeys,
            verifiedBridgeSender && verifiedBridgeSender !== sender
              ? [sender, verifiedBridgeSender]
              : [sender],
            decrypted.senderCurve25519Key,
            decrypted.senderClaimedEd25519Key,
          ));
        checkingBackupSender = false;
        if (mismatch && queryDeviceKeys)
          return { kind: "invalid", reason: "sender_mismatch", retrySenderProof: true };
      } else if (mismatch && verifiedBridgeSender && verifiedBridgeSender !== sender) {
        // This lookup checks the stored Megolm session owner. The substituted sender never leaves the SDK proof.
        using proof = await this.#machine.getRoomEventEncryptionInfo(
          JSON.stringify({ ...wire, sender: verifiedBridgeSender }),
          room,
        );
        using device = proof.senderDevice;
        using bridgeShield = proof.shieldState(false);
        mismatch = !device || bridgeShield.code === c.ShieldStateCode.MismatchedSender;
      }
      const result = checkDecryptedMessage(envelope, raw, mismatch);
      if (result.kind === "message" || result.kind === "ignored")
        markRoomKeyUsed(
          this.#storage.sql,
          this.#stores.inbound,
          roomId,
          content.session_id,
          originServerTs,
        );
      return result;
    } catch (error) {
      if (checkingBackupSender) throw error;
      if (error instanceof c.MegolmDecryptionError) {
        using decryptionError = error;
        const sessionId = content.session_id;
        if (
          (decryptionError.code === c.DecryptionErrorCode.MissingRoomKey ||
            decryptionError.code === c.DecryptionErrorCode.UnknownMessageIndex) &&
          typeof sessionId === "string" &&
          sessionId.length > 0
        )
          return { kind: "missing_key", sessionId };
        if (decryptionError.code !== c.DecryptionErrorCode.UnableToDecrypt)
          return { kind: "invalid", reason: "invalid_content" };
      }
      return { kind: "retryable", reason: "storage" };
    }
  }

  setBackupKey(base64: string, version: string, expectedPublicKey: string) {
    return saveBackupKey(this.#machine, base64, version, expectedPublicKey);
  }

  flushBackup(send: Send) {
    return flushBackup(this.#machine, this.#storage.sql, send);
  }

  restoreFromBackup(
    roomId: string,
    sessionId: string,
    fetchSession: (version: string) => Promise<unknown>,
  ) {
    this.#requireStoreCapacity();
    return restoreSession(this.#machine, roomId, sessionId, fetchSession);
  }

  async prune(options?: KeyRetentionOptions) {
    const stats = await pruneRoomStore(
      this.#machine,
      this.#idb.factory,
      this.#stores,
      this.#storage,
      options,
    );
    this.#storage.kv.put("beeper_room_key_retention_stats", stats);
    return stats;
  }

  async encryptMessage(input: OutboundMessage) {
    this.#requireStoreCapacity();
    const result = await encryptOutbound(this.#machine, this.#storage, this.#who, input);
    markRoomKeyUsed(this.#storage.sql, this.#stores.outbound, input.room.roomId, "", Date.now());
    if (typeof result.session_id === "string")
      markRoomKeyUsed(
        this.#storage.sql,
        this.#stores.inbound,
        input.room.roomId,
        result.session_id,
        Date.now(),
      );
    return result;
  }

  assertOutboundCurrent(
    room: OutboundRoom,
    sessionId: string,
    send: Send,
    refreshRoom?: () => Promise<OutboundRoom>,
  ) {
    return assertOutboundCurrent(
      this.#machine,
      this.#storage,
      this.#who,
      room,
      sessionId,
      send,
      refreshRoom,
    );
  }

  close() {
    try {
      this.#machine.close();
    } finally {
      releaseFactory(this.#idb.factory);
    }
  }

  stats(): CryptoDeviceStats {
    const { sql } = this.#storage;
    const { records, recordBytes } = sql
      .exec<{ records: number; recordBytes: number }>(
        "SELECT records, record_bytes AS recordBytes FROM beeper_crypto_totals WHERE id = 1",
      )
      .one();
    const wasmBytes = wasmMemoryBytes();
    return {
      records,
      recordBytes,
      sqliteBytes: sql.databaseSize,
      retention: this.#storage.kv.get<KeyRetentionStats>("beeper_room_key_retention_stats"),
      wasmMemoryBytes: wasmBytes,
      idb: { ...this.#idb.stats },
      growthGuardReached: estimatedBytes(recordBytes, wasmBytes) >= 88 * MiB,
    };
  }

  #requireStoreCapacity(projectedBytes = 0) {
    const { recordBytes, wasmMemoryBytes } = this.stats();
    if (estimatedBytes(recordBytes, wasmMemoryBytes) + projectedBytes >= 88 * MiB)
      throw new Error("Matrix crypto store reached its growth guard");
  }
}

const opened = new WeakMap<
  CryptoContext,
  {
    who: MatrixIdentity;
    device: Promise<PersistentCryptoDevice>;
  }
>();

function releaseFactory(factory: IDBFactory) {
  // The adapter installs its mirrored database on the isolate's global object at open.
  if (globalThis.indexedDB === factory) Reflect.deleteProperty(globalThis, "indexedDB");
}

/** Share one initialized machine for this account object lifetime. */
export async function openCryptoDevice(
  ctx: CryptoContext,
  who: MatrixIdentity,
): Promise<CryptoDevice> {
  const existing = opened.get(ctx);
  if (existing) {
    if (existing.who.userId !== who.userId || existing.who.deviceId !== who.deviceId)
      throw new Error("Matrix user or device does not match the open crypto store");
    return existing.device;
  }
  const identity = { userId: who.userId, deviceId: who.deviceId };
  const device = initialize(ctx, identity);
  opened.set(ctx, { who: identity, device });
  try {
    return await device;
  } catch (error) {
    opened.delete(ctx);
    throw error;
  }
}

export async function closeCryptoDevice(ctx: CryptoContext): Promise<void> {
  const existing = opened.get(ctx);
  if (!existing) return;
  (await existing.device).close();
  opened.delete(ctx);
}

async function initialize(
  ctx: CryptoContext,
  who: MatrixIdentity,
): Promise<PersistentCryptoDevice> {
  const c = loadMatrixCrypto();
  using user = new c.UserId(who.userId);
  using device = new c.DeviceId(who.deviceId);
  globalThis.global ??= globalThis;
  const sqlite = durableObjectSqlite(ctx.storage);
  const idb = await installPersistentIndexedDB({
    sqlite,
    // Errors surface through IndexedDB transactions and open requests.
    onCommitError: () => undefined,
    onLoadError: () => undefined,
  });
  let machine: OlmMachine | undefined;
  try {
    if (estimatedBytes(sqlite.liveRecordBytes(), wasmMemoryBytes()) >= 96 * MiB)
      throw new Error("Matrix crypto store is too large to hydrate within the growth guard");
    using handle = await c.StoreHandle.open(storeName, undefined);
    machine = await c.OlmMachine.initFromStore(user, device, handle);
    machine.roomKeyForwardingEnabled = false;
    machine.roomKeyRequestsEnabled = false;
    const { sql } = ctx.storage;
    const stores = roomStores(sql);
    initializeRoomKeyAges(ctx.storage, stores);
    sqlite.trackRecords(stores);
    initializeEffects(sql);
    initializeOutbound(sql);
    await restoreRecipientTrust(machine, sql);
    await enableStoredBackup(machine);
    return new PersistentCryptoDevice(machine, idb, ctx.storage, stores, who);
  } catch (error) {
    try {
      machine?.close();
    } finally {
      releaseFactory(idb.factory);
    }
    throw error;
  }
}
