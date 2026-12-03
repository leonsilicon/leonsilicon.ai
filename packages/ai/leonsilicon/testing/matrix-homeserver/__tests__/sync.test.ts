import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMatrixClient,
  matrixSyncFilter,
  syncFilterVersion,
  MatrixJsonError,
  MatrixError,
  MatrixTimeoutError,
  type MatrixClient,
  type SyncOptions,
  type SyncRecord,
  type StageSyncRecord,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { listenLocal, offlineFetch } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { createFakeHomeserver, type FakeHomeserver } from "#homeserver";

const api = "/_matrix/client/v3";
const alice = "@alice:example.test";
const roomId = "!dm:x";
const another = "!group:x";

function message(server: FakeHomeserver, room: string, body: string, sender = alice) {
  return server.injectTimelineEvent(room, {
    type: "m.room.message",
    sender,
    content: { msgtype: "m.text", body },
  });
}

async function sync(client: MatrixClient, options: SyncOptions = {}) {
  const rows: SyncRecord[] = [];
  const result = await client.sync(options, (record) => {
    rows.push(record);
  });
  return { ...result, rows };
}

test("versioned zero-timeout filters retain all rooms, Go directory state, room tags and push policy", async () => {
  const server = createFakeHomeserver({
    syncWire: { chunkSize: 1, roomsFirst: true, omitEmpty: true },
  });
  server.addRoom(roomId, {
    bridge: { protocol: { id: "whatsapp", displayname: "WhatsApp" } },
    summary: { "m.heroes": ["@sam:x"], "m.joined_member_count": 3 },
  });
  server.addRoom(another, { name: "Family", summary: { "m.joined_member_count": 5 } });
  server.addRoom("!gone:x");
  server.injectTimelineEvent("!gone:x", {
    type: "m.room.member",
    sender: server.session.userId,
    state_key: server.session.userId,
    content: { membership: "leave" },
  });
  const encrypted = server.injectTimelineEvent(roomId, {
    type: "m.room.encrypted",
    sender: "@sam:x",
    origin_server_ts: 5,
    content: {},
  });
  const body = 'UTF-8: 😀 猫 \\ " \u0001';
  const second = message(server, another, body);
  // Go inbox.TestSnapshotIsReadRoomByRoomWithDirectChatsListedLast and TestMutedChatsComeFromPushRules.
  server.setAccountData("m.direct", { "@sam:x": [roomId] });
  const push = {
    global: {
      room: [
        { rule_id: "!muted:x", actions: [], enabled: true },
        { rule_id: "!dont:x", actions: ["dont_notify"] },
        { rule_id: "!loud:x", actions: ["notify", { set_tweak: "sound" }] },
        { rule_id: "!off:x", actions: [], enabled: false },
      ],
    },
  };
  server.setAccountData("m.push_rules", push);
  server.setAccountData("m.ignored", { noise: true });
  server.setRoomAccountData(roomId, "m.tag", { tags: { "m.favourite": {} } });

  const queries: URLSearchParams[] = [];
  const client = createMatrixClient(server.session, {
    userAgent: "offline-test",
    fetch: (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.headers.get("authorization"), "Bearer " + server.session.accessToken);
      assert.equal(request.headers.get("user-agent"), "offline-test");
      const url = new URL(request.url);
      if (url.pathname.endsWith("/sync")) queries.push(url.searchParams);
      return server.handle(request);
    },
  });
  const first = await sync(client);
  assert.deepEqual(await client.pushRules(), push);
  assert.equal(first.filterVersion, syncFilterVersion);
  const query = queries[0];
  assert.equal(query.get("timeout"), "0");
  assert.equal(query.get("set_presence"), "offline");
  assert.equal(query.has("since"), false);
  assert.deepEqual(JSON.parse(query.get("filter")!), matrixSyncFilter("bootstrap"));
  assert.deepEqual(
    first.rows.filter((r) => r.kind === "room").map((r) => r.roomId),
    [roomId, another],
  );
  assert.deepEqual(
    first.rows.flatMap((r) => (r.kind === "timeline" ? [r.event.eventId] : [])),
    [encrypted.event_id, second.event_id],
  );
  const timeline = first.rows.filter((r) => r.kind === "timeline");
  assert.equal(timeline.find((r) => r.roomId === roomId)?.event.originServerTs, 5);
  assert.equal(timeline.find((r) => r.roomId === another)?.event.content.body, body);
  assert.deepEqual(
    first.rows.filter((r) => r.kind === "account_data"),
    [
      {
        kind: "account_data",
        roomId,
        event: { type: "m.tag", content: { tags: { "m.favourite": {} } } },
      },
      { kind: "account_data", event: { type: "m.direct", content: { "@sam:x": [roomId] } } },
      { kind: "account_data", event: { type: "m.push_rules", content: push } },
    ],
  );
  assert.ok(
    first.rows.findIndex((r) => r.kind === "room") <
      first.rows.findIndex((r) => r.kind === "account_data" && !r.roomId),
  );
  const filter = matrixSyncFilter("directory") as {
    account_data: unknown;
    room: { state: { types: string[] }; timeline: unknown; account_data: unknown };
  };
  assert.deepEqual(filter.account_data, { types: ["m.direct"] });
  assert.deepEqual(filter.room.account_data, { types: ["m.tag"] });
  assert.deepEqual(filter.room.timeline, { limit: 1, lazy_load_members: true });
  assert.equal(filter.room.state.types.length, 7);

  await sync(client, { mode: "directory" });
  const incremental = await sync(client, { since: first.nextBatch, roomIds: [another] });
  assert.equal(queries[1].has("since"), false);
  assert.equal(queries[2].get("since"), first.nextBatch);
  assert.deepEqual(
    JSON.parse(queries[2].get("filter")!),
    matrixSyncFilter("incremental", [another]),
  );
  assert.equal(
    incremental.rows.some((r) => r.kind === "room"),
    false,
  );
  server.expireSyncCursor(incremental.nextBatch);
  await assert.rejects(sync(client, { since: incremental.nextBatch }), {
    status: 400,
    errcode: "M_UNKNOWN_POS",
  });
});

test(
  "streams over 25 MiB and 2,401 rooms through the reusable loopback HTTP fake",
  { timeout: 20_000 },
  async (t) => {
    let handle!: FakeHomeserver["handle"];
    const local = await listenLocal((request) => handle(request));
    t.after(() => local.close());
    const server = createFakeHomeserver({
      session: { homeserver: local.origin },
      syncWire: { seed: 23, chunkSize: 8192, roomsFirst: true, omitEmpty: true },
    });
    handle = server.handle;
    const count = 2401;
    const text = "𠮷".repeat(2800);
    for (let index = 0; index < count; index++) {
      const id = "!room-" + index + ":example.test";
      server.addRoom(id, { name: "Room " + index });
      message(server, id, text);
    }
    server.setAccountData("m.direct", { [alice]: ["!room-2400:example.test"] });
    let bytesPulled = 0;
    const transport = offlineFetch(new Map(), { loopbackOrigins: [local.origin] });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const raw = await transport(input, init);
      assert.ok(raw.body);
      const body = raw.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytesPulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(body, { status: raw.status, headers: raw.headers });
    };
    const client = createMatrixClient(server.session, { fetch });
    let rooms = 0;
    let timeline = 0;
    const completed = await client.sync({}, (record) => {
      if (record.kind === "room") {
        if (++rooms === 1) assert.ok(bytesPulled < 512 * 1024);
      }
      if (record.kind === "timeline") {
        assert.equal(record.event.content.body, text);
        timeline++;
      }
      if (record.kind === "account_data") assert.equal(rooms, count);
    });
    assert.ok(completed.bytes > 25 * 1024 * 1024);
    assert.equal(completed.bytes, bytesPulled);
    assert.equal(rooms, count);
    assert.equal(timeline, count);
  },
);

test("walks a multi-page limited gap oldest-first with opaque boundaries", async () => {
  const server = createFakeHomeserver();
  server.addRoom(roomId);
  server.addRoom(another);
  const before = message(server, roomId, "already covered");
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const first = await sync(client);
  const change = server.injectTimelineEvent(roomId, {
    type: "m.room.name",
    sender: alice,
    state_key: "",
    content: { name: "Changed" },
  });
  const expected = [
    change,
    ...Array.from({ length: 72 }, (_, index) => {
      message(server, another, "interleaved");
      return message(server, roomId, String(index));
    }),
  ];
  const next = await sync(client, { since: first.nextBatch });
  assert.equal(
    next.rows.some((r) => r.kind === "timeline_limited" && r.roomId === roomId && r.limited),
    true,
  );
  const prev = next.rows.find((r) => r.kind === "timeline_prev_batch" && r.roomId === roomId);
  assert.ok(prev?.kind === "timeline_prev_batch");
  const continued = new Set<string>();
  const backfilled: string[] = [];
  let from = prev.prevBatch;
  for (let index = 0; index < 5; index++) {
    const page = await client.gapPage({
      roomId,
      from,
      to: first.nextBatch,
      seen: continued,
      limit: 5,
    });
    backfilled.push(...page.events.map((e) => e.eventId));
    if (page.kind === "complete") {
      assert.equal(page.boundary, "token");
      break;
    }
    assert.equal(page.kind, "continue");
    continued.add(from);
    if (page.kind === "continue") from = page.from;
  }
  const timeline = next.rows.flatMap((r) =>
    r.kind === "timeline" && r.roomId === roomId ? [r.event.eventId] : [],
  );
  assert.deepEqual(
    [...backfilled.reverse(), ...timeline],
    expected.map((e) => e.event_id),
  );
  assert.ok(
    (await client.messages(roomId, { from: prev.prevBatch, limit: 100 })).events.some(
      (e) => e.eventId === before.event_id,
    ),
  );

  const path = api + "/rooms/" + encodeURIComponent(roomId) + "/messages";
  function reply(body: unknown) {
    server.injectFault(path, { kind: "reply", response: () => Response.json(body) });
  }
  const request = { roomId, from: "p?&/=", to: "s?&/=" };
  reply({ chunk: [], start: request.from });
  assert.deepEqual(await client.gapPage(request), {
    kind: "blocked",
    events: [],
    reason: "missing_boundary",
  });
  reply({ chunk: [], start: request.from, end: request.from });
  assert.deepEqual(await client.gapPage(request), {
    kind: "blocked",
    events: [],
    reason: "repeated_cursor",
  });
  reply({ chunk: [], start: request.from, end: "cycle" });
  assert.deepEqual(await client.gapPage({ ...request, seen: new Set(["cycle"]) }), {
    kind: "blocked",
    events: [],
    reason: "repeated_cursor",
  });
  reply({ chunk: [expected[1], before], start: request.from });
  const anchored = await client.gapPage({ ...request, anchorEventId: before.event_id });
  assert.equal(anchored.kind, "complete");
  assert.deepEqual(
    anchored.events.map((e) => e.eventId),
    [expected[1].event_id],
  );
});

test("only a presented cursor acknowledges up to 100 to-device events, even after capture faults", async () => {
  const server = createFakeHomeserver({
    syncWire: { chunkSize: 47, seed: 8, roomsFirst: true, omitEmpty: true },
  });
  server.addRoom(roomId);
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const first = await sync(client);
  for (let index = 0; index < 102; index++) {
    server.queueToDevice({ type: "m.dummy", sender: alice, content: { index } });
  }
  for (const kind of ["truncate", "stream_error", "stall_body"] as const) {
    const timeout = kind === "stall_body" ? 300 : 2_000;
    const faulty = createMatrixClient(server.session, {
      fetch: server.fetch,
      requestTimeoutMs: timeout,
    });
    server.injectFault(api + "/sync", { kind, afterBytes: 777 }, 1, "after");
    const staged: number[] = [];
    await assert.rejects(
      faulty.sync({ since: first.nextBatch }, (record) => {
        if (record.kind === "to_device")
          staged.push(
            Number(record.event.content && (record.event.content as { index: number }).index),
          );
      }),
      kind === "truncate"
        ? MatrixJsonError
        : kind === "stall_body"
          ? MatrixTimeoutError
          : MatrixError,
    );
    assert.ok(staged.length > 0 && staged.length < 100);
  }
  const toDevice = (rows: SyncRecord[]) =>
    rows.flatMap((r) => (r.kind === "to_device" ? [r.event.content] : []));
  const delivered = await sync(client, { since: first.nextBatch });
  assert.deepEqual(
    toDevice(delivered.rows),
    Array.from({ length: 100 }, (_, index) => ({ index })),
  );
  assert.deepEqual(
    toDevice((await sync(client, { since: first.nextBatch })).rows),
    toDevice(delivered.rows),
  );
  const acknowledged = await sync(client, { since: delivered.nextBatch });
  assert.deepEqual(toDevice(acknowledged.rows), [{ index: 100 }, { index: 101 }]);
  assert.deepEqual(toDevice((await sync(client, { since: acknowledged.nextBatch })).rows), []);
});

test("reports a bounded oversized timeline record and keeps reading the room and next token", async () => {
  const server = createFakeHomeserver({ syncWire: { seed: 11, chunkSize: 6789 } });
  server.addRoom(roomId);
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const first = await sync(client);
  const giant = message(server, roomId, "😀".repeat(300_000));
  const after = message(server, roomId, "later");
  const next = await sync(client, { since: first.nextBatch });
  assert.equal(next.oversized, 1);
  assert.deepEqual(
    next.rows.find((r) => r.kind === "oversized"),
    {
      kind: "oversized",
      roomId,
      section: "timeline",
      eventId: giant.event_id,
    },
  );
  assert.equal(next.rows.find((r) => r.kind === "timeline")?.event.eventId, after.event_id);
});

test("malformed JSON, ambiguous routing, missing cursor and invalid room identity cannot complete capture", async () => {
  const server = createFakeHomeserver();
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const unused: StageSyncRecord = () => {};
  const malformed = [
    '{"rooms":{"join":[',
    '{"rooms":[],"next_batch":"valid"}',
    '{"skip":{"nested": [1,2,]},"next_batch":"valid"}',
    '{"skip":{"nested":"\\x"},"next_batch":"valid"}',
    '{"skip":{"nested": 1e-},"next_batch":"valid"}',
    '{"next_batch":"valid","next_batch":"different"}',
    '{"next_batch":"valid"} {}',
    '{"rooms":{}}',
    '{"next_batch":"valid","rooms":{"join":{"!r:x":{"timeline":{"events":[{"event_id":"$id","room_id":"!forged:x","type":"m.room.message","sender":"@a:x","origin_server_ts":0,"content":{}}]}}}}}',
  ];
  for (const data of malformed) {
    server.injectFault(api + "/sync", { kind: "reply", response: () => new Response(data) });
    await assert.rejects(client.sync({}, unused), MatrixJsonError);
  }
  server.injectFault(api + "/sync", {
    kind: "reply",
    response: () => new Response(new Uint8Array([0x7b, 0xe2, 0x88])),
  });
  await assert.rejects(client.sync({}, unused), MatrixJsonError);
});

test("a malformed event in a known room produces a scoped gap and preserves other timelines", async () => {
  const server = createFakeHomeserver();
  const client = createMatrixClient(server.session, { fetch: server.fetch });
  const bad = "!malformed:x";
  const good = "!healthy:x";
  server.injectFault(api + "/sync", {
    kind: "reply",
    response: () =>
      Response.json({
        next_batch: "checked-cursor",
        rooms: {
          join: {
            [bad]: { timeline: { events: [{ room_id: bad, event_id: "$bad", sender: null }] } },
            [good]: {
              timeline: {
                events: [
                  {
                    room_id: good,
                    event_id: "$ok",
                    sender: "@member:x",
                    type: "m.room.message",
                    origin_server_ts: 1,
                    content: { msgtype: "m.text", body: "healthy" },
                  },
                ],
              },
            },
          },
        },
      }),
  });
  const captured = await sync(client);
  assert.equal(captured.nextBatch, "checked-cursor");
  assert.deepEqual(
    captured.rows.find((row) => row.kind === "invalid_room_event"),
    { kind: "invalid_room_event", roomId: bad, section: "timeline", eventId: "$bad" },
  );
  assert.equal(captured.rows.find((row) => row.kind === "timeline")?.event.eventId, "$ok");
});
