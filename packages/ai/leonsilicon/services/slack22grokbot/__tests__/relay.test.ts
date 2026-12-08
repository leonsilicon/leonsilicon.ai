import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  Conversation,
  GrokSender,
  InboxService,
  InboxTool,
  JournalEntry,
  JournalWake,
  RoomInfo,
  ToolInput,
  SlackReply,
  SlackThread,
  ToolResult,
  ToolOutput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  dropReply,
  ManualAlarm,
  ManualClock,
  readFakeObject,
  readGoFixture,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { GrokRelayCore } from "#relay";
import {
  GrokEffectNotAttempted,
  grokAdmin,
  linearIssues,
  slackPuppet,
  type Upstream,
} from "#upstreams";
import { grokCatalog, serveMcp } from "#mcp";
import {
  busy,
  compose,
  hash,
  hotLease,
  iso,
  isAck,
  plain,
  prefix,
  slackTs,
  sortKey,
  taskName,
  type ChatMessage,
  type QueueItem,
} from "#policy";
import type { RelayStorage } from "#store";
import type { ToolSnapshot } from "#tools";

interface Golden {
  compose: {
    items: (Omit<QueueItem, "thread"> & { thread: { channel: string; threadTs: string } })[];
    text: string;
  }[];
  busy: {
    messages: ChatMessage[];
    now: number;
    windowed: boolean;
    result: ReturnType<typeof busy>;
  }[];
  acks: { text: string; ack: boolean }[];
  plain: { html: string; text: string }[];
  sortKeys: { ts: number; id: string; key: string }[];
  iso: { ms: number; iso: string; slackTs: string }[];
}

test("Go golden compose, handoff, busy, acknowledgements, HTML, UTF-16 and cursors", async () => {
  const fixture = (await readGoFixture("grokText")) as Golden;
  assert.equal(fixture.compose.length, 9);
  for (const row of fixture.compose) {
    const items = row.items.map((item) => ({
      ...item,
      thread: { team: "T00000001", channel: item.thread.channel, root: item.thread.threadTs },
    }));
    assert.equal(compose(items), row.text);
  }
  for (const row of fixture.busy) {
    assert.deepEqual(busy(row.messages, row.now, row.windowed), row.result);
  }
  for (const row of fixture.acks) assert.equal(isAck(row.text), row.ack, row.text);
  for (const row of fixture.plain) assert.equal(plain(row.html), row.text);
  for (const row of fixture.sortKeys) assert.equal(sortKey(row.ts, row.id), row.key);
  for (const row of fixture.iso) {
    assert.equal(iso(row.ms), row.iso);
    assert.equal(slackTs(row.ms), row.slackTs);
  }
  assert.equal(prefix("a🙂b", 2), "a");
});

function useStorage(clock: ManualClock, db: DatabaseSync) {
  const alarm = new ManualAlarm(clock);
  const storage: RelayStorage = {
    exec: (sql, ...values) => {
      const rows = db.prepare(sql).all(...values);
      return { toArray: () => rows };
    },
    transaction: (callback) => {
      db.exec("BEGIN");
      try {
        const value = callback();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    setAlarm: (at) => alarm.setAlarm(at),
    deleteAlarm: () => alarm.deleteAlarm(),
  };
  return { alarm, storage };
}

const team = "T00000001";
const parent = "!parent:matrix.test";
const task = "!task:matrix.test";

function fixture() {
  const clock = new ManualClock(1_795_280_000_000);
  const db = new DatabaseSync(":memory:");
  const { alarm, storage } = useStorage(clock, db);
  const up = createFakeUpstreams();
  const channel = up.slack.addChannel("task");
  const root = up.slack.post(channel.id, "dedicated root");
  const thread: SlackThread = { team, channel: channel.id, root: root.ts };
  // Foundation fakes predate the read-only marker endpoint and use an older list-tool spelling.
  // The shim supplies only the later wire fields. Thread/reply/roster state and effects remain fake-owned.
  let mirrorMarker: "observed" | "hidden" = "observed";
  const markers = new Map<string, string>();
  let mirrorPosts = 0;
  let loseMirror = false;
  const fetchWire = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === "/slack22grokbot/thread") {
      const body = await readFakeObject(request);
      const response = await up.slack.handle(
        new Request(request.url, {
          method: "POST",
          body: JSON.stringify({ ...body, thread_ts: body.threadTs }),
        }),
      );
      const decoded = (await response.json()) as Record<string, unknown>;
      return Response.json(
        { ...decoded, cursor: decoded.cursor || body.threadTs },
        { status: response.status },
      );
    }
    if (url.pathname === "/slack22grokbot/marker") {
      const body = await readFakeObject(request);
      const ts = markers.get(JSON.stringify([body.channel, body.threadTs, body.eventId]));
      return Response.json(mirrorMarker === "observed" && ts ? { ts } : { uncertain: true });
    }
    if (url.pathname === "/slack22grokbot/message") {
      const body = await readFakeObject(request);
      const response = await up.slack.handle(
        new Request(request.url, {
          method: "POST",
          body: JSON.stringify({ ...body, thread_ts: body.threadTs }),
        }),
      );
      const result = (await response.json()) as { ts: string };
      if (response.ok && result.ts) {
        markers.set(JSON.stringify([body.channel, body.threadTs, body.eventId]), result.ts);
        if (!body.slackTs) mirrorPosts++;
      }
      if (loseMirror) {
        loseMirror = false;
        return dropReply();
      }
      return Response.json(result, { status: response.status });
    }
    if (url.pathname === "/mcp") {
      const body = await readFakeObject(request);
      const params = body.params as { name: string };
      if (params.name === "grok_bots_list") {
        return up.grok.handle(
          new Request(request.url, {
            method: "POST",
            body: JSON.stringify({ ...body, params: { ...params, name: "grok_bots" } }),
          }),
        );
      }
      return up.grok.handle(
        new Request(request.url, { method: "POST", body: JSON.stringify(body) }),
      );
    }
    return up.fetch(request);
  };
  const upstream = (origin: string): Upstream => ({
    origin,
    token: "offline-test",
    fetch: fetchWire,
  });
  const journal: JournalEntry[] = [];
  let head = 0;
  let readsHistory = 0;
  let generation = 1;
  let mode: "live" | "shadow" = "live";
  let coveredSince = clock.now() - 40 * 60_000;
  const bots = new Map<string, RoomInfo>();
  const requests: { at: number; reason: string; activeUntil?: number }[] = [];
  const sends: (Parameters<GrokSender["sendGrok"]>[0] & { id: string })[] = [];
  const attempts: string[] = [];
  let loseSend = false;
  let bridgeFail = false;
  let mismatchedReceipt = false;
  let queuedCardPasses = 0;
  let upkeep = "";
  const notice = (): JournalWake => ({
    version: 1,
    generation,
    head,
    directoryRevision: bots.size,
  });
  function message(
    roomId: string,
    eventId: string,
    text: string,
    options: { own?: boolean; ts?: number; redacted?: boolean } = {},
  ) {
    const index = journal.findIndex((row) => row.roomId === roomId && row.eventId === eventId);
    const seq = ++head;
    const entry: JournalEntry = {
      seq: journal[index]?.seq ?? seq,
      rev: seq,
      roomId,
      eventId,
      sender: options.own ? "@leon:test" : "@grok:test",
      isMe: Boolean(options.own),
      type: "m.text",
      text,
      html: null,
      ts: options.ts ?? clock.now(),
      receivedAt: clock.now(),
      edited: index >= 0,
      redacted: Boolean(options.redacted),
      replyTo: null,
      attachments: 0,
    };
    if (index >= 0) journal[index] = entry;
    else journal.push(entry);
  }
  function addBot(roomId: string, name: string, id?: string) {
    bots.set(roomId, {
      roomId,
      name,
      network: "grok",
      isDirect: true,
      isMuted: true,
      networkName: "Grok Bot",
      protocolId: "grokbot",
      networkId: null,
      channelId: null,
      roomType: null,
      bridgeBot: null,
      lastEventTs: null,
    });
    if (id) up.grok.bots.set(id, { id, name, created_at: iso(clock.now()) });
  }
  addBot(parent, "Grok Bot", "parent-id");
  const inbox: InboxService = {
    async mode() {
      return { mode, generation };
    },
    async journalHead() {
      return notice();
    },
    async requestSync(input) {
      requests.push({ at: clock.now(), ...input });
    },
    async rooms(ids) {
      return ids.flatMap((id) => bots.get(id) ?? []);
    },
    async connections() {
      return [];
    },
    async senderNames() {
      return {};
    },
    async changes({ after, roomId, limit = 50 }) {
      const matching = journal
        .filter((row) => row.rev > after && (!roomId || row.roomId === roomId))
        .sort((a, b) => a.rev - b.rev);
      const entries = matching.slice(0, limit);
      return {
        entries,
        cursor: entries.at(-1)?.rev ?? after,
        head,
        floor: 0,
        more: matching.length > limit,
        coveredSince,
      };
    },
    async latest({ roomId, limit, sinceMs }) {
      return journal
        .filter((row) => row.roomId === roomId && row.ts >= (sinceMs ?? 0))
        .sort((a, b) => a.ts - b.ts)
        .slice(-limit);
    },
    async callInbox<N extends InboxTool>(name: N, args: ToolInput[N]) {
      if (name === "list_messages") {
        readsHistory++;
        const input = args as ToolInput["list_messages"];
        const result: ToolOutput["list_messages"] = {
          conversation: { room_id: input.room_id, name: null, network: "grok" },
          messages: [],
          order: "oldest first",
          next_cursor: null,
          direction: "backward",
          complete: true,
          undecryptable: [],
          raw_event_count: 0,
          omitted: {
            thread_replies: [],
            other_events: [],
            other_count: 0,
            edits_merged: 0,
            reactions: 0,
            redacted: 0,
            state_events: 0,
          },
        };
        return { ok: true, value: result } as ToolResult<ToolOutput[N]>;
      }
      if (name !== "list_conversations") throw new Error("unexpected fake tool");
      const conversations: Conversation[] = [...bots.values()].map((room) => ({
        room_id: room.roomId,
        name: room.name,
        network: room.network,
        network_display_name: room.networkName,
        bridge: null,
        is_direct: true,
        member_count: 2,
        encrypted: true,
        last_activity: null,
      }));
      return { ok: true, value: { conversations, next_offset: null } } as ToolResult<
        ToolOutput[typeof name]
      >;
    },
  };
  const sender: GrokSender = {
    async sendGrok(input) {
      attempts.push(input.idempotencyKey);
      const prior = sends.find((entry) => entry.idempotencyKey === input.idempotencyKey);
      if (prior) assert.equal(prior.text, input.text);
      const id = prior?.id ?? "$send" + sends.length;
      if (!prior) {
        sends.push({ ...input, id });
        message(input.roomId, id, input.text, { own: true });
      }
      if (loseSend) {
        loseSend = false;
        throw new Error("reply dropped after Matrix accepted");
      }
      const fail = bridgeFail;
      bridgeFail = false;
      const room_id = mismatchedReceipt ? "!other:matrix.test" : input.roomId;
      mismatchedReceipt = false;
      return {
        event_id: id,
        room_id,
        txn_id: "txn" + id,
        deduplicated: Boolean(prior),
        status: "sent",
        bridge_status: fail
          ? { status: "failed", message: "bridge refused" }
          : { status: "success" },
      };
    },
  };
  let relay: GrokRelayCore;
  function restart() {
    relay = new GrokRelayCore(storage, {
      clock,
      inbox,
      sender,
      slack: slackPuppet(upstream("https://slack.invalid")),
      roster: grokAdmin(upstream("https://grok.invalid")),
      issues: () => linearIssues(upstream("https://linear.invalid")),
      team,
      paperclipUserId: "U000PAPERCLIP",
      enabled: true,
      approvals: {
        async tick() {
          queuedCardPasses++;
          return { hot: false };
        },
        async interactivity() {
          return new Response(null, { status: 202 });
        },
      },
      box: {
        async beforeSend() {
          return upkeep;
        },
        async reserveUpkeep() {
          return upkeep ? "fixture-grant-reference" : null;
        },
        async renderUpkeep(reference) {
          assert.equal(reference, "fixture-grant-reference");
          return upkeep || null;
        },
        async tick() {
          return { nextAt: null };
        },
        async heartbeat() {},
        async request() {
          return { repairAt: null, failures: 0, result: "skipped", detail: null };
        },
        async status() {
          return { repairAt: null, failures: 0, result: "skipped", detail: null };
        },
      },
    });
  }
  restart();
  async function drain(ms = 0) {
    clock.advance(ms);
    for (let i = 0; i < 80; i++) {
      if (!(await alarm.fireDue(() => relay.alarm()))) return;
    }
    throw new Error("alarm did not settle");
  }
  return {
    db,
    up,
    channel,
    clock,
    alarm,
    addBot,
    sends,
    attempts,
    requests,
    root,
    thread,
    drain,
    message,
    notice,
    restart,
    get relay() {
      return relay;
    },
    get mirrorPosts() {
      return mirrorPosts;
    },
    get historyReads() {
      return readsHistory;
    },
    get cardPasses() {
      return queuedCardPasses;
    },
    loseNextMirror() {
      loseMirror = true;
    },
    hideMarker() {
      mirrorMarker = "hidden";
    },
    revealMarker() {
      mirrorMarker = "observed";
    },
    loseNextSend() {
      loseSend = true;
    },
    failNextBridge() {
      bridgeFail = true;
    },
    mismatchNextReceipt() {
      mismatchedReceipt = true;
    },
    setMode(value: "live" | "shadow", gen = 1) {
      mode = value;
      generation = gen;
    },
    setCoverage(value: number) {
      coveredSince = value;
    },
    upkeep(value: string) {
      upkeep = value;
    },
    args(text = "please check the browser", bot = "Grok Bot") {
      return { bot, text, slack_channel: channel.id, slack_thread_ts: root.ts };
    },
  };
}

const value = (snapshot: ToolSnapshot) => {
  assert.ok("ok" in snapshot && snapshot.ok, JSON.stringify(snapshot));
  return snapshot.value;
};
const toolSend = (snapshot: ToolSnapshot) => {
  const found = value(snapshot);
  assert.ok("sent" in found);
  return found;
};

test("Go relay route starts a separate task, waits on journal edits, reads attribution, and retires only after Done plus archive", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  await f.drain();
  assert.deepEqual(await f.relay.start("grok_bot_send", f.args(), "initial"), { pending: true });
  const duplicate = await f.relay.start("grok_bot_send", f.args(), "initial");
  assert.deepEqual(duplicate, { pending: true });
  await f.drain();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].roomId, parent);
  assert.match(f.sends[0].text, /Don't do any of it in this chat, even a quick sign-in/);
  assert.match(f.sends[0].text, /named exactly "Task slack:/);
  assert.ok(f.requests.some((request) => (request.activeUntil ?? 0) - request.at === hotLease));
  assert.equal(f.historyReads, 0);

  f.addBot(task, taskName(f.thread), "task-id");
  f.message(parent, "$old", "old history", { ts: f.clock.now() - 61_000 });
  f.message(parent, "$first", "first");
  await f.relay.journalChanged(f.notice());
  await f.drain();
  f.clock.advance(15_000);
  f.message(parent, "$first", "edited");
  f.message(task, "$milestone", "browser ready");
  await f.relay.journalChanged(f.notice());
  await f.drain();
  await f.drain(19_999);
  assert.equal("pending" in (await f.relay.snapshot("initial")), true);
  await f.drain(1);
  const initial = toolSend(await f.relay.snapshot("initial"));
  assert.deepEqual(
    initial.replies.map((reply) => reply.text),
    ["edited"],
  );
  assert.equal(initial.launch_accepted, true);
  assert.equal(initial.task_bot_verified, true);
  assert.ok(f.sends[0].text.startsWith("---\n"));
  assert.deepEqual(initial.sent, { messageID: "$send0", sentAs: "Leon", label: null });
  assert.equal(f.up.slack.messages.filter((item) => item.text === "browser ready").length, 1);
  assert.equal(f.cardPasses > 0, true);

  await f.relay.start(
    "grok_bot_send",
    { ...f.args("please finish"), wait_seconds: 0, urgent: true },
    "follow",
  );
  await f.drain();
  assert.equal(toolSend(await f.relay.snapshot("follow")).redirected_from, "Grok Bot");
  assert.equal(f.sends[1].roomId, task);
  assert.match(f.sends[1].text, /Follow-up for slack:/);
  f.clock.advance(1);
  f.message(task, "$leon", "from another device", { own: true });
  const read = value(
    await f.relay.start("grok_bot_read", {
      bot: taskName(f.thread),
      after: sortKey(f.clock.now() - 60_000, "$start"),
    }),
  );
  assert.ok("messages" in read);
  assert.deepEqual(
    read.messages.map((line) => line.from),
    [taskName(f.thread), "Leon", "Paperclip (as Leon)"].sort((a, b) => {
      const labels = [taskName(f.thread), "Paperclip (as Leon)", "Leon"];
      return labels.indexOf(a) - labels.indexOf(b);
    }),
  );

  f.up.linear.snapshot.records.push({
    channelId: f.channel.id,
    identifier: "TEST-8",
    statusName: "Started",
    statusType: "started",
  });
  await f.relay.start("grok_task_complete", f.args(), "complete");
  await f.drain();
  const completion = value(await f.relay.snapshot("complete"));
  assert.ok("deleted" in completion && completion.deleted === false);
  f.up.linear.snapshot.records[0].statusType = "completed";
  f.up.linear.snapshot.records[0].statusName = "Done";
  await f.drain(120_000);
  assert.deepEqual(f.up.grok.removed, []);
  f.channel.is_archived = true;
  await f.drain(120_000);
  assert.deepEqual(f.up.grok.removed, ["task-id"]);
  assert.equal(f.up.grok.bots.has("parent-id"), true);
});

test("Go mirror and forward cursors recover missed wakes, dropped acknowledgements, and edits without duplicate effects", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.addBot(task, taskName(f.thread), "task-id");
  await f.drain();
  f.loseNextMirror();
  f.hideMarker();
  f.message(task, "$changes", "draft");
  await f.relay.journalChanged(f.notice());
  await f.drain(1_499);
  assert.equal(f.mirrorPosts, 0);
  await f.drain(1);
  assert.equal(f.mirrorPosts, 1);
  f.restart();
  f.message(task, "$changes", "final");
  await f.relay.journalChanged(f.notice());
  await f.drain(1_500);
  assert.equal(f.mirrorPosts, 1);
  assert.equal(f.relay.status().unresolved, 1);
  f.revealMarker();
  await f.drain(15_000);
  assert.equal(f.mirrorPosts, 1);
  assert.equal(f.up.slack.messages.find((item) => item.thread_ts === f.root.ts)?.text, "final");

  const baseline = Date.parse("2027-02-01T00:00:00.000Z");
  const reply = (i: number, data: Partial<SlackReply>): SlackReply => ({
    ts: slackTs(baseline + i),
    from: "peer",
    author: "  Peer  Name ",
    userId: "U000PEERS",
    text: "peer text",
    files: [],
    ...data,
  });
  const replies = [
    reply(1, { from: "leon", text: "To Grok Bot: leon direction" }),
    reply(2, {
      from: "paperclip",
      text: "⚡ Interrupting current task. I'll respond to your message shortly.",
    }),
    reply(3, { userId: "U000PAPERCLIP", text: "To GROK BOT: paperclip direction" }),
    reply(4, { from: "codex", text: "codex response" }),
    reply(5, { text: "x".repeat(8_000) + "y", files: ["https://files.test/offline"] }),
    reply(6, { from: "grok", text: "own mirror" }),
  ];
  f.up.slack.replies.set(f.channel.id + "/" + f.root.ts, replies);
  f.loseNextSend();
  const hint = { eventId: "Ev123", thread: f.thread, ts: replies[0].ts };
  await f.relay.slackThreadChanged(hint);
  await f.relay.slackThreadChanged(hint);
  await f.drain();
  f.restart();
  await f.drain(15_000);
  await f.drain(100);
  await f.drain(15_000);
  assert.equal(f.sends.length, 5);
  assert.deepEqual(
    f.sends.slice(0, 3).map((s) => s.text),
    [
      "leon direction",
      "paperclip direction",
      "Slack reply from Codex (collaborator):\ncodex response",
    ],
  );
  const peerKey = (await hash(f.channel.id + "/" + replies[4].ts)).slice(0, 40);
  assert.equal(f.sends[3].idempotencyKey, "slack22grokbot-" + peerKey + "-0");
  assert.equal(f.sends[4].idempotencyKey, "slack22grokbot-" + peerKey + "-8000");
  assert.equal(
    f.sends[4].text,
    "Slack reply from Peer Name (other Slack participant):\ny\nSlack attachment: https://files.test/offline",
  );
  assert.equal(
    f.sends.every((s) => s.roomId === task),
    true,
  );
  assert.equal(f.attempts.filter((key) => key === f.sends[0].idempotencyKey).length, 2);
});

test("Go queue merges once with its original flush key after restart and refuses a bridge failure", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.addBot(task, taskName(f.thread), "task-id");
  await f.drain();
  f.message(task, "$other", "still working");
  for (const [key, text] of [
    ["queued1", "please do X"],
    ["queued2", "and Y"],
  ]) {
    await f.relay.start("grok_bot_send", f.args(text), key);
    await f.drain();
    assert.ok("queued" in value(await f.relay.snapshot(key)));
    f.clock.advance(1);
  }
  f.loseNextSend();
  await f.drain(60_001);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].text, /a few more things, in order:\n\n1\. please do X\n\n2\. and Y/);
  const flushKey =
    "flush-" +
    (await hash([task, iso(1_795_280_000_000), iso(1_795_280_000_001)].join("\n"))).slice(0, 40);
  assert.equal(f.sends[0].idempotencyKey, flushKey);
  f.restart();
  await f.drain(15_000);
  assert.deepEqual(f.attempts, [flushKey, flushKey]);
  assert.equal(f.relay.runtime.budget().used, 1);
  f.failNextBridge();
  await f.relay.start(
    "grok_bot_send",
    { ...f.args("urgent correction"), urgent: true, wait_seconds: 0 },
    "bridge-fail",
  );
  await f.drain();
  assert.deepEqual(await f.relay.snapshot("bridge-fail"), {
    ok: false,
    error: {
      code: "slack22grokbot_error",
      message:
        "The message reached Beeper but the Grok Bot bridge reported failed: bridge refused. The bot may not have received it.",
    },
  });
  assert.equal(f.relay.runtime.budget().used, 1);
});

test("Grok defaults, wait cap, approval quota, overlapping sends, failure rearm and paused generation", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.addBot(task, taskName(f.thread), "task-id");
  await f.drain();
  const args = { ...f.args(), urgent: true };
  f.alarm.failNextSet();
  await assert.rejects(f.relay.start("grok_bot_send", args, "wait-default"), /scheduling failure/);
  await f.relay.start("grok_bot_send", args, "wait-default");
  await f.relay.start("grok_bot_send", { ...args, wait_seconds: 150 }, "wait-max");
  await f.drain();
  assert.equal(f.sends.length, 2);
  await f.drain(89_999);
  assert.equal("pending" in (await f.relay.snapshot("wait-default")), true);
  await f.drain(1);
  assert.match(toolSend(await f.relay.snapshot("wait-default")).note, /No reply within 90s/);
  assert.equal("pending" in (await f.relay.snapshot("wait-max")), true);
  await f.drain(60_000);
  assert.match(toolSend(await f.relay.snapshot("wait-max")).note, /No reply within 150s/);
  const rejected = await f.relay.start("grok_bot_send", { ...args, wait_seconds: 151 }, "invalid");
  assert.ok("ok" in rejected && !rejected.ok);
  for (let i = 2; i < 25; i++)
    f.relay.store.put("budget_send", "test:" + i, { urgentOver: false }, "sent", f.clock.now());
  for (let i = 0; i < 5; i++) {
    await f.relay.start("grok_bot_send", { ...args, wait_seconds: 0 }, "urgent" + i);
    await f.drain();
    assert.equal(toolSend(await f.relay.snapshot("urgent" + i)).budget.used, 26 + i);
  }
  const privateText = "Private fixture request text";
  await f.relay.start(
    "grok_bot_send",
    { ...args, text: privateText, wait_seconds: 0 },
    "urgent-over",
  );
  await f.drain();
  const over = await f.relay.snapshot("urgent-over");
  assert.ok("ok" in over && !over.ok);
  assert.match(over.error.message, /30 of 25/);
  assert.equal(
    JSON.stringify(f.relay.store.rows("operation", { scope: "tool-done", limit: 100 })).includes(
      privateText,
    ),
    false,
  );
  const extend = { ...args, wait_seconds: 0, leon_approved_more: "yes, send twenty-five more" };
  await f.relay.start("grok_bot_send", extend, "approval");
  await f.drain();
  assert.equal(toolSend(await f.relay.snapshot("approval")).budget.limit, 50);
  await f.relay.start("grok_bot_send", extend, "approval");
  await f.drain();
  assert.equal(f.relay.runtime.budget().limit, 50);
  f.setMode("shadow", 2);
  assert.equal(await f.relay.journalChanged(f.notice()), "superseded");
  assert.deepEqual(await f.relay.start("grok_bot_send", args, "fenced"), {
    ok: false,
    error: {
      code: "slack22grokbot_error",
      message: "slack22grokbot is unavailable on this Beeper inbox",
    },
  });
});

test("tool names, schemas, instructions and authenticated MCP text envelope follow Go", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const golden = (await readGoFixture("grokTools")) as typeof grokCatalog;
  assert.deepEqual(grokCatalog.tools, golden.tools);
  assert.equal(
    grokCatalog.instructions,
    golden.instructions.replace(
      "It runs on the Paperclip host, inside the Beeper inbox, and needs none of Leon's computers.",
      "It runs on Cloudflare Workers and uses the Beeper inbox service.",
    ),
  );
  const rpc = (method: string, params?: object, token = "offline", origin?: string) =>
    serveMcp(
      new Request("https://mcp.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { origin: "https://mcp.test", token: "offline", tools: f.relay, async pause() {} },
    );
  assert.equal((await rpc("tools/list", {}, "wrong")).status, 401);
  assert.equal((await rpc("tools/list", {}, "offline", "https://other.test")).status, 403);
  const listed = (await (await rpc("tools/list")).json()) as { result: { tools: unknown } };
  assert.deepEqual(listed.result.tools, golden.tools);
  await f.relay.enable(true, 1);
  const out = (await (await rpc("tools/call", { name: "grok_bots" })).json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  assert.equal(out.result.isError, false);
  assert.deepEqual(JSON.parse(out.result.content[0].text), {
    ok: true,
    bots: [{ name: "Grok Bot", chatID: parent, lastActivity: null }],
  });
});

test("the named Grok reader remains inert across restart in shadow", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.setMode("shadow", 2);
  f.restart();
  f.relay.ports.inbox.rooms = async () => {
    throw new Error("shadow contacted directory");
  };
  f.relay.ports.inbox.callInbox = async () => {
    throw new Error("shadow contacted history");
  };
  for (const name of ["grok_bots", "grok_bot_read"] as const) {
    const result = await f.relay.start(name, { bot: "Grok Bot" });
    assert.ok("ok" in result && !result.ok);
  }
});

test("a saved archived batch reconciles independently of a second launch on the same parent", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const second = f.up.slack.addChannel("next");
  const secondRoot = f.up.slack.post(second.id, "second root");
  await f.relay.enable(true, 1);
  await f.drain();
  f.message(parent, "$busy", "still working");
  await f.relay.start("grok_bot_send", f.args("first assignment"), "first-queued");
  await f.drain();
  await f.relay.start(
    "grok_bot_send",
    { ...f.args("second assignment"), slack_channel: second.id, slack_thread_ts: secondRoot.ts },
    "second-queued",
  );
  await f.drain();
  f.relay.ports.reserveSend = async () => {
    throw new Error("first account reservation was lost");
  };
  await f.drain(61_000);
  assert.equal(f.sends.length, 0);
  assert.equal(f.relay.store.count("operation", "matrix-pending"), 1);
  f.channel.is_archived = true;
  f.restart();
  await f.drain(15_000);
  await f.drain(100);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].text, /second assignment/);
});

test("an archived Grok intent settles its exact receipt without another Matrix write", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.loseNextSend();
  const input = {
    key: "exact-matrix-key",
    room: parent,
    text: "original bytes",
    generation: 1,
    budgeted: false,
  };
  await assert.rejects(f.relay.runtime.matrix({ ...input, async fresh() {} }));
  assert.equal(f.sends.length, 1);
  f.restart();
  f.relay.ports.sender.grokSendReceipt = async (attempt) => {
    assert.deepEqual(attempt, {
      roomId: input.room,
      idempotencyKey: input.key,
      text: input.text,
      expectedGeneration: 1,
    });
    return {
      status: "sent",
      room_id: input.room,
      event_id: f.sends[0].id,
      txn_id: "prior-txn",
      deduplicated: true,
      bridge_status: { status: "pending" },
    };
  };
  const confirmed = await f.relay.runtime.matrix({
    ...input,
    async fresh() {
      throw new Error("The Slack root is archived");
    },
  });
  assert.equal(confirmed, f.sends[0].id);
  assert.equal(f.attempts.length, 1);
});

test("a proven pre-dispatch mirror refusal recovers the journal cursor after restart", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.addBot(task, taskName(f.thread), "task-id");
  await f.relay.enable(true, 1);
  await f.drain();
  f.relay.ports.slack.mirror = async () => {
    throw new GrokEffectNotAttempted("late archive check");
  };
  f.message(task, "$refused", "task result");
  await f.relay.journalChanged(f.notice());
  await f.drain(1_500);
  assert.equal(f.mirrorPosts, 0);
  f.restart();
  await f.drain(15_000);
  assert.equal(f.mirrorPosts, 1);
  assert.equal(f.relay.status().routes[0].beeperCursor, 1);
});

test("a parent receipt without a task bot remains inspectable and requires a fenced exact release", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  await f.drain();
  await f.relay.start(
    "grok_bot_send",
    { ...f.args("parent only"), wait_seconds: 0 },
    "parent-only",
  );
  await f.drain();
  f.restart();
  const launch = f.relay.inspectEffects().launches[0];
  assert.equal(launch.proof, f.sends[0].id);
  assert.equal(launch.overdue, false);
  const input = { kind: "launch", id: launch.id, proof: launch.proof } as const;
  assert.equal(await f.relay.resolveEffect(input, 1), false);
  await f.relay.enable(false, 1);
  f.clock.advance(10 * 60_000);
  assert.equal(f.relay.inspectEffects().launches[0].overdue, true);
  assert.equal(await f.relay.resolveEffect({ ...input, proof: "$other" }, 1), false);
  assert.equal(await f.relay.resolveEffect(input, 1), true);
  assert.deepEqual(f.relay.inspectEffects().launches, []);
});

test("reply wait uses its room floor and preserves the Matrix receipt after genuine loss", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.addBot(task, taskName(f.thread), "task-id");
  await f.relay.enable(true, 1);
  await f.drain();
  const original = f.relay.ports.inbox.changes.bind(f.relay.ports.inbox);
  let lost = false;
  f.relay.ports.inbox.changes = async (request) => {
    const page = await original(request);
    return { ...page, floor: 10_000, roomFloor: lost ? 8_000 : 0, scannedThrough: page.head };
  };
  await f.relay.start("grok_bot_send", { ...f.args(), wait_seconds: 120 }, "scoped-wait");
  await f.drain();
  assert.deepEqual(await f.relay.snapshot("scoped-wait"), { pending: true });
  lost = true;
  await f.drain(3_001);
  const result = toolSend(await f.relay.snapshot("scoped-wait"));
  assert.equal(result.sent.messageID, f.sends[0].id);
  assert.match(result.note, /coverage was lost/);
});

test("ambiguous names and receipts never redirect a send or falsely count a budget debit", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.addBot(task, taskName(f.thread), "task-id");
  f.addBot("!duplicate:matrix.test", taskName(f.thread), "duplicate-id");
  await f.drain();
  const input = { ...f.args("browser task"), wait_seconds: 0, urgent: true };
  await f.relay.start("grok_bot_send", input, "ambiguous");
  await f.drain();
  const refused = await f.relay.snapshot("ambiguous");
  assert.ok("ok" in refused && !refused.ok);
  assert.match(refused.error.message, /Multiple Grok bots or Beeper conversations/);
  assert.equal(f.sends.length, 0);

  f.up.grok.bots.delete("duplicate-id");
  f.addBot("!duplicate:matrix.test", "Other Bot");
  f.mismatchNextReceipt();
  await f.relay.start("grok_bot_send", input, "receipt");
  await f.drain();
  assert.deepEqual(await f.relay.snapshot("receipt"), { pending: true });
  assert.equal(f.relay.runtime.budget().used, 0);
  f.restart();
  await f.drain(3_000);
  assert.equal(toolSend(await f.relay.snapshot("receipt")).sent.messageID, "$send0");
  assert.equal(f.sends.length, 1);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.sends[0].roomId, task);
  assert.equal(f.relay.runtime.budget().used, 1);
  const conflict = await f.relay.start(
    "grok_bot_send",
    { ...input, text: "another request" },
    "receipt",
  );
  assert.ok("ok" in conflict && !conflict.ok);
  assert.match(conflict.error.message, /different Grok tool call/);
});

test("a unique nonprimary bot cannot receive a first task launch", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.addBot("!secondary:matrix.test", "University Bot", "other");
  await f.relay.enable(true, 1);
  await f.relay.start(
    "grok_bot_send",
    { ...f.args(), bot: "University Bot", wait_seconds: 0 },
    "wrong-parent",
  );
  await f.drain();
  const response = await f.relay.snapshot("wrong-parent");
  assert.ok("ok" in response && !response.ok);
  assert.match(response.error.message, /primary Grok Bot/);
  assert.equal(f.sends.length, 0);
});

test("a quiet task checkpoints through unrelated traffic and accepts a new revision after global pruning", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.addBot(task, taskName(f.thread), "task-id");
  await f.drain();
  const original = f.relay.ports.inbox.changes.bind(f.relay.ports.inbox);
  let floor = 0;
  f.relay.ports.inbox.changes = async (request) => ({
    ...(await original(request)),
    floor,
    ...(request.roomId === task ? { roomFloor: 0 } : {}),
  });
  f.message(parent, "$other", "different room");
  await f.relay.journalChanged(f.notice());
  await f.drain(1_500);
  assert.equal(f.relay.status().routes[0]?.beeperCursor, 1);
  floor = 2;
  f.message(task, "$new", "new result");
  await f.relay.journalChanged(f.notice());
  await f.drain(1_500);
  assert.equal(
    f.up.slack.messages.find((item) => item.thread_ts === f.root.ts)?.text,
    "new result",
  );
});

test("an archived task at the parent queue head cannot stall a separate launch", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const second = f.up.slack.addChannel("next");
  const secondRoot = f.up.slack.post(second.id, "second root");
  await f.relay.enable(true, 1);
  await f.drain();
  f.message(parent, "$busy", "still working");
  await f.relay.start("grok_bot_send", f.args("first task"), "first-queued");
  await f.drain();
  await f.relay.start(
    "grok_bot_send",
    {
      ...f.args("second task"),
      slack_channel: second.id,
      slack_thread_ts: secondRoot.ts,
    },
    "second-queued",
  );
  await f.drain();
  f.channel.is_archived = true;
  await f.drain(61_000);
  await f.drain(100);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].text, /second task/);
  assert.equal(f.relay.status().unresolved, 1);
});

test("an authoritative retirement check cannot delete after the Slack channel reopens", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.addBot(task, taskName(f.thread), "task-id");
  await f.relay.enable(true, 1);
  await f.drain();
  f.channel.is_archived = true;
  f.up.linear.snapshot.records.push({
    channelId: f.channel.id,
    identifier: "TEST-9",
    statusName: "Done",
    statusType: "completed",
  });
  f.relay.ports.retirementIssue = async () => {
    f.channel.is_archived = false;
    return { statusType: "completed" };
  };
  await f.relay.start("grok_task_complete", f.args(), "closing-reopened");
  await f.drain();
  assert.deepEqual(f.up.grok.removed, []);
});

test("a proved pre-dispatch retirement refusal retries only after fresh checks on reopen", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.addBot(task, taskName(f.thread), "task-id");
  await f.relay.enable(true, 1);
  await f.drain();
  f.channel.is_archived = true;
  f.up.linear.snapshot.records.push({
    channelId: f.channel.id,
    identifier: "TEST-9",
    statusName: "Done",
    statusType: "completed",
  });
  f.relay.ports.roster.remove = async () => {
    throw new GrokEffectNotAttempted("roster failed before deletion");
  };
  await f.relay.start("grok_task_complete", f.args(), "closing-refused");
  await f.drain();
  assert.ok(f.up.grok.bots.has("task-id"));
  assert.deepEqual(f.relay.inspectEffects().retirements, []);
  f.restart();
  await f.drain(120_000);
  assert.equal(f.up.grok.bots.has("task-id"), false);
});

test("an explicit browser approval is bound to the exact assignment and Slack root", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const assignment = "check the site's checkout flow in a browser";
  const approvals = new Set([
    await hash(JSON.stringify([f.thread.team, f.thread.channel, f.thread.root, assignment])),
  ]);
  f.relay.ports.browserApprovals = approvals;
  await f.relay.enable(true, 1);
  await f.relay.start(
    "grok_bot_send",
    { ...f.args(assignment + " and make a purchase"), wait_seconds: 0 },
    "unapproved-variant",
  );
  await f.drain();
  const refused = await f.relay.snapshot("unapproved-variant");
  assert.ok("ok" in refused && !refused.ok);
  assert.match(refused.error.message, /explicit approval/);
  assert.equal(f.sends.length, 0);
  await f.relay.start(
    "grok_bot_send",
    { ...f.args(assignment), wait_seconds: 0 },
    "approved-variant",
  );
  await f.drain();
  assert.equal(f.sends.length, 1);
  const sent = toolSend(await f.relay.snapshot("approved-variant"));
  assert.equal(sent.launch_accepted, true);
  assert.equal(sent.task_bot_verified, false);
});

test("fenced Grok maintenance drops retained payloads and parks the exact Matrix effect across reopen", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  const old = f.clock.now() - 8 * 86_400_000;
  const privateText = "private operation canary";
  f.relay.store.put("outbox", "item", { text: privateText }, "!fixture:test", old);
  f.relay.store.put(
    "operation",
    "batch:item",
    { ids: ["item"], text: privateText, key: "fixture" },
    "batch-pending",
    old,
  );
  f.relay.store.put(
    "operation",
    "tool:item",
    { fingerprint: "request", name: "grok_bot_send", args: { text: privateText } },
    "tool-pending",
    old,
  );
  f.relay.store.put(
    "operation",
    "mx:item",
    { digest: "digest", room: "!fixture:test", generation: 1, at: old, attempts: 1 },
    "matrix-pending",
    old,
  );
  await f.relay.enable(false, 1);
  f.restart();
  const calls = f.requests.length;
  await f.relay.watchdog();
  assert.equal(f.requests.length, calls);
  assert.equal(f.relay.store.rows("outbox", { limit: 10 }).length, 0);
  assert.equal(
    JSON.stringify(f.relay.store.rows("operation", { limit: 10 })).includes(privateText),
    false,
  );
  assert.equal(f.relay.status().unresolved, 1);
  assert.equal(
    await f.relay.resolveEffect(
      { kind: "matrix", id: "mx:item", proof: "changed", eventId: null },
      1,
    ),
    false,
  );
  assert.equal(
    await f.relay.resolveEffect(
      { kind: "matrix", id: "mx:item", proof: "digest", eventId: "$accepted" },
      1,
    ),
    true,
  );
  assert.equal(f.relay.status().unresolved, 0);
});

test("a launch reuses the stored upkeep reference after a lost send response and restart", async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  await f.relay.enable(true, 1);
  f.upkeep("fixture-private-enrollment-command");
  f.loseNextSend();
  await f.relay.start("grok_bot_send", { ...f.args(), wait_seconds: 0 }, "upkeep-test");
  await f.drain();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].text, /^fixture-private-enrollment-command/);
  const saved = JSON.stringify(f.relay.store.rows("operation", { limit: 20 }));
  assert.equal(saved.includes("fixture-private-enrollment-command"), false);
  assert.ok(saved.includes("fixture-grant-reference"));
  f.restart();
  await f.drain(30_000);
  assert.equal(f.sends.length, 1);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.attempts[0], f.attempts[1]);
});
