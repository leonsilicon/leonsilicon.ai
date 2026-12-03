import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { JournalEntry } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  dropReply,
  Faults,
  listenLocal,
  readFakeObject,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";

import {
  createHandler,
  memoryRateStore,
  SlackAsLeon,
  type SlackCall,
  // oxlint-disable-next-line flatcap/no-workspace-import-bypass -- Use the real Slack Puppet public entrypoint in this cross-Worker fixture without introducing a production dependency.
} from "../../../packages/ai/leonsilicon/services/slack-as-leon/+server.ts";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));
const room = "!parent:matrix.test";
const taskRoom = "!task:matrix.test";

test(
  "real workerd recovers lost Matrix and Slack replies across restarts and overlapping MCP retries",
  { timeout: 140_000 },
  async (t) => {
    const fake = createFakeUpstreams();
    const channel = fake.slack.addChannel("task");
    const root = fake.slack.post(channel.id, "root");
    const taskName = "Task slack:" + channel.id + "/" + root.ts;
    fake.grok.bots.set("primary", { id: "primary", name: "Grok Bot", created_at: null });
    const events = new Map<string, Record<string, unknown>>();
    const attempts: string[] = [];
    const paths: string[] = [];
    const leases: number[] = [];
    let revision: JournalEntry | undefined;
    let mirror: string | undefined;
    let createAttempts = 0;
    const faults = new Faults();
    faults.inject((request) => new URL(request.url).pathname === "/matrix/send", dropReply, {
      phase: "after",
    });
    faults.inject((request) => new URL(request.url).pathname.endsWith("/message"), dropReply, {
      phase: "after",
    });
    const owner = "U12345678";
    const posts: Record<string, unknown>[] = [{ ...root, user: owner }];
    const slack: SlackCall = async (method, input = {}) => {
      assert.ok(input.channel === undefined || input.channel === channel.id);
      const match = (message: Record<string, unknown>) =>
        message.ts === input.ts || message.thread_ts === input.ts;
      switch (method) {
        case "auth.test":
          return { ok: true, team_id: "T00000001", user_id: owner };
        case "conversations.info":
          return { ok: true, channel };
        case "conversations.replies":
          return {
            ok: true,
            messages: posts.filter(match),
            response_metadata: { next_cursor: "" },
          };
        case "chat.postMessage": {
          const ts = (Date.now() / 1000).toFixed(6);
          createAttempts++;
          mirror = ts;
          posts.push({ ...input, ts, user: owner });
          return { ok: true, ts, channel: channel.id };
        }
        case "chat.update": {
          const post = posts.find(({ ts }) => ts === input.ts);
          assert.ok(post);
          post.text = input.text;
          return { ok: true, ts: input.ts, channel: channel.id };
        }
        default:
          throw new Error("Unexpected Slack API method " + method);
      }
    };
    const puppet = createHandler(
      {
        token: "offline-legacy",
        publicOrigin: "https://slack.invalid",
        grokRelayToken: "offline-slack",
        grokMarkerToken: "offline-slack-marker",
        grokThreads: new Set([`${channel.id}/${root.ts}`]),
      },
      new SlackAsLeon(
        { maxPerHour: 30, maxWaitSeconds: 150, blockedUsers: [] },
        slack,
        memoryRateStore(),
        { relayTeam: "T00000001" },
      ),
    );
    const listener = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      switch (path) {
        case "/matrix/tool/list_conversations":
          return Response.json({
            ok: true,
            value: {
              conversations: [
                {
                  room_id: room,
                  name: "Grok Bot",
                  network: "grok",
                  is_direct: true,
                  last_activity: null,
                },
                ...(fake.grok.bots.has("task-id")
                  ? [
                      {
                        room_id: taskRoom,
                        name: taskName,
                        network: "grok",
                        is_direct: true,
                        last_activity: null,
                      },
                    ]
                  : []),
              ],
              next_offset: null,
            },
          });
        case "/matrix/rooms": {
          const body = await readFakeObject(request);
          const ids = body.roomIds as string[];
          return Response.json(
            ids.map((roomId) => ({
              roomId,
              name: roomId === room ? "Grok Bot" : taskName,
              network: "grok",
              isDirect: true,
            })),
          );
        }
        case "/matrix/changes": {
          const body = await readFakeObject(request);
          const after = Number(body.after);
          const entry =
            revision && revision.roomId === body.roomId && revision.rev > after
              ? revision
              : undefined;
          return Response.json({
            entries: entry ? [entry] : [],
            cursor: entry?.rev ?? after,
            floor: 0,
            head: revision?.rev ?? 0,
            coveredSince: 1,
            more: false,
          });
        }
        case "/matrix/sync": {
          const body = await readFakeObject(request);
          leases.push(Number(body.activeUntil));
          return new Response(null, { status: 204 });
        }
        case "/matrix/send":
          return faults.dispatch(request, async (incoming) => {
            const body = await readFakeObject(incoming);
            const key = String(body.idempotencyKey);
            attempts.push(key);
            const previous = events.get(key);
            if (previous) assert.deepEqual(body, previous);
            else events.set(key, body);
            return Response.json({
              room_id: body.roomId,
              event_id: "$matrix-event",
              txn_id: "stable-txn",
              status: "sent",
              deduplicated: Boolean(previous),
              bridge_status: { status: "success" },
            });
          });
        case "/slack/slack22grokbot/thread":
        case "/slack/slack22grokbot/marker":
        case "/slack/slack22grokbot/message":
          return faults.dispatch(request, async (incoming) =>
            puppet(new Request("https://slack.invalid" + path.slice("/slack".length), incoming)),
          );
        case "/grok/mcp": {
          const wire = await readFakeObject(request);
          const params = wire.params as { name: string };
          assert.equal(params.name, "grok_bots_list");
          return fake.grok.handle(
            new Request("https://grok.invalid/mcp", {
              method: "POST",
              body: JSON.stringify({ ...wire, params: { ...params, name: "grok_bots" } }),
            }),
          );
        }
        default:
          throw new Error("Unexpected workerd fake path");
      }
    });
    t.after(() => listener.close());
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const options = {
      configs: [config],
      vars: { FAKE_ORIGIN: listener.origin },
      readyTimeoutMs: 40_000,
    };
    const first = await harness.start(options);
    const enroll = (authorization: string) =>
      first.fetch(first.origin + "/box/enroll", {
        method: "POST",
        headers: { authorization },
      });
    const malformed = await enroll("Bearer invalid");
    assert.equal(malformed.status, 403);
    assert.equal(malformed.headers.get("cache-control"), "no-store");
    const limited = await enroll(
      "Bearer gbb-enroll-v1.00000000-0000-0000-0000-000000000000." + "0".repeat(64),
    );
    assert.equal(limited.status, 429);
    await malformed.body?.cancel();
    await limited.body?.cancel();
    const heartbeat = (authorization: string) =>
      first.fetch(first.origin + "/box/health", {
        method: "POST",
        headers: { authorization },
        body: "not json",
      });
    const incompatibleHeartbeat = await heartbeat("Bearer malformed");
    assert.equal(incompatibleHeartbeat.status, 401);
    await incompatibleHeartbeat.body?.cancel();
    const disabledHeartbeat = await heartbeat(
      "Bearer gbb-heartbeat-v1.00000000-0000-0000-0000-000000000000." + "0".repeat(64),
    );
    assert.equal(disabledHeartbeat.status, 503);
    assert.equal(disabledHeartbeat.headers.get("fixture-opened"), "false");
    await disabledHeartbeat.body?.cancel();
    const activate = await first.fetch(first.origin + "/admin/mode", {
      method: "PUT",
      headers: { Authorization: "Bearer offline-admin" },
      body: JSON.stringify({ enabled: true, expectedGeneration: 1 }),
    });
    assert.equal(activate.status, 200, await activate.text());
    const rpc = (worker: WorkerdInstance, signal: AbortSignal) =>
      worker.fetch(worker.origin + "/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer offline-mcp", "Idempotency-Key": "offline-task-key" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "grok_bot_send",
            arguments: {
              bot: "Grok Bot",
              text: "please check this in the browser",
              wait_seconds: 0,
              slack_channel: channel.id,
              slack_thread_ts: root.ts,
            },
          },
        }),
        signal,
      });
    const controller = new AbortController();
    let early: unknown;
    const interrupted = rpc(first, controller.signal)
      .then(async (res) => {
        early = await res.text();
      })
      .catch((error: unknown) => {
        early = String(error);
      });
    for (let retries = 0; retries < 150 && !events.size; retries++) await setTimeout(40);
    assert.equal(
      events.size,
      1,
      JSON.stringify({
        paths,
        early,
        status: await (await first.fetch(first.origin + "/fixture-status")).json(),
      }),
    );
    controller.abort();
    await interrupted;
    await first.stop();
    const second = await harness.start(options);
    const responses = await Promise.all([
      rpc(second, AbortSignal.timeout(15_000)),
      rpc(second, AbortSignal.timeout(15_000)),
    ]);
    const results = await Promise.all(
      responses.map(async (response) => {
        const envelope = (await response.json()) as {
          result: { isError: boolean; content: { text: string }[] };
        };
        assert.equal(envelope.result?.isError, false, JSON.stringify(envelope));
        return JSON.parse(envelope.result.content[0].text);
      }),
    );
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(results[0].sent, { messageID: "$matrix-event", sentAs: "Leon", label: null });
    assert.deepEqual(results[0].budget, { used: 1, limit: 25 });
    assert.equal(events.size, 1);
    assert.ok(attempts.length >= 2);
    assert.equal(new Set(attempts).size, 1);
    assert.ok(leases.some((at) => at > Date.now()));
    function wake(worker: WorkerdInstance, head: number, directoryRevision: number) {
      return worker.fetch(worker.origin + "/fixture-journal", {
        method: "POST",
        body: JSON.stringify({ version: 1, generation: 1, head, directoryRevision }),
      });
    }
    fake.grok.bots.set("task-id", {
      id: "task-id",
      name: taskName,
      created_at: new Date().toISOString(),
    });
    revision = {
      seq: 1,
      rev: 1,
      roomId: taskRoom,
      eventId: "$task-result",
      sender: "@grok:matrix.test",
      isMe: false,
      type: "m.text",
      text: "draft",
      html: null,
      ts: Date.now(),
      receivedAt: Date.now(),
      edited: false,
      redacted: false,
      replyTo: null,
      attachments: 0,
    };
    assert.equal((await wake(second, 1, 2)).status, 200);
    for (let i = 0; i < 150 && !mirror; i++) await setTimeout(40);
    assert.ok(mirror, JSON.stringify(paths));
    await second.stop();
    const third = await harness.start(options);
    revision = { ...revision, rev: 2, text: "edited", edited: true, receivedAt: Date.now() };
    assert.equal((await wake(third, 2, 2)).status, 200);
    for (
      let i = 0;
      i < 200 &&
      !posts.some((item) => typeof item.text === "string" && item.text.endsWith(": edited"));
      i++
    )
      await setTimeout(40);
    assert.equal(createAttempts, 1);
    assert.deepEqual(
      posts.filter((item) => item.thread_ts === root.ts).map(({ ts, text }) => ({ ts, text })),
      [{ ts: mirror, text: `🤖 *${taskName}*: edited` }],
    );
  },
);
