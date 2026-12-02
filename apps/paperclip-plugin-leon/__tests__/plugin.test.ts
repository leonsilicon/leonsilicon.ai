import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  attributedReply,
  CodexRelay,
  extractBeeperReceipt,
  extractThreadReply,
  isCodexPost,
} from "#agent-threads";
import { AutodeployService } from "#autodeploy";
import { parseDisabledFeatures, parseEnvFile, type LeonPluginConfig } from "#config";
import { API_ROUTE_KEYS, PLUGIN_ID, TOOL_NAMES } from "#constants";
import { DropboxTaskMemoryService } from "#dropbox-task-memory";
import manifest from "#manifest";
import { isMuseChatId, MuseService, operationId } from "#muse";
import { markdownToSlack, SlackWebClient, splitSlackMrkdwn } from "#slack-client";
import type { SlackTurnContext } from "#slack-gateway";
import { OwnThreadReplyService } from "#slack-own-thread-reply";

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paperclip-plugin-leon-test-"));
}

function baseConfig(dataDir: string): LeonPluginConfig {
  return {
    companyId: "company-1",
    agentId: "agent-1",
    dataDir,
    disabledFeatures: new Set(),
    slackSocketModeEnabled: false,
    slackBotToken: "",
    slackAppToken: "",
    slackAllowedUsers: new Set(["UOWNER1"]),
    slackOwnerUserId: "UOWNER1",
    slackAutoJoinUserToken: "",
    slackAutoJoinIntervalSec: 60,
    slackOwnThreadMaxPerHour: 4,
    slackOwnThreadChannels: [],
    autolinearToken: "",
    autolinearUrl: "https://autolinear.leonsilicon.ai/intake",
    autolinearChannelPrefix: "leon",
    autolinearSkipChannels: new Set(),
    autolinearBotUserId: "UAUTOLINEAR",
    dropboxRefreshToken: "",
    dropboxAppKey: "",
    museMcpUrl: "http://127.0.0.1:7899/mcp",
    museMcpSecret: "",
    slack22museBotToken: "",
    musePythonBin: "/nonexistent/python3",
    museWebScript: "/nonexistent/museweb.py",
    museRoutesJson: "/nonexistent/muse-routes.json",
    slack22orcaBotToken: "",
    slack22orcaUserId: "UOWNER1",
    slack22orcaCloudCli: "/nonexistent/orca",
    slack22orcaDeviceCli: "/nonexistent/orca-ide",
    slack22orcaDeviceProfile: dataDir,
    slack22orcaMacbook: "MacBook",
    slack22orcaMini: "Mac mini",
    slack22orcaRepo: "leonsilicon.ai",
    grokBoxToken: "",
    grokBoxHost: "grok-box",
    grokBoxPort: 9400,
    grokBoxLocalPort: 19400,
    grokBoxTailscaleBin: "tailscale",
    grokBoxTailscaleSocket: "",
    grokBoxWakeToken: "",
    grokBoxWakeUrl: "https://grokbot-admin.leonsilicon.ai/sandbox/ensure",
    linearApiKey: "",
    beeperBin: "/nonexistent/beeperd",
    beeperHome: dataDir,
    orcaDeviceDir: dataDir,
    autodeployToken: "a".repeat(48),
    autodeploySlackChannel: "",
    paperclipApiUrl: "http://127.0.0.1:3100",
  };
}

test("manifest declares expected plugin ID, capabilities, tools, and API routes", () => {
  assert.equal(manifest.id, PLUGIN_ID);
  assert.equal(manifest.apiVersion, 1);
  assert.ok(manifest.capabilities.includes("agent.tools.register"));
  assert.ok(manifest.capabilities.includes("api.routes.register"));
  assert.ok(manifest.capabilities.includes("agent.sessions.send"));

  const declaredTools = new Set((manifest.tools ?? []).map((t) => t.name));
  for (const name of Object.values(TOOL_NAMES)) {
    assert.ok(declaredTools.has(name), `manifest missing tool ${name}`);
  }
  assert.equal(declaredTools.size, Object.values(TOOL_NAMES).length);

  const routeKeys = new Set((manifest.apiRoutes ?? []).map((r) => r.routeKey));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.deployPost));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.deployGet));
  assert.ok(routeKeys.has(API_ROUTE_KEYS.statusGet));
});

test("config parses env files and hyphenated/underscored disabled features", () => {
  const dir = makeTempDir();
  try {
    const envPath = path.join(dir, "env");
    writeFileSync(envPath, "# comment\nFOO='bar baz'\nQUOTED=\"hello\"\nPLAIN=123\n", "utf8");
    const parsed = parseEnvFile(envPath);
    assert.deepEqual(parsed, { FOO: "bar baz", QUOTED: "hello", PLAIN: "123" });

    const disabled = parseDisabledFeatures("slack-auto-join, hermes22muse , grok-box-browser");
    assert.ok(disabled.has("slack_auto_join"));
    assert.ok(disabled.has("hermes22muse"));
    assert.ok(disabled.has("grok_box_browser"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-threads CodexRelay persists routes, pins room, and queues ordered replies", () => {
  const dir = makeTempDir();
  try {
    const relay = new CodexRelay({
      dataDir: dir,
      beeperBin: "/nonexistent/beeperd",
      beeperHome: dir,
      log: () => {},
    });

    assert.equal(relay.route("T1", "C1234567", "1795000000.000001", "!roomA:beeper.local"), true);
    assert.equal(relay.route("T1", "C1234567", "1795000000.000001", "!roomB:beeper.local"), false);
    assert.equal(
      relay.enqueue("T1", "C1234567", "1795000000.000001", "1795000001.000001", "first"),
      true,
    );
    assert.equal(
      relay.enqueue("T1", "C1234567", "1795000000.000001", "1795000002.000001", "second"),
      true,
    );
    // Not ready until accepted() is called
    assert.equal(relay.pending().length, 0);

    relay.accepted("C1234567", "1795000000.000001", "!roomA:beeper.local");
    const ready = relay.pending();
    assert.equal(ready.length, 1);
    assert.equal(ready[0]?.text, "first");
    relay.stop();

    assert.equal(isCodexPost({ client_msg_id: "de1e6a7e-c0de-1234" }), true);
    assert.equal(isCodexPost({ client_msg_id: "normal-uuid" }), false);
    assert.equal(attributedReply({}, "UOWNER1", "ship it", "UOWNER1", false), "ship it");
    assert.match(
      attributedReply({}, "UOTHER", "please delete", "UOWNER1", false),
      /carries no new authorization/,
    );
    const extracted = extractThreadReply(
      {
        channel: "C1234567",
        thread_ts: "1795000000.000001",
        ts: "1795000005.000001",
        user: "UOWNER1",
        text: "follow up",
      },
      "T1",
    );
    assert.equal(extracted?.text, "follow up");
    assert.deepEqual(
      extractBeeperReceipt(
        JSON.stringify({ slack_identifier: "slack:C1/1.000000", event_id: "$e" }),
      ),
      { slack_identifier: "slack:C1/1.000000", event_id: "$e" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dropbox-task-memory enforces strict Linear slug and /Agents/ source path rules", async () => {
  const dir = makeTempDir();
  try {
    const svc = new DropboxTaskMemoryService({
      config: baseConfig(dir),
      log: () => {},
    });
    const badSlug = (await svc.read("../etc/passwd")) as { success: boolean; error: string };
    assert.equal(badSlug.success, false);
    assert.match(badSlug.error, /Linear issue slug/);

    const badMove = (await svc.move({
      source_path: "/Private/secret.md",
      slug: "leon-42-valid-slug",
    })) as { success: boolean; error: string };
    assert.equal(badMove.success, false);
    assert.match(badMove.error, /inside \/Agents\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-own-thread-reply validates channel, ts, and live Slack availability", async () => {
  const dir = makeTempDir();
  try {
    const svc = new OwnThreadReplyService({
      slack: new SlackWebClient(""),
      config: baseConfig(dir),
      log: () => {},
    });
    const badChannel = (await svc.execute({
      channel: "D1234567",
      thread_ts: "1795000000.000001",
      text: "hi",
    })) as { success: boolean; error: string };
    assert.equal(badChannel.success, false);
    assert.match(badChannel.error, /channel must be/);

    const unavailable = (await svc.execute({
      channel: "C1234567",
      thread_ts: "1795000000.000001",
      text: "hi",
    })) as { success: boolean; error: string };
    assert.equal(unavailable.success, false);
    assert.match(unavailable.error, /no live Slack adapter/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Paperclip Markdown becomes Slack formatting without changing native mentions or code", () => {
  const markdown = [
    "<@UOWNER1> **Two missing submissions**",
    "",
    "- **Overdue:** [Scaffolding #3](https://example.test/assignments/3?x=1&y=2)",
    "- **Friday — [Tutorial Set 6](https://example.test/Set_(6)):** review <#C1234567|course>",
    "> Already formatted with *Slack bold* and <https://example.test|a Slack link>.",
    "`**literal** <@UOWNER1>`",
    "```",
    "- **example**",
    "```",
    "<@UAUTOLINEAR> move executing --until 45m",
  ].join("\n");
  assert.equal(
    markdownToSlack(markdown),
    [
      "<@UOWNER1> *Two missing submissions*",
      "",
      "• *Overdue:* <https://example.test/assignments/3?x=1&amp;y=2|Scaffolding #3>",
      "• *Friday — <https://example.test/Set_(6)|Tutorial Set 6>:* review <#C1234567|course>",
      "> Already formatted with *Slack bold* and <https://example.test|a Slack link>.",
      "`**literal** &lt;@UOWNER1&gt;`",
      "```",
      "- **example**",
      "```",
      "<@UAUTOLINEAR> move executing --until 45m",
    ].join("\n"),
  );
});

test("splitting a long Slack reply keeps labeled links intact", () => {
  const prefix = "Read the latest details at";
  const link = "<https://example.test/course|the course assignment>";
  assert.deepEqual(splitSlackMrkdwn(`${prefix} ${link} tomorrow`, 60), [
    prefix,
    `${link} tomorrow`,
  ]);
});

test("Task Progress formats stored answers and posts an owner mention as a new message", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const channel = "C1234567";
  const progressTs = "1795000001.000001";
  const postedTs = "1795000002.000001";
  const slack = new SlackWebClient("");
  const call = t.mock.method(
    slack,
    "call",
    async (_method: string, params: Record<string, unknown> = {}) => ({
      ok: true,
      ts: params.blocks ? progressTs : postedTs,
    }),
  );
  const muse = new MuseService({
    config: baseConfig(dir),
    slack,
    getActiveTurn: () => undefined,
    log: () => undefined,
  });
  const turn: SlackTurnContext = {
    platform: "slack",
    user_id: "UOWNER1",
    scope_id: "T1",
    chat_id: channel,
    channel_name: "leon-661-course-deadlines",
    message_id: "1795000000.000001",
    is_dm: false,
    is_issue_channel: true,
    is_agent_report: false,
  };
  await muse.onStartTaskThread(turn);

  const answer = "**Friday:** [Tutorial Set 6](https://example.test/assignment)";
  const formatted = "*Friday:* <https://example.test/assignment|Tutorial Set 6>";
  await muse.onTaskTurnFinished(turn, answer);
  const [update, card] = call.mock.calls[1]!.arguments;
  assert.equal(update, "chat.update");
  assert.ok(card);
  assert.equal(card.ts, progressTs);
  assert.equal(card.text, `*Update from Hermes*\n${formatted}`);
  assert.deepEqual(card.blocks, [
    {
      type: "section",
      block_id: "hermes-task-progress/answer/2",
      text: { type: "mrkdwn", text: card.text, verbatim: true },
    },
  ]);

  const result = await muse.onTaskTurnFinished(turn, `<@UOWNER1> ${answer}`);
  assert.deepEqual(result, { handled: true, postedTs });
  const [post, message] = call.mock.calls[2]!.arguments;
  assert.equal(post, "chat.postMessage");
  assert.ok(message);
  assert.equal(message.channel, channel);
  assert.equal(message.text, `<@UOWNER1> ${formatted}`);
  assert.equal(message.thread_ts, undefined);
  const [, note] = call.mock.calls[3]!.arguments;
  assert.ok(note);
  assert.match(String(note.text), /\|a new message>/);
});

test("autodeploy requires valid bearer token and persists deploy records", async () => {
  const dir = makeTempDir();
  try {
    const svc = new AutodeployService({
      config: baseConfig(dir),
      slack: new SlackWebClient(""),
      log: () => {},
    });

    const denied = await svc.handleDeployPost({
      routeKey: API_ROUTE_KEYS.deployPost,
      method: "POST",
      path: "/deploy",
      params: {},
      query: {},
      headers: { authorization: "Bearer wrong" },
      body: {},
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(denied.status, 401);

    const accepted = await svc.handleDeployPost({
      routeKey: API_ROUTE_KEYS.deployPost,
      method: "POST",
      path: "/deploy",
      params: {},
      query: {},
      headers: { authorization: `Bearer ${"a".repeat(48)}` },
      body: { source: "test", plugins: [{ name: "leon" }] },
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(accepted.status, 200);
    const body = accepted.body as { id: string; status: string };
    assert.equal(body.status, "done");

    const fetched = await svc.handleDeployGet({
      routeKey: API_ROUTE_KEYS.deployGet,
      method: "GET",
      path: "/deploy",
      params: {},
      query: { id: body.id },
      headers: { authorization: `Bearer ${"a".repeat(48)}` },
      body: undefined,
      actor: { actorType: "user", actorId: "ci" },
      companyId: "company-1",
    });
    assert.equal(fetched.status, 200);
    assert.equal((fetched.body as { id: string }).id, body.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-gateway sqlite schema supports lost-turn boot settlement", () => {
  const dir = makeTempDir();
  try {
    const db = new DatabaseSync(path.join(dir, "slack-gateway.db"));
    db.exec(`
      CREATE TABLE active_turns (
        turn_id TEXT PRIMARY KEY,
        conv_key TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE pending_recovery_notes (
        conv_key TEXT PRIMARY KEY,
        settled_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO active_turns(turn_id, conv_key, channel, ts, started_at, status) VALUES ('t1','C1:top','C1','1795000000.000001',100,'running')",
    ).run();
    const stale = db.prepare("SELECT * FROM active_turns WHERE status = 'running'").all();
    assert.equal(stale.length, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hermes22muse handoff IDs are UUIDs Muse accepts, matching Hermes's uuid5 scheme", () => {
  // python3 -c 'import uuid;print(uuid.uuid5(uuid.NAMESPACE_URL,"hermes22muse/T1/C1/1.2"))'
  assert.equal(operationId("T1", "C1", "1.2"), "b160b460-0471-54a5-8286-22f6ade6d4ab");
  assert.ok(isMuseChatId(operationId("x")));
  assert.ok(!isMuseChatId("h_00f018d479222ab3"));
});

test("hermes22muse re-keys legacy h_ handoffs to UUIDs across relay tables", () => {
  const dir = makeTempDir();
  try {
    const dbDir = path.join(dir, "hermes22muse");
    const first = new MuseService({
      config: baseConfig(dir),
      slack: new SlackWebClient(""),
      getActiveTurn: () => undefined,
      log: () => undefined,
    });
    first.stop();
    const db = new DatabaseSync(path.join(dbDir, "relay.db"));
    db.prepare(
      "INSERT INTO handoffs(id, team, channel, request, root, actor) VALUES ('h_abc', 'T', 'C1', '1.1', '1.2', 'U')",
    ).run();
    db.prepare("INSERT INTO inbound(handoff_id, ts, text) VALUES ('h_abc', '1.1', 'hi')").run();
    db.prepare("INSERT INTO posted(handoff_id, post_key) VALUES ('h_abc', 'k')").run();
    db.close();

    const logs: string[] = [];
    const second = new MuseService({
      config: baseConfig(dir),
      slack: new SlackWebClient(""),
      getActiveTurn: () => undefined,
      log: (_l, m) => logs.push(m),
    });
    second.stop();
    const check = new DatabaseSync(path.join(dbDir, "relay.db"));
    const id = operationId("rekey", "h_abc");
    assert.equal((check.prepare("SELECT id FROM handoffs").get() as { id: string }).id, id);
    assert.equal(
      (check.prepare("SELECT handoff_id FROM inbound").get() as { handoff_id: string }).handoff_id,
      id,
    );
    assert.equal(
      (check.prepare("SELECT handoff_id FROM posted").get() as { handoff_id: string }).handoff_id,
      id,
    );
    check.close();
    assert.ok(logs.some((m) => m.includes("re-keyed handoff h_abc")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
