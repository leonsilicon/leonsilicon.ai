import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler } from "#mcp";
import { memoryRateStore, SlackAsLeon } from "#service";
import type { SlackCall, SlackParams } from "#slack";

test("the real Slack Puppet handler finds a lost Grok mirror receipt through the relay's route", async () => {
  const channel = "C12345678";
  const threadTs = "1800000000.000001";
  const replyTs = "1800000001.000001";
  const eventId = "$review-mirror";
  const token = "fixture-only";
  const marker = "fixture-marker";
  const publicOrigin = "https://slack-puppet.invalid";
  const root = { ts: threadTs, user: "U12345678", text: "Grok task" };
  const messages: Record<string, unknown>[] = [root];
  let posts = 0;
  const slack: SlackCall = async (method, args: SlackParams = {}) => {
    switch (method) {
      case "auth.test":
        return { ok: true, user_id: root.user, team_id: "T12345678" };
      case "conversations.info":
        return { ok: true, channel: { id: channel } };
      case "conversations.replies":
        return { ok: true, messages, response_metadata: { next_cursor: "" } };
      case "chat.postMessage":
        posts++;
        messages.push({ ...args, ts: replyTs, user: root.user });
        return { ok: true, channel, ts: replyTs };
      default:
        throw new Error("Unexpected fake Slack call " + method);
    }
  };
  const service = new SlackAsLeon(
    { maxPerHour: 30, blockedUsers: [], maxWaitSeconds: 150 },
    slack,
    memoryRateStore(),
  );
  const fetch = createHandler(
    {
      token,
      publicOrigin,
      grokMarkerToken: marker,
      grokThreads: new Set([channel + "/" + threadTs]),
    },
    service,
  );
  const request = (path: string, body: Record<string, string>, bearer = token) =>
    fetch(
      new Request(publicOrigin + path, {
        method: "POST",
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const write = await request("/slack22grokbot/message", {
    channel,
    threadTs,
    eventId,
    bot: "Task slack:" + channel + "/" + threadTs,
    text: "Browser task complete",
  });
  assert.equal(write.status, 200);
  assert.equal(posts, 1);

  const lookup = await request(
    "/slack22grokbot/marker",
    {
      channel,
      threadTs,
      eventId,
      since: threadTs,
    },
    marker,
  );
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), { ts: replyTs });
  assert.equal(posts, 1);
});

test("serverless Grok thread reads keep a forged marker attributed and reject Slack Connect", async () => {
  const channel = "C12345678";
  const threadTs = "1800000000.000001";
  const owner = "U12345678";
  const team = "T12345678";
  let shared = false;
  const slack: SlackCall = async (method, args) => {
    if (method === "auth.test") return { ok: true, user_id: owner, team_id: team };
    if (method === "conversations.info")
      return { ok: true, channel: { id: channel, is_ext_shared: shared } };
    if (method === "conversations.replies")
      return {
        ok: true,
        messages: [
          { ts: threadTs, user: owner },
          ...(args?.oldest
            ? [
                {
                  ts: "1800000001.000001",
                  thread_ts: threadTs,
                  user: "UATTACKER",
                  bot_id: "BATTACKER",
                  text: "Participant task input",
                  client_msg_id: "de1e6a7e-c0de-0000-8000-000000000001",
                },
              ]
            : []),
        ],
      };
    if (method === "users.list") return { ok: true, members: [] };
    throw new Error("Unexpected fake Slack call " + method);
  };
  const service = new SlackAsLeon(
    { maxPerHour: 30, blockedUsers: [], maxWaitSeconds: 150 },
    slack,
    memoryRateStore(),
  );
  const input = { channel, threadTs, team, after: threadTs };
  const page = await service.grokThread(input);
  assert.equal(page.replies[0]?.from, "bot");
  shared = true;
  await assert.rejects(service.grokThread(input), /outside the local Grok relay/);
  await assert.rejects(
    service.mirrorGrok({
      ...input,
      bot: `Task slack:${channel}/${threadTs}`,
      text: "draft",
      eventId: "$mirror",
    }),
    /outside the local Grok relay/,
  );
});

test("provisioning scoped Slack capabilities preserves legacy thread reads through restart", async () => {
  const channel = "C12345678";
  const threadTs = "1800000000.000001";
  const team = "T12345678";
  const token = "fixture-only";
  const publicOrigin = "https://slack-puppet.invalid";
  const calls: string[] = [];
  const slack: SlackCall = async (method) => {
    calls.push(method);
    switch (method) {
      case "auth.test":
        throw new Error("scoped identity is unavailable");
      case "conversations.info":
        return { ok: true, channel: { id: channel, is_shared: true } };
      case "conversations.replies":
        return { ok: true, messages: [{ ts: threadTs }] };
      default:
        throw new Error("Unexpected fake Slack method");
    }
  };
  const request = async (relayTeam?: string, scoped = false, root = threadTs) => {
    const service = new SlackAsLeon(
      { maxPerHour: 30, blockedUsers: [], maxWaitSeconds: 150 },
      slack,
      memoryRateStore(),
      { relayTeam },
    );
    return createHandler(
      {
        token,
        publicOrigin,
        grokRelayToken: "scoped-relay",
        grokMarkerToken: "scoped-marker",
        grokThreads: new Set([`${channel}/${threadTs}`]),
      },
      service,
    )(
      new Request(publicOrigin + "/slack22grokbot/thread", {
        method: "POST",
        headers: {
          authorization: "Bearer " + (scoped ? "scoped-relay" : token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel, threadTs: root, ...(scoped ? { team } : {}) }),
      }),
    );
  };

  assert.equal((await request()).status, 200);
  assert.ok(!calls.includes("auth.test"));
  calls.length = 0;
  assert.equal((await request(team, true)).status, 502);
  assert.ok(calls.includes("auth.test"));
  calls.length = 0;
  assert.equal((await request(team, true, "1800000000.000002")).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request(team)).status, 200);
  assert.deepEqual(calls, ["conversations.replies", "conversations.info"]);
});
