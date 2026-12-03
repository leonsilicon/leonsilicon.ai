import { timingSafeEqual, createHash } from "node:crypto";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { MessageBatch } from "@cloudflare/workers-types/index.ts";
import { serveSite } from "@-/ai.leonsilicon.configs.cloudflare";
import {
  feedNames,
  inboxMediaHttp,
  InvalidBody,
  isDeadline,
  isJsonObject,
  isRecord,
  readBoundedJson,
  type CodexRouteReceiptRequest,
  type CodexRouteRequest,
  type ConsumerName,
  type FeedName,
  type FeedDeliveryRequest,
  type GrokSendIntent,
  type InboxJournal,
  type InboxTool,
  type JournalWake,
  type ModeChange,
  type MetadataTarget,
  type SessionHandover,
  type SlackThreadWake,
  type ToolInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { createInboxMcp } from "@-/ai.leonsilicon.services.beeper-inbox";
import {
  maxChunkBytes,
  maxHeaderBytes,
  migrationKinds,
} from "@-/ai.leonsilicon.services.beeper-migration/wire";
import {
  createPushKeyCheck,
  matrixNotify,
  NOTIFY_PATH,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { accountObject, codexObject, defaultAppId, linearObject, type Settings } from "#config";
import { consumerNames } from "#account";
import { checkSessionWrapKey, verificationDataType } from "#device";

export { BeeperAccount, CodexRelay, LinearMetadata } from "#objects";

const mediaPrincipal = (token: string) =>
  createHash("sha256").update("beeper-inbox-media\0").update(token).digest("base64url");

const counters = ["generation", "head", "directoryRevision"] as const;
const noStore = { "cache-control": "no-store" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const needAuth = () =>
  new Response(null, { status: 401, headers: { ...noStore, "www-authenticate": "Bearer" } });
const refused = () => reply({ error: "invalid_request" }, 400);
const unavailable = () => reply({ error: "unavailable" }, 503);
const notFound = () => new Response(null, { status: 404, headers: noStore });
const integer = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function bearer(request: Request, token: string | undefined) {
  const supplied = request.headers.get("authorization");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return Boolean(
    token &&
    supplied &&
    supplied.length <= 4096 &&
    timingSafeEqual(digest(supplied), digest("Bearer " + token)),
  );
}

function wakeInput(input: unknown): input is JournalWake {
  return (
    isRecord(input) &&
    input.version === 1 &&
    Object.keys(input).length === counters.length + 1 &&
    counters.every((key) => integer(input[key]))
  );
}

function modeInput(value: Record<string, unknown>): ModeChange | undefined {
  const { mode, expectedGeneration, consumers, rollbackFence } = value;
  if ((mode !== "off" && mode !== "shadow" && mode !== "live") || !integer(expectedGeneration))
    return;
  if (rollbackFence !== undefined && (rollbackFence !== true || mode !== "off")) return;
  if (
    consumers !== undefined &&
    (!isRecord(consumers) ||
      Object.entries(consumers).some(
        ([name, enabled]) =>
          !consumerNames.includes(name as ConsumerName) || typeof enabled !== "boolean",
      ))
  )
    return;
  return {
    mode,
    expectedGeneration,
    consumers: consumers as ModeChange["consumers"],
    rollbackFence,
  };
}

const shadowAdmin = new Set([
  "GET /admin/setup/preflight",
  "GET /admin/status",
  "GET /admin/device",
  "GET /admin/backup-version",
  "PUT /admin/session",
  "POST /admin/signatures",
  "PUT /admin/backup-key",
  "PUT /admin/mode",
  "PUT /admin/pusher",
  "POST /admin/sweep",
  "POST /admin/coverage/retry",
  "POST /admin/coverage/retry-event",
  "POST /admin/crypto/reconcile",
  "POST /admin/directory/refresh",
  "POST /admin/device/retire",
  "POST /admin/effects/drain",
  ...migrationKinds.map((kind) => "GET /admin/export/" + kind),
]);

async function admin(request: Request, url: URL, env: Settings): Promise<Response> {
  if (!bearer(request, env.BEEPER_INBOX_ADMIN_TOKEN)) return needAuth();
  if (request.headers.has("origin")) return new Response(null, { status: 403 });
  const key = request.method + " " + url.pathname;
  const shadowOnly = env.BEEPER_SHADOW_ONLY === "1";
  if (shadowOnly && !shadowAdmin.has(key) && !key.startsWith("GET /admin/account-data/"))
    return notFound();
  if (key === "GET /admin/setup/preflight") {
    await checkSessionWrapKey(env.BEEPER_INBOX_SESSION_WRAP_KEY);
    const origin = new URL(env.BEEPER_INBOX_PUBLIC_ORIGIN ?? "");
    const matrix = new URL(env.BEEPER_MATRIX_ORIGIN ?? "");
    const credentials = [
      env.BEEPER_INBOX_ADMIN_TOKEN,
      env.BEEPER_INBOX_MCP_TOKEN,
      env.BEEPER_CODEX_ROUTE_TOKEN,
      env.BEEPER_INBOX_PUSH_KEY,
      env.BEEPER_INBOX_PUSH_KEY_PREVIOUS,
      env.BEEPER_INBOX_SESSION_WRAP_KEY,
    ].filter(Boolean);
    if (
      origin.protocol !== "https:" ||
      origin.href !== origin.origin + "/" ||
      origin.origin !== url.origin ||
      matrix.origin !== "https://matrix.beeper.com" ||
      matrix.href !== matrix.origin + "/" ||
      (!shadowOnly && (!env.BEEPER_ATTACHMENTS || !env.BEEPER_JOURNAL_WAKE)) ||
      !env.BEEPER_INBOX_PUSH_KEY ||
      new Set(credentials).size !== credentials.length
    )
      return unavailable();
    return reply({ ready: true });
  }
  const account = accountObject(env);
  const kind = migrationKinds.find((candidate) => url.pathname === "/admin/export/" + candidate);
  if (request.method === "GET" && kind) {
    const dataset = url.searchParams.get("datasetId") ?? undefined;
    if (dataset !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(dataset)) return refused();
    return account.exportState(kind, dataset);
  }
  const chunk = /^\/admin\/import\/([a-zA-Z0-9_.-]{1,140})\/chunks\/(\d{1,4})$/.exec(url.pathname);
  if (request.method === "PUT" && chunk) {
    if (request.headers.get("content-type") !== "application/x-ndjson" || !request.body)
      return refused();
    const buffer = new Uint8Array(maxChunkBytes);
    const reader = request.body.getReader();
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        if (size + next.value.length > buffer.length) return new Response(null, { status: 413 });
        buffer.set(next.value, size);
        size += next.value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return reply(
      await account.importChunk(chunk[1], Number(chunk[2]), buffer.slice(0, size).buffer),
    );
  }
  switch (key) {
    case "GET /admin/status": {
      const status = await account.status();
      if (status.device.state === "empty" || shadowOnly) return reply(status);
      const consumers = await Promise.allSettled([
        codexObject(env).status(),
        linearObject(env).status(),
        env.GROK_CONTROLS?.status(),
        ...feedNames.map((name) => env.FEED_CONTROLS?.status(name)),
      ]);
      return reply({
        ...status,
        journalDeadLetter: await account.deadLetterStatus(),
        consumers: Object.fromEntries(
          ["slack22chatgpt", "linear-issue-metadata", "slack22grokbot", ...feedNames].map(
            (name, index) => {
              const result = consumers[index];
              return [
                name,
                result?.status === "fulfilled" ? (result.value ?? null) : { state: "unavailable" },
              ];
            },
          ),
        ),
      });
    }
    case "GET /admin/linear/effects":
      return reply(await linearObject(env).inspectAttempts());
    case "GET /admin/device":
      return reply(await account.device());
    case "GET /admin/backup-version":
      return reply(await account.backupVersion());
  }
  if (request.method === "GET" && url.pathname.startsWith("/admin/account-data/")) {
    const type = decodeURIComponent(url.pathname.slice("/admin/account-data/".length));
    return verificationDataType(type) ? reply(await account.accountData(type)) : notFound();
  }
  if (!["POST", "PUT"].includes(request.method)) return notFound();
  const value = await readBoundedJson(
    request,
    key === "POST /admin/import" ? maxHeaderBytes : 64 * 1024,
  );
  if (!isJsonObject(value)) return refused();
  const promote = /^\/admin\/import\/([a-zA-Z0-9_.-]{1,140})\/promote$/.exec(url.pathname);
  if (request.method === "POST" && promote) {
    const { expectedGeneration, shadowFenceAt } = value;
    if (!integer(expectedGeneration) || (shadowFenceAt !== undefined && !isDeadline(shadowFenceAt)))
      return refused();
    return reply(await account.promoteImport(promote[1], expectedGeneration, shadowFenceAt));
  }
  const abort = /^\/admin\/import\/([a-zA-Z0-9_.-]{1,140})\/abort$/.exec(url.pathname);
  if (request.method === "POST" && abort) {
    if (!integer(value.expectedGeneration)) return refused();
    return reply(await account.abortImport(abort[1], value.expectedGeneration));
  }
  switch (key) {
    case "POST /admin/feed/deliveries": {
      const feed = feedNames.find((name) => name === value.feed);
      const controls = env.FEED_CONTROLS;
      if (!feed || !controls) return refused();
      if (value.action === "inspect") return reply(await controls.status(feed));
      if (
        value.action !== "resolve" ||
        typeof value.eventId !== "string" ||
        (value.ts !== null && typeof value.ts !== "string") ||
        (await account.consumerMode(feed)).mode === "live"
      )
        return refused();
      await controls.resolve(feed, value.eventId, value.ts);
      return reply({ resolved: true });
    }
    case "POST /admin/import":
      return reply(await account.beginImport(value));
    case "POST /admin/device/retire":
      if (
        typeof value.userId !== "string" ||
        !/^@[!-~]{1,254}$/.test(value.userId) ||
        typeof value.deviceId !== "string" ||
        !/^[!-~]{1,255}$/.test(value.deviceId) ||
        value.confirmedProviderRetired !== true
      )
        return refused();
      return reply(
        await account.retireShadowDevice({ userId: value.userId, deviceId: value.deviceId }),
      );
    case "PUT /admin/session":
      if (typeof value.setupId !== "string" || !isRecord(value.session)) return refused();
      return reply(await account.handover(value as unknown as SessionHandover));
    case "POST /admin/signatures":
      await account.uploadSignatures(value);
      return new Response(null, { status: 204, headers: noStore });
    case "PUT /admin/backup-key":
      if (
        typeof value.version !== "string" ||
        typeof value.base64 !== "string" ||
        value.base64.length > 128
      )
        return refused();
      return reply(
        await account.installBackupKey({ version: value.version, base64: value.base64 }),
      );
    case "PUT /admin/mode": {
      const input = modeInput(value);
      if (
        shadowOnly &&
        (input?.mode === "live" ||
          Object.keys(input?.consumers ?? {}).length ||
          input?.rollbackFence)
      )
        return refused();
      return input ? reply(await account.changeMode(input)) : refused();
    }
    case "POST /admin/mode/recover-first-live":
      if (!integer(value.expectedGeneration)) return refused();
      return reply(await account.recoverFirstLive(value.expectedGeneration));
    case "PUT /admin/pusher":
      return typeof value.enabled === "boolean"
        ? reply(await account.pusher(value.enabled))
        : refused();
    case "POST /admin/sweep": {
      if ((await account.mode()).mode === "off") return unavailable();
      const dueAt = Date.now();
      await account.requestSync({ reason: "tool" });
      return reply({ jobId: "sync", dueAt });
    }
    case "POST /admin/coverage/retry":
      if (value.kind !== "sync" && value.kind !== "directory") return refused();
      return reply({ accepted: await account.retryCoverage(value.kind) });
    case "POST /admin/coverage/retry-event":
      if (
        typeof value.roomId !== "string" ||
        !value.roomId.startsWith("!") ||
        typeof value.eventId !== "string" ||
        !value.eventId.startsWith("$") ||
        value.roomId.length > 2048 ||
        value.eventId.length > 2048
      )
        return refused();
      return reply({ accepted: await account.retryVerification(value.roomId, value.eventId) });
    case "POST /admin/crypto/reconcile": {
      const { deviceId, claim } = value;
      const id = (v: unknown): v is string => typeof v === "string" && /^[!-~]{1,255}$/.test(v);
      if (!id(deviceId)) return refused();
      if (claim === undefined) return reply(await account.reconcileCrypto({ deviceId }));
      if (
        !isJsonObject(claim) ||
        !id(claim.userId) ||
        !claim.userId.startsWith("@") ||
        !id(claim.deviceId)
      )
        return refused();
      return reply(
        await account.reconcileCrypto({
          deviceId,
          claim: { userId: claim.userId, deviceId: claim.deviceId },
        }),
      );
    }
    case "POST /admin/codex/resolve-expired": {
      const { team, channel, root, ts, expectedGeneration } = value;
      if (
        typeof team !== "string" ||
        typeof channel !== "string" ||
        typeof root !== "string" ||
        typeof ts !== "string" ||
        !integer(expectedGeneration)
      )
        return refused();
      const status = await account.status();
      if (
        status.mode !== "off" ||
        status.generation !== expectedGeneration ||
        (status.effects?.sends ?? []).length ||
        status.effects?.inFlight
      )
        return refused();
      return reply({
        resolved: await codexObject(env).resolveExpired({ team, channel, root }, ts),
      });
    }
    case "POST /admin/linear/effects": {
      const { type, roomId, signature, expectedGeneration } = value;
      if (typeof signature !== "string" || !integer(expectedGeneration)) return refused();
      const target: MetadataTarget | null =
        type === "ai.leonsilicon.linear.project_visibility" && roomId === undefined
          ? { type }
          : (type === "ai.leonsilicon.linear.issue" || type === "ai.leonsilicon.linear.project") &&
              typeof roomId === "string" &&
              roomId.startsWith("!")
            ? { type, roomId }
            : null;
      return target
        ? reply({
            resolved: await linearObject(env).resolveAbsent({
              ...target,
              signature,
              expectedGeneration,
            }),
          })
        : refused();
    }
    case "POST /admin/effects/drain": {
      const { txnId, eventId } = value;
      if (txnId === undefined && eventId === undefined) return reply(await account.drainAccount());
      if (
        typeof txnId !== "string" ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(txnId) ||
        (eventId !== undefined &&
          (typeof eventId !== "string" || !/^\$[^\s]{1,511}$/.test(eventId)))
      )
        return refused();
      return reply(await account.drainAccount({ txnId, eventId }));
    }
    case "POST /admin/directory/refresh":
      return reply(await account.refreshDirectory());
    case "POST /admin/journal/redrive":
      await account.redrive();
      return reply({ accepted: true });
    default:
      return notFound();
  }
}

async function routes(request: Request, env: Settings) {
  if (!bearer(request, env.BEEPER_CODEX_ROUTE_TOKEN)) return needAuth();
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (request.headers.has("origin")) return new Response(null, { status: 403 });
  const value = await readBoundedJson(request, 16 * 1024);
  if (
    !isRecord(value) ||
    !["team", "channel", "root", "roomId", "idempotencyKey"].every(
      (key) => typeof value[key] === "string",
    )
  )
    return refused();
  if ((await accountObject(env).consumerMode("slack22chatgpt")).mode !== "live")
    return unavailable();
  const relay = codexObject(env);
  if (new URL(request.url).pathname === "/routes/codex/receipt") {
    if (!isRecord(value.receipt)) return refused();
    const input = value as unknown as CodexRouteReceiptRequest;
    return reply(await relay.recordInitialReceipt(input, input.receipt));
  }
  return reply(await relay.reserveRoute(value as unknown as CodexRouteRequest));
}

async function requireLive(account: ReturnType<typeof accountObject>, consumer: ConsumerName) {
  const mode = await account.consumerMode(consumer);
  if (mode.mode !== "live") throw new Error("Consumer reads are disabled");
  return mode.generation;
}

async function readLive<T>(
  account: ReturnType<typeof accountObject>,
  consumer: ConsumerName,
  read: () => Promise<T>,
) {
  const generation = await requireLive(account, consumer);
  const data = await read();
  if ((await requireLive(account, consumer)) !== generation)
    throw new Error("Consumer generation changed");
  return data;
}

export class GrokInbox extends WorkerEntrypoint<Settings> {
  get #account() {
    return accountObject(this.env);
  }

  async maintenanceDue() {
    return this.#account.grokMaintenanceDue();
  }

  mode() {
    return this.#account.consumerMode("slack22grokbot");
  }

  journalHead() {
    return this.#account.journalHead();
  }

  async #rooms(ids: string[]) {
    return (await this.#account.rooms(ids.slice(0, 100))).filter(
      (room) => room.network === "grok" && room.isDirect,
    );
  }

  async #inRoom<T>(roomId: unknown, read: () => Promise<T>) {
    return readLive(this.#account, "slack22grokbot", async () => {
      if (typeof roomId !== "string" || !(await this.#rooms([roomId])).length)
        throw new Error("Grok room is outside this capability");
      const result = await read();
      if (!(await this.#rooms([roomId])).length) throw new Error("Grok room scope changed");
      return result;
    });
  }

  rooms(ids: string[]) {
    return readLive(this.#account, "slack22grokbot", () => this.#rooms(ids));
  }

  changes(input: Parameters<InboxJournal["changes"]>[0]) {
    return this.#inRoom(input.roomId, () => this.#account.changes(input));
  }

  latest(input: Parameters<InboxJournal["latest"]>[0]) {
    return this.#inRoom(input.roomId, () => this.#account.latest(input));
  }

  callInbox<N extends InboxTool>(name: N, input: ToolInput[N]) {
    if (name === "list_conversations")
      return readLive(this.#account, "slack22grokbot", () =>
        this.#account.listConversations(
          {
            ...(input as ToolInput["list_conversations"]),
            network: "grok",
            direct_only: true,
          },
          "slack22grokbot",
        ),
      );
    if (name === "get_conversation" || name === "get_message" || name === "list_messages")
      return this.#inRoom((input as { room_id?: unknown }).room_id, () =>
        this.#account.callInbox(name, input, undefined, true),
      );
    return Promise.resolve({
      ok: false as const,
      error: { code: "refused", message: "Tool is outside this capability" },
    });
  }

  async requestSync(input: { reason: "grok"; activeUntil?: number }) {
    if (input.reason !== "grok") throw new Error("Use the Grok refresh scope");
    await requireLive(this.#account, "slack22grokbot");
    await this.#account.requestSync({ reason: "grok", activeUntil: input.activeUntil });
  }
}

export class BeeperFeedReader extends WorkerEntrypoint<Settings> {
  get #account() {
    return accountObject(this.env);
  }

  mode() {
    return this.#account.mode();
  }

  consumerMode(feed: FeedName) {
    if (!feedNames.includes(feed)) throw new Error("Use a named feed scope");
    return this.#account.consumerMode(feed);
  }

  #read<T>(feed: FeedName, read: (network: string) => Promise<T>) {
    if (!feedNames.includes(feed)) throw new Error("Use a named feed scope");
    return readLive(this.#account, feed, () => read(feed.slice(0, -"2slack".length)));
  }

  journalHead() {
    return this.#account.journalHead();
  }

  feedChanges(feed: FeedName, input: Parameters<InboxJournal["changes"]>[0]) {
    return this.#read(feed, () => this.#account.feedChanges(feed, input));
  }

  feedDeliverySnapshot(feed: FeedName, input: FeedDeliveryRequest) {
    return this.#account.feedDeliverySnapshot(feed, input);
  }

  journalRetentionFloor() {
    return this.#account.journalRetentionFloor();
  }

  rooms(feed: FeedName, ids: string[]) {
    return this.#read(feed, async (network) =>
      (await this.#account.rooms(ids.slice(0, 100))).filter((room) => room.network === network),
    );
  }

  senderNames(feed: FeedName, ids: string[]) {
    return this.#read(feed, (network) => this.#account.feedSenderNames(network, ids));
  }

  refreshDirectory(feed: FeedName) {
    return this.#read(feed, (network) =>
      this.#account.listConversations({ network, refresh: true, limit: 1 }, feed),
    );
  }
}

export class GrokSender extends WorkerEntrypoint<Settings> {
  grokSendReceipt(input: GrokSendIntent) {
    return accountObject(this.env).grokSendReceipt(input);
  }

  sendGrok(input: GrokSendIntent) {
    return accountObject(this.env).sendGrok(input);
  }
}
export class GrokSendReservations extends WorkerEntrypoint<Settings> {
  reserveGrok(input: GrokSendIntent) {
    return accountObject(this.env).reserveGrok(input);
  }
}

export class BeeperSlackEvents extends WorkerEntrypoint<Settings> {
  async canReceiveSlack() {
    return (await accountObject(this.env).consumerMode("slack22chatgpt")).mode === "live";
  }
  async slackThreadChanged(wake: SlackThreadWake) {
    const { mode } = await accountObject(this.env).consumerMode("slack22chatgpt");
    return mode === "live" ? codexObject(this.env).slackThreadChanged(wake) : ("disabled" as const);
  }
}

export default {
  async fetch(request: Request, env: Settings): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/healthz" && request.method === "GET")
        return reply({ service: "beeper-inbox", version: "1", up: true });
      if (path === NOTIFY_PATH) {
        if (request.method === "POST") {
          const limit = await env.BEEPER_MATRIX_PUSH_LIMIT?.limit({
            key: request.headers.get("cf-connecting-ip") ?? "unknown",
          });
          if (limit && !limit.success) return new Response(null, { status: 429 });
        }
        const keys = [env.BEEPER_INBOX_PUSH_KEY, env.BEEPER_INBOX_PUSH_KEY_PREVIOUS].filter(
          (key): key is string => Boolean(key),
        );
        if (!keys.length) return unavailable();
        const check = await createPushKeyCheck(
          env.BEEPER_PUSH_APP_ID ?? defaultAppId,
          keys,
          timingSafeEqual,
        );
        return await matrixNotify(request, check, (hint) => accountObject(env).wakeForPush(hint));
      }
      if (path.startsWith("/admin/")) return await admin(request, url, env);
      if (env.BEEPER_SHADOW_ONLY === "1") return notFound();
      if (path === "/mcp")
        return createInboxMcp({
          allowedOrigins: env.BEEPER_INBOX_PUBLIC_ORIGIN ? [env.BEEPER_INBOX_PUBLIC_ORIGIN] : [],
          authorize: async (req) =>
            env.BEEPER_INBOX_MCP_TOKEN && bearer(req, env.BEEPER_INBOX_MCP_TOKEN)
              ? { mediaCapability: mediaPrincipal(env.BEEPER_INBOX_MCP_TOKEN) }
              : null,
          call: (name, args, options) => accountObject(env).callInbox(name, args, options),
        })(request);
      if (path === inboxMediaHttp.upload || path.startsWith(inboxMediaHttp.downloadPrefix)) {
        if (!env.BEEPER_INBOX_MCP_TOKEN || !bearer(request, env.BEEPER_INBOX_MCP_TOKEN))
          return needAuth();
        if (request.headers.has("origin")) return new Response(null, { status: 403 });
        return await accountObject(env).media(request, mediaPrincipal(env.BEEPER_INBOX_MCP_TOKEN));
      }
      if (path === "/routes/codex" || path === "/routes/codex/receipt")
        return await routes(request, env);
      if (env.ASSETS) return (await serveSite(request, env.ASSETS)) ?? notFound();
      return notFound();
    } catch (error) {
      return error instanceof InvalidBody
        ? new Response(null, { status: error.status })
        : unavailable();
    }
  },

  async queue(batch: MessageBatch<unknown>, env: Settings) {
    const account = accountObject(env);
    const mode = await account.mode();
    if (mode.mode !== "live") {
      batch.ackAll();
      return;
    }
    const valid = batch.messages.flatMap(({ body }) =>
      wakeInput(body) && body.generation === mode.generation ? [body] : [],
    );
    if (valid.length) {
      const head = await account.journalHead();
      if (head.generation === mode.generation) {
        const committed = valid.filter(
          (wake) => wake.head <= head.head && wake.directoryRevision <= head.directoryRevision,
        );
        if (committed.length) {
          const wake: JournalWake = {
            version: 1,
            generation: mode.generation,
            head: Math.max(...committed.map((hint) => hint.head)),
            directoryRevision: Math.max(...committed.map((hint) => hint.directoryRevision)),
          };
          if (batch.queue.endsWith("-dlq")) {
            await account.recordDeadLetter(wake, committed.length);
            console.error({
              service: "beeper-inbox",
              reason: "journal_wake_dead_letter",
              count: committed.length,
            });
            batch.ackAll();
            return;
          }
          const delivered = await Promise.allSettled([
            env.BEEPER_TO_SLACK?.journalChanged(wake),
            env.SLACK22GROKBOT?.journalChanged(wake),
            linearObject(env).journalChanged(wake),
          ]);
          if (delivered.some((result) => result.status === "rejected")) {
            batch.retryAll();
            return;
          }
        }
      }
    }
    batch.ackAll();
  },

  async scheduled(_event: unknown, env: Settings) {
    const account = accountObject(env);
    if (env.BEEPER_SHADOW_ONLY === "1") {
      await Promise.all([account.maintainMigrationRetention(), account.rearm()]);
      return;
    }
    await Promise.all([
      account.maintainMigrationRetention(),
      (async () => {
        const { mode, generation } = await account.mode();
        if (mode === "off") {
          if (generation > 0) await codexObject(env).rearm();
          return;
        }
        await Promise.all([account.rearm(), codexObject(env).rearm(), linearObject(env).rearm()]);
      })(),
    ]);
  },
};
