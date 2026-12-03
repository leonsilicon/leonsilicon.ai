import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { test } from "node:test";
import {
  hasConfirmedRedaction,
  type MatrixEnvelope,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createMatrixClient,
  createPushKeyCheck,
  MatrixAbortError,
  MatrixError,
  MatrixJsonError,
  MatrixTimeoutError,
  MatrixUnknownTokenError,
  matrixNotify,
  NOTIFY_PATH,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { createFakeHomeserver } from "#homeserver";

const roomId = "!room:example.test";
const otherRoomId = "!other:example.test";
const alice = "@alice:example.test";
const bridge = "@bridge:example.test";
const api = "/_matrix/client/v3";
const roomPath = api + "/rooms/" + encodeURIComponent(roomId);

test("exposes sanitized rate limits, timeout, cancellation and sign-out without retrying", async () => {
  const server = createFakeHomeserver();
  const whoami = api + "/account/whoami";
  let requests = 0;
  const client = createMatrixClient(server.session, {
    fetch: (input, init) => {
      requests++;
      return server.fetch(input, init);
    },
    requestTimeoutMs: 150,
  });
  server.injectFault(whoami, { kind: "rate_limit", retryAfterMs: 25 });
  await assert.rejects(client.whoami(), {
    status: 429,
    errcode: "M_LIMIT_EXCEEDED",
    retryAfterMs: 25,
  });
  assert.equal(requests, 1);
  assert.deepEqual(await client.whoami(), {
    user_id: server.session.userId,
    device_id: server.session.deviceId,
  });

  server.injectFault(whoami, {
    kind: "reply",
    response: () =>
      Response.json(
        { errcode: "M_LIMIT_EXCEEDED", error: "Rejected " + server.session.accessToken },
        { status: 429, headers: { "retry-after": "9" } },
      ),
  });
  await assert.rejects(client.whoami(), { message: "Matrix returned HTTP 429.", retryAfter: "9" });
  server.injectFault(whoami, { kind: "hang" });
  await assert.rejects(client.whoami(), MatrixTimeoutError);
  server.injectFault(whoami, { kind: "drop" });
  await assert.rejects(client.whoami(), {
    name: "MatrixError",
    message: "The Matrix transport failed.",
  });
  server.injectFault(whoami, { kind: "hang" });
  const abort = new AbortController();
  const request = client.request("GET", whoami, undefined, abort.signal);
  abort.abort();
  await assert.rejects(request, MatrixAbortError);
  const ignoredSignal = createMatrixClient(server.session, {
    fetch: () => new Promise(() => {}),
    requestTimeoutMs: 15,
  });
  await assert.rejects(ignoredSignal.whoami(), MatrixTimeoutError);
  await assert.rejects(client.request("GET", "//elsewhere.example.test"), MatrixError);
  await assert.rejects(client.request("GET", "https://elsewhere.example.test"), MatrixError);
  await assert.rejects(client.request("GET", roomPath + "/state"), MatrixError);
  server.signOut();
  await assert.rejects(client.whoami(), MatrixUnknownTokenError);
  await assert.rejects(
    client.sync({}, () => {}),
    { status: 401, errcode: "M_UNKNOWN_TOKEN" },
  );
});

test("reads membership, direct room state, and context, and reads edits only in the room timeline", async () => {
  const server = createFakeHomeserver({ syncWire: { chunkSize: 3, seed: 4 } });
  server.addRoom(roomId, {
    name: "Family",
    members: [alice],
    encrypted: true,
    historyVisibility: "shared",
  });
  server.addRoom(otherRoomId);
  server.injectTimelineEvent(roomId, {
    type: "m.room.member",
    sender: alice,
    state_key: alice,
    content: { membership: "join", displayname: "Alice" },
  });
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const party = await client.joinedMembers(roomId);
  assert.deepEqual(Object.keys(party).sort(), [server.session.userId, alice].sort());
  assert.equal(party[alice].display_name, "Alice");
  assert.deepEqual(await client.joinedRooms(), [roomId, otherRoomId]);
  assert.deepEqual(await client.profile(alice), { displayname: "Alice" });
  const allState: MatrixEnvelope[] = [];
  assert.equal(
    (
      await client.roomState(roomId, (event) => {
        allState.push(event);
      })
    ).records,
    allState.length,
  );
  assert.ok(
    allState.some((event) => event.outerType === "m.room.encryption" && event.stateKey === ""),
  );
  assert.deepEqual(await client.roomStateEvent(roomId, "m.room.history_visibility"), {
    history_visibility: "shared",
  });
  await assert.rejects(client.roomStateEvent(otherRoomId, "m.room.encryption"), { status: 404 });

  // The Go ListMessages page observes edits beside the original. Beeper exposes neither edit bundles nor relations.
  const sent = await client.sendEvent(roomId, "m.room.encrypted", "initial", {
    algorithm: "m.megolm.v1.aes-sha2",
    ciphertext: "fixture",
  });
  const replacement = await client.sendEvent(roomId, "m.room.message", "edit", {
    msgtype: "m.text",
    body: "updated",
    "m.relates_to": { rel_type: "m.replace", event_id: sent.eventId },
  });
  const read = await client.event(roomId, sent.eventId);
  assert.deepEqual(Object.keys(read.unsigned ?? {}).sort(), [
    "com.beeper.hs.order",
    "transaction_id",
  ]);
  const context = await client.context(roomId, sent.eventId);
  assert.equal(context.event.eventId, sent.eventId);
  assert.equal(context.after[0].eventId, replacement.eventId);
  const history = await client.messages(roomId, { limit: 2 });
  assert.deepEqual(
    history.events.map((event) => event.eventId),
    [replacement.eventId, sent.eventId],
  );
  const forward = await client.messages(roomId, {
    direction: "forward",
    from: history.end,
    limit: 10,
  });
  assert.ok(forward.events.some((event) => event.eventId === replacement.eventId));
  await assert.rejects(client.messages(roomId, { direction: "forward" }), MatrixError);
  await assert.rejects(client.event(otherRoomId, sent.eventId), { status: 404 });
  for (const version of ["v1", "unstable"]) {
    const base = "/_matrix/client/" + version + "/rooms/" + encodeURIComponent(roomId);
    for (const suffix of [
      "/relations/" + encodeURIComponent(sent.eventId) + "/m.replace",
      "/threads",
    ]) {
      await assert.rejects(client.request("GET", base + suffix), {
        status: 403,
        errcode: "M_FORBIDDEN",
      });
    }
  }

  const eventPath = roomPath + "/event/" + encodeURIComponent(sent.eventId);
  const content = {
    sender: alice,
    type: "m.room.message",
    origin_server_ts: 0,
    event_id: sent.eventId,
    content: {},
  };
  server.injectFault(eventPath, { kind: "reply", response: () => Response.json(content) });
  assert.equal((await client.event(roomId, sent.eventId)).roomId, roomId);
  for (const override of [{ room_id: otherRoomId }, { event_id: "$other" }]) {
    server.injectFault(eventPath, {
      kind: "reply",
      response: () => Response.json({ ...content, ...override }),
    });
    await assert.rejects(client.event(roomId, sent.eventId), MatrixJsonError);
  }

  const baseline = await client.sync({}, () => {});
  server.injectTimelineEvent(roomId, {
    type: "m.room.member",
    sender: server.session.userId,
    state_key: server.session.userId,
    content: { membership: "leave" },
  });
  const left: string[] = [];
  await client.sync({ since: baseline.nextBatch }, (record) => {
    if (record.kind === "room" && record.membership === "leave") left.push(record.roomId);
  });
  assert.deepEqual(left, [roomId]);
  assert.deepEqual(await client.joinedRooms(), [otherRoomId]);
  await assert.rejects(client.joinedMembers(roomId), { status: 403 });
});

test("reuses a committed send after an ambiguous PUT and scopes transactions and bridge receipts", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId, { bridge: { bridgebot: bridge }, bridgeBot: bridge });
  server.addRoom(otherRoomId);
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const same = createMatrixClient(server.session, { fetch: server.fetch });
  const second = createMatrixClient(
    server.addDevice({ userId: server.session.userId, deviceId: "SECOND" }),
    { fetch: server.fetch },
  );
  const encrypted = { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "frozen" };
  const txn = "one /#? txn";
  server.injectFault((request) => request.method === "PUT", { kind: "drop" }, 1, "after");
  await assert.rejects(client.sendEvent(roomId, "m.room.encrypted", txn, encrypted), MatrixError);
  const receipt = await same.sendEvent(roomId, "m.room.encrypted", txn, encrypted);
  assert.equal(
    (
      await client.sendEvent(roomId, "m.room.encrypted", txn, {
        ...encrypted,
        ciphertext: "ignored",
      })
    ).eventId,
    receipt.eventId,
  );
  assert.deepEqual(
    server.sends.map(({ content }) => content),
    [encrypted],
  );
  assert.equal((await second.event(roomId, receipt.eventId)).unsigned?.transaction_id, undefined);
  assert.equal((await same.event(roomId, receipt.eventId)).unsigned?.transaction_id, txn);

  const annotation = {
    "m.relates_to": { rel_type: "m.annotation", event_id: receipt.eventId, key: "👍" },
  };
  assert.notEqual(
    (await second.sendEvent(roomId, "m.room.encrypted", txn, encrypted)).eventId,
    receipt.eventId,
  );
  assert.notEqual(
    (await same.sendEvent(otherRoomId, "m.room.encrypted", txn, encrypted)).eventId,
    receipt.eventId,
  );
  assert.notEqual(
    (await same.sendEvent(roomId, "m.reaction", txn, annotation)).eventId,
    receipt.eventId,
  );
  assert.equal(server.sends.length, 4);
  assert.deepEqual(server.sends.at(-1)?.content, annotation);
  server.injectTimelineEvent(roomId, {
    type: "com.beeper.message_send_status",
    sender: alice,
    content: { status: "FORGED", "m.relates_to": { event_id: receipt.eventId } },
  });
  assert.equal(
    (await client.bridgeStatus(roomId, bridge, receipt.eventId)).receipt?.status,
    "SUCCESS",
  );
  assert.equal((await client.bridgeStatus(roomId, bridge, "$different")).receipt, null);
  assert.equal((await client.bridgeStatus(otherRoomId, bridge, receipt.eventId)).receipt, null);
  server.setSendStatus(roomId, "FAIL_PERMANENT");
  const next = await client.sendEvent(roomId, "m.room.encrypted", "next", encrypted);
  assert.equal(
    (await client.bridgeStatus(roomId, bridge, next.eventId)).receipt?.status,
    "FAIL_PERMANENT",
  );
});

test("validates server redaction evidence and retries the same authorized redaction once", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId, {
    members: [alice],
    powerLevels: { redact: 50, users: { [server.session.userId]: 50 } },
    redactionStatus: "SUCCESS",
    bridgeBot: bridge,
  });
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const guest = createMatrixClient(server.addDevice({ userId: alice, deviceId: "ALICE" }), {
    fetch: server.fetch,
  });
  const own = await client.sendEvent(roomId, "m.room.message", "protected", {});
  await assert.rejects(guest.redact(roomId, own.eventId, "denied"), { status: 403 });
  const target = await guest.sendEvent(roomId, "m.room.message", "target", { body: "fixture" });
  const [first, duplicate] = await Promise.all([
    client.redact(roomId, target.eventId, "redact /#?"),
    client.redact(roomId, target.eventId, "redact /#?"),
  ]);
  assert.deepEqual(first, duplicate);
  assert.equal(server.redactions.length, 1);
  const redaction = await client.event(roomId, first.event_id);
  const targetRead = await client.event(roomId, target.eventId);
  assert.equal(hasConfirmedRedaction(redaction, targetRead), true);
  assert.equal(
    (await client.bridgeStatus(roomId, bridge, first.event_id)).receipt?.status,
    "SUCCESS",
  );
});

test("verifies all Go account-data scopes by GET after lost PUT replies", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId);
  server.addRoom(otherRoomId);
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const record = { id: "fixture", map: { a: true, b: 4 } };
  // Go inbox/publish.go uses exactly these scopes.
  const cases = [
    ["ai.leonsilicon.linear.issue", roomId],
    ["ai.leonsilicon.linear.project", roomId],
    ["ai.leonsilicon.linear.project_visibility", undefined],
  ] as const;
  for (const [type, room] of cases) {
    assert.equal(await client.matchesAccountData(type, record, room), false);
    server.injectFault((request) => request.method === "PUT", { kind: "drop" }, 1, "after");
    await assert.rejects(client.putAccountData(type, record, room), MatrixError);
    assert.equal(
      await client.matchesAccountData(type, { map: { b: 4, a: true }, id: "fixture" }, room),
      true,
    );
    assert.equal(await client.matchesAccountData(type, record, otherRoomId), false);
  }
});

test("streams binary media through authenticated MXC media routes with enforced lengths", async () => {
  const server = createFakeHomeserver();
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const payload = new Uint8Array([1, 2, 3, 4, 255, 254]);
  const upload = () => ({
    size: payload.length,
    contentType: "application/octet-stream",
    filename: "猫.png",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 2));
        controller.enqueue(payload.subarray(2));
        controller.close();
      },
    }),
  });
  const mxc = await client.uploadMedia(upload());
  const allocated = await client.createMedia();
  assert.equal(await client.uploadMedia(upload(), allocated), allocated);
  await assert.rejects(client.uploadMedia(upload(), allocated), { status: 409 });
  for (const uri of [mxc, allocated]) {
    assert.deepEqual(
      await client.downloadMedia(uri, async ({ body, contentType, contentLength }) => {
        assert.equal(contentType, "application/octet-stream");
        assert.equal(contentLength, payload.length);
        return new Uint8Array(await new Response(body).arrayBuffer());
      }),
      payload,
    );
  }
  const collect = async ({ body }: { body: ReadableStream<Uint8Array> }) =>
    new Response(body).arrayBuffer();
  await assert.rejects(
    client.downloadMedia(mxc, collect, { maxBytes: payload.length - 1 }),
    MatrixJsonError,
  );
  server.injectFault(/\/media\/download\//, {
    kind: "reply",
    response: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(payload);
            controller.close();
          },
        }),
      ),
  });
  await assert.rejects(
    client.downloadMedia(mxc, collect, { maxBytes: payload.length - 1 }),
    MatrixJsonError,
  );
  await assert.rejects(client.uploadMedia({ ...upload(), size: payload.length + 1 }), MatrixError);
  assert.throws(
    () => client.downloadMedia("https://unrelated.example.test/media", collect),
    MatrixError,
  );
});

test("appends pushers, authenticates rotating keys and reserves only message wakes", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId, { members: [alice] });
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const check = await createPushKeyCheck("inbox", ["active", "previous"], timingSafeEqual);
  const url = "https://worker.example.test" + NOTIFY_PATH;
  const hints: Array<{ roomId: string; eventId: string }> = [];
  let available = true;
  const gateway: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, url);
    return matrixNotify(request, check, async (hint) => {
      if (!available) throw new Error("wake reservation failed");
      hints.push(hint);
    });
  };
  const pusher = {
    app_id: "inbox",
    pushkey: "active",
    app_display_name: "Inbox",
    device_display_name: "Test",
    lang: "en",
    data: { url },
  };
  await client.setPusher({ ...pusher, app_id: "existing", pushkey: "unrecognized" });
  await client.setPusher({ ...pusher, app_id: "staged", pushkey: "previous" });
  await client.setPusher(pusher);
  assert.equal((await client.listPushers()).length, 3);
  const [count] = await server.fireCountsPush(gateway);
  assert.deepEqual(await count.json(), { rejected: ["unrecognized"] });
  assert.deepEqual(hints, []);
  assert.deepEqual(
    (await client.listPushers()).map((row) => row.pushkey),
    ["previous", "active"],
  );

  const remote = server.injectTimelineEvent(roomId, {
    type: "m.room.message",
    sender: alice,
    content: { body: "remote" },
  });
  const own = server.injectTimelineEvent(roomId, {
    type: "m.room.message",
    sender: server.session.userId,
    content: { body: "own" },
  });
  assert.deepEqual(await server.firePush(roomId, own.event_id, gateway), []);
  server.muteRoom(roomId);
  assert.deepEqual(await server.firePush(roomId, remote.event_id, gateway), []);
  server.muteRoom(roomId, false);
  available = false;
  assert.equal((await server.firePush(roomId, remote.event_id, gateway))[0].status, 503);
  available = true;
  assert.equal((await server.firePush(roomId, remote.event_id, gateway))[0].status, 200);
  assert.equal((await server.firePush(roomId, remote.event_id, gateway))[0].status, 200);
  assert.deepEqual(
    hints,
    Array.from({ length: 2 }, () => ({ roomId, eventId: remote.event_id })),
  );

  const push = (data: unknown) =>
    gateway(url, {
      method: "POST",
      body: JSON.stringify({ notification: data }),
    });
  assert.equal((await push({ event_id: 9, devices: [] })).status, 400);
  assert.equal((await push({ padding: "x".repeat(32768), devices: [] })).status, 413);
  assert.equal((await push({ devices: Array.from({ length: 33 }, () => ({})) })).status, 413);
  await client.deletePusher("inbox", "active");
  assert.deepEqual(
    (await client.listPushers()).map((row) => row.pushkey),
    ["previous"],
  );
});
