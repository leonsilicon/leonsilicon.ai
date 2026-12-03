import {
  beeperDataRetention,
  boundedRetryAt,
  isRecord,
  type JsonObject,
  type MatrixIdentity,
  type MatrixTransport,
  type RoomEncryptionContext,
  type OutboundMessage,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { loadMatrixCrypto, type OlmMachine } from "@-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm";
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types/index.ts";
import type { CryptoStorage } from "#crypto-device";
import { CryptoRequestParked } from "#errors";
import { verifyMatrixSignature } from "#signature";
import {
  acknowledge,
  digest,
  isDefiniteRejection,
  isJsonObject,
  matrixClient,
  requestBody,
  reserve,
  settled,
} from "#outgoing";

type Send = MatrixTransport["request"];
type Recipients = Map<string, Set<string>>;

export type OutboundRoom = RoomEncryptionContext;
export type { OutboundMessage } from "@-/ai.leonsilicon.services.beeper-contracts";

const megolm = "m.megolm.v1.aes-sha2";
const olm = "m.olm.v1.curve25519-aes-sha2";
const histories = {
  invited: "Invited",
  joined: "Joined",
  shared: "Shared",
  world_readable: "WorldReadable",
} as const;
const retryWindowMs = 30 * 60_000;

function scope(room: OutboundRoom, owner: string) {
  const joined = [...new Set(room.joinedUsers)].sort();
  if (
    !room.roomId.startsWith("!") ||
    room.algorithm !== megolm ||
    !Object.hasOwn(histories, room.historyVisibility) ||
    !joined.includes(owner) ||
    joined.length > 256 ||
    joined.some((user) => !user.startsWith("@") || user.length > 255) ||
    (room.expectedBridgeUserId !== undefined &&
      (room.expectedBridgeUserId === owner || !joined.includes(room.expectedBridgeUserId)))
  )
    throw new Error("Invalid Matrix outbound room or joined recipients");
  for (const value of [room.rotationPeriodMs, room.rotationPeriodMessages]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error("Invalid Matrix rotation setting");
  }
  const users = room.expectedBridgeUserId ? [owner, room.expectedBridgeUserId].sort() : [owner];
  return {
    users,
    policy: JSON.stringify([
      room.roomId,
      joined,
      users,
      room.algorithm,
      room.historyVisibility,
      room.rotationPeriodMs,
      room.rotationPeriodMessages,
      room.expectedBridgeUserId,
      room.ownerSelfSigningKey ?? null,
    ]),
  };
}

async function refreshFromMatrix(room: OutboundRoom, send: Send): Promise<OutboundRoom> {
  const path = matrixClient + "/rooms/" + encodeURIComponent(room.roomId);
  const [members, encryption, history] = await Promise.all([
    send("GET", path + "/joined_members"),
    send("GET", path + "/state/m.room.encryption/"),
    send("GET", path + "/state/m.room.history_visibility/").catch((error: unknown) => {
      if (isRecord(error) && error.errcode === "M_NOT_FOUND")
        return { history_visibility: "shared" };
      throw error;
    }),
  ]);
  if (
    !isRecord(members) ||
    !isRecord(members.joined) ||
    !isRecord(encryption) ||
    encryption.algorithm !== megolm ||
    !isRecord(history) ||
    typeof history.history_visibility !== "string" ||
    !Object.hasOwn(histories, history.history_visibility)
  )
    throw new Error("Invalid current Matrix room state");
  const { rotation_period_ms: ms, rotation_period_msgs: messages } = encryption;
  if (
    (ms !== undefined && typeof ms !== "number") ||
    (messages !== undefined && typeof messages !== "number")
  )
    throw new Error("Invalid Matrix rotation setting");
  return {
    roomId: room.roomId,
    algorithm: megolm,
    historyVisibility: history.history_visibility as OutboundRoom["historyVisibility"],
    joinedUsers: Object.keys(members.joined),
    rotationPeriodMs: ms,
    rotationPeriodMessages: messages,
    expectedBridgeUserId: room.expectedBridgeUserId,
    ownerSelfSigningKey: room.ownerSelfSigningKey,
  };
}

async function deviceSnapshot(
  machine: OlmMachine,
  users: string[],
  who: MatrixIdentity,
  send: Send,
  selfSigningKey: string | undefined,
) {
  const c = loadMatrixCrypto();
  using query = machine.queryKeysForUsers(users.map((id) => new c.UserId(id)));
  const response = await send("POST", matrixClient + "/keys/query", requestBody(query));
  if (
    !isJsonObject(response) ||
    !isJsonObject(response.device_keys) ||
    (response.failures !== undefined &&
      (!isJsonObject(response.failures) || Object.keys(response.failures).length !== 0))
  )
    throw new Error("Incomplete Matrix recipient key query");
  const queried: JsonObject = {};
  let count = 0;
  for (const user of users) {
    const devices = response.device_keys[user] ?? {};
    if (!isJsonObject(devices)) throw new Error("Invalid Matrix device list");
    queried[user] = devices;
    count += Object.keys(devices).length;
    if (count > 1024) throw new Error("Matrix recipient device limit exceeded");
  }
  if (Object.keys(response.device_keys).some((user) => !Object.hasOwn(queried, user)))
    throw new Error("Unexpected user in Matrix recipient key query");
  await acknowledge(machine, query, { ...response, device_keys: queried });

  const recipients: Recipients = new Map();
  const fingerprint: string[][] = [];
  for (const id of users) {
    using user = new c.UserId(id);
    using known = await machine.getUserDevices(user);
    const devices = known.devices();
    const raw = queried[id] as JsonObject;
    const eligible = new Set<string>();
    recipients.set(id, eligible);
    try {
      const seen = new Set<string>();
      for (const device of devices) {
        using deviceId = device.deviceId;
        const deviceName = deviceId.toString();
        if (id === who.userId && deviceName === who.deviceId) continue;
        if (device.isDeleted()) continue;
        const advertised = raw[deviceName];
        if (
          !isJsonObject(advertised) ||
          !isJsonObject(advertised.keys) ||
          !Array.isArray(advertised.algorithms)
        )
          throw new Error("Unconfirmed Matrix recipient device");
        using ed = device.ed25519Key;
        using curve = device.curve25519Key;
        if (
          !ed ||
          !curve ||
          ed.toBase64() !== advertised.keys["ed25519:" + deviceName] ||
          curve.toBase64() !== advertised.keys["curve25519:" + deviceName]
        )
          throw new Error("Matrix recipient keys failed SDK validation");
        seen.add(deviceName);
        const algorithms = device.algorithms;
        const supported =
          algorithms.includes(c.EncryptionAlgorithm.OlmV1Curve25519AesSha2) &&
          algorithms.includes(c.EncryptionAlgorithm.MegolmV1AesSha2);
        if (
          supported !==
          (advertised.algorithms.includes(olm) && advertised.algorithms.includes(megolm))
        )
          throw new Error("Matrix device algorithms failed SDK validation");
        const signatures = isJsonObject(advertised.signatures)
          ? advertised.signatures[id]
          : undefined;
        const ownerSignature =
          selfSigningKey && isJsonObject(signatures) && signatures["ed25519:" + selfSigningKey];
        const excluded =
          device.isBlacklisted() ||
          !supported ||
          (selfSigningKey !== undefined &&
            id === who.userId &&
            (typeof ownerSignature !== "string" ||
              !verifyMatrixSignature(selfSigningKey, ownerSignature, advertised)));
        if (!excluded) eligible.add(deviceName);
        fingerprint.push([
          id,
          deviceName,
          ed.toBase64(),
          curve.toBase64(),
          String(device.localTrustState),
          String(device.isVerified()),
          String(device.isCrossSignedByOwner()),
          String(excluded),
        ]);
      }
      for (const [deviceName, advertised] of Object.entries(raw)) {
        if (id === who.userId && deviceName === who.deviceId) continue;
        if (
          !isJsonObject(advertised) ||
          advertised.device_id !== deviceName ||
          advertised.user_id !== id ||
          !Array.isArray(advertised.algorithms) ||
          (advertised.algorithms.includes(olm) &&
            advertised.algorithms.includes(megolm) &&
            !seen.has(deviceName))
        )
          throw new Error("Matrix recipient keys failed SDK validation");
      }
    } finally {
      for (const device of devices) device.free();
    }
  }
  fingerprint.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), "en"));
  return { recipients, fingerprint };
}

function verifyTargets(messages: unknown, recipients: Recipients) {
  if (!isJsonObject(messages)) throw new Error("Invalid Matrix crypto request recipients");
  const targets: string[] = [];
  for (const [user, devices] of Object.entries(messages)) {
    if (!isJsonObject(devices)) throw new Error("Invalid Matrix crypto request devices");
    for (const device of Object.keys(devices)) {
      if (!recipients.get(user)?.has(device))
        throw new Error("Matrix crypto request outside room recipients");
      targets.push(JSON.stringify([user, device]));
    }
  }
  return targets.sort();
}

async function claimSessions(
  machine: OlmMachine,
  sql: SqlStorage,
  users: string[],
  recipients: Recipients,
  send: Send,
) {
  const c = loadMatrixCrypto();
  using claim = await machine.getMissingSessions(users.map((id) => new c.UserId(id)));
  if (!claim) return;
  const body = requestBody(claim);
  if (!isJsonObject(body.one_time_keys)) throw new Error("Invalid Matrix one-time key claim");
  const oneTimeKeys: JsonObject = {};
  for (const [user, devices] of Object.entries(body.one_time_keys)) {
    if (!isJsonObject(devices)) throw new Error("Invalid Matrix one-time key claim targets");
    const allowed = Object.entries(devices).filter(([id]) => recipients.get(user)?.has(id));
    if (allowed.length) oneTimeKeys[user] = Object.fromEntries(allowed);
  }
  const targets = verifyTargets(oneTimeKeys, recipients);
  if (!targets.length) return;
  for (const target of targets) {
    if (
      sql
        .exec("SELECT 1 FROM beeper_crypto_effect WHERE kind = 'claim' AND effect_key = ?", target)
        .toArray().length
    )
      throw new CryptoRequestParked("claim");
  }
  for (const target of targets) reserve(sql, "claim", target);
  let response: unknown;
  try {
    response = await send("POST", matrixClient + "/keys/claim", {
      ...body,
      one_time_keys: oneTimeKeys,
    });
  } catch (error) {
    if (isDefiniteRejection(error)) {
      for (const target of targets) settled(sql, "claim", target);
      throw error;
    }
    throw new CryptoRequestParked("claim");
  }
  // A successful response, including an empty claim, is definitive. Store sessions before
  // releasing reservations. A crash in between intentionally parks affected devices.
  await acknowledge(machine, claim, response);
  for (const target of targets) settled(sql, "claim", target);
  const supplied = isJsonObject(response) ? response.one_time_keys : undefined;
  if (
    !isJsonObject(supplied) ||
    targets.some((target) => {
      const [user, device] = JSON.parse(target) as [string, string];
      const byDevice = supplied[user];
      const keys = isJsonObject(byDevice) ? byDevice[device] : undefined;
      return !isJsonObject(keys) || Object.keys(keys).length === 0;
    })
  )
    throw new Error("Missing Matrix recipient one-time keys");
}

interface RoomRecord extends Record<string, SqlStorageValue> {
  digest: string;
  session_id: string | null;
}

export function initializeOutbound(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_temporary_trust (
    user_id TEXT NOT NULL, device_id TEXT NOT NULL, trust INTEGER NOT NULL,
    PRIMARY KEY(user_id,device_id)
  ) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_room (
    room_id TEXT PRIMARY KEY, digest TEXT NOT NULL, session_id TEXT
  ) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_crypto_share (
    txn TEXT PRIMARY KEY, room_id TEXT NOT NULL, event_type TEXT NOT NULL, body TEXT NOT NULL,
    retry_until INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`);
  sql.exec("CREATE INDEX IF NOT EXISTS beeper_crypto_share_room ON beeper_crypto_share (room_id)");
  sql.exec(`CREATE TABLE IF NOT EXISTS beeper_outbound_snapshot (
    room_id TEXT NOT NULL, session_id TEXT NOT NULL, digest TEXT NOT NULL, seen_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,session_id)
  ) WITHOUT ROWID`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS beeper_outbound_snapshot_seen ON beeper_outbound_snapshot(seen_at)",
  );
}

export async function restoreRecipientTrust(machine: OlmMachine, sql: SqlStorage) {
  const c = loadMatrixCrypto();
  for (const row of sql
    .exec<{ user_id: string; device_id: string; trust: number }>(
      "SELECT * FROM beeper_crypto_temporary_trust",
    )
    .toArray()) {
    using userId = new c.UserId(row.user_id);
    using deviceId = new c.DeviceId(row.device_id);
    using device = await machine.getDevice(userId, deviceId);
    if (device?.isBlacklisted()) await device.setLocalTrust(row.trust);
    sql.exec(
      "DELETE FROM beeper_crypto_temporary_trust WHERE user_id=? AND device_id=?",
      row.user_id,
      row.device_id,
    );
  }
}

async function restrictShareRecipients(
  machine: OlmMachine,
  sql: SqlStorage,
  recipients: Recipients,
  who: MatrixIdentity,
) {
  const c = loadMatrixCrypto();
  for (const [user, allowed] of recipients) {
    using userId = new c.UserId(user);
    using known = await machine.getUserDevices(userId);
    const devices = known.devices();
    try {
      for (const device of devices) {
        using id = device.deviceId;
        const deviceId = id.toString();
        if (
          allowed.has(deviceId) ||
          device.isBlacklisted() ||
          device.isDeleted() ||
          (user === who.userId && deviceId === who.deviceId)
        )
          continue;
        sql.exec(
          "INSERT INTO beeper_crypto_temporary_trust VALUES (?,?,?)",
          user,
          deviceId,
          device.localTrustState,
        );
        await device.setLocalTrust(c.LocalTrust.BlackListed);
      }
    } finally {
      for (const device of devices) device.free();
    }
  }
}

async function readSnapshot(
  machine: OlmMachine,
  who: MatrixIdentity,
  room: OutboundRoom,
  send: Send,
) {
  const { users, policy } = scope(room, who.userId);
  const { recipients, fingerprint } = await deviceSnapshot(
    machine,
    users,
    who,
    send,
    room.ownerSelfSigningKey,
  );
  if (room.expectedBridgeUserId && !recipients.get(room.expectedBridgeUserId)?.size)
    throw new Error("No eligible Matrix bridge recipient");
  return { users, recipients, digest: await digest(JSON.stringify([policy, fingerprint])) };
}

export async function assertOutboundCurrent(
  machine: OlmMachine,
  storage: CryptoStorage,
  who: MatrixIdentity,
  room: OutboundRoom,
  sessionId: string,
  send: Send,
  refreshRoom = () => refreshFromMatrix(room, send),
) {
  const fresh = await refreshRoom();
  await restoreRecipientTrust(machine, storage.sql);
  const snapshot = await readSnapshot(machine, who, fresh, send);
  const previous = storage.sql
    .exec<{ digest: string }>(
      "SELECT digest FROM beeper_outbound_snapshot WHERE room_id=? AND session_id=?",
      room.roomId,
      sessionId,
    )
    .toArray()[0];
  if (
    scope(fresh, who.userId).policy !== scope(room, who.userId).policy ||
    previous?.digest !== snapshot.digest
  )
    throw new Error("Stale Matrix encrypted send intent");
}

export async function encryptOutbound(
  machine: OlmMachine,
  storage: CryptoStorage,
  who: MatrixIdentity,
  {
    room,
    content,
    transport: send,
    refreshRoom = () => refreshFromMatrix(room, send),
  }: OutboundMessage,
): Promise<JsonObject> {
  const c = loadMatrixCrypto();
  const sql = storage.sql;
  await restoreRecipientTrust(machine, sql);
  const { users, policy } = scope(room, who.userId);
  using roomId = new c.RoomId(room.roomId);
  async function freshSnapshot() {
    const fresh = await refreshRoom();
    if (scope(fresh, who.userId).policy !== policy)
      throw new Error("Stale Matrix outbound room policy");
    return readSnapshot(machine, who, fresh, send);
  }

  // A first check establishes the current scope before any recipients are added to the SDK.
  if (scope(await refreshRoom(), who.userId).policy !== policy)
    throw new Error("Stale Matrix outbound room policy");
  await machine.updateTrackedUsers(users.map((id) => new c.UserId(id)));
  const snapshot = await readSnapshot(machine, who, room, send);

  async function assertFresh() {
    if ((await freshSnapshot()).digest !== snapshot.digest)
      throw new Error("Stale Matrix recipient devices");
  }

  const previous = sql
    .exec<RoomRecord>(
      "SELECT digest, session_id FROM beeper_crypto_room WHERE room_id = ?",
      room.roomId,
    )
    .toArray()[0];
  if (previous?.digest !== snapshot.digest) {
    await machine.invalidateGroupSession(roomId);
    storage.transactionSync(() => {
      sql.exec("DELETE FROM beeper_crypto_share WHERE room_id = ?", room.roomId);
      sql.exec(
        `INSERT INTO beeper_crypto_room (room_id, digest, session_id) VALUES (?, ?, NULL)
        ON CONFLICT(room_id) DO UPDATE SET digest = excluded.digest, session_id = NULL`,
        room.roomId,
        snapshot.digest,
      );
    });
  }
  await claimSessions(machine, sql, users, snapshot.recipients, send);
  await assertFresh();

  using settings = new c.EncryptionSettings();
  settings.historyVisibility = c.HistoryVisibility[histories[room.historyVisibility]];
  settings.sharingStrategy = c.CollectStrategy.allDevices();
  const rotationMs = Math.min(
    room.rotationPeriodMs ?? beeperDataRetention.journalMs,
    beeperDataRetention.journalMs,
  );
  settings.rotationPeriod = BigInt(rotationMs) * 1000n;
  if (room.rotationPeriodMessages !== undefined)
    settings.rotationPeriodMessages = BigInt(room.rotationPeriodMessages);
  const shares = await (async () => {
    try {
      await restrictShareRecipients(machine, sql, snapshot.recipients, who);
      return await machine.shareRoomKey(
        roomId,
        users.map((id) => new c.UserId(id)),
        settings,
      );
    } finally {
      await restoreRecipientTrust(machine, sql);
    }
  })();
  try {
    const current = new Set(shares.map((share) => share.id));
    const pending = sql
      .exec<{ txn: string; acknowledged: number; retry_until: number | null }>(
        "SELECT txn, acknowledged, retry_until FROM beeper_crypto_share WHERE room_id = ?",
        room.roomId,
      )
      .toArray();
    for (const { txn, acknowledged, retry_until: retryUntil } of pending) {
      if (acknowledged && !current.has(txn))
        sql.exec("DELETE FROM beeper_crypto_share WHERE txn = ?", txn);
      else if (
        !current.has(txn) ||
        (!acknowledged && retryUntil !== null && Date.now() >= retryUntil)
      )
        throw new Error("Matrix room key share requires reconciliation");
    }
    const payloads = shares.map((share) => {
      const body = requestBody(share);
      if (share.id !== share.txn_id || new TextEncoder().encode(share.body).length > 1_000_000)
        throw new Error("Invalid Matrix room key transaction");
      if (share.event_type === "m.room_key.withheld") {
        const messages = body.messages;
        if (!isJsonObject(messages)) throw new Error("Invalid Matrix withheld notice");
        const eligible = Object.entries(messages).some(
          ([user, devices]) =>
            isJsonObject(devices) &&
            Object.keys(devices).some((id) => snapshot.recipients.get(user)?.has(id)),
        );
        return { share, body, withheld: true, eligible };
      }
      if (share.event_type !== "m.room.encrypted")
        throw new Error("Unexpected Matrix room key event type");
      verifyTargets(body.messages, snapshot.recipients);
      return { share, body, withheld: false, eligible: false };
    });
    if (payloads.some(({ eligible }) => eligible)) {
      await machine.invalidateGroupSession(roomId);
      sql.exec("DELETE FROM beeper_crypto_share WHERE room_id = ?", room.roomId);
      throw new Error("Missing Matrix recipient Olm session");
    }
    for (const { share, body, withheld } of payloads) {
      if (withheld) {
        // Finalize the SDK's withholding decision locally without contacting excluded devices.
        await acknowledge(machine, share, {});
        continue;
      }
      const reserved = sql
        .exec<{ body: string; room_id: string; event_type: string; acknowledged: number }>(
          "SELECT body, room_id, event_type, acknowledged FROM beeper_crypto_share WHERE txn = ?",
          share.id,
        )
        .toArray()[0];
      if (
        reserved &&
        (reserved.body !== share.body ||
          reserved.room_id !== room.roomId ||
          reserved.event_type !== share.event_type)
      )
        throw new Error("Conflicting Matrix room key transaction");
      sql.exec(
        "INSERT OR IGNORE INTO beeper_crypto_share (txn, room_id, event_type, body) VALUES (?, ?, ?, ?)",
        share.id,
        room.roomId,
        share.event_type,
        share.body,
      );
      if (!reserved?.acknowledged) {
        await assertFresh();
        const retryUntil = boundedRetryAt({
          now: Date.now(),
          fallbackMs: retryWindowMs,
          maxMs: retryWindowMs,
        });
        sql.exec(
          "UPDATE beeper_crypto_share SET retry_until = coalesce(retry_until, ?) WHERE txn = ?",
          retryUntil,
          share.id,
        );
        const path =
          matrixClient +
          "/sendToDevice/" +
          encodeURIComponent(share.event_type) +
          "/" +
          encodeURIComponent(share.txn_id);
        if (!isJsonObject(await send("PUT", path, body)))
          throw new Error("Invalid Matrix share response");
        sql.exec("UPDATE beeper_crypto_share SET acknowledged = 1 WHERE txn = ?", share.id);
      }
      await acknowledge(machine, share, {});
      sql.exec("DELETE FROM beeper_crypto_share WHERE txn = ?", share.id);
    }
  } finally {
    for (const share of shares) share.free();
  }
  await assertFresh();
  const encrypted: unknown = JSON.parse(
    await machine.encryptRoomEvent(roomId, "m.room.message", JSON.stringify(content)),
  );
  if (
    !isJsonObject(encrypted) ||
    encrypted.algorithm !== megolm ||
    typeof encrypted.session_id !== "string"
  )
    throw new Error("Invalid Matrix ciphertext from SDK");
  sql.exec(
    "UPDATE beeper_crypto_room SET session_id = ? WHERE room_id = ?",
    encrypted.session_id,
    room.roomId,
  );
  const now = Date.now();
  sql.exec("DELETE FROM beeper_outbound_snapshot WHERE seen_at<?", now - retryWindowMs);
  sql.exec(
    "INSERT OR REPLACE INTO beeper_outbound_snapshot VALUES (?,?,?,?)",
    room.roomId,
    encrypted.session_id,
    snapshot.digest,
    now,
  );
  return encrypted;
}
