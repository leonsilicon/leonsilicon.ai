import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureFeedChannel } from "#host";

function fakes(channels: { id: string; name: string; is_member?: boolean }[]) {
  const calls: [string, Record<string, unknown>][] = [];
  const conversations: Record<string, unknown>[] = [];
  const slack = {
    async call(method: string, params: Record<string, unknown> = {}) {
      calls.push([method, params]);
      if (method === "conversations.list") return { ok: true, channels };
      if (method === "conversations.create") return { ok: true, channel: { id: "CNEW" } };
      return { ok: true };
    },
  };
  const host = {
    async ensureConversation(opts: Record<string, unknown>) {
      conversations.push(opts);
      return "mg-feed";
    },
  };
  return { slack, host, calls, conversations };
}

test("the feed channel is created, Leon invited, and named as the agent's destination", async () => {
  const f = fakes([{ id: "C1", name: "feed-gmail", is_member: true }]);
  const id = await ensureFeedChannel({
    ...f,
    agentGroupId: "ag",
    name: "feed-nanoclaw",
    ownerUserId: "ULEON",
  });
  assert.equal(id, "CNEW");
  assert.deepEqual(
    f.calls.map(([m]) => m),
    ["conversations.list", "conversations.create", "conversations.invite"],
  );
  assert.deepEqual(f.calls[2]![1], { channel: "CNEW", users: "ULEON" });
  assert.deepEqual(f.conversations, [
    {
      channelType: "leon-slack",
      platformId: "CNEW",
      name: "#feed-nanoclaw",
      agentGroupId: "ag",
      localName: "feed-nanoclaw",
    },
  ]);
});

test("an existing feed channel is used, and joined when the bot is not in it", async () => {
  const f = fakes([{ id: "CFEED", name: "feed-nanoclaw", is_member: false }]);
  const id = await ensureFeedChannel({
    ...f,
    agentGroupId: "ag",
    name: "feed-nanoclaw",
    ownerUserId: "ULEON",
  });
  assert.equal(id, "CFEED");
  assert.deepEqual(
    f.calls.map(([m]) => m),
    ["conversations.list", "conversations.join"],
  );
  assert.equal(f.conversations[0]!.localName, "feed-nanoclaw");
});
