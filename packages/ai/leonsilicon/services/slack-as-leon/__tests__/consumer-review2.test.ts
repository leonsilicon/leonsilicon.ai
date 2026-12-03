import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler } from "#mcp";
import { memoryRateStore, SlackAsLeon } from "#service";
import type { SlackCall } from "#slack";

test("configuring a scoped Slack workspace preserves a missing-receipt retry from Go", async () => {
  const team = "T12345678";
  const channel = "C12345678";
  const threadTs = "1800000000.000001";
  const replyTs = "1800000001.000001";
  const root = { ts: threadTs, user: "U12345678" };
  const origin = "https://slack-puppet.invalid";
  const settings = { maxPerHour: 30, blockedUsers: [], maxWaitSeconds: 150 };
  let posts = 0;
  const slack: SlackCall = async (method) => {
    switch (method) {
      case "auth.test":
        return { ok: true, user_id: root.user, team_id: team };
      case "conversations.info":
        return { ok: true, channel: { id: channel, is_archived: false } };
      case "conversations.replies":
        return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
      case "chat.postMessage":
        posts++;
        return { ok: true, channel, ts: replyTs };
      default:
        throw new Error("Unexpected fake Slack call");
    }
  };
  const retry = (relayTeam?: string, bearer = "legacy-offline", payloadTeam?: string) => {
    const service = new SlackAsLeon(settings, slack, memoryRateStore(), { relayTeam });
    const fetch = createHandler(
      {
        token: "legacy-offline",
        grokRelayToken: "relay-offline",
        publicOrigin: origin,
        grokThreads: new Set([channel + "/" + threadTs]),
      },
      service,
    );
    return fetch(
      new Request(origin + "/slack22grokbot/message", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          channel,
          threadTs,
          retrySince: threadTs,
          bot: `Task slack:${channel}/${threadTs}`,
          eventId: "$fixture",
          text: "Placeholder",
          ...(payloadTeam ? { team: payloadTeam } : {}),
        }),
      }),
    );
  };
  assert.equal((await retry()).status, 200);
  assert.equal(posts, 1);

  const scopedSetting = await retry(team);
  assert.equal(scopedSetting.status, 200, await scopedSetting.text());
  assert.equal(posts, 2);
  assert.equal((await retry(team, "legacy-offline", team)).status, 200);
  assert.equal((await retry(team, "relay-offline", team)).status, 400);
  assert.equal(posts, 3);
});
