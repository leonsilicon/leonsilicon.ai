import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  feedNames,
  isRecord,
  type InboxAdminStatus,
  type InboxAdmin,
  type JsonObject,
  type JsonValue,
  type MatrixSession,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  waitForAbort,
  listenLocal,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { bindings, defineWorker, exports, triggers, type WorkerConfig } from "cf/config";
import {
  createFakeHomeserver,
  type FakeHomeserver,
  type FakeTimelineInput,
  type ToDeviceEvent,
} from "@-/ai.leonsilicon.testing.matrix-homeserver";
import {
  auditBundle,
  exportGo,
  exportWorker,
  prepareRollback,
  promoteBundle,
  stageImport,
} from "@-/ai.leonsilicon.services.beeper-migration";
import { columns } from "@-/ai.leonsilicon.services.beeper-migration/wire";
import { createMatrixClient } from "@-/ai.leonsilicon.services.beeper-matrix";

const adminToken = "offline-admin";
const agentToken = "offline-agent";
const ws = "T00000001";
const grokApp = "A0GROK00001";
const slackOwner = "U0LEON00001";
const signingSecret = "offline-slack-signature";
const routeToken = "offline-route-token";
const accountOrigin = "https://beeper-inbox.invalid";
const networks = ["discord", "instagram", "linkedin", "reddit", "wechat", "whatsapp", "x"];
const app = (path: string) => fileURLToPath(new URL(path, import.meta.url));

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

async function decryptFixtureSend(
  runtime: WorkerdInstance,
  who: MatrixSession,
  send: FakeHomeserver["sends"][number],
) {
  const { type, roomId, eventId, sender, content } = send;
  const result = await json<{ kind: string; message?: { body: JsonObject } }>(
    runtime,
    "/fixture/crypto",
    "POST",
    {
      action: "decrypt",
      who,
      event: {
        type,
        room_id: roomId,
        event_id: eventId,
        sender,
        content,
        origin_server_ts: Date.now(),
      },
    },
  );
  assert.equal(result.kind, "message");
  const text = result.message?.body.body;
  assert.ok(typeof text === "string");
  return text;
}

void test(
  "assembled Grok handoff, signed card and retirement plus Codex wake recover across workerd restart",
  { timeout: 140_000 },
  async () => {
    const fakes = createFakeUpstreams();
    let matrix: FakeHomeserver;
    const grokChannel = fakes.slack.addChannel("grok-task");
    const grokRoot = fakes.slack.post(grokChannel.id, "Grok task root");
    const codexChannel = fakes.slack.addChannel("codex-task");
    const codexRoot = fakes.slack.post(codexChannel.id, "Codex task root");
    const grokThread = { team: ws, channel: grokChannel.id, root: grokRoot.ts };
    const codexThread = { team: ws, channel: codexChannel.id, root: codexRoot.ts };
    const codexReplies: {
      ts: string;
      actor: string;
      principal: string;
      text: string;
      files: string[];
    }[] = [];
    const cards: JsonObject[] = [];
    const local = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/_matrix/")) return matrix.handle(request);
      if (path === "/linear/matrix/issue-metadata/retirement") {
        const target = (await request.json()) as JsonObject;
        assert.equal(target.team, ws);
        const issue = fakes.linear.snapshot.records.find((row) => row.channelId === target.channel);
        return Response.json({ statusType: issue?.statusType ?? null });
      }
      if (path === "/slack/api/chat.postMessage") {
        const post = (await request.clone().json()) as JsonObject;
        if (isRecord(post.metadata) && post.metadata.event_type === "grok_card_approval")
          cards.push(post);
      }
      if (path === "/grok/mcp") {
        const wire = (await request.json()) as { params: { name: string } };
        if (wire.params.name === "grok_bots_list") wire.params.name = "grok_bots";
        return fakes.grok.handle(
          new Request("https://grok.invalid/mcp", { method: "POST", body: JSON.stringify(wire) }),
        );
      }
      if (path === "/slack/internal/beeper/codex-thread") {
        const { thread, after, exactTs } = (await request.json()) as {
          thread: typeof codexThread;
          after?: string;
          exactTs?: string;
        };
        assert.deepEqual(thread, codexThread);
        const replies = exactTs
          ? codexReplies.filter((reply) => reply.ts === exactTs)
          : after
            ? codexReplies.filter((reply) => reply.ts > after)
            : [];
        return Response.json({
          channel: thread.channel,
          cursor: replies.at(-1)?.ts ?? thread.root,
          dedicated: true,
          archived: false,
          more: false,
          replies,
        });
      }
      if (path === "/slack/slack22grokbot/thread" || path === "/slack/slack22grokbot/message") {
        const input = (await request.json()) as JsonObject;
        const reply = await fakes.slack.handle(
          new Request("https://slack.invalid" + path.slice("/slack".length), {
            method: "POST",
            body: JSON.stringify({ ...input, thread_ts: input.threadTs }),
          }),
        );
        if (path.endsWith("/thread")) {
          const page = (await reply.json()) as object;
          return Response.json({ ...page, cursor: grokRoot.ts });
        }
        return reply;
      }
      return fakes.handle(request);
    });
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const parent = "!grok-parent:example.test";
    const task = "!grok-task:example.test";
    const dot = "!dot:example.test";
    const bridge = "@grok-bridge:example.test";
    const grokSender = "@grok-task-member:example.test";
    const dotBridge = "@dot-bridge:example.test";
    const taskName = "Task slack:" + grokChannel.id + "/" + grokRoot.ts;
    const addGrok = (id: string, name: string) =>
      matrix.addRoom(id, {
        name,
        creator: id === task ? bridge : matrix.session.userId,
        members: id === task ? [bridge, grokSender] : [bridge],
        encrypted: true,
        bridgeBot: bridge,
        bridge: { protocol: { id: "grok" }, bridgebot: bridge, "com.beeper.room_type": "dm" },
        sendStatus: "SUCCESS",
      });
    addGrok(parent, "Grok Bot");
    matrix.addRoom(dot, {
      name: "Silicon Dot",
      encrypted: true,
      members: [dotBridge],
      bridgeBot: dotBridge,
      bridge: { protocol: { id: "chatgpt" }, bridgebot: dotBridge, "com.beeper.room_type": "dm" },
      sendStatus: "SUCCESS",
    });
    fakes.grok.bots.set("parent-id", { id: "parent-id", name: "Grok Bot", created_at: null });
    const grokDevice = matrix.addDevice({ userId: bridge, deviceId: "GROK-FIXTURE" });
    const dotDevice = matrix.addDevice({ userId: dotBridge, deviceId: "DOT-FIXTURE" });
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-grok-codex-"));
    try {
      const options = {
        workers: configs(local.origin, {
          [parent]: fakeBridgePin(matrix.session.userId, bridge, "grok"),
          [task]: fakeBridgePin(bridge, bridge, "grok"),
          [dot]: fakeBridgePin(matrix.session.userId, dotBridge, "chatgpt"),
        }),
        readyTimeoutMs: 50_000,
      };
      let runtime = await harness.start(options);
      const status = () =>
        json<
          InboxAdminStatus & {
            consumers?: Record<string, { active: number; approvals?: { waiting: number } }>;
          }
        >(runtime, "/admin/status");
      const call = (path: string, name: string, input: unknown, key: string) =>
        runtime
          .fetch(runtime.origin + path, {
            method: "POST",
            headers: {
              authorization: "Bearer " + agentToken,
              "content-type": "application/json",
              "idempotency-key": key,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: input },
            }),
          })
          .then(async (response) => {
            assert.ok(response.ok, await response.clone().text());
            const wire = (await response.json()) as {
              result: {
                isError?: boolean;
                content: { text: string }[];
                structuredContent?: unknown;
              };
            };
            assert.notEqual(wire.result.isError, true, JSON.stringify(wire.result));
            return (
              wire.result.structuredContent ?? (JSON.parse(wire.result.content[0].text) as unknown)
            );
          });
      await verify(runtime, matrix);
      for (const who of [grokDevice, dotDevice])
        await json(runtime, "/fixture/crypto", "POST", { action: "flush", who });
      const generation = await completeTransfer(runtime, dir, matrix, 0);
      await json(runtime, "/admin/mode", "PUT", {
        mode: "live",
        expectedGeneration: generation,
        consumers: { slack22grokbot: true, slack22chatgpt: true },
      });
      await waitFor(status, ({ lastSyncOk }) => Boolean(lastSyncOk));
      const args = {
        bot: "Grok Bot",
        text: "Please check the page in the browser.",
        wait_seconds: 0,
        slack_channel: grokThread.channel,
        slack_thread_ts: grokThread.root,
      };
      await call("/fixture/grok/mcp", "grok_bot_send", args, "grok-initial");
      assert.equal(matrix.sends.length, 1);
      assert.equal(matrix.sends[0].type, "m.room.encrypted");
      assert.match(
        await decryptFixtureSend(runtime, grokDevice, matrix.sends[0]),
        /named exactly "Task slack:/,
      );
      addGrok(task, taskName);
      fakes.grok.bots.set("task-id", {
        id: "task-id",
        name: taskName,
        created_at: new Date().toISOString(),
      });

      const codexRoute = { ...codexThread, roomId: dot, idempotencyKey: "codex-initial" };
      const reservation = await json<{ ok: boolean; value: { state: string } }>(
        runtime,
        "/routes/codex",
        "POST",
        codexRoute,
        routeToken,
      );
      assert.equal(reservation.value.state, "pending");
      const codexReceipt = await call(
        "/mcp",
        "send_message",
        {
          room_id: dot,
          text: "Review the fixture.",
          slack_channel: codexThread.channel,
          slack_thread_ts: codexThread.root,
          idempotency_key: codexRoute.idempotencyKey,
        },
        codexRoute.idempotencyKey,
      );
      const confirmed = await json<{ ok: boolean; value: { state: string } }>(
        runtime,
        "/routes/codex/receipt",
        "POST",
        { ...codexRoute, receipt: codexReceipt },
        routeToken,
      );
      assert.equal(confirmed.value.state, "ready");
      const initialDot = matrix.sends.find((send) => send.roomId === dot);
      assert.ok(initialDot);
      assert.equal(initialDot.type, "m.room.encrypted");
      assert.match(await decryptFixtureSend(runtime, dotDevice, initialDot), /Review the fixture/);

      await waitFor(status, (snapshot) => Boolean(snapshot.consumers?.slack22grokbot.active));
      const testReply = "The browser check is ready.";
      const [reply] = await encryptedBridgeBatch(runtime, matrix, grokDevice, task, [
        {
          id: "$grok-result",
          sender: grokSender,
          content: { msgtype: "m.text", body: testReply },
        },
      ]);
      matrix.injectTimelineEvent(task, reply);
      await waitFor(
        async () =>
          fakes.slack.messages.find(
            (item) => item.thread_ts === grokRoot.ts && item.text === testReply,
          ),
        Boolean,
      );
      const cardKey = "task-id/fixture-card";
      fakes.grok.cards.set(cardKey, {
        key: cardKey,
        actionVersion: "7".repeat(64),
        bot: taskName,
        type: "widget",
        state: "pending",
        title: "Choose the browser tab",
        options: [
          { id: "go", label: "Continue" },
          { id: "skip", label: "Skip" },
        ],
        asked_at: Date.now() - 100,
        slack: { channel: grokThread.channel, thread_ts: grokThread.root },
      });
      const posted = await waitFor(
        async () =>
          fakes.slack.messages.find((item) => item.text.includes("Choose the browser tab")),
        Boolean,
      );
      assert.ok(posted);
      assert.equal(cards.length, 1);
      await waitFor(
        status,
        (current) => current.consumers?.slack22grokbot.approvals?.waiting === 1,
      );

      await runtime.stop();
      runtime = await harness.start(options);
      const ts = String(Math.floor(Date.now() / 1000));
      const blocks = cards[0]?.blocks;
      assert.ok(Array.isArray(blocks));
      const button = blocks
        .flatMap((block) =>
          isRecord(block) && Array.isArray(block.elements) ? block.elements : [],
        )
        .find(
          (element: unknown) => isRecord(element) && element.action_id === "grok_bot_card_option_0",
        );
      assert.ok(isRecord(button) && typeof button.value === "string");
      const callback = {
        type: "block_actions",
        team: { id: ws },
        api_app_id: grokApp,
        user: { id: slackOwner },
        channel: { id: posted.channel },
        trigger_id: "123.456.fixture",
        message: { ts: posted.ts },
        container: { type: "message", channel_id: posted.channel, message_ts: posted.ts },
        actions: [
          {
            action_id: "grok_bot_card_option_0",
            value: button.value,
            action_ts: ts + ".000100",
          },
        ],
      };
      const body = new URLSearchParams({ payload: JSON.stringify(callback) }).toString();
      const signature =
        "v0=" +
        createHmac("sha256", signingSecret)
          .update("v0:" + ts + ":" + body)
          .digest("hex");
      const interact = () =>
        runtime.fetch(runtime.origin + "/fixture/grok/slack/interactivity", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-slack-request-timestamp": ts,
            "x-slack-signature": signature,
          },
          body,
        });
      for (let replay = 0; replay < 2; replay++) assert.equal((await interact()).status, 200);
      await waitFor(
        async () => fakes.grok.answered.length,
        (n) => n === 1,
      );
      assert.deepEqual(fakes.grok.answered, [cardKey]);

      const restartedDotDevice = matrix.addDevice({ userId: dotBridge, deviceId: "DOT-RESTARTED" });
      await json(runtime, "/fixture/crypto", "POST", { action: "flush", who: restartedDotDevice });
      const replyTs = "1800000001.000001";
      codexReplies.push({
        ts: replyTs,
        actor: slackOwner,
        principal: "owner",
        text: "The owner's Slack reply.",
        files: [],
      });
      const wake = { eventId: "EvFixture", thread: codexThread, ts: replyTs };
      await json(runtime, "/fixture/codex-wake", "POST", wake);
      await json(runtime, "/fixture/codex-wake", "POST", wake);
      await waitFor(
        async () => matrix.sends.filter((send) => send.roomId === dot).length,
        (n) => n === 2,
        // A refused send is tried again after 30 seconds.
        60_000,
      );
      const followUp = matrix.sends.filter((send) => send.roomId === dot)[1];
      assert.equal(followUp.type, "m.room.encrypted");
      assert.match(
        await decryptFixtureSend(runtime, restartedDotDevice, followUp),
        /The owner's Slack reply\./,
      );

      fakes.linear.snapshot.records.push({
        channelId: grokChannel.id,
        identifier: "TEST-8",
        statusName: "Done",
        statusType: "completed",
      });
      grokChannel.is_archived = true;
      await call(
        "/fixture/grok/mcp",
        "grok_task_complete",
        { slack_channel: grokThread.channel, slack_thread_ts: grokThread.root },
        "grok-retire",
      );
      await waitFor(
        async () => fakes.grok.removed.length,
        (n) => n === 1,
      );
      assert.deepEqual(fakes.grok.removed, ["task-id"]);
      assert.equal(fakes.grok.bots.has("parent-id"), true);
      assert.equal(
        fakes.slack.messages.filter(
          (item) => item.thread_ts === grokRoot.ts && item.text === testReply,
        ).length,
        1,
      );
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { force: true, recursive: true });
    }
  },
);
const worker = (name: string, entrypoint: string) => ({
  name,
  entrypoint,
  compatibilityDate: "2026-11-11",
  compatibilityFlags: ["nodejs_compat"],
});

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

void test(
  "assembled admin stages and fences a Go fixture, compares shadow and reverse-exports progress across restart",
  { timeout: 220_000 },
  async () => {
    let matrix: FakeHomeserver;
    const local = await listenLocal((req) => matrix.handle(req));
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const room = "!migration:example.test";
    const peer = "@person:example.test";
    matrix.addRoom(room, { name: "Migration fixture", members: [peer] });
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-cutover-"));
    const go = join(dir, "go");
    const old = join(dir, "baseline");
    const stoppedBaseline = join(dir, "stopped-baseline");
    const shadow = join(dir, "shadow");
    const reverse = join(dir, "reverse");
    const rollback = join(dir, "rollback");
    const oldDevice = "OLD-FIXTURE-DEVICE";
    try {
      const options = {
        workers: configs(local.origin, {}, true),
        readyTimeoutMs: 50_000,
      };
      let runtime = await harness.start(options);
      const control = migrationAdmin(() => runtime);
      const state = () => json<InboxAdminStatus>(runtime, "/admin/status");
      const mode = (mode: InboxAdminStatus["mode"], expectedGeneration: number) =>
        json<{ generation: number; fenced: boolean }>(runtime, "/admin/mode", "PUT", {
          mode,
          expectedGeneration,
        });
      await verify(runtime, matrix);
      let generation = (await mode("shadow", 0)).generation;
      await waitFor(state, ({ lastSyncOk }) => Boolean(lastSyncOk));
      const timestamp = Date.now();
      matrix.injectTimelineEvent(room, {
        type: "m.room.message",
        event_id: "$covered",
        sender: peer,
        origin_server_ts: timestamp,
        content: { msgtype: "m.text", body: "Same canonical message" },
      });
      matrix.injectTimelineEvent(room, {
        type: "m.room.message",
        event_id: "$to-redact",
        sender: peer,
        origin_server_ts: timestamp,
        content: { msgtype: "m.text", body: "Old content" },
      });
      await waitFor(state, ({ journalHead }) => journalHead === 2);
      const shadowCapabilities = () => json<string[]>(runtime, "/fixture/shadow-capabilities");
      assert.deepEqual(await shadowCapabilities(), ["rejected", "rejected", "rejected"]);
      const shadowManifest = await exportWorker(control, shadow);
      assert.equal(shadowManifest.journalHead, 2);
      assert.equal(matrix.sends.length, 0);
      const fenceAt = Date.now() - 10;
      matrix.injectTimelineEvent(room, {
        type: "m.room.message",
        event_id: "$tail-edit",
        sender: peer,
        origin_server_ts: fenceAt + 1,
        content: {
          msgtype: "m.text",
          body: "Edited after the fence",
          "m.relates_to": { rel_type: "m.replace", event_id: "$covered" },
          "m.new_content": { msgtype: "m.text", body: "Edited after the fence" },
        },
      });
      const fakeClient = createMatrixClient(matrix.session, { fetch: matrix.fetch });
      await fakeClient.redact(room, "$to-redact", "fixture-tail-redaction");
      matrix.injectTimelineEvent(room, {
        type: "m.room.message",
        event_id: "$tail-new",
        sender: peer,
        origin_server_ts: fenceAt + 3,
        content: { msgtype: "m.text", body: "Arrived after the fence" },
      });
      await waitFor(state, ({ journalHead }) => journalHead === 5);
      generation = (await mode("off", generation)).generation;

      await writeOldIdentity(go, oldDevice, matrix.session.userId, fenceAt);
      using fixture = createGoInbox(join(go, "state", "inbox.db"));
      const insert = fixture.prepare(
        "INSERT INTO journal VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const [seq, id, body] of [
        [1, "$covered", "Same canonical message"],
        [2, "$to-redact", "Old content"],
      ] as const)
        insert.run(
          seq,
          seq,
          room,
          id,
          peer,
          0,
          "m.text",
          body,
          null,
          timestamp,
          timestamp,
          0,
          0,
          0,
          0,
          null,
          0,
        );
      fixture.prepare("INSERT INTO journal_meta VALUES (?, ?)").run("head", 2);
      fixture.prepare("INSERT INTO journal_meta VALUES (?, ?)").run("covered_since", timestamp);
      const codex = join(dir, "legacy-codex.db");
      using legacyCodex = new DatabaseSync(codex);
      for (const table of ["routes", "replies"] as const) {
        legacyCodex.exec(
          "CREATE TABLE " +
            table +
            " (" +
            columns[table].map(([name, type]) => name + " " + type).join(",") +
            ")",
        );
      }
      legacyCodex
        .prepare("INSERT INTO routes VALUES (?, ?, ?, ?, ?)")
        .run(ws, "C00000077", "1800000000.000077", room, 1);
      legacyCodex
        .prepare("INSERT INTO replies VALUES (?, ?, ?, ?, ?, ?)")
        .run(ws, "C00000077", "1800000000.000077", "1800000001.000077", null, 0);
      for (const name of feedNames) {
        await mkdir(join(go, name));
        await writeFile(
          join(go, name, "state.json"),
          JSON.stringify({
            since: timestamp,
            cursor: 1,
            posted: 1,
            expired: 0,
            pending: {},
            threads: {},
          }),
        );
      }
      const grok = join(go, "slack22grokbot");
      await mkdir(join(grok, "state"), { recursive: true });
      const legacyGrok = {
        started: timestamp,
        journalStart: 1,
        retired: [],
        routes: {
          pinned: {
            name: "Task slack:C00000078/1800000000.000078",
            chatID: room,
            thread: { channel: "C00000078", threadTs: "1800000000.000078" },
            fromMs: timestamp,
            beeperCursor: 1,
            slackCursor: "1800000000.000078",
            mirrors: {
              $covered: {
                started: "1800000000.000078",
                ts: "1800000000.000079",
                digest: "a".repeat(64),
              },
            },
          },
        },
      };
      await writeFile(join(grok, "slack22grokbot.json"), JSON.stringify(legacyGrok));
      await writeFile(
        join(grok, "state", "approvals.json"),
        JSON.stringify({
          cards: {
            "pinned/old-card": {
              channel: "C00000078",
              ts: "1800000000.000080",
              state: "done",
              digest: "b".repeat(64),
              at: timestamp,
              doneAt: timestamp,
              expiresAt: 0,
              card: null,
            },
          },
        }),
      );
      const before = await exportGo({ source: go, output: old, generation, codex: [codex] });
      assert.equal(before.journalHead, 2);
      const comparison = await auditBundle({ candidate: shadow, baseline: old });
      assert.deepEqual(comparison.canonicalJournal, { added: 0, removed: 0, changed: 0 });
      await stageImport(control, old);
      await runtime.stop();
      runtime = await harness.start(options);
      assert.deepEqual(await shadowCapabilities(), ["rejected", "rejected", "rejected"]);
      await assert.rejects(promoteBundle(control, old, generation, fenceAt - 1));
      assert.equal((await state()).journalHead, 5);
      await assert.rejects(promoteBundle(control, old, generation, fenceAt));
      const interrupted = (await state()) as InboxAdminStatus & {
        migrationProgress?: {
          dataset: string;
          active: boolean;
          sinks: { name: string; phase: string }[];
        };
      };
      assert.equal(interrupted.journalHead, 5);
      assert.equal(interrupted.migrationProgress?.active, true);
      const dataset = interrupted.migrationProgress!.dataset;
      assert.deepEqual(interrupted.migrationProgress?.sinks, [
        { name: "discord2slack", phase: "applied" },
        { name: "instagram2slack", phase: "started" },
      ]);
      await runtime.stop();
      options.workers = configs(local.origin, {}, "activation");
      runtime = await harness.start(options);
      const abort = () =>
        json(runtime, `/admin/import/${dataset}/abort`, "POST", { expectedGeneration: generation });
      assert.deepEqual(await abort(), { dataset, restored: true });
      assert.deepEqual(await abort(), { dataset, restored: true });
      assert.equal((await state()).journalHead, 5);
      const promoted = await promoteBundle(control, old, generation, fenceAt);
      assert.equal(promoted.state, "promoted");
      assert.deepEqual(await promoteBundle(control, old, generation, fenceAt), promoted);

      const afterPromote = await state();
      assert.equal(afterPromote.generation, generation + 1);
      assert.equal(afterPromote.mode, "off");
      assert.equal(afterPromote.journalHead, 5);
      const activate = (expectedGeneration: number) =>
        json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", {
          mode: "live",
          expectedGeneration,
          consumers: { discord2slack: true },
        });
      await assert.rejects(activate(afterPromote.generation));
      await runtime.stop();
      options.workers = configs(local.origin);
      const feedOnly = { ...options, vars: { BEEPER_INBOX_AGENT_WRITES: "0" } };
      runtime = await harness.start(feedOnly);
      const interruptedMode = await state();
      await assert.rejects(activate(interruptedMode.generation));
      const recovery = await json<{
        generation: number;
        fenced: boolean;
        ambiguousOperations: string[];
      }>(runtime, "/admin/mode/recover-first-live", "POST", {
        expectedGeneration: interruptedMode.generation,
      });
      assert.equal(recovery.fenced, true);
      assert.deepEqual(recovery.ambiguousOperations, []);
      generation = (await activate(recovery.generation)).generation;
      const send = (key?: string, text = "New owner sends once") =>
        json<{ result: { structuredContent?: { event_id: string } } }>(
          runtime,
          "/mcp",
          "POST",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "send_message",
              arguments: {
                room_id: room,
                text,
                ...(key ? { idempotency_key: key } : {}),
              },
            },
          },
          agentToken,
        );
      assert.equal(
        (await send("feed-only-rehearsal")).result.structuredContent?.event_id,
        undefined,
      );
      assert.equal(matrix.sends.length, 0);
      await runtime.stop();
      runtime = await harness.start(options);
      const sent = await send("migration-rehearsal");
      const alias = await send("migration-alias");
      const derived = await send();
      assert.equal(
        alias.result.structuredContent?.event_id,
        sent.result.structuredContent?.event_id,
      );
      assert.ok(sent.result.structuredContent?.event_id);
      assert.equal(
        derived.result.structuredContent?.event_id,
        sent.result.structuredContent.event_id,
      );
      assert.equal(matrix.sends.length, 1);
      await json(runtime, "/admin/sweep", "POST", {});
      await waitFor(state, ({ journalHead }) => (journalHead ?? 0) > 5, 60_000);
      const feedStatus = () =>
        json<{ consumers: Record<string, { cursor: number }> }>(runtime, "/admin/status");
      await waitFor(feedStatus, ({ consumers }) => consumers.discord2slack.cursor >= 5);
      matrix.injectFault(
        (request) => new URL(request.url).pathname.includes("/send/m.room.message/"),
        {
          kind: "drop",
        },
        1,
        "after",
      );
      assert.equal(
        (await send("lost-rollback", "A send with a lost reply")).result.structuredContent
          ?.event_id,
        undefined,
      );
      const unknown = matrix.sends[1];
      assert.ok(unknown);
      const off = await mode("off", generation);
      assert.equal(off.fenced, false);
      await runtime.stop();
      runtime = await harness.start(options);
      const drain = (eventId: string) =>
        json<{ sends: string[] }>(runtime, "/admin/effects/drain", "POST", {
          txnId: unknown.transactionId,
          eventId,
        });
      assert.deepEqual((await drain(matrix.sends[0].eventId)).sends, [unknown.transactionId]);
      assert.deepEqual((await drain(unknown.eventId)).sends, []);
      assert.equal((await mode("off", off.generation)).fenced, true);
      const fencedFeeds = (await feedStatus()).consumers;
      const exported = await exportWorker(control, reverse);
      assert.ok(exported.journalHead > before.journalHead);
      // The old receiver caught one more event after its early snapshot, before it stopped.
      insert.run(
        3,
        3,
        room,
        "$last-go",
        peer,
        0,
        "m.text",
        "Received before Go stopped",
        null,
        timestamp,
        timestamp,
        0,
        0,
        0,
        0,
        null,
        0,
      );
      fixture.prepare("UPDATE journal_meta SET value=3 WHERE key='head'").run();
      await exportGo({
        source: go,
        output: stoppedBaseline,
        generation: off.generation,
        codex: [codex],
      });
      const plan = {
        candidate: reverse,
        baseline: stoppedBaseline,
        cutover: old,
        output: rollback,
        targetDeviceId: oldDevice,
      };
      const dry = await prepareRollback({ ...plan, dryRun: true });
      assert.deepEqual(await prepareRollback(plan), dry);
      assert.equal(dry.appended, 1);
      using restored = new DatabaseSync(join(rollback, "state", "inbox.db"), { readOnly: true });
      const journalRows = restored
        .prepare("SELECT event_id,seq,rev,text,redacted FROM journal WHERE rev<=5 ORDER BY rev")
        .all()
        .map((row) => ({ ...row }));
      assert.deepEqual(journalRows, [
        { event_id: "$covered", seq: 1, rev: 3, text: "Edited after the fence", redacted: 0 },
        { event_id: "$to-redact", seq: 2, rev: 4, text: "", redacted: 1 },
        { event_id: "$tail-new", seq: 5, rev: 5, text: "Arrived after the fence", redacted: 0 },
      ]);
      assert.equal(
        restored.prepare("SELECT name FROM rooms WHERE room_id=?").get(room)?.name,
        "Migration fixture",
      );
      assert.equal(
        restored
          .prepare("SELECT event_id FROM sends WHERE status='sent' AND key=?")
          .get("k:" + room + ":migration-rehearsal")?.event_id,
        sent.result.structuredContent?.event_id,
      );
      assert.equal(
        restored.prepare("SELECT text FROM journal WHERE event_id='$last-go'").get()?.text,
        "Received before Go stopped",
      );
      assert.equal(
        restored.prepare("SELECT event_id FROM sends WHERE derived=1 AND key LIKE 'h:%'").get()
          ?.event_id,
        sent.result.structuredContent.event_id,
      );
      assert.equal(
        restored
          .prepare("SELECT event_id FROM sends WHERE key=?")
          .get("k:" + room + ":lost-rollback")?.event_id,
        unknown.eventId,
      );
      for (const key of ["migration-rehearsal", "migration-alias"])
        assert.equal(
          restored.prepare("SELECT event_id FROM sends WHERE key=?").get("k:" + room + ":" + key)
            ?.event_id,
          sent.result.structuredContent?.event_id,
        );
      assert.equal(matrix.sends.length, 2);
      assert.equal((await state()).mode, "off");
      using restoredCodex = new DatabaseSync(join(rollback, "agent-threads", "codex.db"), {
        readOnly: true,
      });
      assert.equal(restoredCodex.prepare("SELECT ready FROM routes").get()?.ready, 1);
      assert.equal(restoredCodex.prepare("SELECT text FROM replies").get()?.text, null);
      const restoredGrok = JSON.parse(
        await readFile(join(rollback, "slack22grokbot", "slack22grokbot.json"), "utf8"),
      ) as typeof legacyGrok;
      assert.deepEqual(restoredGrok.routes.pinned.mirrors, legacyGrok.routes.pinned.mirrors);
      assert.equal(restoredGrok.routes.pinned.beeperCursor, 1);
      for (const name of feedNames) {
        const state = JSON.parse(await readFile(join(rollback, name, "state.json"), "utf8")) as {
          cursor: number;
        };
        assert.equal(state.cursor, name === "discord2slack" ? fencedFeeds[name].cursor : 1);
      }
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { force: true, recursive: true });
    }
  },
);
const service = (worker: string, exportName?: string) => bindings.worker({ worker, exportName });
const text = (vars: Record<string, string>) =>
  Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, bindings.text(value)]));
/** The Worker's SQLite Durable Object classes, by binding: their bindings and their exports. */
const objects = (worker: string, classes: Record<string, string>) => ({
  env: Object.fromEntries(
    Object.entries(classes).map(([name, exportName]) => [
      name,
      bindings.durableObject({ worker, exportName }),
    ]),
  ),
  exports: Object.fromEntries(
    Object.values(classes).map((name) => [name, exports.durableObject({ storage: "sqlite" })]),
  ),
});

const fakeBridgePin = (owner: string, bridge: string, network: string) => ({
  sender: owner,
  bridge,
  network,
  stateKey: "fake.bridge",
  type: "m.bridge",
});

function createGoInbox(path: string) {
  const db = new DatabaseSync(path);
  for (const table of ["journal", "journal_meta", "rooms", "directory_meta", "sends"] as const)
    db.exec(
      "CREATE TABLE " +
        table +
        " (" +
        columns[table].map(([name, type]) => name + " " + type).join(",") +
        ")",
    );
  return db;
}

async function writeOldIdentity(dir: string, deviceId: string, userId: string, fencedAt: number) {
  await mkdir(join(dir, "state"), { recursive: true });
  await writeFile(join(dir, "state", "session.json"), JSON.stringify({ deviceId, userId }), {
    mode: 0o600,
  });
  await writeFile(
    join(dir, "state", "writer-fence.json"),
    JSON.stringify({ id: "a".repeat(32), deviceId, userId, fencedAt }),
    { mode: 0o600 },
  );
}

async function completeTransfer(
  runtime: WorkerdInstance,
  dir: string,
  matrix: FakeHomeserver,
  generation: number,
) {
  const go = join(dir, "mock-go");
  const bundle = join(dir, "mock-bundle");
  await writeOldIdentity(go, "TEST-OLD", matrix.session.userId, Date.now());
  using db = createGoInbox(join(go, "state", "inbox.db"));
  db.exec("INSERT INTO journal_meta VALUES ('head',0)");
  const client = migrationAdmin(() => runtime);
  await exportGo({ source: go, output: bundle, generation });
  await stageImport(client, bundle);
  await promoteBundle(client, bundle, generation);
  return generation + 1;
}

function configs(
  origin: string,
  pins: JsonObject = {},
  fault: boolean | "activation" = false,
): WorkerConfig[] {
  const inboxObjects = objects("beeper-inbox", {
    ACCOUNT: "BeeperAccount",
    CODEX: "CodexRelay",
    LINEAR: "LinearMetadata",
  });
  const inbox = defineWorker({
    ...worker("beeper-inbox", app("./entry.ts")),
    triggers: [triggers.queue({ name: "assembly-wakes", maxBatchTimeout: 1 })],
    env: {
      ...inboxObjects.env,
      ...text({
        BEEPER_MATRIX_ORIGIN: origin,
        BEEPER_INBOX_BRIDGE_ROOMS: JSON.stringify(pins),
        BEEPER_GROK_RESERVATIONS_PER_HOUR: "30",
        BEEPER_INBOX_PUBLIC_ORIGIN: accountOrigin,
        BEEPER_INBOX_ADMIN_TOKEN: adminToken,
        BEEPER_INBOX_MCP_TOKEN: agentToken,
        BEEPER_INBOX_AGENT_WRITES: "1",
        BEEPER_CODEX_ROUTE_TOKEN: routeToken,
        BEEPER_SLACK_TEAM_ID: ws,
        SLACK_PUPPET_CODEX_READ_TOKEN: "offline-codex",
        BEEPER_INBOX_PUSH_KEY: "offline-pusher",
        BEEPER_INBOX_SESSION_WRAP_KEY: Buffer.alloc(32, 7).toString("base64"),
        BEEPER_SWEEP_MS: "1200",
        LINEAR_ISSUE_METADATA_TOKEN: "offline-linear",
        SLACK22LINEAR_PUBLIC_ORIGIN: "https://linear.invalid",
      }),
      BEEPER_ATTACHMENTS: bindings.r2({ name: "assembly-attachments" }),
      BEEPER_JOURNAL_WAKE: bindings.queue({ name: "assembly-wakes" }),
      BEEPER_TO_SLACK: service("beeper-to-slack", "FeedWakes"),
      FEED_CONTROLS: service("beeper-to-slack", "FeedControls"),
      SLACK22GROKBOT: service("slack22grokbot", "GrokJournalWakes"),
      GROK_CONTROLS: service("slack22grokbot", "GrokControls"),
      LINEAR_SNAPSHOT: service("assembly-fakes"),
      SLACK_PUPPET: service("assembly-fakes"),
      FIXTURE_PEERS: service("assembly-fakes", "FixturePeers"),
      FIXTURE_GROK: service("slack22grokbot"),
      FIXTURE_SLACK_WAKE: service("beeper-inbox", "BeeperSlackEvents"),
      FIXTURE_FEED_READ: service("beeper-inbox", "BeeperFeedReader"),
      FIXTURE_GROK_READ: service("beeper-inbox", "GrokInbox"),
    },
    exports: inboxObjects.exports,
  });
  const feedObjects = objects("beeper-to-slack", { SLACK_FEEDS: "SlackFeed" });
  const feeds = defineWorker({
    ...worker("beeper-to-slack", app(fault ? "./feed-peer.ts" : "../../beeper-to-slack/worker.ts")),
    env: {
      ...feedObjects.env,
      ...text({
        SLACK_BOT_TOKEN: "offline-slack",
        OPENAI_API_KEY: "offline-decisions",
        ...(fault === true ? { FIXTURE_FAIL_IMPORT: "1" } : {}),
        ...(fault === "activation" ? { FIXTURE_DROP_ACTIVATION: "1" } : {}),
      }),
      BEEPER_INBOX: service("beeper-inbox", "BeeperFeedReader"),
      FEED_UPSTREAM: service("assembly-fakes"),
    },
    exports: feedObjects.exports,
  });
  const grokObjects = objects("slack22grokbot", {
    GROK_RELAY: "GrokRelay",
    APPROVAL_STATE: "GrokApprovalStateObject",
    GROK_BOX_STATE: "GrokBoxRepair",
  });
  const grok = defineWorker({
    ...worker("slack22grokbot", app("../../slack22grokbot/worker.ts")),
    env: {
      ...grokObjects.env,
      ...text({
        SLACK22GROKBOT_TEAM_ID: ws,
        SLACK_PUPPET_GROK_RELAY_TOKEN: "offline-slack",
        GROK_ROSTER_RELAY_TOKEN: "offline-grok",
        SLACK_AS_LEON_PUBLIC_ORIGIN: "https://slack.invalid",
        GROK_BOT_ROSTER_PUBLIC_ORIGIN: "https://grok.invalid",
        SLACK22GROKBOT_MCP_TOKEN: agentToken,
        SLACK22GROKBOT_APP_ID: grokApp,
        SLACK22GROKBOT_SLACK_SIGNING_SECRET: signingSecret,
        SLACK22GROKBOT_WORKER_BOT_TOKEN: "offline-approvals",
        SLACK_LEON_USER_ID: slackOwner,
        LINEAR_ISSUE_METADATA_TOKEN: "offline-linear",
        SLACK22LINEAR_PUBLIC_ORIGIN: "https://linear.invalid",
      }),
      BEEPER_INBOX: service("beeper-inbox", "GrokInbox"),
      BEEPER_GROK_SENDER: service("beeper-inbox", "GrokSender"),
      BEEPER_GROK_RESERVATIONS: service("beeper-inbox", "GrokSendReservations"),
      SLACK_PUPPET: service("assembly-fakes"),
      GROK_ROSTER: service("assembly-fakes"),
      LINEAR_METADATA: service("assembly-fakes"),
      GROK_APPROVALS: service("slack22grokbot", "GrokApprovals"),
      APPROVAL_SLACK: service("assembly-fakes"),
    },
    exports: grokObjects.exports,
  });
  const fake = defineWorker({
    ...worker("assembly-fakes", app("./peers.ts")),
    env: text({ FIXTURE_ORIGIN: origin }),
  });
  return [inbox, feeds, grok, fake];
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
  "assembled inbox survives an ambiguous encrypted send and delivers file and reaction to independent devices",
  { timeout: 125_000 },
  async () => {
    let matrix: FakeHomeserver;
    const accepted = Promise.withResolvers<void>();
    const observed: { path: string; ciphertext: string }[] = [];
    const local = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      if (path.includes("/send/m.room.encrypted/")) {
        observed.push({ path, ciphertext: await request.clone().text() });
        const result = await matrix.handle(request);
        if (observed.length === 1 && result.ok) {
          await result.body?.cancel();
          accepted.resolve();
          return waitForAbort(request);
        }
        return result;
      }
      return matrix.handle(request);
    });
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const bridgeUser = "@matrix-bridge:example.test";
    const room = "!encrypted:example.test";
    matrix.addRoom(room, {
      name: "Encrypted fixture",
      encrypted: true,
      members: [bridgeUser],
      bridge: { protocol: { id: "whatsapp" }, bridgebot: bridgeUser },
      bridgeBot: bridgeUser,
      sendStatus: "SUCCESS",
    });
    const peers = [
      matrix.addDevice({ userId: bridgeUser, deviceId: "BRIDGE" }),
      matrix.addDevice({ userId: matrix.session.userId, deviceId: "OWNER-OTHER" }),
    ];
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-assembled-crypto-"));
    try {
      const options = {
        workers: configs(local.origin, {
          [room]: fakeBridgePin(matrix.session.userId, bridgeUser, "whatsapp"),
        }),
        readyTimeoutMs: 50_000,
      };
      let runtime = await harness.start(options);
      let currentToken = agentToken;
      const call = async <T>(name: string, input: unknown) => {
        const result = await json<{
          result: { structuredContent?: T; isError?: boolean; content?: unknown };
        }>(
          runtime,
          "/mcp",
          "POST",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: input },
          },
          currentToken,
        );
        assert.ok(result.result.structuredContent, JSON.stringify(result.result));
        return result.result.structuredContent;
      };
      const flush = (who: MatrixSession) =>
        json(runtime, "/fixture/crypto", "POST", { who, action: "flush" });
      const decrypt = async (who: MatrixSession, index: number) => {
        const { type, roomId, eventId, sender, content } = matrix.sends[index];
        const result = await json<{ kind: string; message?: { body: JsonObject } }>(
          runtime,
          "/fixture/crypto",
          "POST",
          {
            action: "decrypt",
            who,
            event: {
              type,
              room_id: roomId,
              event_id: eventId,
              sender,
              content,
              origin_server_ts: Date.now(),
            },
          },
        );
        assert.equal(result.kind, "message");
        return result.message?.body;
      };
      const signOwnerDevice = await verify(runtime, matrix, true);
      for (const peer of peers) await flush(peer);
      await signOwnerDevice("OWNER-OTHER");
      await assert.rejects(
        json(runtime, "/admin/mode", "PUT", { mode: "live", expectedGeneration: 0 }),
      );
      const generation = await completeTransfer(runtime, dir, matrix, 0);
      await json(runtime, "/admin/mode", "PUT", { mode: "live", expectedGeneration: generation });
      await waitFor(
        () => json<InboxAdminStatus>(runtime, "/admin/status"),
        ({ lastSyncOk }) => Boolean(lastSyncOk),
      );
      const previousUpload = await runtime.fetch(runtime.origin + "/media/uploads", {
        method: "POST",
        headers: {
          authorization: "Bearer " + currentToken,
          "content-type": "text/plain",
          "x-beeper-filename": "previous.txt",
          "content-length": "8",
        },
        body: "old token".slice(0, 8),
      });
      assert.equal(previousUpload.status, 201, await previousUpload.clone().text());
      const previousHandle = ((await previousUpload.json()) as { upload_id: string }).upload_id;
      const input = {
        room_id: room,
        text: "A private fixture message",
        idempotency_key: "one-effect",
      };
      const pending = call("send_message", input).then(
        () => "settled",
        () => "interrupted",
      );
      await Promise.race([
        accepted.promise,
        pending.then(() => assert.fail("The fixture PUT did not land")),
      ]);
      for (const peer of peers)
        assert.equal(
          (
            await decrypt(peer, 0).catch((error: unknown) => {
              throw new Error("Decrypt failed for " + peer.deviceId, { cause: error });
            })
          )?.body,
          input.text,
        );
      await runtime.stop();
      assert.equal(await pending, "interrupted");
      currentToken = "rotated-offline-agent";
      runtime = await harness.start({ ...options, vars: { BEEPER_INBOX_MCP_TOKEN: currentToken } });
      await assert.rejects(
        call("send_file", {
          room_id: room,
          upload_id: previousHandle,
          idempotency_key: "old-capability",
        }),
      );

      const results = await Promise.all([
        call<{ event_id: string }>("send_message", input),
        call<{ event_id: string }>("send_message", input),
      ]);
      assert.equal(results[0].event_id, results[1].event_id);
      assert.equal(matrix.sends.length, 1);
      assert.deepEqual(observed, [observed[0], observed[0]]);

      const newPeers = [
        matrix.addDevice({ userId: bridgeUser, deviceId: "BRIDGE-NEW" }),
        matrix.addDevice({ userId: matrix.session.userId, deviceId: "OWNER-NEW" }),
      ];
      for (const peer of newPeers) await flush(peer);
      await signOwnerDevice("OWNER-NEW");
      await json(runtime, "/admin/sweep", "POST", {});
      const upload = await runtime.fetch(runtime.origin + "/media/uploads", {
        method: "POST",
        headers: {
          authorization: "Bearer " + currentToken,
          "content-type": "text/plain",
          "x-beeper-filename": "fixture.txt",
          "content-length": "11",
        },
        body: "fixture PDF",
      });
      assert.equal(upload.status, 201, await upload.clone().text());
      const { upload_id } = (await upload.json()) as { upload_id: string };
      await call("send_file", {
        room_id: room,
        upload_id,
        caption: "An encrypted file",
        idempotency_key: "one-file",
      });
      for (const peer of newPeers) {
        const file = await decrypt(peer, 1);
        assert.equal(file?.msgtype, "m.file");
        assert.ok(file?.file);
      }
      await call("send_reaction", {
        room_id: room,
        event_id: results[0].event_id,
        key: "👍",
        idempotency_key: "one-reaction",
      });
      assert.deepEqual(
        matrix.sends.map((item) => item.type),
        ["m.room.encrypted", "m.room.encrypted", "m.reaction"],
      );
      assert.deepEqual(matrix.sends[2].content["m.relates_to"], {
        rel_type: "m.annotation",
        event_id: results[0].event_id,
        key: "👍",
      });
      matrix.injectTimelineEvent(room, {
        type: "m.bridge",
        state_key: "fake.bridge",
        sender: bridgeUser,
        origin_server_ts: Date.now(),
        content: { protocol: { id: "whatsapp" }, bridgebot: bridgeUser },
      });
      await assert.rejects(
        call("send_message", {
          room_id: room,
          text: "changed descriptor",
          idempotency_key: "forged-bridge",
        }),
      );
      assert.equal(matrix.sends.length, 3);
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { force: true, recursive: true });
    }
  },
);

void test(
  "assembled workerd admits only signed capabilities and survives push, sweep and restart through all feeds",
  { timeout: 130_000 },
  async () => {
    const fakes = createFakeUpstreams();
    const counters: string[] = [];
    let matrix: FakeHomeserver;
    const local = await listenLocal((request) => {
      const path = new URL(request.url).pathname;
      counters.push(request.method + " " + path);
      return path.startsWith("/_matrix/") ? matrix.handle(request) : fakes.handle(request);
    });
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-assembly-"));
    const sourceSender = "@bridged-member:example.test";
    const bridges = networks.map((network) =>
      matrix.addDevice({
        userId: `@${network}-bridge:example.test`,
        deviceId: "DEVICE-" + network,
      }),
    );
    const metadataRoom = "!linear:example.test";
    const metadataChannel = "C00000999";
    fakes.linear.snapshot.records.push({
      channelId: metadataChannel,
      identifier: "TEST-17",
      statusType: "started",
      statusName: "In Progress",
    });
    fakes.linear.snapshot.projectAppearances.push({
      channelId: metadataChannel,
      color: "#ff0000",
      icon: "Link",
    });
    matrix.addRoom(metadataRoom, {
      name: "TEST-17-fixture",
      bridge: {
        protocol: { id: "slack" },
        network: { id: ws },
        channel: { id: metadataChannel },
      },
    });
    const rooms = networks.map((network, i) => {
      const id = "!feed" + i + ":example.test";
      fakes.slack.addChannel("feed-" + network);
      const bot = bridges[i].userId;
      matrix.addRoom(id, {
        name: "Fixture " + network,
        members: [sourceSender],
        encrypted: true,
        creator: bot,
        bridgeBot: bot,
        bridge: { protocol: { id: network }, bridgebot: bot },
      });
      return id;
    });
    try {
      const options = {
        workers: configs(local.origin),
        vars: { BEEPER_SWEEP_MS: "8000" },
        readyTimeoutMs: 50_000,
      };
      let runtime = await harness.start(options);
      const status = () =>
        json<
          InboxAdminStatus & {
            coverage?: { state: string };
          }
        >(runtime, "/admin/status");
      assert.equal((await status()).device.state, "empty");
      assert.equal(
        (await http(runtime, "/admin/status", "GET", undefined, agentToken)).status,
        401,
      );
      assert.equal((await http(runtime, "/mcp", "GET", undefined, adminToken)).status, 401);
      assert.equal(counters.length, 0);

      await verify(runtime, matrix);
      let state = await json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", {
        mode: "shadow",
        expectedGeneration: 0,
      });
      await json(runtime, "/admin/pusher", "PUT", { enabled: true });
      await waitFor(
        status,
        ({ lastSyncOk, coverage }) => Boolean(lastSyncOk) && coverage?.state === "covered",
      );
      assert.equal(fakes.slack.messages.length, 0);
      state = await json(runtime, "/admin/mode", "PUT", {
        mode: "off",
        expectedGeneration: state.generation,
      });
      const generation = await completeTransfer(runtime, dir, matrix, state.generation);
      state = await json(runtime, "/admin/mode", "PUT", {
        mode: "live",
        expectedGeneration: generation,
        consumers: {
          ...Object.fromEntries(feedNames.map((name) => [name, true])),
          "linear-issue-metadata": true,
        },
      });
      await waitFor(
        () =>
          json<{ consumers: Record<string, { startAt: number | null }> }>(runtime, "/admin/status"),
        (snapshot) => feedNames.every((name) => snapshot.consumers[name]?.startAt),
      );
      const bridged: FakeTimelineInput[][] = [];
      for (const [index, network] of networks.entries()) {
        bridged.push(
          await encryptedBridgeBatch(runtime, matrix, bridges[index], rooms[index], [
            {
              id: "$pushed-" + network,
              sender: sourceSender,
              content: { msgtype: "m.text", body: "Pushed " + network },
            },
            {
              id: "$sweep-" + network,
              sender: matrix.session.userId,
              content: { msgtype: "m.text", body: "Unannounced " + network },
            },
            {
              id: "$edit-" + network,
              sender: sourceSender,
              content: {
                msgtype: "m.text",
                body: "* Updated",
                "m.new_content": { msgtype: "m.text", body: "Updated" },
                "m.relates_to": { rel_type: "m.replace", event_id: "$pushed-" + network },
              },
            },
            {
              id: "$off-" + network,
              sender: sourceSender,
              content: { msgtype: "m.text", body: "No new output" },
            },
          ]),
        );
      }
      for (const [index, network] of networks.entries()) {
        const id = "$pushed-" + network;
        matrix.injectTimelineEvent(rooms[index], bridged[index][0]);
        const result = await json<{ rejected: string[] }>(
          runtime,
          "/_matrix/push/v1/notify",
          "POST",
          {
            notification: {
              event_id: id,
              room_id: rooms[index],
              devices: [{ app_id: "ai.leonsilicon.beeper-inbox", pushkey: "offline-pusher" }],
            },
          },
        );
        assert.deepEqual(result.rejected, []);
      }
      await waitFor(
        async () => fakes.slack.messages.length,
        (n) => n === 7,
      ).catch(async (error: unknown) => {
        const state = await status();
        throw new Error(
          JSON.stringify({
            state,
            requests: [...new Set(counters)],
            worker: runtime.diagnostics(),
          }),
          { cause: error },
        );
      });
      const first = (await status()).journalHead;
      await runtime.stop();
      for (const [index, room] of rooms.entries()) {
        matrix.muteRoom(room);
        matrix.injectTimelineEvent(room, bridged[index][1]);
      }
      runtime = await harness.start(options);
      await json(runtime, "/fixture/watchdog", "POST", {});
      await waitFor(
        async () => fakes.slack.messages.length,
        (n) => n === 14,
      ).catch(async (error: unknown) => {
        throw new Error(
          JSON.stringify({
            state: await status(),
            requests: [...new Set(counters)],
            worker: runtime.diagnostics(),
          }),
          { cause: error },
        );
      });
      const end = await status();
      assert.equal(end.journalHead, (first ?? 0) + 7);
      assert.equal(end.generation, state.generation);
      const metadataWrites = () =>
        counters.filter(
          (entry) =>
            entry.startsWith("PUT ") && entry.includes("/account_data/ai.leonsilicon.linear."),
        );
      await waitFor(
        async () => metadataWrites().length,
        (n) => n >= 3,
      );
      assert.equal(new Set(metadataWrites()).size, 3);
      assert.equal(metadataWrites().length, 3);
      for (const network of networks) {
        const parent = fakes.slack.messages.find((item) =>
          item.text.includes("$pushed-" + network),
        );
        const child = fakes.slack.messages.find((item) => item.text.includes("$sweep-" + network));
        assert.ok(parent && child);
        assert.equal(child.thread_ts, parent.ts);
        assert.equal(child.channel, parent.channel);
      }
      const mcp = await json<{
        result: {
          structuredContent?: { messages?: { event_id: string; sender: string; is_me: boolean }[] };
        };
      }>(
        runtime,
        "/mcp",
        "POST",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_messages", arguments: { room_id: rooms[0] } },
        },
        agentToken,
      );
      const messages = mcp.result.structuredContent?.messages;
      assert.equal(messages?.length, 2);
      assert.deepEqual(
        new Map(messages?.map(({ event_id, sender, is_me }) => [event_id, { sender, is_me }])),
        new Map([
          ["$pushed-discord", { sender: sourceSender, is_me: false }],
          ["$sweep-discord", { sender: matrix.session.userId, is_me: true }],
        ]),
      );
      matrix.injectTimelineEvent(rooms[0], bridged[0][2]);
      const edited = await json<{ result: { structuredContent?: { text?: string } } }>(
        runtime,
        "/mcp",
        "POST",
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "get_message",
            arguments: { room_id: rooms[0], event_id: "$pushed-discord" },
          },
        },
        agentToken,
      );
      assert.equal(edited.result.structuredContent?.text, "Updated");
      assert.equal(
        counters.some((entry) => /\/(relations|threads)\//.test(entry)),
        false,
      );
      await json(runtime, "/admin/mode", "PUT", {
        mode: "off",
        expectedGeneration: state.generation,
      });
      assert.deepEqual(await json(runtime, "/admin/pusher", "PUT", { enabled: false }), {
        enabled: false,
      });
      assert.deepEqual(await json(runtime, "/admin/pusher", "PUT", { enabled: false }), {
        enabled: false,
      });
      assert.equal(
        (await createMatrixClient(matrix.session, { fetch: matrix.fetch }).listPushers()).length,
        0,
      );
      assert.equal((await status()).pusherEnabled, false);
      const offHead = (await status()).journalHead;
      matrix.injectTimelineEvent(rooms[0], bridged[0][3]);
      await setTimeout(1800);
      assert.equal(fakes.slack.messages.length, 14);
      assert.equal((await status()).journalHead, offHead);
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { force: true, recursive: true });
    }
  },
);

void test(
  "shadow receives direct bridge keys, preserves the old pusher and retires the exact device",
  { timeout: 100_000 },
  async (t) => {
    let matrix: FakeHomeserver;
    const calls: string[] = [];
    let linearReads = 0;
    const local = await listenLocal((request) => {
      if (new URL(request.url).pathname.startsWith("/linear/")) linearReads++;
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
      const options = { workers: configs(local.origin), readyTimeoutMs: 50_000 };
      let runtime = await harness.start(options);
      const status = () => json<InboxAdminStatus>(runtime, "/admin/status");
      const mode = (mode: "shadow" | "off", expectedGeneration: number) =>
        json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", { mode, expectedGeneration });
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
      assert.deepEqual(await json(runtime, "/fixture/shadow-capabilities"), [
        "rejected",
        "rejected",
        "rejected",
      ]);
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
      assert.equal(
        linearReads,
        0,
        "shared Linear reader stays inactive through shadow and retirement",
      );
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

void test(
  "assembled off watchdog expires a parked Codex body across restart",
  { timeout: 100_000 },
  async () => {
    let matrix: FakeHomeserver;
    let calls = 0;
    const local = await listenLocal((request) => {
      calls++;
      return matrix.handle(request);
    });
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-codex-expiry-"));
    try {
      const options = { workers: configs(local.origin), readyTimeoutMs: 50_000 };
      let runtime = await harness.start(options);
      await verify(runtime, matrix);
      const shadow = await json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", {
        mode: "shadow",
        expectedGeneration: 0,
      });
      const off = await json<InboxAdminStatus>(runtime, "/admin/mode", "PUT", {
        mode: "off",
        expectedGeneration: shadow.generation,
      });
      const scope = await json<JsonObject>(runtime, "/fixture/aged-codex", "POST", {});
      await runtime.stop();
      runtime = await harness.start(options);
      const replies = async () =>
        (
          await json<{
            consumers: {
              slack22chatgpt: {
                pendingReplies: number;
                parkedReplies: number;
                parked: { ts: string; reason: string }[];
              };
            };
          }>(runtime, "/admin/status")
        ).consumers.slack22chatgpt;
      assert.equal((await replies()).pendingReplies, 1);
      const before = calls;
      assert.equal((await http(runtime, "/fixture/watchdog", "POST", {})).status, 204);
      const after = await replies();
      assert.equal(after.pendingReplies, 0);
      assert.equal(after.parkedReplies, 1);
      assert.equal(after.parked[0].ts, scope.ts);
      assert.equal(after.parked[0].reason, "payload_expired");
      const resolve = (input: JsonObject) =>
        json<{ resolved: boolean }>(runtime, "/admin/codex/resolve-expired", "POST", {
          ...input,
          expectedGeneration: off.generation,
        });
      assert.deepEqual(await resolve({ ...scope, ts: "1800000000.000009" }), { resolved: false });
      assert.deepEqual(await resolve(scope), { resolved: true });
      assert.equal((await replies()).parkedReplies, 0);
      assert.equal(calls, before);
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { force: true, recursive: true });
    }
  },
);

void test(
  "assembled workerd measures retained journal promotion",
  { timeout: 180_000 },
  async (t) => {
    let matrix: FakeHomeserver;
    const local = await listenLocal((request) => matrix.handle(request));
    matrix = createFakeHomeserver({ session: { homeserver: local.origin } });
    const harness = await createWorkerdHarness();
    const dir = await mkdtemp(join(tmpdir(), "beeper-retained-promotion-"));
    try {
      const go = join(dir, "go");
      const bundle = join(dir, "bundle");
      const now = Date.now();
      const retained = process.env.BEEPER_RETAINED_PROFILE === "1" ? 100_000 : 10_000;
      await writeOldIdentity(go, "PROFILE-OLD", matrix.session.userId, now);
      using db = createGoInbox(join(go, "state", "inbox.db"));
      db.prepare(`INSERT INTO journal
      WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<?)
      SELECT n,n,'!profile:example.test','$retained-' || n,'@person:example.test',
        0,'m.text','retained message',NULL,?,?,0,0,0,0,NULL,0 FROM numbers`).run(
        retained,
        now,
        now,
      );
      db.prepare("INSERT INTO journal_meta VALUES ('head',?)").run(retained);
      const options = {
        workers: configs(local.origin),
        readyTimeoutMs: 50_000,
      };
      let runtime = await harness.start(options);
      await verify(runtime, matrix);
      await exportGo({ source: go, output: bundle, generation: 0 });
      const admin = migrationAdmin(() => runtime);
      const imports = await stageImport(admin, bundle);
      const anchor = imports.find((item) => item.kind === "journal");
      assert.ok(anchor);
      const before = performance.now();
      assert.equal((await admin.promoteImport(anchor.id, 0)).state, "promoted");
      const elapsed = performance.now() - before;
      const status = await json<InboxAdminStatus>(runtime, "/admin/status");
      assert.equal(status.journalHead, retained);
      assert.equal(status.generation, 1);
      const revoke = await json<{ fenced: boolean; generation: number }>(
        runtime,
        "/admin/mode",
        "PUT",
        {
          mode: "off",
          expectedGeneration: 1,
          rollbackFence: true,
        },
      );
      assert.deepEqual([revoke.fenced, revoke.generation], [true, 2]);
      await runtime.stop();
      runtime = await harness.start(options);
      await assert.rejects(
        json(runtime, "/admin/mode", "PUT", {
          mode: "live",
          expectedGeneration: 1,
        }),
      );
      await assert.rejects(
        json(runtime, "/admin/mode", "PUT", {
          mode: "live",
          expectedGeneration: 2,
        }),
      );
      t.diagnostic(
        "Promoted " +
          retained.toLocaleString("en") +
          " retained records in " +
          elapsed.toFixed(0) +
          " ms",
      );
    } finally {
      await harness.close();
      await local.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
