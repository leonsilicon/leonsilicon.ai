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
  const fetch = createHandler({ token, publicOrigin }, service);
  const request = (path: string, body: Record<string, string>) =>
    fetch(
      new Request(publicOrigin + path, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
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

  const lookup = await request("/slack22grokbot/marker", {
    channel,
    threadTs,
    eventId,
    since: threadTs,
  });
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), { ts: replyTs });
  assert.equal(posts, 1);
});
