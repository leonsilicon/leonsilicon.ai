import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  isRecord,
  type InboxAdminStatus,
  type InboxAdmin,
  type JsonObject,
  type JsonValue,
  type MatrixSession,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createWorkerdHarness,
  listenLocal,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  createFakeHomeserver,
  type FakeHomeserver,
  type FakeTimelineInput,
  type ToDeviceEvent,
} from "@-/ai.leonsilicon.testing.matrix-homeserver";
import { exportWorker } from "@-/ai.leonsilicon.services.beeper-migration";
import { createMatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";

const adminToken = "offline-admin";
const accountOrigin = "https://beeper-inbox.invalid";
const app = (path: string) => fileURLToPath(new URL(path, import.meta.url));

async function configs(origin: string, dir: string) {
  const config = await readFile(app("../wrangler.jsonc"), "utf8");
  const production = JSON.parse(config.replace(/,\s*(?=[}\]])/g, ""));
  assert.equal(production.vars.BEEPER_SHADOW_ONLY, "1");
  for (const binding of ["services", "queues", "r2_buckets", "assets"]) {
    assert.equal(production[binding], undefined, binding);
  }
  const inbox = {
    ...production,
    routes: [],
    triggers: { crons: [] },
    main: app("./entry.ts"),
    vars: {
      ...production.vars,
      BEEPER_MATRIX_ORIGIN: origin,
      BEEPER_INBOX_PUBLIC_ORIGIN: accountOrigin,
      BEEPER_SWEEP_MS: "1200",
      BEEPER_INBOX_ADMIN_TOKEN: adminToken,
      BEEPER_INBOX_PUSH_KEY: "offline-pusher",
      BEEPER_INBOX_SESSION_WRAP_KEY: Buffer.alloc(32, 7).toString("base64"),
    },
    services: [
      { binding: "FIXTURE_PEERS", service: "matrix-crypto-peer", entrypoint: "FixturePeers" },
    ],
  };
  const peer = {
    name: "matrix-crypto-peer",
    main: app("./crypto-peer.ts"),
    compatibility_date: production.compatibility_date,
    compatibility_flags: production.compatibility_flags,
    vars: { FIXTURE_ORIGIN: origin },
  };
  return Promise.all(
    [inbox, peer].map(async (item) => {
      const config = join(dir, item.name + ".json");
      await writeFile(config, JSON.stringify(item));
      return config;
    }),
  );
}

async function encryptedBridgeBatch(
  runtime: WorkerdInstance,
  matrix: FakeHomeserver,
  who: MatrixSession,
  roomId: string,
  messages: { id: string; sender: string; content: JsonObject }[],
) {
  const { keys, events } = await json<{ keys: ToDeviceEvent[]; events: FakeTimelineInput[] }>(
    runtime,
    "/fixture/crypto",
    "POST",
    {
      action: "bridge-encrypt",
      who,
      roomId,
      recipient: { userId: matrix.session.userId, deviceId: matrix.session.deviceId },
      messages,
    },
  );
  assert.ok(keys.length);
  for (const key of keys) matrix.queueToDevice(key);
  return events;
}

function migrationAdmin(
  runtime: () => WorkerdInstance,
): Pick<InboxAdmin, "beginImport" | "importChunk" | "promoteImport" | "export"> {
  return {
    beginImport: (manifest) => json(runtime(), "/admin/import", "POST", manifest),
    async importChunk(id, index, stream) {
      const response = await runtime().fetch(
        runtime().origin + "/admin/import/" + id + "/chunks/" + index,
        {
          method: "PUT",
          headers: {
            authorization: "Bearer " + adminToken,
            "content-type": "application/x-ndjson",
          },
          body: await new Response(stream).arrayBuffer(),
        },
      );
      assert.ok(response.ok, "Import chunk returned " + response.status);
      return response.json() as ReturnType<InboxAdmin["importChunk"]>;
    },
    promoteImport: (id, expectedGeneration, shadowFenceAt) =>
      json(runtime(), "/admin/import/" + id + "/promote", "POST", {
        expectedGeneration,
        shadowFenceAt,
      }),
    async export(kind, datasetId) {
      const response = await http(
        runtime(),
        "/admin/export/" + kind + (datasetId ? "?datasetId=" + datasetId : ""),
      );
      assert.ok(response.ok && response.body, "Export returned " + response.status);
      return response.body;
    },
  };
}

async function http(
  runtime: WorkerdInstance,
  path: string,
  method = "GET",
  input?: unknown,
  token = adminToken,
) {
  return runtime.fetch(runtime.origin + path, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
}
async function json<T>(
  runtime: WorkerdInstance,
  path: string,
  method = "GET",
  input?: unknown,
  token?: string,
): Promise<T> {
  const response = await http(runtime, path, method, input, token);
  const detail = await response.text();
  assert.ok(response.ok, method + " " + path + " returned " + response.status + " " + detail);
  return detail ? (JSON.parse(detail) as T) : (undefined as T);
}
async function waitFor<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  let result: T;
  do {
    result = await read();
    if (ready(result)) return result;
    await setTimeout(100);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for fixture state " + JSON.stringify(result));
}

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}
const b64 = (item: string) => Buffer.from(item, "base64url").toString("base64").replace(/=+$/, "");

async function verify(runtime: WorkerdInstance, matrix: FakeHomeserver, recoverUpload = false) {
  const { userId, deviceId, accessToken, homeserver } = matrix.session;
  const signing = generateKeyPairSync("ed25519");
  const publicKey = b64(signing.publicKey.export({ format: "jwk" }).x!);
  const keyId = "ed25519:" + publicKey;
  const master = generateKeyPairSync("ed25519");
  const masterPublic = b64(master.publicKey.export({ format: "jwk" }).x!);
  const masterId = "ed25519:" + masterPublic;
  const self = { user_id: userId, usage: ["self_signing"], keys: { [keyId]: publicKey } };
  const selfSignature = sign(null, Buffer.from(canonical(self)), master.privateKey)
    .toString("base64")
    .replace(/=+$/, "");
  const upload = await matrix.fetch(homeserver + "/_matrix/client/v3/keys/device_signing/upload", {
    method: "POST",
    headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
    body: JSON.stringify({
      master_key: { user_id: userId, usage: ["master"], keys: { [masterId]: masterPublic } },
      self_signing_key: { ...self, signatures: { [userId]: { [masterId]: selfSignature } } },
    }),
  });
  assert.equal(upload.status, 200);
  const backup = generateKeyPairSync("x25519");
  const backupPublic = b64(backup.publicKey.export({ format: "jwk" }).x!);
  const base64 = b64(backup.privateKey.export({ format: "jwk" }).d!);
  matrix.setBackupVersion({
    version: "1",
    algorithm: "m.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: { public_key: backupPublic },
    count: 0,
    etag: "0",
  });
  if (recoverUpload)
    matrix.injectFault(
      (request) => new URL(request.url).pathname.endsWith("/keys/upload"),
      { kind: "reply", response: () => Response.json({ unexpected: true }) },
      1,
      "after",
    );
  const handover = await json<{ state: string; stage: string }>(runtime, "/admin/session", "PUT", {
    setupId: "offline-setup",
    session: matrix.session,
  });
  if (recoverUpload) {
    assert.deepEqual([handover.state, handover.stage], ["pending", "keys"]);
    const parked = await json<{ cryptoEffects: { upload: boolean } }>(runtime, "/admin/status");
    assert.equal(parked.cryptoEffects.upload, true);
    await assert.rejects(json(runtime, "/admin/crypto/reconcile", "POST", { deviceId: "OTHER" }));
    const result = await json<{ upload: boolean }>(runtime, "/admin/crypto/reconcile", "POST", {
      deviceId,
    });
    assert.equal(result.upload, false);
  } else assert.deepEqual([handover.state, handover.stage], ["pending", "verification"]);
  const device = await json<JsonObject>(runtime, "/admin/device");
  delete device.signatures;
  delete device.unsigned;
  const encoded = sign(null, Buffer.from(canonical(device)), signing.privateKey)
    .toString("base64")
    .replace(/=+$/, "");
  const signatureRequest = Promise.withResolvers<JsonObject>();
  matrix.injectFault(
    (request) => {
      if (new URL(request.url).pathname.endsWith("/keys/signatures/upload"))
        void request.clone().json().then(signatureRequest.resolve, signatureRequest.reject);
      return false;
    },
    { kind: "drop" },
  );
  const scopedSignature = {
    [userId]: {
      [deviceId]: {
        ...device,
        signatures: { [userId]: { [keyId]: encoded } },
      },
    },
  };
  await json(runtime, "/admin/signatures", "POST", {
    ...scopedSignature,
    [userId]: { ...scopedSignature[userId], "UNRELATED-DEVICE": { signatures: {} } },
    "@another:example.test": { "ANOTHER-DEVICE": { signatures: {} } },
  });
  const sentSignature = await signatureRequest.promise;
  assert.deepEqual(Object.keys(sentSignature), [userId]);
  assert.deepEqual(Object.keys(sentSignature[userId] as JsonObject), [deviceId]);
  assert.deepEqual(((sentSignature[userId] as JsonObject)[deviceId] as JsonObject).signatures, {
    [userId]: { [keyId]: encoded },
  });
  const installed = await json<{ state: string }>(runtime, "/admin/backup-key", "PUT", {
    version: "1",
    base64,
  });
  assert.equal(installed.state, "verified");
  return async (other: string) => {
    const client = createMatrixClient(matrix.session, { fetch: matrix.fetch });
    const data = await client.request("POST", "/_matrix/client/v3/keys/query", {
      device_keys: { [userId]: [other] },
    });
    assert.ok(isRecord(data) && isRecord(data.device_keys) && isRecord(data.device_keys[userId]));
    const record = data.device_keys[userId][other] as JsonObject;
    const { signatures: _signatures, unsigned: _unsigned, ...content } = record;
    const signature = sign(null, Buffer.from(canonical(content)), signing.privateKey)
      .toString("base64")
      .replace(/=+$/, "");
    await client.request("POST", "/_matrix/client/v3/keys/signatures/upload", {
      [userId]: { [other]: { ...content, signatures: { [userId]: { [keyId]: signature } } } },
    });
  };
}

void test(
  "shadow receives direct bridge keys, preserves the old pusher and retires the exact device",
  { timeout: 100_000 },
  async (t) => {
    let matrix: FakeHomeserver;
    const calls: string[] = [];
    const local = await listenLocal((request) => {
      if (request.headers.get("authorization") === "Bearer " + matrix.session.accessToken)
        calls.push(request.method + " " + new URL(request.url).pathname);
      return matrix.handle(request);
    });
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const owner = matrix.session.userId;
    const old = matrix.addDevice({ userId: owner, deviceId: "OLD-FIXTURE" });
    const bridge = matrix.addDevice({ userId: "@bridge:example.test", deviceId: "BRIDGE-FIXTURE" });
    const member = "@member:example.test";
    const room = "!shadow:example.test";
    const matrixApi = "/_matrix/client/v3";
    matrix.addRoom(room, {
      members: [member],
      encrypted: true,
      creator: bridge.userId,
      bridgeBot: bridge.userId,
      bridge: { protocol: { id: "whatsapp" }, bridgebot: bridge.userId },
    });
    const oldClient = createMatrixClient(old, { fetch: matrix.fetch });
    const oldPusher = {
      app_id: "fixture.old",
      pushkey: "fixture-old-pusher",
      app_display_name: "Old fixture",
      device_display_name: "Old fixture",
      lang: "en",
      data: { url: "https://old-push.invalid/notify" },
    };
    await oldClient.setPusher(oldPusher);
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-retire-"));
    try {
      const options = { configs: await configs(local.origin, dir), readyTimeoutMs: 50_000 };
      let runtime = await harness.start(options);
      const status = () => json<InboxAdminStatus>(runtime, "/admin/status");
      const mode = (mode: "shadow" | "off", expectedGeneration: number) =>
        json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", {
          mode,
          expectedGeneration,
          consumers: {},
        });
      await verify(runtime, matrix);
      const savedBackup = await oldClient.backupVersion();
      const shadow = await mode("shadow", 0);
      await json(runtime, "/admin/pusher", "PUT", { enabled: true });
      assert.deepEqual((await oldClient.listPushers()).map(({ app_id }) => app_id).sort(), [
        "ai.leonsilicon.beeper-inbox",
        oldPusher.app_id,
      ]);
      await waitFor(status, ({ lastSyncOk }) => Boolean(lastSyncOk));
      const wire = await encryptedBridgeBatch(runtime, matrix, bridge, room, [
        { id: "$shadow-member", sender: member, content: { msgtype: "m.text", body: "Member" } },
        { id: "$shadow-owner", sender: owner, content: { msgtype: "m.text", body: "Owner" } },
      ]);
      for (const event of wire) matrix.injectTimelineEvent(room, event);
      await json(runtime, "/admin/sweep", "POST", {});
      await waitFor(status, ({ journalHead }) => journalHead === 2);
      const dataset = join(dir, "shadow");
      await exportWorker(
        migrationAdmin(() => runtime),
        dataset,
      );
      const journal = await readFile(join(dataset, "journal.ndjson"), "utf8");
      const rows = journal
        .trimEnd()
        .split("\n")
        .slice(1)
        .flatMap((line) => {
          const record: unknown = JSON.parse(line);
          if (!isRecord(record) || record.table !== "journal" || !isRecord(record.row)) return [];
          const { event_id, sender, is_me, text } = record.row;
          return [[event_id, sender, is_me, text]];
        });
      assert.deepEqual(rows, [
        ["$shadow-member", member, 0, "Member"],
        ["$shadow-owner", owner, 1, "Owner"],
      ]);
      assert.deepEqual(await oldClient.backupVersion(), savedBackup);
      const beforeBlocked = calls.length;
      for (const route of ["/mcp", "/routes/codex", "/admin/import", "/admin/linear/effects"]) {
        assert.equal((await http(runtime, route, "POST", {})).status, 404, route);
      }
      assert.equal(
        (
          await http(runtime, "/admin/mode", "PUT", {
            mode: "live",
            expectedGeneration: shadow.generation,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await http(runtime, "/admin/mode", "PUT", {
            mode: "shadow",
            expectedGeneration: shadow.generation,
            consumers: { slack22grokbot: true },
          })
        ).status,
        400,
      );
      assert.equal(calls.length, beforeBlocked);
      await mode("off", shadow.generation);
      let expiredDataset = "";
      await t.test("a pinned export shares its rows' seven-day deadline", async () => {
        const expiresAt = Date.now() + 5_000;
        await json(runtime, "/fixture/shadow-retention?receivedAt=" + (expiresAt - 7 * 86_400_000));
        const frozen = await http(runtime, "/admin/export/journal");
        assert.equal(frozen.status, 200);
        const [manifest, ...rows] = (await frozen.text()).trimEnd().split("\n");
        assert.match(rows.join("\n"), /\$shadow-member/);
        const { datasetId } = JSON.parse(manifest) as { datasetId: string };
        expiredDataset = datasetId;
        assert.ok(await json<number>(runtime, "/fixture/shadow-snapshot?dataset=" + datasetId));

        await setTimeout(Math.max(0, expiresAt - Date.now() + 10));
        const visible = await json<{ visible: string[] }>(runtime, "/fixture/shadow-retention");
        assert.deepEqual(visible.visible, ["$shadow-owner"]);
        const reread = await http(runtime, "/admin/export/journal?datasetId=" + datasetId);
        assert.equal(reread.status, 503);
      });
      const age = () =>
        json<{ keys: number; journal: string[]; visible: string[] }>(
          runtime,
          "/fixture/shadow-retention",
          "POST",
          {},
        );
      const beforeRetention = await age();
      assert.ok(beforeRetention.keys > 0);
      assert.deepEqual(beforeRetention.journal, ["$shadow-member", "$shadow-owner"]);
      assert.deepEqual(beforeRetention.visible, ["$shadow-owner"]);
      const beforeWatchdog = calls.length;
      assert.equal((await http(runtime, "/fixture/watchdog", "POST", {})).status, 204);
      assert.deepEqual(await json(runtime, "/fixture/shadow-retention"), {
        keys: 0,
        journal: ["$shadow-owner"],
        visible: ["$shadow-owner"],
      });
      assert.equal(calls.length, beforeWatchdog);
      assert.equal(await json(runtime, "/fixture/shadow-snapshot?dataset=" + expiredDataset), 0);
      const retainedExport = join(dir, "after-expiry");
      await exportWorker(
        migrationAdmin(() => runtime),
        retainedExport,
      );
      const retainedJournal = await readFile(join(retainedExport, "journal.ndjson"), "utf8");
      assert.doesNotMatch(retainedJournal, /\$shadow-member/);
      assert.match(retainedJournal, /\$shadow-owner/);
      assert.deepEqual(await json(runtime, "/admin/pusher", "PUT", { enabled: false }), {
        enabled: false,
      });
      assert.deepEqual(
        (await oldClient.listPushers()).map(({ app_id }) => app_id),
        [oldPusher.app_id],
      );
      const allowed = new Set(
        ["keys/upload", "keys/query", "keys/signatures/upload", "pushers/set"].map(
          (path) => "POST " + matrixApi + "/" + path,
        ),
      );
      assert.deepEqual(
        calls.filter((call) => !call.startsWith("GET ") && !allowed.has(call)),
        [],
      );
      matrix.signOut(matrix.session);
      assert.equal((await oldClient.whoami()).device_id, old.deviceId);
      const before = calls.length;
      const identity = { userId: matrix.session.userId, deviceId: matrix.session.deviceId };
      const retire = (deviceId: string) =>
        http(runtime, "/admin/device/retire", "POST", {
          ...identity,
          deviceId,
          confirmedProviderRetired: true,
        });
      assert.equal((await retire("wrong-device")).status, 503);
      assert.equal((await retire(identity.deviceId)).status, 200);
      assert.equal((await status()).device.state, "empty");
      assert.deepEqual(await json(runtime, "/fixture/shadow-storage"), { alarm: null, tables: [] });
      assert.equal(calls.length, before);

      const replacement = matrix.addDevice({ userId: owner, deviceId: "REPLACEMENT-FIXTURE" });
      const replacementState = await json<InboxAdminStatus["device"]>(
        runtime,
        "/admin/session",
        "PUT",
        {
          setupId: "offline-replacement",
          session: replacement,
        },
      );
      assert.deepEqual(replacementState, {
        state: "pending",
        stage: "verification",
        identity: { userId: owner, deviceId: replacement.deviceId },
      });
      matrix.signOut(replacement);
      assert.equal((await retire(replacement.deviceId)).status, 200);
      await runtime.stop();
      runtime = await harness.start(options);
      const state = await json<InboxAdminStatus>(runtime, "/admin/status");
      assert.equal(state.device.state, "empty");
      assert.equal(state.pusherEnabled, false);
      assert.deepEqual(await json(runtime, "/fixture/shadow-storage"), { alarm: null, tables: [] });
      assert.equal(calls.length, before);
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
