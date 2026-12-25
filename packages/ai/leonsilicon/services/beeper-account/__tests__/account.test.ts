import { timingSafeEqual } from "node:crypto";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CryptoRequestParked } from "@-/ai.leonsilicon.services.beeper-crypto-device/errors";
import type {
  JsonObject,
  JournalWake,
  MatrixCryptoDevice,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createMatrixClient,
  createPushKeyCheck,
  matrixNotify,
  sameCursor,
} from "@-/ai.leonsilicon.services.beeper-matrix";
import { ManualAlarm, ManualClock } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { createFakeHomeserver } from "@-/ai.leonsilicon.testing.matrix-homeserver";
import {
  BeeperAccount,
  normalizeNetwork,
  type AccountStorage,
} from "@-/ai.leonsilicon.services.beeper-account";

const room = "!a:test";
const other = "!b:test";
const sender = "@bot:test";
const nudge = { roomId: "!ignored:test", eventId: "$hint" };

function setup() {
  const database = new DatabaseSync(":memory:");
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const storage: AccountStorage = {
    sql: {
      exec<T>(query: string, ...params: (number | string | null | ArrayBuffer)[]): Iterable<T> {
        if (query.includes("CREATE TABLE IF NOT EXISTS account (")) {
          database.exec(query);
          return [];
        }
        return database
          .prepare(query)
          .all(
            ...params.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          ) as T[];
      },
    },
    transactionSync(run) {
      database.exec("BEGIN");
      try {
        const value = run();
        database.exec("COMMIT");
        return value;
      } catch (err) {
        database.exec("ROLLBACK");
        throw err;
      }
    },
    setAlarm: (at) => alarm.setAlarm(at),
    deleteAlarm: () => alarm.deleteAlarm(),
  };
  const server = createFakeHomeserver({ syncWire: { roomsFirst: true } });
  const trace: (string | null)[] = [];
  const history = { requests: 0 };
  let beforeNextSync: (() => void) | undefined;
  const client = createMatrixClient(server.session, {
    fetch: async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request.toString());
      if (url.pathname.endsWith("/sync")) {
        trace.push(url.searchParams.get("since"));
        const before = beforeNextSync;
        beforeNextSync = undefined;
        before?.();
      }
      if (url.pathname.endsWith("/messages")) history.requests++;
      return server.fetch(request, init);
    },
  });
  const keys = new Set<string>();
  const crypto: MatrixCryptoDevice = {
    identity: () => ({ ed25519: "", curve25519: "" }),
    async receive(slice) {
      for (const event of slice.toDevice) {
        const c = event.content as JsonObject;
        if (typeof c.session_id === "string") keys.add(c.session_id);
      }
    },
    async flush() {},
    async decrypt(envelope) {
      const sessionId = envelope.content.session_id;
      if (typeof sessionId !== "string") return { kind: "invalid", reason: "invalid_content" };
      if (!keys.has(sessionId)) return { kind: "missing_key", sessionId };
      return {
        kind: "message",
        message: {
          envelope,
          messageType: "m.room.message",
          body: { msgtype: "m.text", body: "decrypted" },
        },
      };
    },
    async restoreFromBackup() {
      return false;
    },
    async encryptMessage() {
      throw new Error("Unexpected send");
    },
    async assertOutboundCurrent() {
      throw new Error("Unexpected send");
    },
  };
  const wakes: JournalWake[] = [];
  const logs: { job: string; reason: string }[] = [];
  let dropWake = false;
  const reopen = () =>
    new BeeperAccount(storage, {
      clock,
      log: (record) => logs.push(record),
      loadDevice: async () => ({ ...server.session, client, crypto }),
      async enqueue(wake) {
        wakes.push(wake);
        if (dropWake) {
          dropWake = false;
          throw new Error("accepted but response lost");
        }
      },
    });
  let account = reopen();
  const run = () => alarm.fireDue(() => account.alarm());
  const cursor = () =>
    (database.prepare("SELECT next_batch AS token FROM account").get() as { token: string }).token;
  const say = (id: string, body: string, chat = room, user = sender, extra: JsonObject = {}) =>
    server.injectTimelineEvent(chat, {
      event_id: id,
      type: "m.room.message",
      sender: user,
      content: { msgtype: "m.text", body, ...extra },
      origin_server_ts: clock.now(),
    });
  const open = async (mode: "live" | "shadow" = "live") => {
    await account.recordDevice(server.session, clock.now());
    await account.setMode(mode, 0);
    assert.equal(await run(), true);
  };
  return {
    server,
    database,
    alarm,
    clock,
    keys,
    trace,
    history,
    crypto,
    wakes,
    logs,
    run,
    cursor,
    say,
    open,
    get account() {
      return account;
    },
    restart() {
      account = reopen();
    },
    dropNextWake() {
      dropWake = true;
    },
    beforeNextSync(run: () => void) {
      beforeNextSync = run;
    },
  };
}

void test("shadow bootstrap covers every message after its recorded cutoff", async () => {
  const f = setup();
  try {
    f.server.addRoom(room);
    f.beforeNextSync(() => {
      f.clock.advance(1);
      f.say("$during-bootstrap-first", "first");
      f.clock.advance(1);
      f.say("$during-bootstrap-second", "second");
    });
    await f.open("shadow");
    f.restart();
    await f.account.requestSync({ reason: "tool" });
    assert.equal(f.account.coverage().state, "covered");
    assert.deepEqual(
      (await f.account.changes({ after: 0 })).entries.map((entry) => entry.eventId),
      ["$during-bootstrap-first", "$during-bootstrap-second"],
    );
  } finally {
    f.database.close();
  }
});

void test("a redaction target lookup failure leaves another room ingesting", async () => {
  const f = setup();
  try {
    f.server.addRoom(room, { bridge: { protocol: { id: "discord" } } });
    f.server.addRoom(other, { bridge: { protocol: { id: "whatsapp" } } });
    await f.open("shadow");
    f.say("$original", "original");
    await f.account.requestSync({ reason: "tool" });
    const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
    await client.redact(room, "$original", "redact-once");
    f.say("$other-room", "independent message", other);
    f.server.injectFault(
      (request) => decodeURIComponent(new URL(request.url).pathname).endsWith("/event/$original"),
      { kind: "reply", response: () => Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 }) },
      10,
    );
    await f.account.requestSync({ reason: "tool" });
    f.restart();
    f.clock.advance(2_000);
    await f.run();
    assert.deepEqual(
      (await f.account.changes({ after: 0, roomId: other })).entries.map((entry) => entry.eventId),
      ["$other-room"],
    );
    await assert.rejects(f.account.changes({ after: 0 }, "discord"), /coverage_gap/);
    const healthy = await f.account.changes({ after: 0 }, "whatsapp");
    assert.deepEqual(
      healthy.entries.map((entry) => entry.eventId),
      ["$other-room"],
    );
    assert.equal(healthy.scannedThrough, healthy.head);
  } finally {
    f.database.close();
  }
});

void test("a bridge receipt that sync sees before the watch remains available", async () => {
  const f = setup();
  try {
    f.server.addRoom(room, { bridgeBot: sender });
    f.server.setSendStatus(room, "FAIL_PERMANENT");
    await f.open();
    const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
    const { eventId } = await client.sendEvent(room, "m.room.message", "early-status", {
      msgtype: "m.text",
      body: "message",
    });
    assert.equal(
      (await client.bridgeStatus(room, sender, eventId)).receipt?.status,
      "FAIL_PERMANENT",
    );
    await f.account.requestSync({ reason: "tool" });
    f.restart();
    await f.account.afterSend({
      roomId: room,
      eventId,
      bridgeSender: sender,
      generation: (await f.account.mode()).generation,
    });
    await f.run();
    assert.equal(f.account.bridgeStatus(room, eventId)?.status, "FAIL_PERMANENT");
  } finally {
    f.database.close();
  }
});

void test("Go journal positions, edit-first, confirmed redaction, replay and sparse cursors", async () => {
  const f = setup();
  try {
    f.server.addRoom(room);
    f.server.addRoom(other);
    f.say("$bootstrap", "old");
    f.clock.advance(1);
    await f.open();
    assert.deepEqual((await f.account.changes({ after: 0 })).entries, []);
    f.say("$1", "one");
    f.clock.advance(5);
    f.say("$2", "two");
    await f.account.wakeForPush(nudge);
    await f.run();
    const first = await f.account.changes({ after: 0, limit: 1 });
    assert.equal(first.more, true);
    assert.deepEqual(
      first.entries.map(({ seq, rev }) => [seq, rev]),
      [[1, 1]],
    );
    const edit = {
      "m.relates_to": { rel_type: "m.replace", event_id: "$1" },
      "m.new_content": { msgtype: "m.text", body: "* uno" },
    };
    f.clock.advance(5);
    f.say("$e", "* uno", room, sender, edit);
    f.dropNextWake();
    await f.account.wakeForPush(nudge);
    await f.run();
    const edited = await f.account.changes({ after: 2, roomId: room });
    assert.deepEqual(
      edited.entries.map(({ eventId, text, seq, rev, edited, ts }) => [
        eventId,
        text,
        seq,
        rev,
        edited,
        ts,
      ]),
      [["$1", "* uno", 1, 3, true, f.clock.now() - 10]],
    );
    assert.deepEqual((await f.account.changes({ after: 2, roomId: other })).cursor, 2);
    f.restart();
    f.clock.advance(2_000);
    await f.run();
    assert.deepEqual(
      f.wakes.slice(-2).map((wake) => wake.head),
      [3, 3],
    );
    let feed = 2;
    let grok = 2;
    for (const wake of f.wakes.slice(-2)) {
      assert.deepEqual(Object.keys(wake).sort(), [
        "directoryRevision",
        "generation",
        "head",
        "version",
      ]);
      const all = await f.account.changes({ after: feed });
      const one = await f.account.changes({ after: grok, roomId: room });
      assert.equal(all.entries.length, feed < 3 ? 1 : 0);
      assert.equal(one.entries.length, grok < 3 ? 1 : 0);
      feed = all.cursor;
      grok = one.cursor;
    }
    // The bootstrap-only original is readable by ID, allowing an edit to create its canonical row.
    f.say("$edit-first", "* rewritten", room, sender, {
      ...edit,
      "m.relates_to": { rel_type: "m.replace", event_id: "$bootstrap" },
    });
    f.server.injectTimelineEvent(room, {
      type: "m.room.redaction",
      event_id: "$forged",
      sender,
      content: { redacts: "$1" },
      origin_server_ts: f.clock.now(),
    });
    await f.account.wakeForPush(nudge);
    await f.run();
    assert.equal((await f.account.changes({ after: 3 })).entries[0]?.eventId, "$bootstrap");
    const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
    await client.redact(room, "$1", "redact-once");
    await f.account.wakeForPush(nudge);
    await f.run();
    const gone = (await f.account.changes({ after: 4, roomId: room })).entries[0];
    assert.deepEqual([gone?.eventId, gone?.seq, gone?.text, gone?.redacted], ["$1", 1, "", true]);
    const head = (await f.account.journalHead()).head;
    await f.account.wakeForPush(nudge);
    await f.run();
    assert.equal((await f.account.journalHead()).head, head);
    const coveredSince = f.account.coverage().coveredSince;
    f.clock.advance(31 * 60_000);
    assert.equal(f.account.coverage().state, "stale");
    await f.run();
    assert.equal(f.account.coverage().coveredSince, coveredSince);
    f.clock.advance(8 * 86_400_000);
    await f.run();
    assert.equal((await f.account.changes({ after: 0 })).floor, head);
  } finally {
    f.database.close();
  }
});

void test("authenticated push coalesces with 30/3/1-second alarms and recovers muted and own messages", async () => {
  const f = setup();
  try {
    f.server.addRoom(room);
    f.server.muteRoom(room);
    await f.open();
    assert.equal(f.account.roomRecord(room)?.isMuted, true);
    assert.equal(f.alarm.at, f.clock.now() + 30_000);
    f.say("$own", "mine", room, f.server.session.userId);
    f.clock.advance(30_000);
    await f.run();
    assert.equal((await f.account.changes({ after: 0 })).entries[0]?.isMe, true);
    await f.account.requestSync({ reason: "grok", activeUntil: f.clock.now() + 20_000 });
    assert.equal(f.alarm.at, f.clock.now() + 3_000);
    f.say("$muted", "other");
    f.clock.advance(3_000);
    await f.run();
    assert.equal((await f.account.changes({ after: 1 })).entries[0]?.eventId, "$muted");
    await f.account.afterSend({ ...nudge, bridgeSender: sender, generation: 1 });
    await f.run();
    assert.equal(f.alarm.at, f.clock.now() + 1_000);
    const check = await createPushKeyCheck("fixture.app", ["fixture-key"], timingSafeEqual);
    const notify = (device: { app_id: string; pushkey: string }, countOnly = false) =>
      matrixNotify(
        new Request("https://test.invalid/_matrix/push/v1/notify", {
          method: "POST",
          body: JSON.stringify({
            notification: {
              ...(countOnly ? {} : { event_id: "$wake", room_id: room }),
              devices: [device],
            },
          }),
        }),
        check,
        (hint) => f.account.wakeForPush(hint),
      );
    const device = { app_id: "fixture.app", pushkey: "fixture-key" };
    const before = f.alarm.at;
    await notify(device, true);
    await notify({ ...device, app_id: "wrong" });
    assert.equal(f.alarm.at, before);
    assert.deepEqual(await (await notify({ ...device, pushkey: "foreign" })).json(), {
      rejected: ["foreign"],
    });
    f.say("$pushed", "fast");
    f.alarm.failNextSet();
    assert.equal((await notify(device)).status, 503);
    const rounds = f.trace.length;
    await Promise.all([notify(device), notify(device)]);
    assert.equal(f.alarm.at, f.clock.now());
    await f.run();
    assert.equal(f.trace.length, rounds + 1);
    assert.equal((await f.account.changes({ after: 2 })).entries[0]?.eventId, "$pushed");
  } finally {
    f.database.close();
  }
});

void test("limited gap continues across wakes and capture replay preserves cursor and positions", async () => {
  const f = setup();
  try {
    f.server.addRoom(room);
    await f.open("shadow");
    const before = f.cursor();
    for (let i = 0; i < 610; i++) {
      f.clock.advance(1);
      f.say("$gap" + i, "gap " + i);
    }
    f.server.injectFault(
      "/_matrix/client/v3/sync",
      { kind: "truncate", afterBytes: 2_200 },
      1,
      "after",
    );
    await f.account.wakeForPush(nudge);
    await f.run();
    assert.equal(f.cursor(), before);
    assert.equal((await f.account.journalHead()).head, 0);
    f.clock.advance(2_000);
    await f.run();
    assert.equal(f.cursor(), before);
    assert.equal(f.account.coverage().state, "gap");
    assert.ok(f.history.requests > 0);
    f.restart();
    for (let i = 0; i < 12 && f.cursor() === before; i++) {
      f.clock.advance(1_000);
      await f.run();
    }
    assert.notEqual(f.cursor(), before);
    assert.deepEqual(f.trace.slice(0, 3), [null, before, before]);
    const entries = (await f.account.changes({ after: 0, limit: 1000 })).entries;
    assert.equal(entries.length, 610);
    assert.deepEqual(
      entries.map(({ eventId }) => eventId),
      Array.from({ length: 610 }, (_, n) => "$gap" + n),
    );
    assert.deepEqual(
      entries.map(({ seq, rev }) => [seq, rev]),
      Array.from({ length: 610 }, (_, n) => [n + 1, n + 1]),
    );
    assert.equal(f.account.coverage().state, "covered");
    assert.deepEqual(f.wakes, []);
  } finally {
    f.database.close();
  }
});

void test("late keys, backup outage, retries, rate limit and persisted sign-out", async () => {
  const f = setup();
  try {
    f.server.addRoom(room, { encrypted: true });
    await f.open();
    f.server.injectTimelineEvent(room, {
      type: "m.room.encrypted",
      event_id: "$late",
      sender,
      content: { session_id: "late" },
      origin_server_ts: f.clock.now(),
    });
    f.clock.advance(30_000);
    await f.run();
    assert.equal(f.account.coverage().waitingForKeys, 1);
    assert.equal((await f.account.changes({ after: 0 })).entries.length, 0);
    const pendingHead = (await f.account.journalHead()).head;
    f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "late" } });
    f.clock.advance(30_000);
    await f.run();
    const row = (await f.account.changes({ after: pendingHead })).entries[0];
    assert.deepEqual([row?.seq, row?.rev, row?.text], [pendingHead, pendingHead + 1, "decrypted"]);
    f.server.injectFault("/_matrix/client/v3/sync", { kind: "rate_limit", retryAfterMs: 10_000 });
    const cursor = f.cursor();
    await f.account.requestSync({ reason: "tool" });
    assert.equal(f.cursor(), cursor);
    assert.equal(f.alarm.at, f.clock.now() + 10_000);
    await f.account.wakeForPush(nudge);
    assert.equal(f.alarm.at, f.clock.now() + 10_000);
    f.server.signOut();
    f.clock.advance(10_000);
    await f.run();
    f.restart();
    await f.account.rearm();
    assert.equal(f.account.coverage().state, "signed_out");
    assert.equal(f.alarm.at, null);
  } finally {
    f.database.close();
  }
});

void test("directory matches Go bridge aliases, tags, mutes and snapshot freshness", async () => {
  const f = setup();
  try {
    f.server.addRoom(room, {
      name: "  Work  ",
      encrypted: true,
      bridge: {
        protocol: { id: "local-slackgo", displayname: "Slack" },
        network: { id: "T-fixture" },
        channel: { id: "C-fixture" },
        bridgebot: sender,
      },
    });
    f.server.addRoom(other, { name: "Group" });
    f.server.setRoomAccountData(room, "m.tag", { tags: { z: {}, a: {} } });
    f.server.setAccountData("m.direct", { [sender]: [room] });
    await f.open();
    const scanned = f.history.requests;
    const found = f.account.roomRecord(room);
    assert.ok(found);
    assert.deepEqual(
      [
        found.name,
        found.network,
        found.networkId,
        found.channelId,
        found.isDirect,
        found.encrypted,
        found.tags,
      ],
      ["Work", "slack", "T-fixture", "C-fixture", true, true, ["a", "z"]],
    );
    assert.equal(f.account.searchRooms({ query: "wOrK", network: "LOCAL-SLACKGO" }).total, 1);
    assert.equal(f.account.searchRooms({ query: "%" }).total, 0);
    const page = await f.account.directoryPage({ limit: 1 });
    assert.equal(page.next, room);
    assert.equal(
      (await f.account.directoryPage({ after: room, limit: 1 })).rooms[0]?.roomId,
      other,
    );
    await f.account.requestDirectoryRefresh(86_400_000);
    assert.equal(f.alarm.at, f.clock.now() + 30_000);
    await f.account.requestDirectoryRefresh();
    await f.run();
    assert.equal(f.account.directoryStatus().rebuilding, false);
    assert.ok(f.account.directoryStatus().revision > page.revision);
    assert.equal(f.account.roomRecord(room)?.isDirect, true);
    assert.deepEqual(
      [
        "matrix",
        "discordgo",
        "twitter",
        "LOCAL-Signal",
        "go",
        "gogo",
        "abgo",
        "abcgo",
        "gmessages",
        "gvoice",
        "googlechat",
        "chatgpt-dots",
        "grokbot",
        "Slack Go!",
        "---",
        "facebookgo",
        "a.b_c",
      ].map(normalizeNetwork),
      [
        "beeper",
        "discord",
        "x",
        "signal",
        "go",
        "gogo",
        "abgo",
        "abc",
        "sms",
        "google-voice",
        "google-chat",
        "chatgpt",
        "grok",
        "slack-go",
        "other",
        "messenger",
        "a-b-c",
      ],
    );
    assert.equal(f.history.requests, scanned);
  } finally {
    f.database.close();
  }
});

void test("stale cursor recovers against an established room anchor and repeated pages stay fenced", async () => {
  const f = setup();
  try {
    f.server.addRoom(room);
    await f.open();
    f.say("$anchor", "already covered");
    await f.account.requestSync({ reason: "tool" });
    const stale = f.cursor();
    const covered = f.account.coverage().coveredSince;
    f.server.expireSyncCursor(stale);
    for (let n = 0; n < 3; n++) {
      f.clock.advance(1);
      f.say("$stale" + n, "recovered");
    }
    await f.account.requestSync({ reason: "tool" });
    assert.equal(f.account.coverage().lastError, "stale_sync_cursor");
    assert.equal(f.cursor(), stale);
    await assert.rejects(f.account.changes({ after: 0 }), /coverage_gap/);
    f.clock.advance(2_000);
    await f.run();
    assert.notEqual(f.cursor(), stale);
    assert.equal(f.account.coverage().coveredSince, covered);
    const entries = (await f.account.changes({ after: 1 })).entries;
    assert.deepEqual(
      entries.map((row) => row.eventId),
      ["$stale0", "$stale1", "$stale2"],
    );
    const before = f.cursor();
    for (let n = 0; n < 60; n++) f.say("$blocked" + n, "needs gap recovery");
    f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
      kind: "reply",
      response: () => Response.json({ chunk: [] }),
    });
    await f.account.requestSync({ reason: "tool" });
    assert.equal(f.account.coverage().oldestGap?.reason, "missing_boundary");
    assert.equal(f.account.coverage().gaps.blocked, 1);
    assert.deepEqual(f.account.coverage().gaps.blockedBy, { missing_boundary: 1 });
    assert.equal(f.cursor(), before);
    await assert.rejects(f.account.changes({ after: 4 }), /coverage_gap/);
    assert.equal(await f.account.retryBlockedCoverage(), true);
    await f.run();
    assert.notEqual(f.cursor(), before);
    assert.equal((await f.account.changes({ after: 4 })).entries.length, 60);
  } finally {
    f.database.close();
  }
});

void test("a terminal room gap survives eviction while unrelated rooms keep their room-scoped cursor", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.server.addRoom(other);
  await f.open("shadow");
  for (let n = 0; n < 60; n++) f.say("$isolated-" + n, "blocked room");
  f.say("$unrelated", "available", other);
  const cursor = f.cursor();
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
    kind: "reply",
    response: () => Response.json({ chunk: [] }),
  });
  await f.account.requestSync({ reason: "tool" });
  f.restart();
  f.clock.advance(2_000);
  await f.run();
  assert.notEqual(f.cursor(), cursor);
  assert.equal(f.account.coverage().oldestGap?.roomId, room);
  assert.equal(
    (await f.account.changes({ after: 0, roomId: other })).entries[0]?.eventId,
    "$unrelated",
  );
  await assert.rejects(f.account.changes({ after: 0, roomId: room }), /coverage_gap/);
  assert.equal(await f.account.retryBlockedCoverage(), true);
  for (let n = 0; n < 5 && f.account.coverage().oldestGap; n++) {
    f.clock.advance(1_000);
    await f.run();
  }
  assert.equal((await f.account.changes({ after: 0, roomId: room })).entries.length, 60);
});

void test("a scoped late key binds an unknown imported session after periodic retries expire", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  await f.open("shadow");
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$imported-late",
    sender,
    content: { session_id: "import-retry" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  const head = (await f.account.journalHead()).head;
  f.database.prepare("UPDATE pending_key SET attempts=5,session_id=''").run();
  f.database.prepare("UPDATE journal SET attempts=5 WHERE pending=1").run();
  assert.equal(f.account.coverage().exhaustedKeys, 1);
  f.restart();
  f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "import-retry" } });
  await f.account.requestSync({ reason: "tool" });
  const row = (await f.account.changes({ after: head, roomId: room })).entries[0];
  assert.deepEqual([row?.seq, row?.rev, row?.text], [head, head + 1, "decrypted"]);
});

void test("bootstrap can cross an old-timestamp history page before a newer event", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    const start = f.clock.now();
    f.clock.advance(1);
    f.say("$first", "placeholder");
    for (let i = 0; i < 40; i++) {
      f.server.injectTimelineEvent(room, {
        event_id: "$old-" + i,
        type: "m.room.message",
        sender,
        origin_server_ts: start - 1,
        content: { msgtype: "m.text", body: "placeholder" },
      });
    }
    f.say("$last", "placeholder");
  });
  await f.open("shadow");
  f.restart();
  assert.equal(f.account.coverage().state, "covered");
  assert.deepEqual(
    (await f.account.changes({ after: 0, roomId: room })).entries.map((entry) => entry.eventId),
    ["$first", "$last"],
  );
});

void test("bootstrap completes a room whose oldest history page repeats its own cursor", async (t) => {
  // Seen on the first shadow sync of 2026-12-11: at the start of a room's history the server
  // answered a short page whose `end` was its own `from`, which blocked the room for good.
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    f.clock.advance(1);
    f.say("$first", "placeholder");
    f.say("$last", "placeholder");
  });
  let from: string | null = null;
  f.server.injectFault(
    (request) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/messages")) return false;
      from = url.searchParams.get("from");
      return true;
    },
    { kind: "reply", response: () => Response.json({ chunk: [], start: from, end: from }) },
  );
  await f.open("shadow");
  f.restart();
  assert.equal(f.account.coverage().state, "covered");
  assert.equal(f.account.coverage().oldestGap ?? null, null);
  const { open, blocked } = f.account.coverage().gaps;
  assert.deepEqual({ open, blocked }, { open: 0, blocked: 0 });
});

void test("a page whose start extends the cursor after a separator names the same cursor", () => {
  assert.equal(sameCursor("t12-34", "t12-34"), true);
  assert.equal(sameCursor("t12-34_0_0", "t12-34"), true);
  assert.equal(sameCursor("t12-345", "t12-34"), false);
  assert.equal(sameCursor("t12-34a", "t12-34"), false);
  assert.equal(sameCursor("t12", "t12-34"), false);
});

void test("a bootstrap room whose history page echoes the cursor with more components completes", async (t) => {
  // Seen on the shadow sync of 2026-12-11: four rooms' pages named the cursor sent plus 8 more
  // characters, which blocked them as another position.
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    f.clock.advance(1);
    f.say("$first", "placeholder");
    f.say("$last", "placeholder");
  });
  let from: string | null = null;
  f.server.injectFault(
    (request) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/messages")) return false;
      from = url.searchParams.get("from");
      return true;
    },
    { kind: "reply", response: () => Response.json({ chunk: [], start: from + "_0_0_0" }) },
  );
  await f.open("shadow");
  f.restart();
  assert.equal(f.account.coverage().state, "covered");
  assert.equal(f.account.coverage().gaps.blocked, 0);
});

void test("an incremental gap whose short page has no end but names the cursor is complete", async (t) => {
  // Seen on the shadow sync of 2026-12-11: two rooms' incremental gaps answered with no `end`,
  // which the spec uses for "no further events" before the `to` token sent.
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open();
  f.say("$anchor", "already covered");
  await f.account.requestSync({ reason: "tool" });
  const before = f.cursor();
  for (let n = 0; n < 60; n++) f.say("$gap" + n, "placeholder");
  let from: string | null = null;
  f.server.injectFault(
    (request) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/messages")) return false;
      from = url.searchParams.get("from");
      return url.searchParams.has("to");
    },
    { kind: "reply", response: () => Response.json({ chunk: [], start: from }) },
  );
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.account.coverage().gaps.blocked, 0);
  assert.equal(f.account.coverage().gaps.open, 0);
  assert.notEqual(f.cursor(), before);
});

void test("an incremental page that blocks logs how its tokens relate to the cursor, not their values", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open();
  f.say("$anchor", "already covered");
  await f.account.requestSync({ reason: "tool" });
  for (let n = 0; n < 60; n++) f.say("$gap" + n, "placeholder");
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
    kind: "reply",
    response: () => Response.json({ chunk: [] }),
  });
  await f.account.requestSync({ reason: "tool" });
  assert.deepEqual(f.account.coverage().gaps.blockedBy, { missing_boundary: 1 });
  const blocked = f.logs.find((log) => log.reason === "history_blocked") as
    | { error?: string }
    | undefined;
  assert.match(
    blocked?.error ?? "",
    /^missing_boundary incremental from=\d+ start=absent prefix=0 extra=none decoded=differs end=absent events=0$/,
  );
});

void test("a bootstrap page that blocks logs how its tokens relate to the cursor, not their values", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    f.clock.advance(1);
    f.say("$first", "placeholder");
    f.say("$last", "placeholder");
  });
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
    kind: "reply",
    response: () => Response.json({ chunk: [], start: "elsewhere", end: "older" }),
  });
  await f.open("shadow");
  assert.deepEqual(f.account.coverage().gaps.blockedBy, { start_mismatch: 1 });
  const blocked = f.logs.find((log) => log.reason === "history_blocked") as
    | { error?: string }
    | undefined;
  assert.match(
    blocked?.error ?? "",
    /^start_mismatch from=\d+ start=9 prefix=\d+ extra=none decoded=differs end=other$/,
  );
  assert.ok(!(blocked?.error ?? "").includes("elsewhere"));
});

void test("a detached gap resumes after a reset killed the gap job mid-activation", async (t) => {
  // Live: a code update reset the Durable Object, leaving the gap job leased. The gap must
  // still be repaired once the lease runs out, and coverage() shows the job that drives it.
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    for (let i = 0; i < 1500; i++) {
      f.clock.advance(1);
      f.say("$old-" + i, "placeholder");
    }
  });
  await f.open("shadow");
  f.restart();
  const detached = () =>
    f.database.prepare("SELECT 1 FROM coverage_gap_job WHERE detached=1").all().length > 0;
  for (let i = 0; i < 60 && !detached(); i++) {
    f.clock.advance(1_000);
    await f.run();
  }
  assert.equal(f.database.prepare("SELECT 1 FROM sync_round").all().length, 0, "round committed");
  const gapRows = () =>
    JSON.stringify(f.database.prepare("SELECT state,pages FROM room_gap").all());
  const before = gapRows();
  const repair = f.account.coverage().gapRepair;
  assert.ok(repair.job, "the gap job is scheduled");
  assert.equal(repair.unreachable, 0);
  assert.equal(repair.dueNow + repair.dueLater, 1);
  // The reset: the activation leased the job, then died before it could reschedule it.
  f.database.exec(
    `UPDATE jobs SET lease_until=${f.clock.now() + 45_000}, due_at=${f.clock.now()} WHERE kind='gap'`,
  );
  f.restart();
  assert.equal(f.account.coverage().gapRepair.job?.leaseInMs, 45_000);
  for (let i = 0; i < 4; i++) {
    f.clock.advance(15_000);
    await f.account.wakeForPush(nudge);
    await f.run();
  }
  assert.notEqual(gapRows(), before);
});

void test("coverage names open gaps that sit behind an older blocked gap of the same room", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    for (let i = 0; i < 1500; i++) {
      f.clock.advance(1);
      f.say("$old-" + i, "placeholder");
    }
  });
  await f.open("shadow");
  f.restart();
  for (let i = 0; i < 60 && f.account.coverage().gapRepair.dueNow === 0; i++) {
    f.clock.advance(1_000);
    await f.run();
  }
  const open = f.database.prepare("SELECT room_id,round_id FROM room_gap").get() as {
    room_id: string;
    round_id: number;
  };
  assert.equal(f.account.coverage().gapRepair.unreachable, 0);
  f.database.exec(`INSERT INTO room_gap(room_id,from_token,state,reason,round_id,opened_at)
    VALUES ('${open.room_id}','old','blocked','sync_payload_expired',${open.round_id - 1},0)`);
  f.database.exec("DELETE FROM jobs WHERE kind='gap'");
  const before = JSON.stringify(f.database.prepare("SELECT pages FROM room_gap").all());
  for (let i = 0; i < 3; i++) {
    f.clock.advance(60_000);
    await f.run();
  }
  const repair = f.account.coverage().gapRepair;
  // The open gap is never repaired, the gap job is never scheduled, and nothing logs an error.
  assert.deepEqual(
    { job: repair.job, gapDueInMs: repair.gapDueInMs, unreachable: repair.unreachable },
    { job: null, gapDueInMs: null, unreachable: 1 },
  );
  assert.equal(JSON.stringify(f.database.prepare("SELECT pages FROM room_gap").all()), before);
});

void test("a closed gap whose replay keeps failing does not starve the open detached gaps", async (t) => {
  // Live: the gap job takes the gap with the fewest pages, closed ones included, so a closed
  // gap whose replay makes no progress held back every open gap and kept the job busy.
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.beforeNextSync(() => {
    for (let i = 0; i < 1500; i++) {
      f.clock.advance(1);
      f.say("$old-" + i, "placeholder");
    }
  });
  await f.open("shadow");
  f.restart();
  const detached = () =>
    f.database.prepare("SELECT 1 FROM coverage_gap_job WHERE detached=1").all().length > 0;
  for (let i = 0; i < 60 && !detached(); i++) {
    f.clock.advance(1_000);
    await f.run();
  }
  const round = (f.database.prepare("SELECT round_id FROM room_gap").get() as { round_id: number })
    .round_id;
  // A closed gap with fewer pages whose stored event cannot be applied.
  f.database.exec(`INSERT INTO room_gap(room_id,from_token,state,round_id,opened_at,pages)
    VALUES ('${other}','bootstrap:x','closed',${round},${f.clock.now()},3);
    INSERT INTO coverage_gap_job(round_id,room_id,detached) VALUES (${round},'${other}',1);
    INSERT INTO gap_event VALUES (${round},'${other}',1,'{',${f.clock.now()},1)`);
  const pages = () =>
    (
      f.database.prepare("SELECT pages FROM room_gap WHERE room_id=?").get(room) as
        | { pages: number }
        | undefined
    )?.pages;
  const before = pages();
  for (let i = 0; i < 6; i++) {
    f.clock.advance(10_000);
    await f.run();
  }
  assert.notEqual(pages(), before);
});

function seedHistory(f: ReturnType<typeof setup>, spec: (cutoff: number) => number[]) {
  // Timestamps are given relative to the bootstrap cutoff, the time the account was opened.
  const cutoff = f.clock.now();
  f.beforeNextSync(() => {
    spec(cutoff).forEach((ts, i) =>
      f.server.injectTimelineEvent(room, {
        type: "m.room.message",
        event_id: "$h-" + i,
        sender,
        content: { msgtype: "m.text", body: "placeholder" },
        origin_server_ts: ts,
      }),
    );
  });
}

void test("a bootstrap gap stops paging once a whole page is a day older than the cutoff", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  const day = 86_400_000;
  // 1,500 events from 30 to 8 days before the cutoff, then 5 inside the window.
  seedHistory(f, (cutoff) => [
    ...Array.from({ length: 1500 }, (_, i) => cutoff - 30 * day + i * 1000),
    ...Array.from({ length: 5 }, (_, i) => cutoff + day + i * 1000),
  ]);
  await f.open("shadow");
  f.restart();
  for (let i = 0; i < 10 && f.account.coverage().state !== "covered"; i++) {
    f.clock.advance(1_000);
    await f.run();
  }
  assert.equal(f.account.coverage().state, "covered");
  assert.ok(f.history.requests <= 3, "history requests: " + f.history.requests);
  assert.deepEqual(
    (await f.account.changes({ after: 0, limit: 100 })).entries.map((entry) => entry.eventId),
    Array.from({ length: 5 }, (_, i) => "$h-" + (1500 + i)),
  );
});

void test("a bootstrap gap keeps a recent event that arrives out of order among old ones", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  const day = 86_400_000;
  // The newest page mixes a recent event with events older than the margin.
  seedHistory(f, (cutoff) => [
    ...Array.from({ length: 200 }, (_, i) => cutoff - 30 * day + i),
    cutoff + day,
    ...Array.from({ length: 5 }, (_, i) => cutoff - 20 * day + i),
  ]);
  await f.open("shadow");
  f.restart();
  for (let i = 0; i < 10 && f.account.coverage().state !== "covered"; i++) {
    f.clock.advance(1_000);
    await f.run();
  }
  assert.equal(f.account.coverage().state, "covered");
  assert.deepEqual(
    (await f.account.changes({ after: 0, limit: 100 })).entries.map((entry) => entry.eventId),
    ["$h-200"],
  );
});

void test("a coverage retry restarts detached open gaps from their first page", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  // 1,000 events inside the window: 25 pages, so the gap detaches after 15.
  seedHistory(f, (cutoff) => Array.from({ length: 1000 }, (_, i) => cutoff + i));
  let faulty = true;
  f.server.injectFault(
    (request) =>
      faulty && new URL(request.url).pathname.endsWith("/messages") && f.history.requests > 16,
    { kind: "server_error" },
    1_000,
  );
  await f.open("shadow");
  f.restart();
  for (let i = 0; i < 6; i++) {
    f.clock.advance(5_000);
    await f.run();
  }
  const gap = () =>
    f.database.prepare("SELECT state,pages FROM room_gap").get() as
      | { state: string; pages: number }
      | undefined;
  assert.equal(gap()?.state, "open");
  assert.ok((gap()?.pages ?? 0) >= 15);
  assert.equal(
    f.database.prepare("SELECT 1 FROM coverage_gap_job WHERE detached=1").all().length,
    1,
  );
  faulty = false;
  assert.equal(await f.account.retryBlockedCoverage(), true);
  assert.deepEqual({ ...gap() }, { state: "open", pages: 0 });
  for (let i = 0; i < 12 && f.account.coverage().state !== "covered"; i++) {
    f.clock.advance(5_000);
    await f.run();
  }
  assert.equal(f.account.coverage().state, "covered");
  assert.equal((await f.account.changes({ after: 0, limit: 1500 })).entries.length, 1000);
});

void test("a coverage retry aborts the running activation instead of being refused", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  seedHistory(f, (cutoff) => Array.from({ length: 1000 }, (_, i) => cutoff + i));
  let mode: "fail" | "hang" | "off" = "fail";
  f.server.injectFault(
    (request) =>
      mode !== "off" &&
      new URL(request.url).pathname.endsWith("/messages") &&
      f.history.requests > 16,
    { kind: "server_error" },
    1_000,
  );
  await f.open("shadow");
  f.restart();
  for (let i = 0; i < 6; i++) {
    f.clock.advance(5_000);
    await f.run();
  }
  const repair = f.account.coverage().gapRepair;
  assert.deepEqual(
    { retryable: repair.retryable, none: repair.noInitialToken },
    { retryable: 1, none: 0 },
  );
  // The next history request hangs, which keeps the activation running mid-job.
  mode = "off";
  f.server.injectFault(
    (request) => new URL(request.url).pathname.endsWith("/messages"),
    { kind: "hang" },
    1,
  );
  f.clock.advance(300_000);
  const running = f.run();
  const seen = f.history.requests;
  for (let i = 0; i < 100 && f.history.requests === seen; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(f.history.requests > seen, "an activation is waiting on history");
  assert.equal(await f.account.retryBlockedCoverage(), true);
  await running;
  const gap = f.database.prepare("SELECT state,pages FROM room_gap").get() as { pages: number };
  assert.ok(gap.pages <= 1);
  for (let i = 0; i < 12 && f.account.coverage().state !== "covered"; i++) {
    f.clock.advance(5_000);
    await f.run();
  }
  assert.equal(f.account.coverage().state, "covered");
});

void test("a single history 503 is retried after restart without operator action", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.server.addRoom(other);
  await f.open("shadow");
  for (let i = 0; i < 60; i++) f.say("$gap-" + i, "placeholder");
  f.say("$healthy", "placeholder", other);
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
    kind: "reply",
    response: () => Response.json({ errcode: "M_UNAVAILABLE" }, { status: 503 }),
  });
  await f.account.requestSync({ reason: "tool" });
  assert.ok(f.logs.some((log) => log.job === "gap" && log.reason === "history_deferred"));
  f.restart();
  for (let i = 0; i < 4; i++) {
    f.clock.advance(30_000);
    await f.run();
  }
  assert.equal((await f.account.changes({ after: 0, roomId: other })).entries.length, 1);
  assert.equal(f.account.coverage().state, "covered");
  assert.equal((await f.account.changes({ after: 0, roomId: room })).entries.length, 60);
});

void test("an exhausted pending row keeps a late-key wake across a scoped event 503", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  await f.open("shadow");
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$exhausted",
    sender,
    content: { session_id: "exhausted" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  const head = (await f.account.journalHead()).head;
  f.database.prepare("UPDATE pending_key SET attempts=5").run();
  f.database.prepare("UPDATE journal SET attempts=5 WHERE pending=1").run();
  f.server.injectFault(
    (request) => decodeURIComponent(new URL(request.url).pathname).endsWith("/event/$exhausted"),
    {
      kind: "reply",
      response: () => Response.json({ errcode: "M_UNAVAILABLE" }, { status: 503 }),
    },
  );
  f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "exhausted" } });
  await f.account.requestSync({ reason: "tool" });
  f.restart();
  f.clock.advance(60_000);
  await f.run();
  const entries = (await f.account.changes({ after: head, roomId: room })).entries;
  assert.deepEqual(
    entries.map(({ eventId, seq }) => [eventId, seq]),
    [["$exhausted", head]],
  );
});

void test("a deferred edit retains the source bundle when event readback omits it", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  f.say("$replacement", "placeholder-2", room, sender, {
    "m.relates_to": { rel_type: "m.replace", event_id: "$bundled" },
    "m.new_content": { msgtype: "m.text", body: "placeholder-2" },
  });
  f.clock.advance(1);
  f.beforeNextSync(() => {
    f.server.injectTimelineEvent(room, {
      type: "m.room.message",
      event_id: "$bundled",
      sender,
      content: { msgtype: "m.text", body: "placeholder-1" },
      origin_server_ts: f.clock.now(),
      unsigned: { "m.relations": { "m.replace": { event_id: "$replacement" } } },
    });
  });
  f.server.injectFault(
    (request) => decodeURIComponent(new URL(request.url).pathname).endsWith("/event/$replacement"),
    {
      kind: "reply",
      response: () => Response.json({ errcode: "M_UNAVAILABLE" }, { status: 503 }),
    },
  );
  f.server.injectFault(
    (request) => decodeURIComponent(new URL(request.url).pathname).endsWith("/event/$bundled"),
    {
      kind: "reply",
      response: () =>
        Response.json({
          type: "m.room.message",
          event_id: "$bundled",
          sender,
          origin_server_ts: f.clock.now() - 60_000,
          content: { msgtype: "m.text", body: "placeholder-1" },
        }),
    },
  );
  await f.open("shadow");
  assert.equal(f.account.coverage().oldestGap?.reason, "unresolved_event_verification");
  const captured = f.clock.now();
  f.restart();
  f.clock.advance(6 * 86_400_000);
  await f.run();
  const entries = (await f.account.changes({ after: 0, roomId: room })).entries;
  assert.deepEqual(
    entries.map(({ eventId, text, edited }) => [eventId, text, edited]),
    [["$bundled", "placeholder-2", true]],
  );
  assert.equal(entries[0]?.receivedAt, captured);
  f.clock.advance(86_400_000);
  assert.deepEqual((await f.account.changes({ after: 0, roomId: room })).entries, []);
});

void test("a backup 503 cannot consume the last periodic key attempt", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  await f.open("shadow");
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$backup-retry",
    sender,
    content: { session_id: "last-attempt" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  f.database.prepare("UPDATE pending_key SET attempts=4").run();
  f.crypto.restoreFromBackup = async (_room, sessionId, read) => {
    await read("fixture");
    f.keys.add(sessionId);
    return true;
  };
  const path = (request: Request) => request.url.includes("/room_keys/keys/");
  f.server.injectFault(path, { kind: "reply", response: () => Response.json({}, { status: 503 }) });
  f.clock.advance(60_000);
  await f.run();
  assert.equal(f.database.prepare("SELECT attempts FROM pending_key").get()?.attempts, 4);
  f.restart();
  f.server.injectFault(path, {
    kind: "reply",
    response: () =>
      Response.json({
        first_message_index: 0,
        forwarded_count: 0,
        is_verified: false,
        session_data: { ephemeral: "fixture", mac: "fixture", ciphertext: "fixture" },
      }),
  });
  f.clock.advance(60_000);
  await f.run();
  assert.equal((await f.account.changes({ after: 0, roomId: room })).entries[0]?.text, "decrypted");
});

void test("a backup with insufficient sender proof stays hidden and is retried when a key arrives", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  await f.open("shadow");
  const decrypt = f.crypto.decrypt.bind(f.crypto);
  f.crypto.decrypt = async (event, bridge) =>
    f.keys.has("legitimate")
      ? decrypt(event, bridge)
      : { kind: "invalid", reason: "sender_mismatch", retrySenderProof: true };
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$proven-later",
    sender,
    content: { session_id: "legitimate" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.account.coverage().waitingForKeys, 1);
  assert.deepEqual((await f.account.changes({ after: 0, roomId: room })).entries, []);
  f.restart();
  f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "legitimate" } });
  await f.account.requestSync({ reason: "tool" });
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.eventId,
    "$proven-later",
  );
});

void test("a malformed bridge state response is retried before dropping a received event", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, {
    encrypted: true,
    creator: sender,
    bridge: { bridgebot: sender, protocol: { id: "signal" } },
  });
  await f.open("shadow");
  const decrypt = f.crypto.decrypt.bind(f.crypto);
  f.crypto.decrypt = (event, bridge) =>
    bridge === sender
      ? decrypt(event, bridge)
      : Promise.resolve({ kind: "invalid", reason: "sender_mismatch" });
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/state"), {
    kind: "reply",
    response: () => new Response("[{"),
  });
  f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "bridge" } });
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$bridge",
    sender: "@member:test",
    content: { session_id: "bridge" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  f.restart();
  f.clock.advance(60_000);
  await f.run();
  const entries = (await f.account.changes({ after: 0, roomId: room })).entries;
  assert.deepEqual(
    entries.map(({ eventId, sender }) => [eventId, sender]),
    [["$bridge", "@member:test"]],
  );
});

void test("reopening after a failed cursor commit preserves the applied journal exactly once", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  await f.open("shadow");
  const previous = f.cursor();
  f.server.queueToDevice({ type: "m.room_key", sender, content: { session_id: "commit" } });
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$commit",
    sender,
    content: { session_id: "commit" },
    origin_server_ts: f.clock.now(),
  });
  f.database.exec(`CREATE TRIGGER fail_cursor BEFORE UPDATE OF next_batch ON account
    BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END;`);
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.cursor(), previous);
  assert.equal(f.keys.has("commit"), true);
  assert.equal((await f.account.journalHead()).head, 1);
  f.database.exec("DROP TRIGGER fail_cursor");
  f.restart();
  f.clock.advance(2_000);
  await f.run();
  assert.notEqual(f.cursor(), previous);
  await f.account.requestSync({ reason: "tool" });
  const entries = (await f.account.changes({ after: 0, roomId: room })).entries;
  assert.deepEqual(
    entries.map(({ eventId, seq, rev }) => [eventId, seq, rev]),
    [["$commit", 1, 1]],
  );
});

void test("a persistent decryption retry in one room does not block ingestion for another", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { encrypted: true });
  f.server.addRoom(other);
  await f.open("shadow");
  f.crypto.decrypt = async () => ({ kind: "retryable", reason: "storage" });
  f.server.injectTimelineEvent(room, {
    type: "m.room.encrypted",
    event_id: "$retryable",
    sender,
    content: { session_id: "retryable" },
    origin_server_ts: f.clock.now(),
  });
  f.say("$unblocked", "placeholder", other);
  await f.account.requestSync({ reason: "tool" });
  f.restart();
  f.clock.advance(60_000);
  await f.run();
  const entries = await f.account.changes({ after: 0, roomId: other });
  assert.deepEqual(
    entries.entries.map(({ eventId }) => eventId),
    ["$unblocked"],
  );
});

void test("room-gap staging follows the journal retention window", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  for (let i = 0; i < 60; i++) f.say("$staged-" + i, "placeholder");
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/messages"), {
    kind: "reply",
    response: () => Response.json({ chunk: [] }),
  });
  await f.account.requestSync({ reason: "tool" });
  f.clock.advance(2_000);
  await f.run();
  const staged = () => f.database.prepare("SELECT COUNT(*) AS count FROM gap_event").get()?.count;
  assert.equal(staged(), 50);
  await f.account.setMode("off", 1);
  f.restart();
  f.clock.advance(8 * 86_400_000);
  f.account.pruneLocalRetention(f.clock.now());
  assert.equal(staged(), 0);
  assert.equal(f.account.coverage().oldestGap?.reason, "gap_payload_expired");
  await f.account.setMode("shadow", 2);
  f.say("$after-loss", "still kept out of raw staging");
  await f.account.requestSync({ reason: "tool" });
  assert.equal(staged(), 0);
});

void test("redacting active edits restores the previous verified source at the original sequence", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  f.say("$base", "original");
  for (const [id, body] of [
    ["$edit-one", "one"],
    ["$edit-two", "two"],
  ]) {
    f.clock.advance(1);
    f.say(id, body, room, sender, {
      "m.relates_to": { rel_type: "m.replace", event_id: "$base" },
      "m.new_content": { msgtype: "m.text", body },
    });
  }
  await f.account.requestSync({ reason: "tool" });
  const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
  for (const [index, target, text] of [
    [0, "$edit-two", "one"],
    [1, "$edit-one", "original"],
  ] as const) {
    f.restart();
    await client.redact(room, target, "redact-" + index);
    await f.account.requestSync({ reason: "tool" });
    const row = (await f.account.changes({ after: 3 + index, roomId: room })).entries[0];
    assert.deepEqual(
      [row?.seq, row?.rev, row?.text, row?.edited],
      [1, 4 + index, text, index === 0],
    );
  }
});

for (const migrated of [false, true]) {
  void test(
    "redacting an edit restores its late original" + (migrated ? " after migration" : ""),
    async (t) => {
      const f = setup();
      t.after(() => f.database.close());
      f.server.addRoom(room, { encrypted: true });
      await f.open("shadow");
      f.server.injectTimelineEvent(room, {
        type: "m.room.encrypted",
        event_id: "$late-original",
        sender,
        content: { session_id: "late-original" },
        origin_server_ts: f.clock.now(),
      });
      f.clock.advance(1);
      f.say("$edit-first", "edited", room, sender, {
        "m.relates_to": { rel_type: "m.replace", event_id: "$late-original" },
        "m.new_content": { msgtype: "m.text", body: "edited" },
      });
      await f.account.requestSync({ reason: "tool" });
      f.server.queueToDevice({
        type: "m.room_key",
        sender,
        content: { session_id: "late-original" },
      });
      await f.account.requestSync({ reason: "tool" });
      const edited = (await f.account.changes({ after: 0, roomId: room })).entries.at(-1);
      assert.equal(edited?.text, "edited");
      if (migrated) f.database.exec("DELETE FROM journal_message_source");
      else
        assert.equal(
          f.database.prepare("SELECT 1 FROM journal_message_source WHERE edited=0").get() !==
            undefined,
          true,
        );
      f.restart();
      const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
      await client.redact(room, "$edit-first", "redact-edit-first");
      await f.account.requestSync({ reason: "tool" });
      const restored = (await f.account.changes({ after: edited.rev, roomId: room })).entries[0];
      assert.deepEqual(
        [restored?.seq, restored?.text, restored?.edited],
        [edited.seq, "decrypted", false],
      );
    },
  );
}

void test("a parked device upload and exhausted crypto request allowance leave sync checkpointed", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  let requests = 0;
  f.crypto.flush = async (send) => {
    for (let i = 0; i < 20; i++) {
      await send("POST", "/_matrix/client/v3/keys/query", { device_keys: {} });
      requests++;
    }
    throw new CryptoRequestParked("upload");
  };
  await f.open("shadow");
  assert.ok(f.cursor());
  assert.ok(requests > 0 && requests <= 15);
  f.crypto.flush = async () => {
    throw new CryptoRequestParked("upload");
  };
  f.restart();
  f.say("$after-parked-keys", "received");
  f.clock.advance(1_000);
  await f.account.requestSync({ reason: "tool" });
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.eventId,
    "$after-parked-keys",
  );
});

void test("retention records exact evictions for rows in the transferred journal", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  f.say("$aged-cutover", "expires after seven days");
  await f.account.requestSync({ reason: "tool" });
  f.database.prepare("INSERT INTO journal_meta VALUES ('transfer_head',1)").run();
  await f.account.setMode("off", (await f.account.mode()).generation);
  const requests = f.trace.length;
  f.clock.advance(8 * 86_400_000);
  assert.equal(f.account.pruneLocalRetention(f.clock.now()), false);
  assert.equal(f.trace.length, requests);
  const row = f.database.prepare("SELECT event_id,seq,rev FROM journal_eviction").get();
  assert.deepEqual({ ...row }, { event_id: "$aged-cutover", seq: 1, rev: 1 });
  assert.equal((await f.account.changes({ after: 0 })).floor, 1);
  assert.equal((await f.account.changes({ after: 0, roomId: room })).roomFloor, 1);
  assert.equal((await f.account.changes({ after: 0, roomId: other })).roomFloor, 0);
});

void test("off-mode retention drops abandoned captures and preserves applied scope holds", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  await f.account.setMode("off", (await f.account.mode()).generation);
  const captured = f.clock.now();
  const other = "!other:test";
  f.database
    .prepare("INSERT INTO sync_round VALUES (1,'directory',NULL,NULL,'capture',?,0,0)")
    .run(captured);
  f.database
    .prepare("INSERT INTO sync_round VALUES (2,'sync','begin','end','timeline',?,0,0)")
    .run(captured);
  f.database.prepare("INSERT INTO round_room VALUES (2,?,'join',0,NULL)").run(other);
  const stage = f.database.prepare(
    "INSERT INTO sync_stage(round_id,section,ordinal,room_id,payload,bytes) VALUES (?,5,1,?,?,?)",
  );
  stage.run(1, room, "[1]", 3);
  stage.run(2, other, "[2]", 3);
  f.restart();
  const requests = f.trace.length;
  f.clock.advance(8 * 86_400_000);
  f.account.pruneLocalRetention(f.clock.now());
  f.restart();
  assert.equal(f.trace.length, requests);
  assert.deepEqual(f.database.prepare("SELECT payload FROM sync_stage").all(), []);
  assert.deepEqual(f.database.prepare("SELECT id FROM sync_round").all(), []);
  const row = f.database
    .prepare("SELECT room_id,from_token,reason FROM room_gap WHERE round_id=2")
    .get();
  assert.deepEqual(
    { ...row },
    { room_id: other, from_token: "begin", reason: "sync_payload_expired" },
  );
});

void test("a delayed shadow capture keeps its original plaintext retention deadline", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");

  // Start from a complete capture whose timeline had to resume in a later activation.
  const captured = f.clock.now();
  const from = f.cursor();
  const record = JSON.stringify({
    kind: "timeline",
    event: {
      roomId: room,
      eventId: "$delayed-capture",
      sender,
      outerType: "m.room.message",
      content: { msgtype: "m.text", body: "placeholder" },
      originServerTs: captured,
    },
  });
  f.database
    .prepare("INSERT INTO sync_round VALUES (100,'sync',?,?,'timeline',?,0,0)")
    .run(from, from, captured);
  f.database
    .prepare("INSERT INTO sync_stage VALUES (100,5,1,?,?,?)")
    .run(room, record, Buffer.byteLength(record));
  const day = 86_400_000;
  f.clock.advance(6 * day);
  f.restart();
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.database.prepare("SELECT payload FROM sync_stage").get(), undefined);
  assert.equal(
    f.database.prepare("SELECT received_at FROM journal WHERE event_id='$delayed-capture'").get()
      ?.received_at,
    captured,
  );
  const [visible] = await f.account.latest({ roomId: room, limit: 1 });
  assert.equal(visible.text, "placeholder");

  f.clock.advance(day);
  assert.deepEqual(await f.account.latest({ roomId: room, limit: 1 }), []);
  f.account.pruneLocalRetention(f.clock.now());
  assert.equal(
    f.database.prepare("SELECT text FROM journal WHERE event_id='$delayed-capture'").get(),
    undefined,
  );
  assert.equal(
    f.database
      .prepare("SELECT payload FROM journal_message_source WHERE original_id='$delayed-capture'")
      .get(),
    undefined,
  );
});

void test("a late edit and its redaction keep an expired plaintext original out of shadow storage", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");

  const original = "$expired-original";
  const edit = "$late-edit";
  const originalText = "expired placeholder";
  f.say(original, originalText);
  await f.account.requestSync({ reason: "tool" });
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.text,
    originalText,
  );

  f.clock.advance(7 * 86_400_000 + 1);
  f.account.pruneLocalRetention(f.clock.now());
  const basePayload = () =>
    f.database
      .prepare("SELECT payload FROM journal_message_source WHERE original_id=? AND source_id=?")
      .get(original, original)?.payload;
  assert.equal(basePayload(), undefined);
  assert.ok(
    f.database.prepare("SELECT 1 FROM journal_expired_origin WHERE event_id=?").get(original),
  );
  f.restart();

  f.say(edit, "late edit placeholder", room, sender, {
    "m.relates_to": { rel_type: "m.replace", event_id: original },
    "m.new_content": { msgtype: "m.text", body: "late edit placeholder" },
  });
  await f.account.requestSync({ reason: "tool" });
  assert.equal(basePayload(), undefined);
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.text,
    "late edit placeholder",
  );

  const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
  await client.redact(room, edit, "redact-late-edit");
  await f.account.requestSync({ reason: "tool" });
  const entries = (await f.account.changes({ after: 0, roomId: room })).entries;
  assert.equal(entries.find(({ eventId }) => eventId === original)?.text, "");
  assert.equal(basePayload(), undefined);
});

void test("an edit of a previously unseen old plaintext event verifies ownership without retaining its body", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);

  const original = "$unseen-original";
  const edit = "$unseen-original-edit";
  f.server.injectTimelineEvent(room, {
    event_id: original,
    type: "m.room.message",
    sender,
    content: { msgtype: "m.text", body: "old unseen body" },
    origin_server_ts: f.clock.now() - 8 * 86_400_000,
  });
  await f.open("shadow");
  assert.deepEqual((await f.account.changes({ after: 0, roomId: room })).entries, []);
  f.say(edit, "fresh edit", room, sender, {
    "m.relates_to": { rel_type: "m.replace", event_id: original },
    "m.new_content": { msgtype: "m.text", body: "fresh edit" },
  });
  await f.account.requestSync({ reason: "tool" });
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.text,
    "fresh edit",
  );
  const client = createMatrixClient(f.server.session, { fetch: f.server.fetch });
  await client.redact(room, edit, "redact-unseen-edit");
  await f.account.requestSync({ reason: "tool" });
  assert.equal((await f.account.changes({ after: 0, roomId: room })).entries[0]?.text, "");
  assert.equal(
    f.database.prepare("SELECT 1 FROM journal_message_source WHERE source_id=?").get(original),
    undefined,
  );
});

void test("a fresh edit stays readable when its expired original is waiting for pruning", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  const original = "$expired-unpruned";
  f.say(original, "original placeholder");
  await f.account.requestSync({ reason: "tool" });
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.text,
    "original placeholder",
  );

  const originalReceipt = f.clock.now();
  const day = 86_400_000;
  f.clock.advance(7 * day + 1);
  const editReceipt = f.clock.now();
  f.database
    .prepare("UPDATE jobs SET due_at=? WHERE kind='maintenance'")
    .run(f.clock.now() + 60_000);
  assert.deepEqual((await f.account.changes({ after: 0, roomId: room })).entries, []);
  f.say("$fresh-on-expiry", "edit placeholder", room, sender, {
    "m.relates_to": { rel_type: "m.replace", event_id: original },
    "m.new_content": { msgtype: "m.text", body: "edit placeholder" },
  });
  await f.account.requestSync({ reason: "tool" });
  const [fresh] = (await f.account.changes({ after: 0, roomId: room })).entries;
  assert.equal(fresh?.text, "edit placeholder");
  assert.equal(fresh?.receivedAt, editReceipt);
  assert.equal(
    f.database
      .prepare("SELECT received_at FROM journal_expired_origin WHERE event_id=?")
      .get(original)?.received_at,
    originalReceipt,
  );
  assert.equal(
    f.database.prepare("SELECT 1 FROM journal_message_source WHERE source_id=?").get(original),
    undefined,
  );
  f.account.pruneLocalRetention(f.clock.now());
  assert.equal(
    (await f.account.changes({ after: 0, roomId: room })).entries[0]?.text,
    "edit placeholder",
  );
});

for (const detached of [false, true]) {
  void test(`${detached ? "detached" : "in-round"} gap replay preserves receipt time and expires lost coverage`, async (t) => {
    const f = setup();
    t.after(() => f.database.close());
    f.server.addRoom(room);
    f.server.addRoom(other);
    await f.open("shadow");
    const day = 86_400_000;
    const now = f.clock.now();
    const from = f.cursor();
    if (!detached)
      f.database
        .prepare("INSERT INTO sync_round VALUES (100,'sync',?,?,'gap_replay',?,0,0)")
        .run(from, from, now - 6 * day);
    for (const [roomId, eventId, receivedAt] of [
      [room, "$retained-gap", now - 6 * day],
      [other, "$expired-gap", now - 7 * day],
    ] as const) {
      f.database
        .prepare(`INSERT INTO room_gap(room_id,from_token,state,round_id,opened_at)
         VALUES (?,?,'closed',100,?)`)
        .run(roomId, from, receivedAt);
      f.database
        .prepare("INSERT INTO coverage_gap_job(round_id,room_id,detached) VALUES (100,?,?)")
        .run(roomId, Number(detached));
      const payload = JSON.stringify({
        roomId,
        eventId,
        sender,
        outerType: "m.room.message",
        content: { msgtype: "m.text", body: "staged gap payload" },
        originServerTs: receivedAt,
      });
      f.database
        .prepare("INSERT INTO gap_event VALUES (100,?,0,?,?,?)")
        .run(roomId, payload, receivedAt, Buffer.byteLength(payload));
    }
    f.restart();
    await f.account.requestSync({ reason: "tool" });
    assert.deepEqual(
      f.database
        .prepare("SELECT event_id,received_at FROM journal ORDER BY seq")
        .all()
        .map(({ event_id, received_at }) => [event_id, received_at]),
      [["$retained-gap", now - 6 * day]],
    );
    assert.deepEqual(f.database.prepare("SELECT payload FROM gap_event").all(), []);
    assert.equal(f.account.coverage().oldestGap?.reason, "gap_payload_expired");
  });
}

void test("timeline staging behind a gap keeps the original capture deadline", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  const day = 86_400_000;
  const capture = f.clock.now();
  const from = f.cursor();
  f.database
    .prepare("INSERT INTO sync_round VALUES (100,'sync',?,?,'timeline',?,0,0)")
    .run(from, from, capture);
  f.database
    .prepare(`INSERT INTO room_gap(room_id,from_token,state,round_id,opened_at)
     VALUES (?,?,'blocked',99,?)`)
    .run(room, from, capture);
  f.database
    .prepare("INSERT INTO coverage_gap_job(round_id,room_id,detached) VALUES (99,?,1)")
    .run(room);
  const record = JSON.stringify({
    kind: "timeline",
    event: {
      roomId: room,
      eventId: "$behind-gap",
      sender,
      outerType: "m.room.message",
      content: { msgtype: "m.text", body: "delayed timeline payload" },
      originServerTs: capture,
    },
  });
  f.database
    .prepare("INSERT INTO sync_stage VALUES (100,5,1,?,?,?)")
    .run(room, record, Buffer.byteLength(record));
  f.clock.advance(6 * day);
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.database.prepare("SELECT received_at FROM gap_event").get()?.received_at, capture);
  f.clock.advance(day);
  f.account.pruneLocalRetention(f.clock.now());
  assert.deepEqual(f.database.prepare("SELECT payload FROM gap_event").all(), []);
  assert.equal(f.account.coverage().oldestGap?.reason, "gap_payload_expired");
});

void test("expired captured timelines drop their payloads and retain the affected room boundary", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  const capture = f.clock.now() - 7 * 86_400_000;
  const from = f.cursor();
  const record = JSON.stringify({
    kind: "timeline",
    event: {
      roomId: room,
      eventId: "$expired-round",
      sender,
      outerType: "m.room.message",
      content: { msgtype: "m.text", body: "expired timeline payload" },
      originServerTs: capture,
    },
  });
  f.database
    .prepare("INSERT INTO sync_round VALUES (100,'sync',?,?,'timeline',?,0,0)")
    .run(from, from, capture);
  f.database
    .prepare("INSERT INTO sync_stage VALUES (100,5,1,?,?,?)")
    .run(room, record, Buffer.byteLength(record));
  await f.account.requestSync({ reason: "tool" });
  assert.deepEqual(
    f.database.prepare("SELECT payload FROM sync_stage WHERE round_id=100").all(),
    [],
  );
  assert.deepEqual(
    f.database.prepare("SELECT text FROM journal WHERE event_id='$expired-round'").all(),
    [],
  );
  const gap = f.account.coverage().oldestGap;
  assert.equal(gap?.roomId, room);
  assert.equal(gap?.reason, "sync_payload_expired");
});

void test("departed room names and expired global sender-cache rows disappear in off mode", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { members: [sender] });
  await f.open("shadow");

  f.server.injectTimelineEvent(room, {
    type: "m.room.member",
    sender,
    state_key: sender,
    content: { membership: "join", displayname: "placeholder" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  assert.deepEqual(await f.account.senderNames([sender]), { [sender]: "placeholder" });
  const { userId } = f.server.session;
  f.server.injectTimelineEvent(room, {
    type: "m.room.member",
    sender: userId,
    state_key: userId,
    content: { membership: "leave" },
    origin_server_ts: f.clock.now(),
  });
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.account.roomRecord(room), undefined);
  await f.account.setMode("off", 1);
  // An independently fetched global name also expires if the object stays off.
  f.database
    .prepare("INSERT INTO sender_profile VALUES (?,?,?)")
    .run(sender, "cached", f.clock.now());
  f.clock.advance(8 * 86_400_000);
  assert.deepEqual(await f.account.senderNames([sender]), {});
  f.account.pruneLocalRetention(f.clock.now());
  assert.deepEqual(f.database.prepare("SELECT * FROM sender_profile").all(), []);
  assert.deepEqual(
    f.database.prepare("SELECT * FROM room_profile WHERE user_id=?").all(sender),
    [],
  );
  assert.deepEqual(await f.account.senderNames([sender]), {});
});

void test("current member names survive aging and clear on display-name removal or departure", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room, { members: [sender] });
  await f.open("shadow");
  const member = async (content: JsonObject) => {
    f.server.injectTimelineEvent(room, {
      type: "m.room.member",
      sender,
      state_key: sender,
      content,
      origin_server_ts: f.clock.now(),
    });
    await f.account.requestSync({ reason: "tool" });
  };
  await member({ membership: "join", displayname: "current" });
  f.clock.advance(8 * 86_400_000);
  f.account.pruneLocalRetention(f.clock.now());
  assert.deepEqual(await f.account.senderNames([sender]), { [sender]: "current" });
  await member({ membership: "join" });
  assert.deepEqual(
    f.database.prepare("SELECT name FROM room_profile WHERE user_id=?").all(sender),
    [],
  );
  await member({ membership: "join", displayname: "returning" });
  assert.deepEqual(await f.account.senderNames([sender]), { [sender]: "returning" });
  await member({ membership: "leave", displayname: "returning" });
  assert.deepEqual(
    f.database.prepare("SELECT name FROM room_profile WHERE user_id=?").all(sender),
    [],
  );
});

void test("permanent verifier failures park across restarts and reopen only the exact scope", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");
  const now = f.clock.now();
  const seed = f.database.prepare(
    "INSERT INTO coverage_verification(room_id,event_id,payload,opened_at,due_at) VALUES (?,?,?,?,?)",
  );
  for (const id of ["$blocked-a", "$blocked-b"])
    seed.run(room, id, JSON.stringify([room, id, sender, "m.room.message"]), now, now);
  let reads = 0;
  f.server.injectFault(
    (request) => decodeURIComponent(new URL(request.url).pathname).includes("/event/$blocked-"),
    {
      kind: "reply",
      response: () => {
        reads++;
        return Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 });
      },
    },
    11,
  );
  for (let step = 0; step < 12; step++) {
    f.clock.advance(5 * 60_000);
    await f.run();
  }
  assert.equal(reads, 10);
  assert.equal(f.account.coverage().oldestGap?.reason, "event_verification_parked");
  f.restart();
  f.clock.advance(5 * 60_000);
  await f.run();
  assert.equal(reads, 10);
  assert.equal(await f.account.reopenVerification("!wrong:test", "$blocked-a"), false);
  assert.equal(await f.account.reopenVerification(room, "$blocked-a"), true);
  await f.run();
  assert.equal(reads, 11);
  const states = f.database
    .prepare("SELECT event_id,parked FROM coverage_verification ORDER BY event_id")
    .all();
  assert.deepEqual(
    states.map(({ event_id, parked }) => [event_id, parked]),
    [
      ["$blocked-a", 0],
      ["$blocked-b", 1],
    ],
  );
  f.clock.advance(7 * 86_400_000);
  assert.equal(await f.account.reopenVerification(room, "$blocked-b"), false);
  await f.run();
  assert.equal(reads, 11);
  assert.equal(f.account.coverage().oldestGap?.reason, "event_payload_expired");
});

void test("shadow pruning continues but only live dispatches backup uploads", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  let pruned = 0;
  let triedBackup = 0;
  Object.assign(f.crypto, {
    async prune() {
      pruned++;
    },
    async flushBackup() {
      triedBackup++;
      throw new Error("backup upload unavailable");
    },
  });
  await f.open("shadow");
  f.restart();
  f.clock.advance(60_000);
  await f.run();
  assert.equal(triedBackup, 0);
  assert.equal(pruned, 1);
  await f.account.setMode("live", 1);
  f.clock.advance(60_000);
  await f.run();
  assert.equal(triedBackup, 1);
  assert.equal(pruned, 2);
});

void test("backup dispatch rechecks its generation after an asynchronous preparation", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  let dispatched = false;
  Object.assign(f.crypto, {
    async flushBackup(send: ReturnType<typeof createMatrixClient>["request"]) {
      await f.account.setMode("shadow", 1);
      try {
        await send("PUT", "/_matrix/client/v3/room_keys/keys?version=1", {});
        dispatched = true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("Fixture")) throw error;
      }
      return false;
    },
  });
  f.server.injectFault((request) => new URL(request.url).pathname.endsWith("/room_keys/keys"), {
    kind: "reply",
    response: () => {
      dispatched = true;
      return Response.json({});
    },
  });
  await f.open("live");
  f.clock.advance(60_000);
  await f.run();
  assert.equal(dispatched, false);
  assert.deepEqual(await f.account.mode(), { mode: "shadow", generation: 2 });
});

function trackDeadlines(t: test.TestContext) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let uncancelable = 0;

  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const id = realSetTimeout(
      (...cbArgs: unknown[]) => {
        pending.delete(id);
        callback(...cbArgs);
      },
      ms,
      ...args,
    );
    pending.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) pending.delete(id);
    return realClearTimeout(id);
  }) as typeof clearTimeout;
  AbortSignal.timeout = (ms: number) => {
    uncancelable++;
    return realAbortTimeout(ms);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    AbortSignal.timeout = realAbortTimeout;
  });
  return {
    get pendingCount() {
      return pending.size;
    },
    get uncancelableCount() {
      return uncancelable;
    },
  };
}

void test("run clears its deadline timer after normal completion, job failure, and operator interrupt", async (t) => {
  const f = setup();
  t.after(() => f.database.close());
  f.server.addRoom(room);
  await f.open("shadow");

  const tracker = trackDeadlines(t);

  // 1. Normal completion
  f.say("$normal-1", "hello");
  await f.account.requestSync({ reason: "tool" });
  assert.equal(tracker.uncancelableCount, 0);
  assert.equal(tracker.pendingCount, 0);

  // 2. Job throws
  f.server.injectFault("/_matrix/client/v3/sync", { kind: "server_error" }, 1);
  await f.account.requestSync({ reason: "tool" });
  assert.equal(f.account.coverage().failureCount, 1);
  assert.equal(tracker.uncancelableCount, 0);
  assert.equal(tracker.pendingCount, 0);

  // 3. Operator interrupt
  let enteredSync!: () => void;
  const syncEntered = new Promise<void>((resolve) => {
    enteredSync = resolve;
  });
  f.beforeNextSync(() => enteredSync());
  f.server.injectFault("/_matrix/client/v3/sync", { kind: "hang" }, 1);
  // Advance past the retry backoff from step 2 so sync is due immediately.
  f.clock.advance(60_000);
  const running = f.account.requestSync({ reason: "tool" });
  await syncEntered;
  await f.account.setMode("off", 1);
  await running;
  assert.equal(f.account.coverage().failureCount, 1);
  assert.equal(tracker.uncancelableCount, 0);
  assert.equal(tracker.pendingCount, 0);
});

void test("run aborts on activationMs deadline with TimeoutError and records retry while operator interrupt skips retry", async (t) => {
  async function withHangingSync() {
    const f = setup();
    t.after(() => f.database.close());
    f.server.addRoom(room);
    await f.open("shadow");

    let capturedSignal: AbortSignal | undefined;
    let entered!: () => void;
    const syncEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const baseClient = createMatrixClient(f.server.session, { fetch: f.server.fetch });
    const hangingClient = {
      ...baseClient,
      sync(input: Parameters<typeof baseClient.sync>[0]) {
        capturedSignal = input.signal;
        entered();
        return new Promise<never>((_resolve, reject) => {
          if (input.signal?.aborted) {
            reject(input.signal.reason);
            return;
          }
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), {
            once: true,
          });
        });
      },
    };
    const account = new BeeperAccount(
      {
        sql: {
          exec<T>(query: string, ...params: (number | string | null | ArrayBuffer)[]): Iterable<T> {
            return f.database
              .prepare(query)
              .all(
                ...params.map((value) =>
                  value instanceof ArrayBuffer ? new Uint8Array(value) : value,
                ),
              ) as T[];
          },
        },
        transactionSync(run) {
          f.database.exec("BEGIN");
          try {
            const value = run();
            f.database.exec("COMMIT");
            return value;
          } catch (err) {
            f.database.exec("ROLLBACK");
            throw err;
          }
        },
        setAlarm: (at) => f.alarm.setAlarm(at),
        deleteAlarm: () => f.alarm.deleteAlarm(),
      },
      {
        clock: f.clock,
        loadDevice: async () => ({ ...f.server.session, client: hangingClient, crypto: f.crypto }),
      },
    );
    return {
      f,
      account,
      syncEntered,
      get signal() {
        return capturedSignal;
      },
    };
  }

  // Case 1: Deadline timeout at activationMs (25_000 ms)
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const timed = await withHangingSync();
    const runPromise = timed.account.requestSync({ reason: "tool" });
    await timed.syncEntered;
    assert.ok(timed.signal);
    assert.equal(timed.signal.aborted, false);
    t.mock.timers.tick(24_999);
    assert.equal(timed.signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(timed.signal.aborted, true);
    assert.ok(timed.signal.reason instanceof DOMException);
    assert.equal(timed.signal.reason.name, "TimeoutError");
    await runPromise;
    assert.equal(timed.account.coverage().failureCount, 1);
    const job = timed.f.database
      .prepare("SELECT attempts FROM jobs WHERE kind='sync' AND scope=''")
      .get() as { attempts: number } | undefined;
    assert.equal(job?.attempts, 1);

    // Case 2: Operator interrupt aborts without recording a retry
    const interrupted = await withHangingSync();
    const interruptRun = interrupted.account.requestSync({ reason: "tool" });
    await interrupted.syncEntered;
    assert.ok(interrupted.signal);
    assert.equal(interrupted.signal.aborted, false);
    await interrupted.account.setMode("off", 1);
    await interruptRun;
    assert.equal(interrupted.signal.aborted, true);
    assert.notEqual(
      (interrupted.signal.reason as { name?: string } | undefined)?.name,
      "TimeoutError",
    );
    assert.equal(interrupted.account.coverage().failureCount, 0);
  } finally {
    t.mock.timers.reset();
  }
});
