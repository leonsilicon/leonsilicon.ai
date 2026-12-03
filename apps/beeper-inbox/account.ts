import { setTimeout } from "node:timers/promises";
import { createHash } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import {
  BeeperAccount as AccountController,
  normalizeNetwork,
  type DirectoryRoom,
} from "@-/ai.leonsilicon.services.beeper-account";
import {
  feedNames,
  type FeedName,
  type GrokSendIntent,
  isJsonObject,
  type AccountMode,
  type BackupKeyInstall,
  type CodexFollowUpRequest,
  type CodexRouteRequest,
  type ConsumerName,
  type Conversation,
  type DeviceStatus,
  type InboxAdminStatus,
  type InboxCallOptions,
  type InboxJournal,
  type InboxStatus,
  type InboxTool,
  type JournalWake,
  type ExportKind,
  type JsonObject,
  type MatrixIdentity,
  type MatrixWakeHint,
  type MetadataAccount,
  type ModeChange,
  type SessionHandover,
  type ToolInput,
  type ToolResult,
  type ToolOutput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  CryptoRequestParked,
  openCryptoDevice,
} from "@-/ai.leonsilicon.services.beeper-crypto-device";
import {
  BeeperInbox,
  CheckedMetadataWriter,
  metadataAttempts,
  SendLedger,
  createInboxMatrix,
  type InboxAccount,
  type InboxWriter,
} from "@-/ai.leonsilicon.services.beeper-inbox";
import {
  createMatrixClient,
  verifiedBridgeSender,
  type MatrixClient,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import {
  BeeperMedia,
  createMediaHandler,
  createMatrixMediaTransport,
  maxDownloadBytes,
  maxUploadBytes,
} from "@-/ai.leonsilicon.services.beeper-media";
import { redactBoxEnrollment } from "@-/ai.leonsilicon.services.grok-box-repair";
import { isDotNetwork } from "@-/ai.leonsilicon.services.slack22chatgpt";
import {
  codexObject,
  defaultAppId,
  defaultMatrixOrigin,
  linearObject,
  modeOff,
  type Settings,
} from "#config";
import {
  deviceKeys,
  openSession,
  sealSession,
  sessionInput,
  uploadDeviceSignature,
  type SealedSession,
} from "#device";
import { StateMigration } from "#migration";
import type { WriterFence } from "@-/ai.leonsilicon.services.beeper-migration/wire";

type WriterTransfer = { dataset: string; fence: WriterFence; generation: number };

type Gates = Partial<Record<ConsumerName, boolean>>;

interface Setup {
  sealed: SealedSession;
  identity: MatrixIdentity;
  keysUploaded: boolean;
  signatureUploaded: boolean;
  ownerSelfSigningKey?: string;
  backupVersion?: string;
  verifiedAt?: number;
}

const setupKey = "worker-session-v1";
export const consumerNames: readonly ConsumerName[] = [
  ...feedNames,
  "slack22chatgpt",
  "slack22grokbot",
  "linear-issue-metadata",
];
const iso = (at: number | null) => (at == null ? null : new Date(at).toISOString());
const offline = () => ({
  ok: false as const,
  error: { code: "unavailable", message: "the inbox is unavailable" },
});

function conversationFrom(room: DirectoryRoom): Conversation {
  return {
    room_id: room.roomId,
    name: room.name,
    network: room.network,
    network_display_name: room.networkName,
    bridge: room.bridge
      ? {
          protocol_id: room.protocolId,
          bridge_bot: room.bridgeBot,
          channel_name: room.bridge.channelName,
          channel_id: room.channelId,
          network_id: room.networkId,
          account: room.bridge.receiver,
          room_type: room.roomType,
        }
      : null,
    is_direct: room.isDirect,
    member_count: room.memberCount,
    encrypted: room.encrypted,
    last_activity: iso(room.lastEventTs),
    is_muted: room.isMuted,
    tags: room.tags,
    participants: room.heroes,
  };
}

export class BeeperAccount extends DurableObject<Settings> {
  #account?: AccountController;
  #runtime?: Promise<
    MatrixIdentity & {
      session: Awaited<ReturnType<typeof openSession>>;
      client: MatrixClient;
      crypto: Awaited<ReturnType<typeof openCryptoDevice>>;
    }
  >;
  #componentsPromise?: Promise<{
    inbox: BeeperInbox;
    media: BeeperMedia;
    metadata: CheckedMetadataWriter;
  }>;
  #ledger?: SendLedger;
  #migrationState?: StateMigration;
  #exporting = false;
  #mutations = 0;
  #changing = false;
  readonly #started = Date.now();

  #setup() {
    return this.ctx.storage.kv.get<Setup>(setupKey);
  }
  #gates() {
    return this.ctx.storage.kv.get<Gates>("consumer-gates") ?? {};
  }

  #controller() {
    return (this.#account ??= new AccountController(this.ctx.storage, {
      enqueue: this.env.BEEPER_JOURNAL_WAKE
        ? (wake) => this.env.BEEPER_JOURNAL_WAKE!.send(wake)
        : undefined,
      loadDevice: (identity) => this.#loadDevice(identity),
      redactText: redactBoxEnrollment,
      maintain: () => this.#prune(),
      cadence: {
        ...(this.env.BEEPER_SWEEP_MS ? { ordinaryMs: Number(this.env.BEEPER_SWEEP_MS) } : {}),
        ...(this.env.BEEPER_ACTIVE_SWEEP_MS
          ? { activeGrokMs: Number(this.env.BEEPER_ACTIVE_SWEEP_MS) }
          : {}),
        ...(this.env.BEEPER_POST_SEND_SWEEP_MS
          ? { afterSendMs: Number(this.env.BEEPER_POST_SEND_SWEEP_MS) }
          : {}),
      },
      log: (entry) => console.warn({ service: "beeper-inbox", ...entry }),
    }));
  }

  #modeState() {
    if (!this.#setup()) return { ...modeOff, signed_out: 0 };
    this.#controller();
    const row = this.ctx.storage.sql
      .exec<{ mode: AccountMode["mode"]; generation: number; signed_out: number }>(
        "SELECT mode,generation,signed_out FROM account WHERE id=1",
      )
      .one();
    return row;
  }

  async mode(): Promise<AccountMode> {
    const { mode, generation, signed_out } = this.#modeState();
    return { mode: signed_out ? "off" : mode, generation };
  }

  async consumerMode(consumer: ConsumerName): Promise<AccountMode> {
    const { mode, generation } = await this.mode();
    return {
      mode:
        this.ctx.storage.kv.get("writer-transfer") &&
        mode === "live" &&
        this.#gates()[consumer] === true
          ? "live"
          : "off",
      generation,
    };
  }

  async #openDevice(setup: Setup) {
    const session = await openSession(setup.sealed, this.env.BEEPER_INBOX_SESSION_WRAP_KEY);
    const client = createMatrixClient(session, { requestTimeoutMs: 20_000 });
    const crypto = await openCryptoDevice(this.ctx, setup.identity);
    return { ...setup.identity, session, client, crypto };
  }

  async #loadDevice(identity?: MatrixIdentity) {
    const setup = this.#setup();
    if (
      !setup ||
      (identity &&
        (identity.userId !== setup.identity.userId ||
          identity.deviceId !== setup.identity.deviceId))
    )
      throw new Error("Matrix device unavailable");
    this.#runtime ??= this.#openDevice(setup);
    try {
      return await this.#runtime;
    } catch (error) {
      this.#runtime = undefined;
      throw error;
    }
  }

  #writer(purpose: Parameters<InboxAccount["writer"]>[0]): InboxWriter {
    const setup = this.#setup();
    const { mode, generation, signed_out } = this.#modeState();
    const gates = this.#gates();
    return {
      mode,
      generation,
      userId: setup?.identity.userId ?? "",
      deviceId: setup?.identity.deviceId ?? "",
      verified: Boolean(setup?.verifiedAt && !signed_out),
      enabled:
        mode === "live" &&
        Boolean(this.ctx.storage.kv.get("writer-transfer")) &&
        !signed_out &&
        (purpose === "inbox" ||
          gates[
            { grok: "slack22grokbot", codex: "slack22chatgpt", linear: "linear-issue-metadata" }[
              purpose
            ] as ConsumerName
          ] === true),
      directoryRevision: setup ? this.#controller().directoryStatus().revision : 0,
    };
  }

  async #freshRoom(client: MatrixClient, owner: string, roomId: string, forWrite = false) {
    const joined = Object.keys(await client.joinedMembers(roomId));
    if (!joined.includes(owner)) return null;
    const bridges: { type: string; stateKey: string; sender: string; content: JsonObject }[] = [];
    let encrypted = false;
    let name: string | null = null;
    await client.roomState(roomId, (event) => {
      if (event.outerType === "m.room.encryption") encrypted = true;
      if (event.outerType === "m.room.name" && typeof event.content.name === "string")
        name = event.content.name;
      if (
        ["m.bridge", "uk.half-shot.bridge"].includes(event.outerType) &&
        bridges.length < 16 &&
        event.stateKey !== undefined
      )
        bridges.push({
          type: event.outerType,
          stateKey: event.stateKey,
          sender: event.sender,
          content: event.content,
        });
    });
    const preferred = bridges.filter(({ type }) => type === "m.bridge");
    const candidates = preferred.length ? preferred : bridges;
    if (candidates.length > 1) return null;
    const bridge = candidates[0]?.content;
    const protocol = isJsonObject(bridge?.protocol) ? bridge.protocol : {};
    const network = normalizeNetwork(typeof protocol.id === "string" ? protocol.id : undefined);
    const bridgeSender =
      typeof bridge?.bridgebot === "string" && bridge.bridgebot.startsWith("@")
        ? bridge.bridgebot
        : null;
    if (forWrite) {
      const input: unknown = JSON.parse(this.env.BEEPER_INBOX_BRIDGE_ROOMS ?? "{}");
      if (!isJsonObject(input)) return null;
      const pin = Object.hasOwn(input, roomId) ? input[roomId] : undefined;
      if (pin !== undefined || bridge) {
        if (
          !isJsonObject(pin) ||
          !bridgeSender ||
          !joined.includes(bridgeSender) ||
          pin.network !== network ||
          pin.bridge !== bridgeSender ||
          pin.sender !== candidates[0]?.sender ||
          pin.stateKey !== candidates[0]?.stateKey ||
          pin.type !== candidates[0]?.type ||
          bridges.length >= 16
        )
          return null;
      }
      if (encrypted && !bridgeSender && joined.length > 1) return null;
    }
    const roomType = bridge?.["com.beeper.room_type"] ?? bridge?.["com.beeper.room_type.v2"];
    const isDirect = roomType === "dm" || (joined.length === 2 && !name);
    const ownerSelfSigningKey = this.#setup()?.ownerSelfSigningKey;
    if (forWrite && encrypted && !ownerSelfSigningKey) return null;
    return {
      roomId,
      name,
      network,
      bridgeSender,
      isDirect,
      encrypted,
      joined,
      ownerSelfSigningKey,
    };
  }

  async #openComponents() {
    const { client, crypto, userId, deviceId } = await this.#loadDevice();
    const controller = this.#controller();
    const bucket = this.env.BEEPER_ATTACHMENTS;
    if (!bucket) throw new Error("Private attachment storage unavailable");
    const media = new BeeperMedia(
      {
        async get(key) {
          const found = await bucket.get(key);
          // Workers and Node declare separate types for the same web stream at this boundary.
          return (
            found && {
              body: found.body as unknown as ReadableStream<Uint8Array>,
              json: () => found.json(),
            }
          );
        },
        put: (key, body) => bucket.put(key, body),
        delete: (keys) => bucket.delete(keys),
        createMultipartUpload: (key) => bucket.createMultipartUpload(key),
        list: (options) => bucket.list(options),
      },
      createMatrixMediaTransport(client),
    );
    const account: InboxAccount = {
      status: () => this.#inboxStatus(),
      searchConversations: async (input) => {
        if (input.refresh) await controller.requestDirectoryRefresh();
        const found = controller.searchRooms({
          offset: input.offset,
          limit: input.limit,
          query: input.query,
          network: input.network,
          isDirect: input.direct_only ? true : undefined,
        });
        return {
          conversations: found.rooms.map(conversationFrom),
          total: found.total,
          refreshedAt: controller.directoryStatus().refreshedAt,
        };
      },
      conversation: async (roomId) => {
        const cached = controller.roomRecord(roomId);
        if (cached) return conversationFrom(cached);
        const room = await this.#freshRoom(client, userId, roomId);
        return room
          ? {
              room_id: roomId,
              name: room.name,
              network: room.network,
              network_display_name: null,
              bridge: null,
              is_direct: room.isDirect,
              member_count: room.joined.length,
              encrypted: room.encrypted,
              last_activity: null,
              ...(room.isDirect && room.joined.length === 2
                ? {
                    direct_user_id: room.joined.find((member) => member !== userId),
                  }
                : {}),
            }
          : null;
      },
      senderNames: (ids) => controller.senderNames(ids),
      verifiedBridgeSender: (roomId) =>
        verifiedBridgeSender(client, roomId, AbortSignal.timeout(5_000)),
      sendRoom: (roomId) => this.#freshRoom(client, userId, roomId, true),
      writer: (purpose) => this.#writer(purpose),
      deviceRevision: (_roomId, joined) => controller.deviceRevision(joined),
      watchBridge: (input) => controller.afterSend(input),
      bridgeStatus: async ({ roomId, eventId, until }) => {
        while (true) {
          const receipt = controller.bridgeStatus(roomId, eventId);
          if (receipt || !until || Date.now() >= until || (await this.mode()).mode !== "live")
            return receipt;
          await setTimeout(Math.min(200, Math.max(1, until - Date.now())));
        }
      },
      backupOutbound: () => controller.requestBackup(),
    };
    const inbox = new BeeperInbox({
      account,
      database: this.ctx.storage,
      matrix: createInboxMatrix(client, { unbundledEdits: true }),
      crypto,
      identity: { userId, deviceId },
      media,
      withCrypto: (run) => controller.withCrypto(run),
      redactText: redactBoxEnrollment,
      authorizeCodex: (input) => codexObject(this.env).authorize(input),
      // The Codex alarm reconciles from the ledger. Awaiting a callback here could cycle
      // through the same account as the initial receipt is checked.
    });
    this.#ledger = inbox.ledger;
    return { inbox, media, metadata: new CheckedMetadataWriter(this.ctx.storage, client, account) };
  }

  async #components() {
    try {
      return await (this.#componentsPromise ??= this.#openComponents());
    } catch (error) {
      this.#componentsPromise = undefined;
      throw error;
    }
  }

  async #prune() {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const retention = kv.get<{ next: number; index: number; cursor?: string }>("media-retention");
    if (retention && retention.next > now) return;
    (this.#ledger ??= new SendLedger(this.ctx.storage)).prune(now);
    if (!this.env.BEEPER_ATTACHMENTS) return;
    const kinds = ["uploads", "temporary", "downloads"] as const;
    const index = retention?.index ?? 0;
    const { media } = await this.#components();
    if (!this.#writer("inbox").enabled) return;
    const cursor = await media.prune(kinds[index], retention?.cursor);
    if (cursor) kv.put("media-retention", { next: now, index, cursor });
    else if (index + 1 < kinds.length) kv.put("media-retention", { next: now, index: index + 1 });
    else kv.put("media-retention", { next: now + 86_400_000, index: 0 });
  }

  #effectStatus() {
    const sends = (this.#ledger ??= new SendLedger(this.ctx.storage)).ambiguousOperations();
    return {
      inFlight: this.#mutations,
      sends,
      accountData: Array.from(metadataAttempts(this.ctx.storage), ({ path }) => path).slice(
        0,
        1000,
      ),
      downstream: this.ctx.storage.kv.get<ConsumerName[]>("consumer-fence") ?? [],
    };
  }

  async drainAccount(send?: { txnId: string; eventId?: string }) {
    if (this.#changing || this.#exporting || this.#mutations || this.#modeState().mode !== "off")
      throw new Error("Account must be off and idle to drain writes");
    this.#changing = true;
    try {
      const device = this.#setup()?.identity.deviceId;
      if (device)
        (this.#ledger ??= new SendLedger(this.ctx.storage)).retireUnstarted(device, Date.now());
      if (send)
        await (await this.#components()).inbox.reconcileFencedSend(send.txnId, send.eventId);
      if ([...metadataAttempts(this.ctx.storage)].length)
        await (await this.#components()).metadata.reconcilePending();
      return this.#effectStatus();
    } finally {
      this.#changing = false;
    }
  }

  async status(): Promise<
    InboxAdminStatus & {
      effects?: {
        inFlight: number;
        sends: string[];
        accountData: string[];
        downstream: ConsumerName[];
      };
      receiveRounds?: { sync: string | null; directory: string | null };
      migrationProgress?: ReturnType<StateMigration["progress"]>;
      writerTransfer?: WriterTransfer;
      coverage?: ReturnType<AccountController["coverage"]>;
      cryptoEffects?: { upload: boolean; claims: { userId: string; deviceId: string }[] };
    }
  > {
    const setup = this.#setup();
    if (!setup) return { ...modeOff, device: { state: "empty" }, pusherEnabled: false };
    const { mode, generation, signed_out } = this.#modeState();
    const device: DeviceStatus = signed_out
      ? { state: "signed_out", identity: setup.identity }
      : setup.verifiedAt && setup.backupVersion
        ? {
            state: "verified",
            identity: setup.identity,
            verifiedAt: setup.verifiedAt,
            backupVersion: setup.backupVersion,
          }
        : {
            state: "pending",
            identity: setup.identity,
            stage: setup.keysUploaded ? "verification" : "keys",
          };
    const coverage = this.#controller().coverage();
    const head = await this.#controller().journalHead();
    const cryptoEffects = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='beeper_crypto_effect'",
      )
      .toArray().length
      ? this.#cryptoEffectStatus()
      : undefined;
    return {
      mode: signed_out ? "off" : mode,
      generation,
      device,
      pusherEnabled: this.ctx.storage.kv.get<boolean>("pusher-enabled") === true,
      journalHead: head.head,
      directoryRevision: head.directoryRevision,
      coveredSince: coverage.coveredSince,
      pendingKeys: coverage.waitingForKeys,
      coverage,
      receiveRounds: this.#controller().receiveRounds(),
      migrationProgress:
        this.ctx.storage.kv.get("migration-active") || this.ctx.storage.kv.get("migration-imported")
          ? this.#migration().progress()
          : undefined,
      cryptoEffects,
      effects: this.#effectStatus(),
      writerTransfer: this.ctx.storage.kv.get<WriterTransfer>("writer-transfer"),
      ...(coverage.lastSuccessfulSync === null ? {} : { lastSyncOk: coverage.lastSuccessfulSync }),
    };
  }

  async #inboxStatus(): Promise<InboxStatus> {
    const admin = await this.status();
    const coverage = this.#account?.coverage();
    const stats = this.#account?.cryptoStats();
    return {
      service: "beeper-inbox",
      version: "1",
      healthy: coverage?.state === "covered",
      state:
        admin.device.state === "empty"
          ? "needs_login"
          : admin.mode !== "live"
            ? admin.mode
            : coverage?.state === "covered"
              ? "ready"
              : "starting",
      started_at: new Date(this.#started).toISOString(),
      booted_at: null,
      account: admin.device.state === "empty" ? null : { ...admin.device.identity },
      crypto: stats
        ? {
            records: stats.records,
            record_bytes: stats.recordBytes,
            wasm_bytes: stats.wasmMemoryBytes,
            sqlite_bytes: stats.sqliteBytes,
            growth_guard_reached: stats.growthGuardReached,
          }
        : null,
      sync: coverage ? { ...coverage } : {},
      journal: { head: admin.journalHead ?? 0 },
      directory: this.#account?.directoryStatus() ?? null,
      recent_sends: [],
      decryption_errors_seen: coverage?.exhaustedKeys ?? 0,
      limits: {
        max_download_bytes: maxDownloadBytes,
        max_upload_bytes: maxUploadBytes,
        max_page: 100,
      },
      not_supported: [
        "new conversations",
        "deleting or editing messages",
        "bridged thread history",
      ],
    };
  }

  async handover(input: SessionHandover): Promise<DeviceStatus> {
    const { setupId } = input;
    const trusted = this.env.BEEPER_MATRIX_ORIGIN ?? defaultMatrixOrigin;
    const proposed = sessionInput(input.session, trusted);
    if (
      !proposed ||
      typeof setupId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(setupId) ||
      (new URL(trusted).protocol !== "https:" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(trusted))
    )
      throw new Error("Invalid setup");
    let saved = this.#setup();
    if (!saved) {
      const { userId, deviceId } = proposed;
      const matrix = createMatrixClient(proposed);
      const who = await matrix.request("GET", "/_matrix/client/v3/account/whoami");
      if (!isJsonObject(who) || who.user_id !== userId || who.device_id !== deviceId)
        throw new Error("Matrix session identity mismatch");
      const sealed = await sealSession(proposed, this.env.BEEPER_INBOX_SESSION_WRAP_KEY, setupId);
      await this.ctx.storage.sync();
      saved = this.#setup();
      if (!saved) {
        saved = {
          sealed,
          identity: { userId, deviceId },
          signatureUploaded: false,
          keysUploaded: false,
        };
        this.ctx.storage.kv.put(setupKey, saved);
      }
    }
    const { identity } = saved;
    const previous = await openSession(saved.sealed, this.env.BEEPER_INBOX_SESSION_WRAP_KEY);
    if (saved.sealed.setupId !== setupId || JSON.stringify(previous) !== JSON.stringify(proposed))
      throw new Error("This account already has a different setup");
    if (!saved.keysUploaded) {
      await this.#controller().recordDevice(identity, null);
      await this.#controller().withCrypto(async (device) => {
        const latest = this.#setup()!;
        if (latest.keysUploaded) return;
        try {
          await device.crypto.flush(device.client.request);
        } catch (error) {
          if (error instanceof CryptoRequestParked) return;
          throw error;
        }
        this.ctx.storage.kv.put(setupKey, { ...latest, keysUploaded: true });
      });
    }
    return (await this.status()).device;
  }

  #cryptoEffectStatus() {
    const rows = this.ctx.storage.sql.exec<{ kind: string; effect_key: string }>(
      "SELECT kind,effect_key FROM beeper_crypto_effect ORDER BY kind,effect_key LIMIT 1025",
    );
    let upload = false;
    const claims: { userId: string; deviceId: string }[] = [];
    for (const { kind, effect_key } of rows) {
      if (kind === "upload") upload = true;
      else if (kind === "claim") {
        const [userId, deviceId] = JSON.parse(effect_key) as [string, string];
        claims.push({ userId, deviceId });
      }
    }
    return { upload, claims };
  }

  async reconcileCrypto(input: { deviceId: string; claim?: { userId: string; deviceId: string } }) {
    const setup = this.#setup();
    if (!setup || setup.identity.deviceId !== input.deviceId)
      throw new Error("Crypto reconciliation requires the original device");
    return this.#controller().withCrypto(async (device) => {
      if (input.claim) {
        device.crypto.abandonClaim?.(input.claim.userId, input.claim.deviceId);
      } else {
        if (!device.crypto.reconcileUpload) throw new Error("Crypto reconciliation unavailable");
        await device.crypto.reconcileUpload(device.client.request);
        const current = this.#setup()!;
        if (!current.keysUploaded)
          this.ctx.storage.kv.put(setupKey, { ...current, keysUploaded: true });
      }
      return this.#cryptoEffectStatus();
    });
  }

  async device() {
    const { client, session } = await this.#loadDevice();
    return deviceKeys(client, session);
  }

  async accountData(type: string) {
    const { client, userId } = await this.#loadDevice();
    const value = await client.request(
      "GET",
      "/_matrix/client/v3/user/" +
        encodeURIComponent(userId) +
        "/account_data/" +
        encodeURIComponent(type),
    );
    if (!isJsonObject(value)) throw new Error("Missing Matrix verification data");
    return value;
  }

  async backupVersion() {
    const { client } = await this.#loadDevice();
    const version = await client.backupVersion();
    const publicKey = version.auth_data.public_key;
    if (
      version.algorithm !== "m.megolm_backup.v1.curve25519-aes-sha2" ||
      typeof publicKey !== "string"
    )
      throw new Error("Unsupported Matrix backup version");
    return { version: version.version, algorithm: version.algorithm, publicKey };
  }

  async uploadSignatures(signed: JsonObject) {
    const setup = this.#setup();
    if (!setup?.keysUploaded || (await this.mode()).mode === "live")
      throw new Error("Device setup unavailable");
    const { client, crypto, session } = await this.#loadDevice();
    const ownerSelfSigningKey = await uploadDeviceSignature(
      client,
      session,
      signed,
      crypto.identity(),
    );
    this.ctx.storage.kv.put(setupKey, {
      ...this.#setup()!,
      signatureUploaded: true,
      ownerSelfSigningKey,
    });
  }

  async installBackupKey(input: BackupKeyInstall): Promise<DeviceStatus> {
    const setup = this.#setup();
    if (!setup?.signatureUploaded || (await this.mode()).mode === "live")
      throw new Error("Device setup unavailable");
    const version = await this.backupVersion();
    if (version.version !== input.version) throw new Error("Matrix backup version changed");
    const { crypto } = await this.#loadDevice();
    await this.#controller().withCrypto(async () => {
      if (!(await crypto.setBackupKey(input.base64, version.version, version.publicKey)))
        throw new Error("Backup key does not match Matrix");
      const verifiedAt = Date.now();
      this.ctx.storage.kv.put(setupKey, {
        ...this.#setup()!,
        verifiedAt,
        backupVersion: version.version,
      });
      await this.#controller().recordDevice(setup.identity, verifiedAt);
    });
    return (await this.status()).device;
  }

  async pusher(enabled: boolean) {
    if (this.#changing) throw new Error("Account transition already running");
    this.#changing = true;
    try {
      if (enabled && (await this.mode()).mode === "off")
        throw new Error("Enter shadow before registering the pusher");
      const config = this.env;
      if (!config.BEEPER_INBOX_PUSH_KEY || !config.BEEPER_INBOX_PUBLIC_ORIGIN)
        throw new Error("Matrix pusher unconfigured");
      const url = new URL("/_matrix/push/v1/notify", config.BEEPER_INBOX_PUBLIC_ORIGIN).href;
      const appId = config.BEEPER_PUSH_APP_ID ?? defaultAppId;
      const { client } = await this.#loadDevice();
      if (enabled) {
        await client.setPusher({
          app_id: appId,
          pushkey: config.BEEPER_INBOX_PUSH_KEY,
          app_display_name: "Beeper Inbox",
          device_display_name: "Cloudflare Worker",
          lang: "en",
          data: { url },
        });
      } else {
        const keys = [config.BEEPER_INBOX_PUSH_KEY, config.BEEPER_INBOX_PUSH_KEY_PREVIOUS];
        const owns = (pusher: { app_id: string; pushkey: string }) =>
          pusher.app_id === appId && keys.includes(pusher.pushkey);
        // Disable local callbacks even if Beeper cannot confirm removal on this attempt.
        this.ctx.storage.kv.put("pusher-enabled", false);
        const previous = await client.listPushers();
        for (const pusher of previous.filter(owns))
          await client.deletePusher(appId, pusher.pushkey);
        if ((await client.listPushers()).some(owns))
          throw new Error("Matrix pusher still registered");
      }
      this.ctx.storage.kv.put("pusher-enabled", enabled);
      return { enabled };
    } finally {
      this.#changing = false;
    }
  }

  async wakeForPush(hint: MatrixWakeHint) {
    if (!this.#setup() || this.ctx.storage.kv.get<boolean>("pusher-enabled") !== true) return;
    await this.#controller().wakeForPush(hint);
  }

  async changeMode(input: ModeChange) {
    if (this.#changing) throw new Error("Mode change already running");
    this.#changing = true;
    try {
      const previous = await this.mode();
      if (input.expectedGeneration !== previous.generation)
        throw new Error("Stale account generation");
      if (!this.#setup()) {
        if (input.mode !== "off") throw new Error("No account device");
        return { ...modeOff, fenced: true, ambiguousOperations: [] };
      }
      if (this.ctx.storage.kv.get("migration-active"))
        throw new Error("Finish the staged migration first");
      const transfer = this.ctx.storage.kv.get<WriterTransfer>("writer-transfer");
      if (
        input.mode === "live" &&
        (!transfer || (previous.mode !== "live" && transfer.generation !== previous.generation))
      )
        throw new Error("The imported old writer transfer is required before enabling live writes");
      const requested = input.consumers ?? {};
      const previousGates = this.#gates();
      const gates: Gates =
        input.mode === "live" && previous.mode === "live" ? { ...previousGates } : {};
      for (const name of consumerNames)
        if (Object.hasOwn(requested, name)) {
          if (requested[name] && (input.mode !== "live" || !this.#configured(name)))
            throw new Error("Consumer unavailable");
          gates[name] = requested[name];
        }
      const controller = this.#controller();
      const kv = this.ctx.storage.kv;
      const awaiting = new Set(kv.get<ConsumerName[]>("consumer-fence") ?? []);
      const targets = consumerNames.filter(
        (name) =>
          awaiting.has(name) ||
          (previousGates[name] === true && (input.mode !== "live" || requested[name] === false)) ||
          requested[name] === true,
      );
      for (const name of targets) awaiting.add(name);
      kv.put("consumer-fence", [...awaiting]);
      // Close local effects before doing RPC. The downstream gate reads this durable state.
      this.ctx.storage.kv.put("consumer-gates", input.mode === "live" ? gates : {});
      const revoke = Boolean(
        transfer && (input.rollbackFence || (previous.mode === "live" && input.mode !== "live")),
      );
      const actual = await controller.setMode(
        input.mode,
        previous.generation,
        revoke
          ? () => {
              kv.delete("writer-transfer");
            }
          : undefined,
      );
      const effects = this.#effectStatus();
      const ambiguous = effects.sends;
      if (effects.inFlight) ambiguous.push("account-in-flight");
      if (effects.accountData.length) ambiguous.push("matrix-account-data");

      try {
        for (const name of targets) {
          const enabled = actual.mode === "live" && gates[name] === true;
          let resolved = false;
          if (name === "slack22chatgpt") {
            const status = await codexObject(this.env).setEnabled(enabled);
            resolved = !status?.parkedReplies;
          } else if (name === "linear-issue-metadata") {
            const status = await linearObject(this.env).setEnabled(enabled);
            resolved = !status?.ambiguous;
          } else if (name === "slack22grokbot") {
            if (enabled) this.ctx.storage.kv.put("grok-native-state", true);
            const status = await this.env.GROK_CONTROLS?.setEnabled(enabled, actual.generation);
            resolved = Boolean(
              status && !(status.unresolved || status.inFlight || status.processing),
            );
          } else {
            const status = await this.env.FEED_CONTROLS?.setEnabled(name, enabled);
            resolved = Boolean(status && !status.unresolved.length);
          }
          if (enabled || resolved) awaiting.delete(name);
          kv.put("consumer-fence", [...awaiting]);
        }
      } catch {
        this.ctx.storage.kv.put("consumer-gates", {});
        for (const name of consumerNames) if (gates[name] === true) awaiting.add(name);
        kv.put("consumer-fence", [...awaiting]);
        if (actual.mode === "live") await controller.setMode("shadow", actual.generation);
        throw new Error("Consumer transition failed");
      }
      ambiguous.push(...awaiting);
      return {
        ...actual,
        fenced: actual.mode !== "live" && ambiguous.length === 0,
        ambiguousOperations: ambiguous,
      };
    } finally {
      this.#changing = false;
    }
  }

  #configured(name: ConsumerName) {
    if (
      name === "slack22grokbot" &&
      this.ctx.storage.kv.get("migration-imported") &&
      this.#migration().holdsGrok()
    )
      return false;
    if (name === "slack22chatgpt")
      return Boolean(
        this.env.SLACK_PUPPET &&
        this.env.BEEPER_SLACK_TEAM_ID &&
        this.env.SLACK_PUPPET_CODEX_READ_TOKEN,
      );
    if (name === "linear-issue-metadata")
      return Boolean(this.env.LINEAR_SNAPSHOT && this.env.LINEAR_ISSUE_METADATA_TOKEN);
    if (name === "slack22grokbot") return Boolean(this.env.GROK_CONTROLS);
    return Boolean(this.env.FEED_CONTROLS);
  }

  async callInbox(
    name: InboxTool,
    args: ToolInput[InboxTool],
    options?: InboxCallOptions,
    internal = false,
  ): Promise<ToolResult<ToolOutput[InboxTool]>> {
    if (name === "inbox_status") return { ok: true, value: await this.#inboxStatus() };
    const { mode } = await this.mode();
    if (mode === "off" || (mode !== "live" && name === "download_attachment")) return offline();
    return this.#track(async () => {
      const { inbox } = await this.#components();
      if (
        internal &&
        name === "list_conversations" &&
        (args as ToolInput["list_conversations"]).refresh
      ) {
        await this.#controller().requestDirectoryRefresh(86_400_000);
        args = { ...args, refresh: false };
      }
      return inbox.callInbox(name, args, options);
    });
  }

  async listConversations(input: ToolInput["list_conversations"]) {
    if ((await this.mode()).mode === "off") return offline();
    if (input.refresh) await this.#controller().requestDirectoryRefresh(86_400_000);
    const { inbox } = await this.#components();
    return inbox.callInbox("list_conversations", { ...input, refresh: false });
  }

  async media(request: Request, capability: string) {
    if (!this.#writer("inbox").enabled) return new Response(null, { status: 503 });
    return this.#track(async () => {
      const { media } = await this.#components();
      return createMediaHandler(media, async () =>
        this.#writer("inbox").enabled ? capability : null,
      )(request);
    });
  }

  async #track<T>(run: () => Promise<T>) {
    this.#mutations++;
    try {
      return await run();
    } finally {
      this.#mutations--;
    }
  }

  #grokReservation(input: GrokSendIntent) {
    const writer = this.#writer("grok");
    if (
      !writer.enabled ||
      writer.generation !== input.expectedGeneration ||
      !/^![^\s]{1,511}$/.test(input.roomId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey) ||
      typeof input.text !== "string" ||
      input.text.length > 40_000
    )
      throw new Error("Grok write reservation unavailable");
    return {
      key: "grok-intent:" + input.idempotencyKey,
      digest: createHash("sha256")
        .update(JSON.stringify([input.roomId, input.text, input.expectedGeneration]))
        .digest("hex"),
    };
  }

  reserveGrok(input: GrokSendIntent) {
    const { key, digest } = this.#grokReservation(input);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS grok_reservation (key TEXT PRIMARY KEY,digest TEXT NOT NULL,expires INTEGER NOT NULL)",
    );
    sql.exec(
      "DELETE FROM grok_reservation WHERE rowid IN (SELECT rowid FROM grok_reservation WHERE expires<=? LIMIT 500)",
      now,
    );
    const prior = sql
      .exec<{ digest: string; expires: number }>(
        "SELECT digest,expires FROM grok_reservation WHERE key=?",
        key,
      )
      .toArray()[0];
    if (prior && prior.expires > now && prior.digest !== digest)
      throw new Error("Grok reservation changed");
    sql.exec("INSERT OR REPLACE INTO grok_reservation VALUES (?,?,?)", key, digest, now + 30_000);
  }

  async sendGrok(input: GrokSendIntent) {
    const { key, digest } = this.#grokReservation(input);
    const sql = this.ctx.storage.sql;
    const reserved =
      sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='grok_reservation'")
        .toArray().length &&
      sql
        .exec(
          "SELECT 1 FROM grok_reservation WHERE key=? AND digest=? AND expires>?",
          key,
          digest,
          Date.now(),
        )
        .toArray().length;
    if (!reserved) throw new Error("Grok write reservation unavailable");
    sql.exec("DELETE FROM grok_reservation WHERE key=?", key);
    return this.#track(async () =>
      (await this.#components()).inbox.sendGrok({
        ...input,
        requireEncryption: redactBoxEnrollment(input.text) !== input.text,
      }),
    );
  }

  async codexPolicy(roomId: string) {
    const gate = this.#writer("codex");
    if (!gate.enabled || !gate.verified) return { allowed: false, generation: gate.generation };
    const { client, userId } = await this.#loadDevice();
    const room = await this.#freshRoom(client, userId, roomId, true);
    const current = this.#writer("codex");
    return {
      allowed: Boolean(
        room &&
        isDotNetwork(room.network) &&
        current.enabled &&
        gate.generation === current.generation,
      ),
      generation: current.generation,
    };
  }

  async initialReceipt(input: CodexRouteRequest) {
    if ((await this.mode()).mode === "off") return null;
    return (await this.#components()).inbox.initialCodexReceipt(input);
  }

  async sendFollowUp(input: CodexFollowUpRequest) {
    if (!this.#writer("codex").enabled) return offline();
    return this.#track(async () => (await this.#components()).inbox.sendCodexFollowUp(input));
  }

  async readMetadata(input: Parameters<MetadataAccount["readMetadata"]>[0]) {
    if (!this.#writer("linear").enabled) return { state: "unavailable" } as const;
    return (await this.#components()).metadata.readMetadata(input);
  }

  async publishMetadataChecked(input: Parameters<MetadataAccount["publishMetadataChecked"]>[0]) {
    if (!this.#writer("linear").enabled) return "not_attempted" as const;
    return this.#track(async () =>
      (await this.#components()).metadata.publishMetadataChecked(input),
    );
  }

  async requestSync(input: { reason: "grok" | "tool"; activeUntil?: number }) {
    if (!this.#setup() || (input.reason === "grok" && !this.#writer("grok").enabled)) return;
    await this.#controller().requestSync(input);
  }

  #migration() {
    if (!this.#setup()) throw new Error("Provision a device before migration");
    this.#controller();
    this.#ledger ??= new SendLedger(this.ctx.storage);
    return (this.#migrationState ??= new StateMigration(this.ctx.storage, this.env, () =>
      this.status(),
    ));
  }

  async beginImport(manifest: unknown) {
    return this.#migration().begin(manifest);
  }
  async importChunk(id: string, index: number, bytes: ArrayBuffer) {
    return this.#migration().chunk(id, index, bytes);
  }
  async promoteImport(id: string, generation: number, shadowFenceAt?: number) {
    if (this.#changing || this.#exporting || this.#mutations) throw new Error("Account is busy");
    this.#changing = true;
    try {
      return await this.#migration().promote(id, generation, shadowFenceAt);
    } finally {
      this.#changing = false;
    }
  }
  async abortImport(dataset: string, generation: number) {
    if (this.#changing || this.#exporting || this.#mutations) throw new Error("Account is busy");
    this.#changing = true;
    try {
      return await this.#migration().abort(dataset, generation);
    } finally {
      this.#changing = false;
    }
  }
  async exportState(kind: ExportKind, dataset?: string) {
    if (dataset !== undefined) return this.#migration().export(kind, dataset);
    if (this.#changing || this.#exporting || this.#mutations) throw new Error("Account is busy");
    this.#exporting = true;
    try {
      return await this.#migration().export(kind, dataset);
    } finally {
      this.#exporting = false;
    }
  }

  retryCoverage(kind: "sync" | "directory") {
    return this.#controller().retryBlockedCoverage(kind);
  }

  async refreshDirectory() {
    if ((await this.mode()).mode === "off") throw new Error("Account receive disabled");
    const dueAt = Date.now();
    await this.#controller().requestDirectoryRefresh();
    return { jobId: "directory", dueAt };
  }

  async journalHead() {
    return this.#setup()
      ? this.#controller().journalHead()
      : { version: 1 as const, generation: 0, head: 0, directoryRevision: 0 };
  }

  async recordDeadLetter(wake: JournalWake, count: number) {
    const { mode, generation } = this.#modeState();
    if (mode !== "live" || generation !== wake.generation) return;
    const kv = this.ctx.storage.kv;
    const prior = kv.get<{ wake: JournalWake; count: number }>("journal-dead-letter");
    kv.put("journal-dead-letter", {
      wake:
        prior?.wake.generation === generation
          ? {
              ...wake,
              head: Math.max(prior.wake.head, wake.head),
              directoryRevision: Math.max(prior.wake.directoryRevision, wake.directoryRevision),
            }
          : wake,
      count: (prior?.wake.generation === generation ? prior.count : 0) + count,
    });
  }

  async deadLetterStatus() {
    return (
      this.ctx.storage.kv.get<{ wake: JournalWake; count: number }>("journal-dead-letter") ?? null
    );
  }

  async redrive() {
    const { mode } = await this.mode();
    const queue = this.env.BEEPER_JOURNAL_WAKE;
    if (!queue || mode !== "live") throw new Error("Journal redrive unavailable");
    const pending = await this.deadLetterStatus();
    await queue.send(await this.journalHead());
    if (JSON.stringify(await this.deadLetterStatus()) === JSON.stringify(pending))
      this.ctx.storage.kv.delete("journal-dead-letter");
  }
  async changes(input: Parameters<InboxJournal["changes"]>[0]) {
    if (!this.#setup())
      return { entries: [], head: 0, floor: 0, cursor: input.after, coveredSince: 0, more: false };
    return this.#controller().changes(input);
  }
  async feedChanges(feed: FeedName, input: Parameters<InboxJournal["changes"]>[0]) {
    if (!feedNames.includes(feed)) throw new Error("Invalid feed scope");
    if (!this.#setup()) return this.changes(input);
    return this.#controller().changes(input, feed.slice(0, -"2slack".length));
  }
  journalRetentionFloor() {
    return this.#setup() ? this.#controller().journalRetentionFloor() : 0;
  }
  async latest(input: Parameters<InboxJournal["latest"]>[0]) {
    return this.#setup() ? this.#controller().latest(input) : [];
  }
  async rooms(ids: string[]) {
    return this.#setup() ? this.#controller().rooms(ids) : [];
  }
  async connections() {
    return this.#setup() ? this.#controller().connections() : [];
  }
  async senderNames(ids: string[]) {
    return this.#setup() ? this.#controller().senderNames(ids) : {};
  }

  async maintainMigrationRetention() {
    if (!this.#setup() || this.#changing || this.#exporting) return;
    const now = Date.now();
    if (!this.ctx.storage.kv.get("migration-active")) this.#controller().pruneLocalRetention(now);
    if (
      !this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_manifest'")
        .toArray().length
    )
      return;
    this.#migration().pruneRetention(now);
  }

  async rearm() {
    if ((await this.mode()).mode !== "off") await this.#controller().rearm();
  }
  async alarm() {
    if ((await this.mode()).mode !== "off") await this.#controller().alarm();
  }
}
