import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { test } from "node:test";
import type {
  InboxTool,
  JsonObject,
  MatrixSession,
  ToolInput,
  ToolOutput,
  ToolResult,
  UploadReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { maxDownloadBytes, maxUploadBytes } from "@-/ai.leonsilicon.services.beeper-media";
import {
  createWorkerdHarness,
  listenLocal,
  waitForAbort,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { createFakeHomeserver } from "@-/ai.leonsilicon.testing.matrix-homeserver";
import { bridgeUser, fakeWriter, plainRoom, roomId } from "./support.ts";
import { createProfileConfig, profileHeap } from "./workerd-profile.ts";

const mediaHeaders = { authorization: "Bearer fixture-media" };
const part = Buffer.alloc(256 * 1024, 239);
const key = Buffer.alloc(32, 7);
const iv = Buffer.alloc(16, 2);

function bytes(length: number, encrypted = false) {
  let remaining = length;
  const cipher = encrypted ? createCipheriv("aes-256-ctr", key, iv) : null;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!remaining) {
        cipher?.final();
        controller.close();
        return;
      }
      const chunk = part.subarray(0, Math.min(remaining, part.length));
      controller.enqueue(cipher ? cipher.update(chunk) : chunk);
      remaining -= chunk.length;
    },
  });
}

async function digest(stream: ReadableStream<Uint8Array>) {
  const hash = createHash("sha256");
  let length = 0;
  await stream.pipeTo(
    new WritableStream({
      write(chunk) {
        length += chunk.length;
        hash.update(chunk);
      },
    }),
  );
  return { hash: hash.digest("hex"), length };
}

function args(body: unknown) {
  return {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  };
}

async function json<T>(instance: WorkerdInstance, route: string, body?: unknown) {
  const response = await instance.fetch(
    instance.origin + route,
    body === undefined ? undefined : args(body),
  );
  if (!response.ok)
    assert.fail(
      "Fixture " + route + " failed: " + (await response.text()) + "\n" + instance.diagnostics(),
    );
  return (await response.json()) as T;
}

async function result<N extends InboxTool>(instance: WorkerdInstance, name: N, body: ToolInput[N]) {
  return json<ToolResult<ToolOutput[N]>>(instance, "/tool/" + name, body);
}
function ok<T>(response: ToolResult<T>) {
  assert.ok(response.ok, JSON.stringify(response));
  return response.value;
}

async function upload(instance: WorkerdInstance, length: number) {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    duplex: "half",
    headers: {
      ...mediaHeaders,
      "content-length": String(length),
      "content-type": "image/png",
      "x-beeper-filename": "test.png",
    },
    body: bytes(length),
  };
  const response = await instance.fetch(instance.origin + "/media/uploads", init);
  if (response.status !== 201) assert.fail("Upload failed: " + (await response.text()));
  return (await response.json()) as UploadReceipt;
}

test(
  "workerd repeats a reserved metadata PUT only for the exact current payload",
  { timeout: 70_000 },
  async (t) => {
    const firstPut = Promise.withResolvers<void>();
    const secondPut = Promise.withResolvers<void>();
    let attempts = 0;
    let record: JsonObject | undefined;
    const loopback = await listenLocal(async (request) => {
      if (!new URL(request.url).pathname.includes("/account_data/"))
        return new Response(null, { status: 404 });
      if (request.method === "GET")
        return record
          ? Response.json(record)
          : Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
      const value = (await request.json()) as JsonObject;
      attempts++;
      if (attempts === 1) {
        firstPut.resolve();
        return waitForAbort(request);
      }
      record = value;
      if (attempts === 2) {
        secondPut.resolve();
        return waitForAbort(request);
      }
      return Response.json({});
    });
    const harness = await createWorkerdHarness();
    const config = await createProfileConfig();
    t.after(async () => {
      await harness.close();
      await loopback.close();
      await config.close();
    });
    const options = {
      configs: [config.path],
      vars: { MATRIX_ORIGIN: loopback.origin },
      readyTimeoutMs: 35_000,
    };
    const target = {
      type: "ai.leonsilicon.linear.issue",
      roomId: plainRoom,
      expectedGeneration: 1,
      expectedDirectoryRevision: 2,
    };
    const update = { ...target, record: { state: "Done" } };
    let runtime = await harness.start(options);
    const before = json(runtime, "/metadata/write", update).catch(() => null);
    await Promise.race([
      firstPut.promise,
      before.then(() => assert.fail("Expected metadata dispatch")),
    ]);
    await runtime.stop();
    await before;
    runtime = await harness.start(options);
    assert.deepEqual(await json(runtime, "/metadata/read", target), {
      state: "missing",
      reservation: "present",
    });
    assert.equal(
      await json(runtime, "/metadata/write", { ...update, record: { state: "Stale" } }),
      "unknown",
    );
    assert.equal(
      await json(runtime, "/metadata/write", { ...update, expectedDirectoryRevision: 1 }),
      "unknown",
    );
    assert.equal(attempts, 1);
    const after = json(runtime, "/metadata/write", update).catch(() => null);
    await Promise.race([
      secondPut.promise,
      after.then(() => assert.fail("Expected exact PUT replay")),
    ]);
    await runtime.stop();
    await after;
    runtime = await harness.start(options);
    assert.equal(await json(runtime, "/metadata/write", update), "verified");
    assert.deepEqual(await json(runtime, "/metadata/read", target), {
      state: "found",
      record: { state: "Done" },
      reservation: "missing",
    });
    assert.equal(attempts, 2);
  },
);

test(
  "real workerd uses persistent crypto, freezes an ambiguous send, and streams full-sized R2 media",
  { timeout: 150_000 },
  async (t) => {
    const started = Promise.withResolvers<void>();
    const owner = { ...fakeWriter(), accessToken: "fixture-owner-token" };
    let server: ReturnType<typeof createFakeHomeserver>;
    let interrupted = false;
    const transcript: { path: string; body: unknown }[] = [];
    const loopback = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/full64") || path.endsWith("/oversized") || path.endsWith("/corrupt")) {
        const length = path.endsWith("/full64")
          ? maxDownloadBytes
          : path.endsWith("/oversized")
            ? maxDownloadBytes + 1
            : 32;
        assert.equal(request.headers.get("authorization"), "Bearer fixture-owner-token");
        return new Response(bytes(length, true));
      }
      if (path.includes("/send/")) {
        const wire: unknown = await request.clone().json();
        transcript.push({ path, body: wire });
        const handled = await server.handle(request);
        if (!interrupted) {
          interrupted = true;
          await handled.body?.cancel();
          started.resolve();
          return waitForAbort(request);
        }
        return handled;
      }
      return server.handle(request);
    });
    t.after(() => loopback.close());
    server = createFakeHomeserver({ session: { ...owner, homeserver: loopback.origin } });
    server.addRoom(roomId, {
      members: [bridgeUser],
      bridgeBot: bridgeUser,
      encrypted: true,
      sendStatus: "SUCCESS",
    });
    server.addRoom(plainRoom);
    const bridge = server.addDevice({ userId: bridgeUser, deviceId: "TESTBRIDGE" });
    const secondOwner = server.addDevice({ userId: owner.userId, deviceId: "TESTOWNER2" });
    server.injectTimelineEvent(roomId, {
      type: "m.room.message",
      sender: bridgeUser,
      content: { msgtype: "m.text", body: "hello" },
      event_id: "$target",
    });

    const harness = await createWorkerdHarness();
    const accountConfig = await createProfileConfig();
    t.after(async () => {
      await harness.close();
      await accountConfig.close();
    });
    const vars = { MATRIX_ORIGIN: loopback.origin };
    const options = { configs: [accountConfig.path], vars, readyTimeoutMs: 35_000 };
    const first = await harness.start(options);
    await json(first, "/flush");
    await json(first, "/peer/flush", { who: bridge });
    await json(first, "/peer/flush", { who: secondOwner });

    const message = {
      room_id: roomId,
      text: "héllo 👍",
      idempotency_key: "lost-response",
      reply_to: "$target",
    };
    const incomplete = result(first, "send_message", message).catch(() => null);
    await Promise.race([
      started.promise,
      incomplete.then((value) => assert.fail("PUT did not arrive: " + JSON.stringify(value))),
    ]);
    assert.equal(server.sends.length, 1);
    const decodeOnPeer = async (
      instance: WorkerdInstance,
      who: MatrixSession,
      send = server.sends[0],
    ) =>
      json<{ kind: string; message?: { body: JsonObject } }>(instance, "/peer/decrypt", {
        who,
        event: {
          type: send.type,
          content: send.content,
          room_id: send.roomId,
          event_id: send.eventId,
          sender: send.sender,
          origin_server_ts: 1795000000000,
        },
      });
    for (const peer of [bridge, secondOwner]) {
      const decoded = await decodeOnPeer(first, peer);
      assert.equal(decoded.kind, "message");
      assert.equal(decoded.message?.body.body, message.text);
    }
    await first.stop();
    await incomplete;
    const restarted = await harness.start(options);
    const [sent, repeat] = await Promise.all([
      result(restarted, "send_message", message),
      result(restarted, "send_message", message),
    ]);
    assert.equal(ok(sent).event_id, ok(repeat).event_id);
    assert.ok(ok(sent).resent_after_unknown || ok(repeat).resent_after_unknown);
    assert.notEqual(ok(sent).deduplicated, ok(repeat).deduplicated);
    assert.equal(ok(sent).reply_linked, true);
    assert.equal(ok(sent).text_matches, true);
    assert.equal(ok(sent).bridge_status.status, "SUCCESS");
    assert.equal(server.sends.length, 1);
    assert.deepEqual(transcript[0], transcript[1]);
    assert.equal(server.sends[0].type, "m.room.encrypted");
    const reaction = ok(
      await result(restarted, "send_reaction", { room_id: roomId, event_id: "$target", key: "👍" }),
    );
    assert.equal(reaction.bridge_status.status, "SUCCESS");
    assert.deepEqual(server.sends[1].content, {
      "m.relates_to": { rel_type: "m.annotation", event_id: "$target", key: "👍" },
    });
    assert.equal(server.sends[1].type, "m.reaction");

    server.signOut(bridge);
    server.signOut(secondOwner);
    const newBridge = server.addDevice({ userId: bridgeUser, deviceId: "NEWTESTBRIDGE" });
    const newSecondOwner = server.addDevice({ userId: owner.userId, deviceId: "NEWTESTOWNER2" });
    for (const peer of [newBridge, newSecondOwner])
      await json(restarted, "/peer/flush", { who: peer });
    const small = await upload(restarted, 65_537);
    const file = ok(
      await result(restarted, "send_file", {
        room_id: roomId,
        upload_id: small.upload_id,
        caption: "caption",
        send_as: "file",
      }),
    );
    assert.deepEqual(file.round_trip, { bytes: 65_537, sha256_matches: true });
    for (const peer of [newBridge, newSecondOwner]) {
      const decoded = await decodeOnPeer(restarted, peer, server.sends[2]);
      assert.equal(decoded.kind, "message");
      assert.equal(decoded.message?.body.msgtype, "m.file");
      assert.equal(decoded.message?.body.body, "caption");
      assert.ok(decoded.message?.body.file);
    }

    for (let from = 0; from < 2_400; from += 400) {
      const who = server.addDevice({ userId: "@bulk:example.test", deviceId: "BULK" + from });
      await json(restarted, "/bulk", { from, to: from + 400, who });
    }

    const expected = await digest(bytes(maxDownloadBytes, true));
    const encryptedFile = {
      url: "mxc://example.test/full64",
      v: "v2",
      iv: iv.toString("base64"),
      key: { kty: "oct", alg: "A256CTR", k: key.toString("base64url") },
      hashes: { sha256: Buffer.from(expected.hash, "hex").toString("base64") },
    };
    for (const mediaId of ["full64", "corrupt", "oversized"]) {
      server.injectTimelineEvent(plainRoom, {
        type: "m.room.message",
        sender: owner.userId,
        event_id: "$" + mediaId,
        content: {
          msgtype: "m.file",
          body: "file.bin",
          file: { ...encryptedFile, url: "mxc://example.test/" + mediaId },
        },
      });
    }

    const { peakHeapBytes } = await profileHeap(accountConfig.inspector, async () => {
      const fullFile = await upload(restarted, maxUploadBytes);
      const sentFile = ok(
        await result(restarted, "send_file", {
          room_id: roomId,
          upload_id: fullFile.upload_id,
          idempotency_key: "full-upload",
        }),
      );
      assert.equal(sentFile.sent_attachment?.encrypted, true);
      assert.equal(sentFile.file.bytes, maxUploadBytes);
      assert.equal(sentFile.round_trip, undefined);
      const downloaded = ok(
        await result(restarted, "download_attachment", { room_id: plainRoom, event_id: "$full64" }),
      );
      const grants = { ...mediaHeaders, "x-beeper-download-grant": downloaded.download_grant };
      const url = restarted.origin + "/media/downloads/" + downloaded.download_id;
      assert.equal((await restarted.fetch(url, { headers: mediaHeaders })).status, 404);
      const response = await restarted.fetch(url, { headers: grants });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-length"), String(maxDownloadBytes));
      assert.ok(response.body);
      const check = await digest(response.body);
      assert.equal(check.length, maxDownloadBytes);
      assert.equal(check.hash, downloaded.sha256);
      assert.equal(check.hash, (await digest(bytes(maxDownloadBytes))).hash);
      const corrupt = await result(restarted, "download_attachment", {
        room_id: plainRoom,
        event_id: "$corrupt",
      });
      assert.ok(!corrupt.ok && corrupt.error.code === "unavailable");
      const oversized = await result(restarted, "download_attachment", {
        room_id: plainRoom,
        event_id: "$oversized",
      });
      assert.ok(!oversized.ok && oversized.error.code === "too_large");
    });
    const profile = await json<{ wasmMemoryBytes: number; records: number }>(restarted, "/profile");
    assert.ok(profile.records >= 4_800, JSON.stringify(profile));
    const combined = peakHeapBytes + profile.wasmMemoryBytes;
    t.diagnostic(
      "2,400-room crypto + inbox/R2 workerd V8 heap and wasm peak: " +
        (combined / 1024 ** 2).toFixed(2) +
        " MiB",
    );
    assert.ok(combined < 128 * 1024 * 1024, "combined V8 heap and wasm exceeded isolate budget");
  },
);
