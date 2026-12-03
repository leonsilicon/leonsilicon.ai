import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Run the same wire fixtures against the reviewed main checkout to refresh the baseline.
const root = process.env.BEEPER_COMPAT_WORKTREE;
const app = (name: string) =>
  import(
    root
      ? pathToFileURL(resolve(root, "apps", name, "worker.ts")).href
      : new URL(`../../${name}/worker.ts`, import.meta.url).href
  );
const bearer = "fixture-reference-bearer".repeat(2);
const grok = "fixture-grok-agent-bearer".repeat(2);
const codex = "fixture-codex-agent-bearer".repeat(2);
const rootTs = "1800000000.000001";
const replyTs = "1800000001.000001";
const channel = "C12345678";
const now = Date.UTC(2026, 10, 30, 12);
const rpc = (method: string, params?: object) => ({ jsonrpc: "2.0", id: 1, method, params });
const post = (origin: string, path: string, body: string | object, token = bearer) =>
  new Request(origin + path, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { authorization: `Bearer ${token}` },
  });
const response = async (res: Response) => [res.status, await res.json()];

void test("the bundled Hermes policy matches main during a legacy broker outage", () => {
  const require = createRequire(import.meta.url);
  const path = "apps/hermes-plugin-leon/grok_box_browser/policy.cjs";
  const { unreachableMessage } = require(root ? resolve(root, path) : `../../../${path}`) as {
    unreachableMessage(this: void, detail: string, status: object | null, now: number): string;
  };
  const lead =
    "The Grok box browser is unreachable (fixture outage). The Grok Bot cloud computer may have restarted.";
  const suffix = " Try the browser again in about five minutes, and do other work meanwhile.";
  const queued =
    lead +
    " A repair has been requested; the next message to any Grok bot, or the relay within a minute, sends it." +
    suffix;
  for (const status of [
    null,
    { result: "ok", detail: "provider detail" },
    { result: "failed", failures: 1, detail: "provider detail" },
  ])
    assert.equal(unreachableMessage("fixture outage", status, now), queued);
  assert.equal(
    unreachableMessage("fixture outage", { result: "sent", repairAt: now - 120_000 }, now),
    lead + " A Grok bot was asked to restart it 2 minute(s) ago." + suffix,
  );
  assert.equal(
    unreachableMessage("fixture outage", { result: "skipped", detail: "fixture busy" }, now),
    lead +
      " The last repair couldn't be sent (fixture busy); it is retried every few minutes." +
      suffix,
  );
  assert.equal(
    unreachableMessage("fixture outage", { failures: 2 }, now),
    lead +
      " Automatic repairs through Grok Bot have failed 2 times in a row, so tell " +
      'Leon the Grok box browser needs him (grok-box-browser README, "After the box restarts"). ' +
      "Use another way to do the browser work for now.",
  );
});

void test("Slack Puppet matches the main Worker with existing credentials and settings", async (t) => {
  const { default: worker } = await app("slack-as-leon");
  const calls: { method: string; auth: string | null; body: Record<string, string> }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://slack.com");
    const method = url.pathname.replace("/api/", "");
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization") ?? headers.get("cookie");
    calls.push({ method, auth, body: Object.fromEntries(init.body as URLSearchParams) });
    if (method === "auth.test")
      return Response.json({ ok: true, user_id: "U12345678", team_id: "T12345678" });
    if (method === "conversations.replies")
      return Response.json({ ok: true, messages: [{ ts: rootTs, user: "U12345678" }] });
    if (method === "conversations.info")
      return Response.json({ ok: true, channel: { id: channel } });
    if (method === "chat.postMessage") return Response.json({ ok: true, channel, ts: replyTs });
    assert.fail(`Unexpected Slack call ${method}`);
  });
  const origin = "https://puppet.invalid";
  const env = {
    RATE: { list: async () => ({ keys: [] }), put: async () => undefined },
    SLACK_AS_LEON_MCP_TOKEN: bearer,
    SLACK_AS_LEON_GROK_TOKEN: grok,
    SLACK_AS_LEON_CODEX_TOKEN: codex,
    SLACK_AS_LEON_PUBLIC_ORIGIN: origin,
    SLACK_AS_LEON_BLOCKED_USERS: "UBLOCKED",
    SLACK_SESSION_TOKEN: "xoxc-fixture",
    SLACK_SESSION_COOKIE: "fixture-cookie",
    SLACK22GROK_BOT_TOKEN: "fixture-bot",
    SLACK_HERMES_USER_ID: "UHERMES01",
  };
  const check = async (path: string, body: string | object, token?: string) =>
    response(await worker.fetch(post(origin, path, body, token), env));
  const target = { channel, threadTs: rootTs };
  for (const path of [
    "/slack22grokbot/marker",
    "/internal/beeper/codex-thread",
    "/internal/beeper/slack-marker",
  ]) {
    assert.deepEqual(await check(path, target), [404, { error: "not_found" }]);
  }
  for (const path of ["/mcp", "/slack22grokbot/thread", "/slack22grokbot/message"]) {
    assert.deepEqual(await check(path, "{"), [400, { error: "invalid_json" }]);
    assert.deepEqual(await check(path, "x".repeat(262_145)), [413, { error: "request_too_large" }]);
  }
  assert.deepEqual(await check("/slack22grokbot/thread", "{", grok), [403, { error: "forbidden" }]);
  assert.deepEqual(await check("/slack22grokbot/message", "{", codex), [
    403,
    { error: "forbidden" },
  ]);
  assert.deepEqual(await check("/mcp", rpc("ping"), codex), [
    200,
    { jsonrpc: "2.0", id: 1, result: {} },
  ]);
  assert.deepEqual(calls, []);
  assert.deepEqual(await response(await worker.fetch(new Request(origin + "/healthz"), env)), [
    200,
    { service: "slack-puppet", version: "2.5.0", up: true, session: "ok" },
  ]);
  assert.deepEqual(await check("/slack22grokbot/thread", { ...target, team: "TIGNORED" }), [
    200,
    { channel, cursor: rootTs, replies: [] },
  ]);
  assert.deepEqual(
    await check("/slack22grokbot/message", {
      ...target,
      team: "TIGNORED",
      bot: `Task slack:${channel}/${rootTs}`,
      eventId: "$fixture",
      text: "Fixture reply",
      retrySince: rootTs,
    }),
    [200, { ts: replyTs }],
  );
  assert.deepEqual(calls, [
    { method: "auth.test", auth: "d=fixture-cookie", body: { token: "xoxc-fixture" } },
    {
      method: "conversations.replies",
      auth: "d=fixture-cookie",
      body: { token: "xoxc-fixture", channel, ts: rootTs, limit: "1" },
    },
    {
      method: "conversations.info",
      auth: "d=fixture-cookie",
      body: { token: "xoxc-fixture", channel },
    },
    {
      method: "conversations.replies",
      auth: "d=fixture-cookie",
      body: { token: "xoxc-fixture", channel, ts: rootTs, oldest: rootTs, limit: "100" },
    },
    {
      method: "chat.postMessage",
      auth: "Bearer fixture-bot",
      body: {
        channel,
        thread_ts: rootTs,
        text: `<@UHERMES01>\n🤖 *Task slack:${channel}/${rootTs}*: Fixture reply`,
        parse: "none",
        unfurl_links: "false",
        unfurl_media: "false",
        client_msg_id: "de1e6a7e-b075-4b22-8807-07e2664317f0",
        blocks: JSON.stringify([
          {
            type: "section",
            block_id: "leonsilicon_agent_post/de1e6a7e-b075-4b22-8807-07e2664317f0",
            text: { type: "mrkdwn", text: "<@UHERMES01>" },
          },
          {
            type: "section",
            text: { type: "mrkdwn", text: `🤖 *Task slack:${channel}/${rootTs}*: Fixture reply` },
          },
        ]),
      },
    },
  ]);
});

void test("Grok roster matches the main Worker's list, answer and delete calls on the old bearer", async (t) => {
  t.mock.method(Date, "now", () => now);
  const { default: worker } = await app("grok-bot-roster");
  const calls: [string, unknown][] = [];
  const agentId = "fixture-agent";
  const key = `${agentId}/fixture-card`;
  const jwt = `fixture.${Buffer.from(JSON.stringify({ exp: now / 1000 + 50 * 86_400 })).toString("base64url")}.fixture`;
  let malformedRoster = false;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api2.cursor.sh");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${jwt}`);
    const method = url.pathname.split("/").at(-1)!;
    calls.push([method, JSON.parse(init.body as string)]);
    switch (method) {
      case "ListGrokBotAgents":
        return Response.json({
          agents: [
            { id: "fixture-bot", agentId, name: "Task" },
            ...(malformedRoster ? [null] : []),
          ],
        });
      case "ListGrokBotAgentStatuses":
        return Response.json({
          statuses: [{ agentId, client: { lastActivityAtMs: String(now) } }],
        });
      case "ListGrokBotTranscriptEntries":
        return Response.json({
          entries: [
            {
              seq: "1",
              body: Buffer.from(
                JSON.stringify({
                  kind: "send-message",
                  id: "fixture-card",
                  timestampMs: now - 60_000,
                  message: {
                    type: "auto-review-approval",
                    approval: {
                      requestId: "fixture-approval",
                      summary: "Approve fixture",
                      status: "pending",
                    },
                  },
                }),
              ).toString("base64"),
            },
          ],
        });
      case "ResolveGrokBotAutoReviewApproval":
        return Response.json({ dispatched: true });
      case "DeleteGrokBotAgent":
        return Response.json({});
      default:
        assert.fail(`Unexpected Grok call ${method}`);
    }
  });
  const origin = "https://roster.invalid";
  const env = {
    GROK_BOT_ROSTER_MCP_TOKEN: bearer,
    GROK_BOT_ROSTER_PUBLIC_ORIGIN: origin,
    STATE: {
      get: async () => JSON.stringify({ accessToken: jwt, refreshToken: jwt }),
      put: async () => assert.fail("Unexpected session refresh"),
    },
  };
  const check = async (path: string, body: string | object) =>
    response(await worker.fetch(post(origin, path, body), env));
  assert.deepEqual(await check("/cards/answer", "{"), [400, { ok: false, error: "invalid_json" }]);
  const list = await check("/cards", { track: [key], exact: { ignored: true } });
  const answer = await check("/cards/answer", {
    key,
    option: "approve",
    expectedAction: "placeholder",
    expectedVersion: {},
    interactionId: "?",
  });
  const remove = await check(
    "/mcp",
    rpc("tools/call", {
      name: "grok_bot_delete",
      arguments: { bot: "fixture-bot", expectedTaskName: "ignored" },
    }),
  );
  assert.deepEqual({ list, answer, remove, calls }, MAIN_GROK);

  // The legacy lookup used to stop at the exact match, before inspecting the trailing row.
  malformedRoster = true;
  calls.length = 0;
  const result = await check(
    "/mcp",
    rpc("tools/call", { name: "grok_bot_delete", arguments: { bot: "fixture-bot" } }),
  );
  assert.deepEqual(calls, [
    ["ListGrokBotAgents", {}],
    ["DeleteGrokBotAgent", { id: "fixture-bot" }],
  ]);
  assert.deepEqual(result, MAIN_GROK.remove);
});

void test("Slack-to-Linear matches main with connected bindings and relay ingress off", async () => {
  const { default: worker } = await app("slack22linear");
  const calls: unknown[] = [];
  const origin = "https://linear.invalid";
  const secret = "fixture-signing";
  const enqueue = async (request: Request) => {
    calls.push([new URL(request.url).pathname, await request.json()]);
    return Response.json({ queued: true });
  };
  const env = {
    LINEAR_SYNC_SLACK_SIGNING_SECRET: secret,
    LINEAR_ISSUE_METADATA_TOKEN: bearer,
    SLACK_LEON_USER_ID: "ULEON001",
    SLACK_HERMES_USER_ID: "UHERMES01",
    SLACK22GROKBOT: { canReceiveSlack: () => assert.fail("Relay is off") },
    SYNC: { idFromName: () => "sync", get: () => ({ fetch: enqueue }) },
  };
  const signed = (body: string, ts = String(Math.floor(Date.now() / 1000))) => {
    const signature = createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
    return new Request(origin + "/slack/events", {
      method: "POST",
      body,
      headers: {
        "x-slack-signature": `v0=${signature}`,
        "x-slack-request-timestamp": ts,
      },
    });
  };
  await assert.rejects(worker.fetch(signed("{"), env), SyntaxError);
  for (const challenge of [undefined, "x".repeat(513)]) {
    assert.deepEqual(
      await response(
        await worker.fetch(signed(JSON.stringify({ type: "url_verification", challenge })), env),
      ),
      [200, challenge === undefined ? {} : { challenge }],
    );
  }
  assert.deepEqual(
    await response(
      await worker.fetch(
        signed('{"type":"url_verification","challenge":"legacy"}', "fixture-ts"),
        env,
      ),
    ),
    [200, { challenge: "legacy" }],
  );
  assert.deepEqual(
    await response(
      await worker.fetch(post(origin, "/matrix/issue-metadata/retirement", { channel }), env),
    ),
    [404, { error: "not found" }],
  );
  assert.deepEqual(calls, []);
  const event = {
    type: "message",
    channel_type: "group",
    channel,
    ts: replyTs,
    thread_ts: rootTs,
    user: "ULEON001",
    text: "Fixture reply",
  };
  assert.deepEqual(
    await response(
      await worker.fetch(
        signed(
          JSON.stringify({
            type: "event_callback",
            team_id: "T12345678",
            event_id: "fixture-event",
            event,
          }),
        ),
        env,
      ),
    ),
    [200, { ok: true }],
  );
  assert.deepEqual(calls, [
    ["/enqueue", { id: "slack:fixture-event", kind: "slack", payload: event }],
    ["/waker", event],
  ]);
});

// Recorded from c7827bb with the fixture session and the existing roster bearer.
const MAIN_GROK = {
  list: [
    200,
    {
      ok: true,
      cards: [
        {
          key: "fixture-agent/fixture-card",
          agent_id: "fixture-agent",
          entry_id: "fixture-card",
          bot: "Task",
          type: "auto-review-approval",
          title: "Approve fixture",
          state: "pending",
          asked_at: now - 60_000,
          lines: [],
          links: [],
          fields: [],
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ],
        },
      ],
      gone: [],
      hot: true,
    },
  ],
  answer: [200, { ok: true, done: true, outcome: "Approved (from Slack)" }],
  remove: [
    200,
    {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                deleted: {
                  id: "fixture-bot",
                  agent_id: "fixture-agent",
                  name: "Task",
                  created_at: null,
                },
              },
              null,
              1,
            ),
          },
        ],
        isError: false,
      },
    },
  ],
  calls: [
    ["ListGrokBotAgents", {}],
    ["ListGrokBotAgentStatuses", { agentIds: ["fixture-agent"] }],
    ["ListGrokBotTranscriptEntries", { agentId: "fixture-agent", limit: 60, sessionId: "" }],
    ["ListGrokBotAgents", {}],
    ["ListGrokBotTranscriptEntries", { agentId: "fixture-agent", limit: 60, sessionId: "" }],
    [
      "ResolveGrokBotAutoReviewApproval",
      {
        agentId: "fixture-agent",
        approvalPlatform: "desktop",
        requestId: "fixture-approval",
        resolution: 1,
      },
    ],
    ["ListGrokBotAgents", {}],
    ["DeleteGrokBotAgent", { id: "fixture-bot" }],
  ],
};
