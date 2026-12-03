import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  isRecord,
  type InboxTool,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { BeeperMedia, type MediaBucket } from "@-/ai.leonsilicon.services.beeper-media";
import {
  dropReply,
  ManualClock,
  offlineFetch,
  readGoFixture,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  BeeperInbox,
  CheckedMetadataWriter,
  metadataAttempts,
  SendLedger,
  createInboxMatrix,
  createInboxMcp,
  inboxCatalog,
  payloadHash,
  txnIdFor,
  type InboxDatabase,
} from "../+.ts";
import { InboxHistory } from "#history";
import { InboxSend } from "#send";
import { fakeMatrix } from "./fake-matrix.ts";
import {
  bridgeUser,
  dotRoom,
  fakeAccount,
  fakeCrypto,
  fakeWriter,
  grokRoom,
  plainRoom,
  responseTransport,
  roomId,
  userId,
  wire,
} from "./support.ts";

const origin = "https://test-matrix.example.test";
function setup() {
  const sql = new DatabaseSync(":memory:");
  const database: InboxDatabase = {
    sql: {
      exec: <Row extends Record<string, string | number | ArrayBuffer | null>>(
        query: string,
        ...bindings: (string | number | ArrayBuffer | null)[]
      ) =>
        sql
          .prepare(query)
          .all(
            ...bindings.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          ) as Row[],
    },
    transactionSync(run) {
      sql.exec("BEGIN");
      try {
        const result = run();
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const matrix = fakeMatrix();
  const writer = fakeWriter();
  const account = fakeAccount(writer);
  const clock = new ManualClock();
  const transport = responseTransport(origin, offlineFetch(new Map([[origin, matrix.handle]])));
  const shares: string[][] = [];
  const media = new BeeperMedia({} as MediaBucket, {
    async upload() {
      throw new Error("unexpected media");
    },
    async download() {
      throw new Error("unexpected media");
    },
  });
  const options = {
    database,
    account,
    matrix: createInboxMatrix(transport),
    crypto: fakeCrypto(shares),
    identity: writer,
    clock,
    media,
    withCrypto: <T>(run: () => Promise<T>) => run(),
  };
  return {
    sql,
    database,
    matrix,
    writer,
    account,
    clock,
    transport,
    shares,
    options,
    inbox: new BeeperInbox(options),
  };
}

function ok<T>(result: ToolResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}
function failed<T>(result: ToolResult<T>, code: string) {
  assert.ok(!result.ok, JSON.stringify(result));
  assert.equal(result.error.code, code);
  return result.error;
}

test("Go inbox catalog parity and stateless MCP initialize, list, errors, and notifications", async () => {
  const fixture = await readGoFixture("inboxTools");
  assert.ok(isRecord(fixture) && Array.isArray(fixture.tools));
  const projection = structuredClone(inboxCatalog) as {
    instructions: string;
    tools: readonly unknown[];
    version?: string;
  };
  delete projection.version;
  assert.equal(projection.instructions, fixture.instructions);
  const normalize = (entry: unknown) => {
    assert.ok(isRecord(entry));
    if (entry.name === "list_conversations") {
      assert.ok(isRecord(entry.inputSchema) && isRecord(entry.inputSchema.properties));
      assert.ok(isRecord(entry.inputSchema.properties.refresh));
      delete entry.inputSchema.properties.refresh.description;
    }
    if (entry.name === "download_attachment" || entry.name === "send_file")
      delete entry.description;
    if (entry.name === "send_file") {
      assert.ok(isRecord(entry.inputSchema) && isRecord(entry.inputSchema.properties));
      delete entry.inputSchema.properties.path;
      delete entry.inputSchema.properties.upload_id;
      delete entry.inputSchema.required;
    }
    return entry;
  };
  assert.deepEqual(projection.tools.map(normalize), fixture.tools.map(normalize));

  const { sql, inbox, matrix } = setup();
  try {
    const serve = createInboxMcp({
      authorize: async (request) =>
        request.headers.get("authorization") === "Bearer fixture"
          ? { mediaCapability: "fixture" }
          : null,
      call: (name, args, scope) => inbox.callInbox(name, args, scope),
    });
    const request = (body: unknown, accept = "application/json", extra = {}) =>
      serve(
        new Request(origin + "/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer fixture",
            "content-type": "application/json",
            accept,
            ...extra,
          },
          body: JSON.stringify(body),
        }),
      );
    const call = (method: string, params?: unknown, accept?: string) =>
      request({ jsonrpc: "2.0", id: 1, method, params }, accept);
    const initialized = await (await call("initialize", { protocolVersion: "2025-06-18" })).json();
    assert.deepEqual(initialized.result.serverInfo, { name: "beeper-inbox", version: "1.0.0" });
    assert.equal(initialized.result.protocolVersion, "2025-06-18");
    assert.match(
      await (await call("tools/list", {}, "text/event-stream")).text(),
      /^event: message\ndata: .*"send_reaction"/,
    );
    assert.equal(
      (await request({ jsonrpc: "2.0", method: "notifications/initialized" })).status,
      202,
    );
    assert.equal(
      (await request({}, "application/json", { origin: "https://third-party.example.test" }))
        .status,
      403,
    );
    assert.equal(
      (await request({}, "application/json", { authorization: "Bearer other" })).status,
      401,
    );
    const bad = await (
      await call("tools/call", {
        name: "send_message",
        arguments: { room_id: roomId, body: "", txt: "" },
      })
    ).json();
    assert.deepEqual(JSON.parse(bad.result.content[0].text), {
      error: {
        code: "bad_argument",
        message: "unknown argument(s) for send_message: body, txt",
      },
    });
    failed(await inbox.callInbox("delete_everything" as InboxTool, {}), "unknown_tool");
    failed(
      await inbox.callInbox("get_conversation", { room_id: "1793918187.574419" }),
      "bad_argument",
    );
    assert.equal(matrix.requests.length, 0);
  } finally {
    sql.close();
  }
});

test("Go wire accounting, edit ordering, rich reply fallback and backup are read from Matrix immediately", async (t) => {
  const { sql, inbox, matrix } = setup();
  t.after(() => sql.close());
  const base = wire(roomId, "$ok", "m.room.encrypted", {
    ciphertext: JSON.stringify({ msgtype: "m.text", body: "old" }),
  });
  const edit = wire(
    roomId,
    "$edit",
    "m.room.message",
    {
      msgtype: "m.text",
      body: "* fixed",
      "m.relates_to": { rel_type: "m.replace", event_id: "$ok" },
      "m.new_content": { msgtype: "m.text", body: "fixed" },
    },
    { origin_server_ts: 1795000005000 },
  );
  const reply = wire(roomId, "$reply", "m.room.message", {
    msgtype: "m.text",
    body: "> <@me:x> earlier\n\nhello",
    formatted_body: "<mx-reply>quoted</mx-reply><b>hello</b>",
    "m.relates_to": { "m.in_reply_to": { event_id: "$earlier" } },
  });
  matrix.events.set(roomId + "/$reply", reply);
  matrix.events.set(
    roomId + "/$recover",
    wire(roomId, "$recover", "m.room.encrypted", { ciphertext: "recover" }),
  );
  matrix.history.set(roomId, [
    edit,
    base,
    wire(roomId, "$bad", "m.room.encrypted", { ciphertext: "missing" }),
    wire(roomId, "$thread", "m.room.encrypted", {
      ciphertext: JSON.stringify({
        msgtype: "m.text",
        body: "thread",
        "m.relates_to": { rel_type: "m.thread", event_id: "$root" },
      }),
    }),
    wire(roomId, "$react", "m.reaction", {
      "m.relates_to": { rel_type: "m.annotation", event_id: "$ok", key: "👍" },
    }),
    wire(roomId, "$member", "m.room.member", {}, { state_key: bridgeUser }),
    wire(roomId, "$gone", "m.room.message", {}, { unsigned: { redacted_because: {} } }),
    wire(roomId, "$status", "m.room.encrypted", { ciphertext: "ignored" }),
  ]);
  const page = ok(await inbox.callInbox("list_messages", { room_id: roomId }));
  assert.equal(page.raw_event_count, 8);
  assert.equal(page.complete, false);
  assert.equal(page.next_cursor, "next");
  assert.equal(page.undecryptable[0].event_id, "$bad");
  assert.equal(page.omitted.thread_replies[0].event_id, "$thread");
  assert.deepEqual(
    [
      page.omitted.edits_merged,
      page.omitted.reactions,
      page.omitted.state_events,
      page.omitted.redacted,
      page.omitted.other_count,
    ],
    [1, 1, 1, 1, 1],
  );
  assert.deepEqual(
    page.messages.map((item) => [item.event_id, item.text, item.ts, item.reactions]),
    [["$ok", "fixed", 1795000000000, [{ key: "👍", senders: [bridgeUser], count: 1 }]]],
  );
  const got = ok(await inbox.callInbox("get_message", { room_id: roomId, event_id: "$reply" }));
  assert.ok("text" in got);
  assert.deepEqual([got.text, got.html, got.reply_to], ["hello", "<b>hello</b>", "$earlier"]);
  const restored = ok(
    await inbox.callInbox("get_message", { room_id: roomId, event_id: "$recover" }),
  );
  assert.ok("text" in restored);
  assert.equal(restored.text, "restored");
  matrix.events.set(
    roomId + "/$forged",
    wire(plainRoom, "$forged", "m.room.message", { msgtype: "m.text", body: "foreign" }),
  );
  failed(
    await inbox.callInbox("get_message", { room_id: roomId, event_id: "$forged" }),
    "unavailable",
  );
  assert.ok(matrix.requests.some((call) => call.path.endsWith("/messages?dir=b&limit=30")));
  assert.ok(!matrix.requests.some((call) => call.path.includes("/sync")));
  const conv = ok(await inbox.callInbox("get_conversation", { room_id: roomId }));
  assert.deepEqual(
    [conv.member_count, conv.is_muted, conv.tags, conv.participants],
    [2, true, ["m.favourite"], ["Sam"]],
  );
  const directory = ok(
    await inbox.callInbox("list_conversations", { limit: 1, direct_only: true }),
  );
  assert.deepEqual([directory.total, directory.next_offset], [3, 1]);
});

test("Go send keys, lost response, overlapping sends, derived retirement and migrated-device fence", async (t) => {
  assert.equal(
    payloadHash("text", "hello", ""),
    "a15367fa7984ef2ba97315c276c42d97d0d412f2645b3d9c17ff50050f45b52d",
  );
  assert.equal(
    payloadHash("text", "héllo 👍", "$reply"),
    "51a427bb63858e73533968e1f126ec5d9076ce161fd72636752698e520deaa25",
  );
  assert.equal(txnIdFor("k:!r:x:order-42"), "biK9-1UNLkpBq3pZ1Ss10fyyfUt1");
  assert.equal(txnIdFor("k:!r:x:order-42", 3), "bi3.xg1cMq7iWiagOY9Ry7T7vN_tBQ");
  const { sql, inbox, matrix, writer, account, clock, options, shares } = setup();
  t.after(() => sql.close());
  const watched: string[] = [];
  account.watchBridge = async ({ eventId }) => {
    watched.push(eventId);
  };
  account.bridgeStatus = async ({ eventId }) => ({
    eventId,
    status: "FAIL_RETRIABLE",
    reason: "m.event_not_handled",
    at: clock.now(),
  });
  const first = {
    room_id: roomId,
    text: "héllo 👍",
    idempotency_key: "order-42",
    reply_to: "$target",
  };
  matrix.faults.inject((req) => req.url.includes("/send/"), dropReply, { phase: "after" });
  failed(await inbox.callInbox("send_message", first), "delivery_unknown");
  const reopened = new BeeperInbox(options);
  const [retry, directDuplicate] = await Promise.all([
    reopened.callInbox("send_message", first),
    reopened.callInbox("send_message", { ...first, idempotency_key: "also-the-same-content" }),
  ]);
  const receipt = ok(retry);
  assert.equal(receipt.text_matches, true);
  assert.equal(receipt.reply_linked, true);
  assert.equal(receipt.resent_after_unknown, true);
  assert.equal(receipt.bridge_status.status, "FAIL_RETRIABLE");
  assert.equal(ok(directDuplicate).event_id, receipt.event_id);
  assert.equal(ok(directDuplicate).deduplicated, true);
  assert.deepEqual(watched, [receipt.event_id]);
  assert.deepEqual(matrix.wireSends[0], matrix.wireSends[1]);
  assert.equal(matrix.sends.size, 1);
  assert.deepEqual(shares, [[bridgeUser, userId]]);
  failed(await reopened.callInbox("send_message", { ...first, text: "changed" }), "bad_argument");
  const reaction = ok(
    await reopened.callInbox("send_reaction", { room_id: roomId, event_id: "$target", key: "👍" }),
  );
  assert.equal(reaction.reacted_to, "$target");
  assert.deepEqual(matrix.wireSends.at(-1)?.content, {
    "m.relates_to": { rel_type: "m.annotation", event_id: "$target", key: "👍" },
  });
  assert.match(matrix.wireSends.at(-1)?.path ?? "", /\/send\/m\.reaction\//);

  matrix.faults.inject(
    (req) => req.url.includes("/state/m.room.encryption"),
    () => new Response("unknown upstream", { status: 404 }),
  );
  failed(
    await reopened.callInbox("send_message", {
      room_id: roomId,
      text: "never fall back to plaintext",
    }),
    "send_failed",
  );
  assert.equal(matrix.sends.size, 2);

  const derived = { room_id: plainRoom, text: "plain" };
  const sent = ok(await reopened.callInbox("send_message", derived));
  assert.equal(sent.bridge_status.status, "not_applicable");
  clock.advance(15 * 60_000 + 1);
  const second = ok(await reopened.callInbox("send_message", derived));
  assert.notEqual(second.event_id, sent.event_id);
  assert.match(second.txn_id, /^bi1\./);
  matrix.faults.inject((req) => req.url.includes("/send/"), dropReply, { phase: "after" });
  const migrated = { ...first, text: "uncertain", idempotency_key: "old-device" };
  failed(await reopened.callInbox("send_message", migrated), "delivery_unknown");
  writer.deviceId = "NEWDEVICE";
  const count = matrix.wireSends.length;
  failed(await reopened.callInbox("send_message", migrated), "delivery_unknown");
  assert.equal(matrix.wireSends.length, count);
  assert.equal(ok(await reopened.callInbox("send_message", first)).event_id, receipt.event_id);
  const oldHash = payloadHash("text", "imported from Go", "");
  const oldKey = "k:" + roomId + ":go-sent";
  sql
    .prepare(
      "INSERT INTO sends (key, derived, room_id, kind, payload_hash, txn_id, status, event_id, attempts, created_at, updated_at) VALUES (?, 0, ?, 'text', ?, ?, 'sent', ?, 1, ?, ?)",
    )
    .run(oldKey, roomId, oldHash, txnIdFor(oldKey), "$go-import", clock.now(), clock.now());
  const imported = ok(
    await reopened.callInbox("send_message", {
      room_id: roomId,
      text: "imported from Go",
      idempotency_key: "go-sent",
    }),
  );
  assert.equal(imported.event_id, "$go-import");
  assert.equal(imported.deduplicated, true);
  assert.equal(matrix.wireSends.length, count);
  assert.ok(ok(await reopened.callInbox("inbox_status", {})).recent_sends.length >= 4);
});

test("purpose-scoped Grok sends, Codex provenance and membership fencing", async (t) => {
  const { sql, inbox, matrix, options } = setup();
  t.after(() => sql.close());
  failed(await inbox.callInbox("send_message", { room_id: grokRoom, text: "task" }), "refused");
  failed(
    await inbox.callInbox("send_file", { room_id: grokRoom, upload_id: "irrelevant" }),
    "refused",
  );
  await assert.rejects(inbox.sendGrok({ roomId, text: "task", idempotencyKey: "grok-1" }), {
    code: "refused",
  });
  const grok = { roomId: grokRoom, text: "task", idempotencyKey: "grok-1", expectedGeneration: 1 };
  const sent = await inbox.sendGrok(grok);
  assert.equal(sent.status, "sent");
  assert.equal((await inbox.grokSendReceipt(grok))?.event_id, sent.event_id);
  assert.equal(await inbox.grokSendReceipt({ ...grok, expectedGeneration: 2 }), null);
  assert.equal(await inbox.grokSendReceipt({ ...grok, text: "unrelated" }), null);
  const fixture = await readGoFixture("handoffBlocks");
  assert.ok(Array.isArray(fixture));
  const channel = "C0TASKS001";
  const root = "1795280000.123456";
  const args = {
    room_id: dotRoom,
    text: " task ",
    slack_channel: channel,
    slack_thread_ts: root,
    idempotency_key: "dot-1",
  };
  failed(await inbox.callInbox("send_message", args), "refused");
  const authorized = new BeeperInbox({
    ...options,
    authorizeCodex: async (input) =>
      input.channel === channel && input.root === root ? { team: "TESTTEAM" } : null,
  });
  const dot = ok(await authorized.callInbox("send_message", args));
  assert.equal(dot.codex_session_title, "Task slack:" + channel + "/" + root);
  assert.equal(dot.text_matches, true);
  const goBlock: unknown = fixture[0];
  const cipher = matrix.wireSends.at(-1)?.content.ciphertext;
  assert.ok(isRecord(goBlock) && typeof goBlock.text === "string" && typeof cipher === "string");
  const decoded: unknown = JSON.parse(cipher);
  assert.ok(isRecord(decoded));
  assert.equal(decoded.body, "task\n\n" + goBlock.text);
  const route = { roomId: dotRoom, channel, root, team: "TESTTEAM", idempotencyKey: "dot-1" };
  assert.equal(authorized.initialCodexReceipt(route)?.event_id, dot.event_id);
  assert.equal(authorized.initialCodexReceipt({ ...route, team: "OTHERTEAM" }), null);
  const followUp =
    "Slack reply C0TASKS001/1795280001.123456\n\n" +
    'Pass the Slack reply above to the existing Codex session titled "' +
    dot.codex_session_title +
    '". The Slack message ID identifies this follow-up if the session already read it through Slack Puppet. ' +
    "Have Codex reply in that Slack thread. If the session is unavailable, report that here.";
  const follow = { ...route, text: followUp, idempotencyKey: "dot-reply" };
  failed(await authorized.sendCodexFollowUp({ ...follow, generation: 2 }), "refused");
  assert.equal(
    ok(await authorized.sendCodexFollowUp({ ...follow, generation: 1 })).slack_identifier,
    dot.slack_identifier,
  );
  const settled = authorized.codexFollowUpReceipt({ ...follow, generation: 1 });
  assert.equal(settled.state, "sent");
  assert.equal(
    authorized.codexFollowUpReceipt({ ...follow, root: "1795280000.999999", generation: 1 }).state,
    "unresolved",
  );
  assert.equal(
    authorized.codexFollowUpReceipt({ ...follow, idempotencyKey: "missing", generation: 1 }).state,
    "absent",
  );
  const followCipher = matrix.wireSends.at(-1)?.content.ciphertext;
  assert.equal(followCipher, JSON.stringify({ msgtype: "m.text", body: followUp }));
  const fenced = new BeeperInbox({
    ...options,
    crypto: {
      ...fakeCrypto(),
      async assertOutboundCurrent(_room, _session, _transport, refreshRoom) {
        matrix.members.set(roomId, [userId]);
        await refreshRoom?.();
      },
    },
  });
  failed(
    await fenced.callInbox("send_message", { room_id: roomId, text: "removed bridge" }),
    "send_failed",
  );
  assert.equal(matrix.sends.size, 3);
});

test("checked Linear writes all scopes, reconciles accepted PUT after reopen, and fences stale revisions", async (t) => {
  const { sql, database, transport, matrix, writer, account } = setup();
  t.after(() => sql.close());
  let publish = new CheckedMetadataWriter(database, transport, account);
  const fence = { expectedGeneration: 1, expectedDirectoryRevision: 2 };
  const issue = {
    type: "ai.leonsilicon.linear.issue",
    roomId,
    record: { identifier: "TASK-1", statusType: "started" },
    ...fence,
  } as const;
  const project = {
    type: "ai.leonsilicon.linear.project",
    roomId,
    record: { color: "#f00", icon: null },
    ...fence,
  } as const;
  const visibility = {
    type: "ai.leonsilicon.linear.project_visibility",
    record: { channels: [] as string[] },
    ...fence,
  } as const;
  matrix.faults.inject(
    (req) =>
      req.method === "GET" &&
      req.url.endsWith(issue.type) &&
      [...matrix.metadata.keys()].some((path) => path.endsWith(issue.type)),
    dropReply,
  );
  assert.equal(await publish.publishMetadataChecked(issue), "unknown");
  assert.equal(await publish.publishMetadataChecked(project), "verified");
  publish = new CheckedMetadataWriter(database, transport, account);
  assert.equal([...metadataAttempts(database)].length, 1);
  writer.mode = "off";
  await publish.reconcilePending();
  assert.equal([...metadataAttempts(database)].length, 0);
  writer.mode = "live";
  assert.equal(await publish.publishMetadataChecked(issue), "verified");
  assert.equal(await publish.publishMetadataChecked(visibility), "verified");
  assert.equal(matrix.requests.filter((request) => request.method === "PUT").length, 3);
  assert.equal(matrix.metadata.size, 3);
  assert.ok(
    [...matrix.metadata.keys()].some((path) =>
      path.endsWith("/user/%40me%3Aexample.test/account_data/" + visibility.type),
    ),
  );
  writer.directoryRevision++;
  assert.equal(await publish.publishMetadataChecked(issue), "not_attempted");
  assert.equal(matrix.requests.filter((request) => request.method === "PUT").length, 3);
});

test("Linear releases only an exact pre-dispatch reservation or a fenced confirmed absence", async (t) => {
  const { sql, database, transport, matrix, writer, account } = setup();
  t.after(() => sql.close());
  const input = {
    type: "ai.leonsilicon.linear.issue" as const,
    roomId,
    record: { identifier: "TASK-1" },
    expectedDirectoryRevision: 2,
    expectedGeneration: 1,
  };
  database.sync = async () => {
    writer.directoryRevision++;
  };
  let publish = new CheckedMetadataWriter(database, transport, account);
  assert.equal(await publish.publishMetadataChecked(input), "not_attempted");
  assert.equal(matrix.requests.filter(({ method }) => method === "PUT").length, 0);
  publish = new CheckedMetadataWriter(database, transport, account);
  assert.equal(await publish.abandonUnsentMetadata(input), false);
  assert.equal(
    await publish.abandonUnsentMetadata({
      ...input,
      expectedDirectoryRevision: 3,
      record: { identifier: "OTHER" },
    }),
    false,
  );
  assert.equal(
    await publish.abandonUnsentMetadata({ ...input, expectedDirectoryRevision: 3 }),
    true,
  );
  assert.equal(
    await publish.publishMetadataChecked({ ...input, expectedDirectoryRevision: 3 }),
    "not_attempted",
  );
  sql.exec("UPDATE inbox_metadata_attempt SET phase=NULL");
  assert.equal(
    await publish.abandonUnsentMetadata({ ...input, expectedDirectoryRevision: 4 }),
    false,
  );
  assert.equal(await publish.resolveAbsentMetadata(input), false);
  writer.mode = "off";
  writer.enabled = false;
  assert.equal(await publish.resolveAbsentMetadata({ ...input, expectedGeneration: 2 }), false);
  assert.equal(await publish.resolveAbsentMetadata(input), true);
  assert.equal([...metadataAttempts(database)].length, 0);
});

test("structured explicit keys are scoped to the room when legacy forms collide", (t) => {
  const { sql, database, clock, writer } = setup();
  t.after(() => sql.close());
  const ledger = new SendLedger(database);
  const hash = payloadHash("same body");
  const short = { room: "!channel:example.test", explicit: "443:ticket" };
  const port = { room: "!channel:example.test:443", explicit: "ticket" };
  const input = { kind: "text" as const, hash, deviceId: writer.deviceId, now: clock.now() };
  const legacy = "k:!channel:example.test:443:ticket";
  sql
    .prepare("INSERT INTO sends VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      legacy,
      0,
      port.room,
      "text",
      hash,
      "old-txn",
      "sent",
      "$legacy",
      null,
      1,
      clock.now(),
      clock.now(),
    );
  const newRoom = ledger.reserve({ ...input, ...short });
  assert.equal(newRoom.deduplicated, false);
  assert.notEqual(newRoom.row.txn_id, "old-txn");
  const original = ledger.reserve({ ...input, ...port });
  assert.equal(original.deduplicated, true);
  assert.equal(original.row.event_id, "$legacy");
  assert.equal(ledger.reserve({ ...input, ...short }).row.txn_id, newRoom.row.txn_id);
});

test("disagreeing Matrix encryption views refuse the file before its upload", async (t) => {
  const { sql, database, account, clock, options } = setup();
  t.after(() => sql.close());
  account.sendRoom = async () => ({
    network: "beeper",
    bridgeSender: null,
    isDirect: true,
    encrypted: true,
  });
  const matrix = { ...options.matrix, encryption: async () => null };
  const history = new InboxHistory(matrix, options.crypto, account, userId, options.withCrypto);
  const sender = new InboxSend(
    matrix,
    options.crypto,
    account,
    new SendLedger(database),
    history,
    clock,
    options.withCrypto,
  );
  let prepared = false;
  await assert.rejects(
    sender.run({
      roomId: plainRoom,
      kind: "file",
      purpose: "inbox",
      expectedNetwork: "beeper",
      hash: payloadHash("fixture"),
      async content() {
        prepared = true;
        return { msgtype: "m.file", body: "fixture" };
      },
    }),
  );
  assert.equal(prepared, false);
});

test("a known plain bridge refuses text and media preparation but allows Go-compatible reactions", async (t) => {
  const { sql, database, options, account, matrix, clock } = setup();
  t.after(() => sql.close());
  matrix.members.set(plainRoom, [userId, bridgeUser]);
  account.sendRoom = async () => ({
    network: "whatsapp",
    bridgeSender: bridgeUser,
    isDirect: true,
    encrypted: false,
  });
  const history = new InboxHistory(
    options.matrix,
    options.crypto,
    account,
    userId,
    options.withCrypto,
  );
  const sender = new InboxSend(
    options.matrix,
    options.crypto,
    account,
    new SendLedger(database),
    history,
    clock,
    options.withCrypto,
  );
  let prepared = 0;
  for (const kind of ["text", "file", "reaction"] as const) {
    const send = sender.run({
      roomId: plainRoom,
      kind,
      purpose: "inbox",
      expectedNetwork: "whatsapp",
      hash: payloadHash(kind),
      async content() {
        prepared++;
        return { "m.relates_to": { rel_type: "m.annotation", event_id: "$react-to", key: "👍" } };
      },
    });
    if (kind === "reaction") await send;
    else await assert.rejects(send);
  }
  assert.equal(prepared, 1);
  assert.deepEqual(
    [...matrix.sends.values()].map(({ type }) => type),
    ["m.reaction"],
  );
});

test("off-mode retirement settles only local attempts with no first PUT across ledger reopen", (t) => {
  const { sql, database, clock } = setup();
  t.after(() => sql.close());
  let ledger = new SendLedger(database);
  const reserve = (explicit: string, deviceId: string) =>
    ledger.reserve({
      room: plainRoom,
      kind: "text",
      hash: payloadHash(explicit),
      explicit,
      deviceId,
      now: clock.now(),
    });
  const reserved = reserve("reserved", "worker");
  const prepared = reserve("prepared", "worker");
  ledger.prepare(prepared.row.key, {
    eventType: "m.room.message",
    content: {},
    policy: "fixture",
    mediaRef: null,
  });
  const sent = reserve("unconfirmed", "worker");
  ledger.dispatched(sent.row.key, clock.now());
  const foreign = reserve("foreign", "old");
  ledger = new SendLedger(database);
  ledger.retireUnstarted("worker", clock.now());
  assert.deepEqual(
    ledger.ambiguousOperations().sort(),
    [foreign.row.txn_id, sent.row.txn_id].sort(),
  );
  assert.equal(ledger.get(reserved.row.key)?.error, "fenced_before_put");
  assert.equal(ledger.get(prepared.row.key)?.error, "fenced_before_put");
});

test("an ambiguous encrypted retry checks the device snapshot again before a repeat PUT", async (t) => {
  const { sql, options, matrix } = setup();
  t.after(() => sql.close());
  const args = {
    room_id: roomId,
    text: "sender still has a frozen ciphertext",
    idempotency_key: "device-change",
  };
  let eligible = true;
  const inbox = new BeeperInbox({
    ...options,
    crypto: {
      ...options.crypto,
      async assertOutboundCurrent() {
        if (!eligible) throw new Error("snapshot changed");
      },
    },
  });
  matrix.faults.inject((req) => req.url.includes("/send/"), dropReply, { phase: "before" });
  failed(await inbox.callInbox("send_message", args), "delivery_unknown");
  eligible = false;
  failed(await inbox.callInbox("send_message", args), "delivery_unknown");
  assert.equal(matrix.wireSends.length, 0);
});
