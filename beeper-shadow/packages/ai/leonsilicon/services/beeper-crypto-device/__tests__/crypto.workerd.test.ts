import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DecryptionResult,
  JsonObject,
  MatrixIdentity,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createWorkerdHarness,
  dropReply,
  listenLocal,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import type { KeyRetentionStats } from "#room-store";
import type { BridgeKeyShare } from "#bridge-device";
import type { OutboundRoom } from "#outbound";
import type { Profile } from "#workerd-worker";
import { KeyServer } from "#test-key-server";
import { createProfileConfig, profileHeap } from "#workerd-profile";
import {
  bridge,
  backupVersion,
  departed,
  newBridge,
  owner,
  retryRoomId,
  roomId,
  second,
  sync,
  text,
  unrelated,
  wire,
} from "#test-values";

const config = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
const MiB = 1024 * 1024;
const readyTimeoutMs = 45_000;

async function call<T>(instance: WorkerdInstance, path: string, input?: unknown): Promise<T> {
  const response = await instance.fetch(instance.origin + path, {
    method: "POST",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as T;
}

function plaintext(result: DecryptionResult, content: JsonObject, envelope: JsonObject) {
  assert.equal(result.kind, "message");
  assert.deepEqual(result.message.body, content);
  assert.equal(result.message.envelope.sender, envelope.sender);
  assert.equal(result.message.envelope.roomId, envelope.room_id);
  assert.equal(result.message.envelope.eventId, envelope.event_id);
  assert.equal(result.message.envelope.outerType, "m.room.encrypted");
}

function sessionId(content: JsonObject): string {
  if (typeof content.session_id !== "string") throw new Error("Expected session ID");
  return content.session_id;
}

void test(
  "persistent crypto receives, shares only with fresh eligible recipients and restores backup in workerd",
  { timeout: 160_000 },
  async () => {
    const server = new KeyServer();
    const http = await listenLocal(server.serve);
    const accounts = await createWorkerdHarness();
    const peers = await createWorkerdHarness();
    const options = { configs: [config], vars: { MATRIX_ORIGIN: http.origin }, readyTimeoutMs };
    try {
      let account = await accounts.start(options);
      const peer = await peers.start(options);
      const fixture = (who: MatrixIdentity, path: string, args = {}) => ({
        who,
        path: "/peer/" + path,
        args,
      });
      const run = <T>(item: ReturnType<typeof fixture>) =>
        call<T>(peer, item.path, { who: item.who, ...item.args });

      const identity = await call(account, "/identity");
      server.faults.inject(
        (req) => req.url.endsWith("/keys/upload"),
        () => Response.json({ errcode: "M_LIMIT_EXCEEDED" }, { status: 429 }),
      );
      await assert.rejects(call(account, "/flush"));
      await call(account, "/interrupt-upload-settlement");
      await assert.rejects(call(account, "/flush"), /interruption after SDK acknowledgement/);
      assert.equal(server.uploads.length, 1);
      await account.stop();
      account = await accounts.start(options);
      await call(account, "/resume-upload-settlement");
      await call(account, "/flush");
      assert.equal(server.uploads.length, 1);
      for (const recipient of [bridge, second, departed, unrelated])
        await run(fixture(recipient, "flush"));

      const { share, event: incoming } = await run<{ share: BridgeKeyShare; event: JsonObject }>(
        fixture(bridge, "share", { room: roomId, content: text("before restart") }),
      );
      assert.equal(share.claimedOneTimeKey, true);
      await call(account, "/receive", sync(share.toDevice, [bridge.userId]));
      await call(account, "/flush");
      plaintext(await call(account, "/decrypt", incoming), text("before restart"), incoming);
      const forged = { ...incoming, sender: unrelated.userId, event_id: "$forged" };
      const mismatch = await call<DecryptionResult>(account, "/decrypt", forged);
      assert.notEqual(mismatch.kind, "message");
      const control = await run<{ share: BridgeKeyShare; event: JsonObject }>(
        fixture(bridge, "share-control", { room: roomId, content: { redacts: incoming.event_id } }),
      );
      assert.deepEqual(await call(account, "/decrypt", control.event), {
        kind: "ignored",
        reason: "unsupported_inner_type",
      });

      const backup = await call<{ base64: string; publicKey: string }>(account, "/backup-key");
      server.publicKey = backup.publicKey;
      assert.equal(
        await call(account, "/install-backup", { ...backup, publicKey: "incorrect" }),
        false,
      );
      assert.equal(await call(account, "/install-backup", backup), true);
      const room: OutboundRoom = {
        roomId,
        algorithm: "m.megolm.v1.aes-sha2",
        historyVisibility: "joined",
        expectedBridgeUserId: bridge.userId,
        joinedUsers: [owner.userId, bridge.userId, departed.userId],
      };
      server.rooms.set(roomId, room);

      const outbound = async (room: OutboundRoom, content: JsonObject) => {
        const encrypted = await call<JsonObject>(account, "/encrypt", { room, content });
        assert.equal(encrypted.algorithm, "m.megolm.v1.aes-sha2");
        assert.equal(encrypted.body, undefined);
        await call(account, "/current", { room, sessionId: sessionId(encrypted) });
        return encrypted;
      };
      const receives = async (
        recipients: MatrixIdentity[],
        event: JsonObject,
        content: JsonObject,
        expectShare: boolean,
      ) => {
        for (const recipient of recipients) {
          const messages = server.drain(recipient);
          assert.equal(messages.length > 0, expectShare);
          if (messages.length) await run(fixture(recipient, "receive", { slice: sync(messages) }));
          const decrypted = await run<DecryptionResult>(
            fixture(recipient, "decrypt", { event }),
          ).catch((error: unknown) => {
            throw new Error("Fixture failed for " + recipient.deviceId, { cause: error });
          });
          plaintext(decrypted, content, event);
        }
      };
      const withoutKey = { userId: "@no-otk:test", deviceId: "NO_OTK" };
      await run(fixture(withoutKey, "flush"));
      const missingKeyRoom = {
        ...room,
        roomId: "!missing:test",
        expectedBridgeUserId: withoutKey.userId,
        joinedUsers: [...room.joinedUsers, withoutKey.userId],
      };
      server.rooms.set(missingKeyRoom.roomId, missingKeyRoom);
      server.claimUnavailable.add(withoutKey.deviceId);
      const noShare = server.shares.size;
      await assert.rejects(
        outbound(missingKeyRoom, text("Missing recipient key")),
        /Missing Matrix recipient one-time keys/,
      );
      await assert.rejects(
        outbound(missingKeyRoom, text("Still missing recipient key")),
        /Missing Matrix recipient (one-time keys|Olm session)/,
      );
      assert.equal(server.shares.size, noShare);
      server.claimUnavailable.clear();
      const first = await outbound(room, text("outbound text"));
      const firstEvent = wire(roomId, owner.userId, first);
      await receives([bridge, second], firstEvent, text("outbound text"), true);
      assert.deepEqual(server.drain(departed), []);
      await assert.rejects(run(fixture(departed, "decrypt", { event: firstEvent })));
      assert.ok(server.queries.every((users) => !users.includes(departed.userId)));
      assert.deepEqual(server.drain(unrelated), []);
      assert.ok(server.queries.every((users) => !users.includes(unrelated.userId)));

      // The second device already has an Olm session. Pin the owner signature of
      // a different device, which leaves the old session ineligible for this room.
      const eligible = { ...owner, deviceId: "SIGNED_OWNER" };
      await run(fixture(eligible, "flush"));
      const signer = generateKeyPairSync("ed25519");
      const publicKey = Buffer.from(signer.publicKey.export({ format: "jwk" }).x!, "base64url")
        .toString("base64")
        .replace(/=+$/, "");
      const keys = server.devices.get(owner.userId)![eligible.deviceId];
      const { signatures, unsigned: _unsigned, ...signed } = keys;
      const encoded = sign(
        null,
        Buffer.from(
          JSON.stringify(signed, (_key, value: unknown) =>
            value && typeof value === "object" && !Array.isArray(value)
              ? Object.fromEntries(
                  Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1)),
                )
              : value,
          ),
        ),
        signer.privateKey,
      )
        .toString("base64")
        .replace(/=+$/, "");
      server.devices.get(owner.userId)![eligible.deviceId] = {
        ...keys,
        signatures: {
          [owner.userId]: {
            ...(signatures as Record<string, JsonObject>)[owner.userId],
            ["ed25519:" + publicKey]: encoded,
          },
        },
      };
      const pinned = { ...room, roomId: "!pinned:test", ownerSelfSigningKey: publicKey };
      server.rooms.set(pinned.roomId, pinned);
      const scoped = await outbound(pinned, text("signed recipients only"));
      const scopedEvent = wire(pinned.roomId, owner.userId, scoped);
      await receives([bridge, eligible], scopedEvent, text("signed recipients only"), true);
      assert.deepEqual(server.drain(second), []);
      await assert.rejects(run(fixture(second, "decrypt", { event: scopedEvent })));
      delete server.devices.get(owner.userId)![eligible.deviceId];

      const retryRoom = {
        ...room,
        roomId: retryRoomId,
        joinedUsers: [owner.userId, bridge.userId],
      };
      server.rooms.set(retryRoomId, retryRoom);
      server.faults.inject((req) => req.url.includes("/sendToDevice/"), dropReply, {
        phase: "after",
      });
      const shareCount = server.shares.size;
      await assert.rejects(outbound(retryRoom, text("share retry")));
      assert.equal(server.shares.size, shareCount + 1);
      const transaction = server.shareAttempts.at(-1);
      const ambiguous = { userId: "@ambiguous:test", deviceId: "AMBIGUOUS" };
      await run(fixture(ambiguous, "flush"));
      const claimRoom = {
        ...retryRoom,
        roomId: "!claim:test",
        expectedBridgeUserId: ambiguous.userId,
        joinedUsers: [...retryRoom.joinedUsers, ambiguous.userId],
      };
      server.rooms.set(claimRoom.roomId, claimRoom);
      server.faults.inject((req) => req.url.endsWith("/keys/claim"), dropReply, { phase: "after" });
      await assert.rejects(
        outbound(claimRoom, text("ambiguous claim")),
        /key claim requires reconciliation/,
      );
      const claimed = server.claims.length;

      await account.stop();
      account = await accounts.start(options);
      await call(account, "/wrong-device-cold");
      const reopened = await call<Profile>(account, "/open");
      assert.deepEqual(await call(account, "/identity"), identity);
      assert.ok(reopened.stats.idb.hydratedRecords > 0);
      await call(account, "/wrong-device");
      plaintext(await call(account, "/decrypt", incoming), text("before restart"), incoming);

      const retried = await outbound(retryRoom, text("share retry"));
      assert.equal(server.shareAttempts.at(-1), transaction);
      assert.equal(server.shares.size, shareCount + 1);
      await receives(
        [bridge, second],
        wire(retryRoomId, owner.userId, retried),
        text("share retry"),
        true,
      );
      await assert.rejects(
        outbound(claimRoom, text("ambiguous claim")),
        /key claim requires reconciliation/,
      );
      assert.equal(server.claims.length, claimed);

      const file = {
        msgtype: "m.file",
        body: "photo.png",
        file: {
          url: "mxc://test/fixture",
          v: "v2",
          key: { kty: "oct", k: "synthetic" },
          iv: "fixture",
          hashes: { sha256: "fixture" },
        },
      };
      const same = await outbound(room, file);
      assert.equal(sessionId(same), sessionId(first));
      await receives([bridge, second], wire(roomId, owner.userId, same), file, false);

      // Departure after the initial roster lookup fences both an already staged intent
      // and an in-flight encryption before it can share.
      const nextRoom = { ...room, joinedUsers: [owner.userId, bridge.userId] };
      server.faults.inject(
        (req) => req.url.endsWith("/keys/query"),
        (_request, response) => {
          server.rooms.set(roomId, nextRoom);
          return response!;
        },
        { phase: "after" },
      );
      const sharesBeforeLeave = server.shares.size;
      await assert.rejects(outbound(room, text("superseded")), /Stale Matrix outbound room policy/);
      assert.equal(server.shares.size, sharesBeforeLeave);
      await assert.rejects(
        call(account, "/current", { room, sessionId: sessionId(first) }),
        /Stale Matrix/,
      );

      const afterLeave = await outbound(nextRoom, text("after leave"));
      assert.notEqual(sessionId(afterLeave), sessionId(first));
      const afterLeaveEvent = wire(roomId, owner.userId, afterLeave);
      await receives([bridge, second], afterLeaveEvent, text("after leave"), true);
      assert.deepEqual(server.drain(departed), []);
      await assert.rejects(run(fixture(departed, "decrypt", { event: afterLeaveEvent })));

      await run(fixture(newBridge, "flush"));
      await call(account, "/receive", sync([], [bridge.userId]));
      const addedDevice = await outbound(nextRoom, text("new bridge device"));
      await receives(
        [bridge, newBridge, second],
        wire(roomId, owner.userId, addedDevice),
        text("new bridge device"),
        true,
      );
      delete server.devices.get(bridge.userId)![bridge.deviceId];
      await call(account, "/receive", sync([], [bridge.userId]));
      const afterDeviceChange = await outbound(nextRoom, text("after device change"));
      const finalEvent = wire(roomId, owner.userId, afterDeviceChange);
      assert.notEqual(sessionId(afterDeviceChange), sessionId(addedDevice));
      await receives([newBridge, second], finalEvent, text("after device change"), true);
      assert.deepEqual(server.drain(bridge), []);
      assert.deepEqual(server.drain(departed), []);
      assert.deepEqual(server.drain(unrelated), []);
      await assert.rejects(run(fixture(bridge, "decrypt", { event: finalEvent })));

      const noBridge = { ...nextRoom, joinedUsers: [owner.userId] };
      server.rooms.set(roomId, noBridge);
      await assert.rejects(
        outbound(noBridge, text("missing bridge")),
        /Invalid Matrix outbound room/,
      );
      server.rooms.set(roomId, nextRoom);

      const rotatedRoom = {
        ...nextRoom,
        rotationPeriodMessages: 1,
        historyVisibility: "invited" as const,
      };
      server.rooms.set(roomId, rotatedRoom);
      const rotated = await outbound(rotatedRoom, text("changed room policy"));
      assert.notEqual(sessionId(rotated), sessionId(afterDeviceChange));
      await receives(
        [newBridge, second],
        wire(roomId, owner.userId, rotated),
        text("changed room policy"),
        true,
      );
      const autoRotated = await outbound(rotatedRoom, text("message rotation"));
      assert.notEqual(sessionId(autoRotated), sessionId(rotated));
      await receives(
        [newBridge, second],
        wire(roomId, owner.userId, autoRotated),
        text("message rotation"),
        true,
      );

      assert.equal(await call(account, "/backup"), true);
      assert.equal(await call(account, "/backup"), false);
      const firstId = sessionId(first);
      const ownBackup = server.backups.get(roomId)?.get(firstId);
      assert.ok(ownBackup);
      assert.equal(ownBackup.first_message_index, 0);
      const recoveryDevice = { ...owner, deviceId: "RECOVERY" };
      assert.equal(
        await run(
          fixture(recoveryDevice, "restore", { ...backup, room: roomId, sessionId: firstId }),
        ),
        true,
      );
      await receives([recoveryDevice], firstEvent, text("outbound text"), false);

      // A device which arrives after the first event learns the existing room key at index 1.
      const lateRoom = "!late-index:test";
      type Shared = { share: BridgeKeyShare; event: JsonObject };
      const ownerDevices = server.devices.get(owner.userId)!;
      const savedDevice = ownerDevices[owner.deviceId];
      delete ownerDevices[owner.deviceId];
      const early = await run<Shared>(
        fixture(unrelated, "share", {
          room: lateRoom,
          target: second,
          content: text("before owner device joined"),
        }),
      );
      ownerDevices[owner.deviceId] = savedDevice;
      await run(fixture(unrelated, "receive", { slice: sync([], [owner.userId]) }));
      await run(fixture(unrelated, "flush"));
      const late = await run<Shared>(
        fixture(unrelated, "share", {
          room: lateRoom,
          content: text("after owner device joined"),
        }),
      );
      const lateSession = sessionId(early.event.content as JsonObject);
      assert.equal(sessionId(late.event.content as JsonObject), lateSession);
      await call(account, "/receive", sync(late.share.toDevice, [unrelated.userId]));
      plaintext(
        await call(account, "/decrypt", late.event),
        text("after owner device joined"),
        late.event,
      );
      assert.deepEqual(await call(account, "/decrypt", early.event), {
        kind: "missing_key",
        sessionId: lateSession,
      });
      const older = await run<{ session: JsonObject }>(
        fixture(unrelated, "export", {
          room: lateRoom,
          sessionId: lateSession,
          publicKey: backup.publicKey,
        }),
      );
      server.backups.set(lateRoom, new Map([[lateSession, older.session]]));
      assert.equal(
        await call(account, "/restore", { room: lateRoom, sessionId: lateSession }),
        true,
      );
      plaintext(
        await call(account, "/decrypt", early.event),
        text("before owner device joined"),
        early.event,
      );

      const now = Date.now();
      const agedAt = now - 8 * 86_400_000;
      const incomingId = sessionId(incoming.content as JsonObject);
      const recoverable = server.backups.get(roomId)?.get(incomingId);
      assert.ok(recoverable);
      server.backups.get(roomId)!.set(incomingId, { ...recoverable, first_message_index: 1234 });
      server.version = "wrong-version";
      assert.ok((await call<number>(account, "/outbound-count")) > 0);
      await call(account, "/age-keys", { at: agedAt });
      plaintext(
        await call(account, "/decrypt", late.event),
        text("after owner device joined"),
        late.event,
      );
      assert.deepEqual(
        await call(account, "/decrypt", { ...early.event, origin_server_ts: agedAt }),
        {
          kind: "invalid",
          reason: "retention_expired",
        },
      );
      const aged = await call<KeyRetentionStats>(account, "/prune", {
        now,
        protect: retryRoomId,
      });
      assert.ok(aged.protected > 0);
      assert.ok(aged.removed > 0, JSON.stringify(aged));
      assert.equal(await call(account, "/outbound-count"), 0);
      assert.deepEqual(await call(account, "/decrypt", incoming), {
        kind: "missing_key",
        sessionId: incomingId,
      });
      plaintext(
        await call(account, "/decrypt", late.event),
        text("after owner device joined"),
        late.event,
      );
      const afterPrune = await call<DecryptionResult>(account, "/decrypt", firstEvent);
      assert.deepEqual(afterPrune, { kind: "missing_key", sessionId: firstId });

      await account.stop();
      account = await accounts.start(options);
      assert.equal(await call(account, "/outbound-count"), 0);
      assert.deepEqual(await call(account, "/decrypt", firstEvent), afterPrune);
      assert.deepEqual(await call(account, "/decrypt", incoming), {
        kind: "missing_key",
        sessionId: incomingId,
      });
      plaintext(
        await call(account, "/decrypt", late.event),
        text("after owner device joined"),
        late.event,
      );
      server.version = backupVersion;
      assert.equal(await call(account, "/restore", { room: roomId, sessionId: firstId }), true);
      plaintext(await call(account, "/decrypt", firstEvent), text("outbound text"), firstEvent);
    } finally {
      await Promise.all([accounts.close(), peers.close(), http.close()]);
    }
  },
);

void test("profiles 2,400 rooms across real workerd cold opens", { timeout: 180_000 }, async () => {
  const server = new KeyServer();
  const http = await listenLocal(server.serve);
  const harness = await createWorkerdHarness();
  const profile = await createProfileConfig();
  const options = { configs: [profile.path], vars: { MATRIX_ORIGIN: http.origin }, readyTimeoutMs };
  try {
    let runtime = await harness.start(options);
    const fresh = await profileHeap(profile.inspector, () => call<Profile>(runtime, "/open"));
    const seeded = await profileHeap(profile.inspector, async () => {
      await call(runtime, "/flush");
      const slices: Profile[] = [];
      for (let i = 0; i < 2400; i += 400)
        slices.push(await call<Profile>(runtime, "/bulk", { from: i, to: i + 400 }));
      return slices;
    });
    const populated = seeded.result.at(-1)!;
    assert.equal(populated.inboundKeys, 2400);
    assert.equal(populated.stats.growthGuardReached, false);
    await runtime.stop();
    runtime = await harness.start(options);
    const cold = await profileHeap(profile.inspector, () => call<Profile>(runtime, "/open"));
    assert.equal(cold.result.stats.recordBytes, populated.stats.recordBytes);
    assert.ok(cold.result.stats.idb.hydratedRecords >= 2400);
    const peakHeapBytes = Math.max(fresh.peakHeapBytes, cold.peakHeapBytes, seeded.peakHeapBytes);
    const peakWasmBytes = Math.max(
      fresh.result.peakWasmBytes,
      cold.result.peakWasmBytes,
      ...seeded.result.map((slice) => slice.peakWasmBytes),
    );
    const peakBytes = peakHeapBytes + peakWasmBytes;
    assert.ok(peakBytes < 96 * MiB, JSON.stringify({ peakBytes, cold }));
    console.info(
      "workerd crypto profile",
      JSON.stringify({
        rooms: 2400,
        peakBytes,
        peakHeapBytes,
        peakWasmBytes,
        fresh: fresh.result,
        populated,
        cold: cold.result,
      }),
    );
  } finally {
    await Promise.all([harness.close(), http.close()]);
    await profile.close();
  }
});
