import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonObject, SyncCryptoInput } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  appendSyncCrypto,
  createMatrixClient,
  type KeyBackupSession,
  type KeyBackupVersion,
  type MatrixClient,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { createFakeHomeserver } from "#homeserver";

const api = "/_matrix/client/v3";
const roomId = "!encrypted:example.test";
const bridgeUser = "@bridge:example.test";

async function sync(client: MatrixClient, since?: string) {
  const crypto: SyncCryptoInput = {
    toDevice: [],
    deviceLists: { changed: [], left: [] },
    oneTimeKeyCounts: {},
  };
  const result = await client.sync({ since }, (record) => appendSyncCrypto(crypto, record));
  return { ...result, ...crypto };
}

test("uploads, queries and claims keys with the SDK's payload shapes and reports device changes", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId, { members: [bridgeUser], encrypted: true });
  const { userId, deviceId } = server.session;
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const bridge = createMatrixClient(server.addDevice({ userId: bridgeUser, deviceId: "BRIDGE" }), {
    fetch: server.fetch,
  });
  const initial = await sync(bridge);
  const deviceKeys = {
    user_id: userId,
    device_id: deviceId,
    algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
    keys: { ["ed25519:" + deviceId]: "public-signing-key" },
    signatures: { [userId]: { ["ed25519:" + deviceId]: "device-signature" } },
  };
  const oneTime = { "signed_curve25519:one": { key: "one-time", signatures: {} } };
  const fallback = {
    "signed_curve25519:fallback": { key: "fallback", fallback: true, signatures: {} },
  };
  const upload = { device_keys: deviceKeys, one_time_keys: oneTime, fallback_keys: fallback };
  assert.deepEqual(await client.request("POST", api + "/keys/upload", upload), {
    one_time_key_counts: { signed_curve25519: 1 },
  });
  const update = await sync(bridge, initial.nextBatch);
  assert.deepEqual(update.deviceLists, { changed: [userId], left: [] });
  const query = { device_keys: { [userId]: [] } };
  assert.partialDeepStrictEqual(await bridge.request("POST", api + "/keys/query", query), {
    device_keys: { [userId]: { [deviceId]: deviceKeys } },
    failures: {},
  });
  assert.partialDeepStrictEqual(await sync(client), {
    oneTimeKeyCounts: { signed_curve25519: 1 },
    unusedFallbackKeyTypes: ["signed_curve25519"],
  });

  const claim = () =>
    bridge.request("POST", api + "/keys/claim", {
      one_time_keys: { [userId]: { [deviceId]: "signed_curve25519" } },
    });
  const claimed = (keys: unknown) => ({
    one_time_keys: { [userId]: { [deviceId]: keys } },
    failures: {},
  });
  assert.deepEqual(await claim(), claimed(oneTime));
  assert.partialDeepStrictEqual(await sync(client), {
    oneTimeKeyCounts: { signed_curve25519: 0 },
    unusedFallbackKeyTypes: ["signed_curve25519"],
  });
  assert.deepEqual(await claim(), claimed(fallback));
  assert.deepEqual(await claim(), claimed(fallback));
  assert.deepEqual(await client.request("POST", api + "/keys/upload", upload), {
    one_time_key_counts: { signed_curve25519: 0 },
  });
  assert.deepEqual((await sync(client)).unusedFallbackKeyTypes, []);

  const master = { user_id: userId, usage: ["master"], keys: { "ed25519:master": "master" } };
  assert.deepEqual(
    await client.request("POST", api + "/keys/device_signing/upload", { master_key: master }),
    {},
  );
  assert.deepEqual(
    await client.request("POST", api + "/keys/signatures/upload", {
      [userId]: { [deviceId]: { signatures: { [userId]: { "ed25519:self": "self-signature" } } } },
    }),
    { failures: {} },
  );
  assert.partialDeepStrictEqual(await bridge.request("POST", api + "/keys/query", query), {
    master_keys: { [userId]: master },
    device_keys: {
      [userId]: { [deviceId]: { signatures: { [userId]: { "ed25519:self": "self-signature" } } } },
    },
  });

  const second = server.addDevice({ userId, deviceId: "SECOND" });
  const secondClient = createMatrixClient(second, { fetch: server.fetch });
  await secondClient.request("POST", api + "/keys/upload", {
    device_keys: { ...deviceKeys, device_id: second.deviceId },
  });
  const added = await sync(bridge, update.nextBatch);
  assert.deepEqual(added.deviceLists, { changed: [userId], left: [] });
  server.signOut(second);
  const revoked = await sync(bridge, added.nextBatch);
  assert.deepEqual(revoked.deviceLists, { changed: [userId], left: [] });
  assert.partialDeepStrictEqual(await bridge.request("POST", api + "/keys/query", query), {
    device_keys: { [userId]: { [deviceId]: { device_id: deviceId } } },
  });
  const baseline = await sync(bridge, revoked.nextBatch);
  server.injectTimelineEvent(roomId, {
    type: "m.room.member",
    sender: userId,
    state_key: userId,
    content: { membership: "leave" },
  });
  assert.deepEqual((await sync(bridge, baseline.nextBatch)).deviceLists, {
    changed: [],
    left: [userId],
  });
});

test("routes sendToDevice by user and device and deduplicates its transaction", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId, { members: [bridgeUser] });
  const { userId, deviceId } = server.session;
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const second = createMatrixClient(server.addDevice({ userId, deviceId: "SECOND" }), {
    fetch: server.fetch,
  });
  const bridge = createMatrixClient(server.addDevice({ userId: bridgeUser, deviceId: "BRIDGE" }), {
    fetch: server.fetch,
  });
  const before = await sync(client);
  const send = (txn: string, messages: JsonObject) =>
    bridge.request("PUT", api + "/sendToDevice/m.room.encrypted/" + txn, { messages });
  const ciphertext = { algorithm: "m.olm.v1.curve25519-aes-sha2", ciphertext: {} };
  await send("first", { [userId]: { [deviceId]: ciphertext } });
  await send("first", { [userId]: { [deviceId]: ciphertext } });
  const packet = { type: "m.room.encrypted", sender: bridgeUser, content: ciphertext };
  const first = await sync(client, before.nextBatch);
  assert.deepEqual(first.toDevice, [packet]);
  assert.deepEqual((await sync(second)).toDevice, []);
  await assert.rejects(sync(second, first.nextBatch), { status: 400 });
  await send("broadcast", { [userId]: { "*": ciphertext } });
  assert.deepEqual((await sync(second)).toDevice, [packet]);
  assert.deepEqual((await sync(client, first.nextBatch)).toDevice, [packet]);
});

test("reads and writes backup versions and individual sessions and rejects obsolete versions", async () => {
  const server = createFakeHomeserver();
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  await assert.rejects(client.backupVersion(), { status: 404, errcode: "M_NOT_FOUND" });
  const version: KeyBackupVersion = {
    algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: { public_key: "fixture" },
    count: 0,
    etag: "backup-etag",
    version: "2",
  };
  const backup: KeyBackupSession = {
    first_message_index: 0,
    forwarded_count: 0,
    is_verified: true,
    session_data: { ciphertext: "fixture", ephemeral: "fixture", mac: "fixture" },
  };
  server.setBackupVersion(version);
  server.putBackupSession(roomId, "backup/session+ID", backup);
  assert.deepEqual(await client.backupVersion(), { ...version, count: 1 });
  assert.deepEqual(await client.backupSession(roomId, "backup/session+ID", "2"), backup);
  await assert.rejects(client.backupSession(roomId, "backup/session+ID", "1"), {
    status: 404,
    errcode: "M_NOT_FOUND",
  });
  await assert.rejects(client.backupSession(roomId, "missing", "2"), {
    status: 404,
    errcode: "M_NOT_FOUND",
  });

  const wrong = { rooms: { [roomId]: { sessions: { retry: { ...backup } } } } };
  await assert.rejects(client.request("PUT", api + "/room_keys/keys?version=1", wrong), {
    errcode: "M_WRONG_ROOM_KEYS_VERSION",
  });
  const response = await client.request("PUT", api + "/room_keys/keys?version=2", wrong);
  assert.partialDeepStrictEqual(response, { count: 2 });
  assert.deepEqual(await client.backupSession(roomId, "retry", "2"), backup);
});
