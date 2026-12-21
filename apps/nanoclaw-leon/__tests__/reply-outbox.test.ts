import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ReplyOutbox, type OutboxSlack } from "#reply-outbox";
import type { SlackApiResponse } from "#slack-client";

const OWNER = "UOWNER";

function setup(answer: (post: { channel: string; text: string }, n: number) => SlackApiResponse) {
  const db = new DatabaseSync(":memory:");
  const posts: { channel: string; text: string; thread_ts?: string }[] = [];
  const logs: string[] = [];
  let now = 1_797_800_000_000;
  let found: string | null | undefined = null;
  let asked = 0;
  const slack: OutboxSlack = {
    postMessage: async (params) => {
      const res = answer(params, posts.length + 1);
      posts.push(params);
      return res;
    },
    findOwnPost: async () => {
      asked++;
      return found;
    },
  };
  const make = () =>
    new ReplyOutbox({
      db,
      slack: () => slack,
      ownerUserId: OWNER,
      log: (_level, message) => logs.push(message),
      now: () => now,
    });
  return {
    make,
    posts,
    logs,
    asked: () => asked,
    find: (value: string | null | undefined) => (found = value),
    later: (ms: number) => (now += ms),
  };
}
const ok: SlackApiResponse = { ok: true, ts: "1.000001" };
const message = (id: string, text: string, platformId = "C1") => ({
  id,
  platformId,
  threadId: "1797800000.000100",
  text,
});

test("a message is posted once, in its thread, however often it is added", async () => {
  const t = setup(() => ok);
  const outbox = t.make();
  outbox.add(message("m1", "**done**"));
  outbox.add(message("m1", "**done**"));
  await outbox.flush();
  outbox.add(message("m1", "**done**"));
  await outbox.flush();
  assert.deepEqual(t.posts, [{ channel: "C1", text: "*done*", thread_ts: "1797800000.000100" }]);
  assert.equal(outbox.waiting(), 0);
});

test("a message Slack is too busy for waits, and holds up its own conversation's later ones only", async () => {
  let busy = true;
  const t = setup(({ channel }) =>
    busy && channel === "C1" ? { ok: false, error: "ratelimited", retryAfter: "30" } : ok,
  );
  const outbox = t.make();
  outbox.add(message("m1", "one"));
  outbox.add(message("m2", "two"));
  outbox.add(message("m3", "elsewhere", "C2"));
  await outbox.flush();
  assert.deepEqual(
    t.posts.map(({ text }) => text),
    ["one", "elsewhere"],
  );
  busy = false;
  t.later(29_000);
  await outbox.flush();
  assert.equal(t.posts.length, 2);
  t.later(2_000);
  await outbox.flush();
  assert.deepEqual(
    t.posts.slice(2).map(({ text }) => text),
    ["one", "two"],
  );
  assert.equal(outbox.waiting(), 0);
});

test("a post whose answer was lost is looked for before it is sent again", async () => {
  const t = setup((_post, n) =>
    n === 1 ? { ok: false, error: "timeout", requestFailed: true } : ok,
  );
  const first = t.make();
  first.add(message("m1", "one"));
  await first.flush();
  assert.equal(t.posts.length, 1);
  // The next process finds it in Slack.
  t.find("1797800001.000100");
  t.later(60_000);
  const second = t.make();
  await second.flush();
  assert.equal(t.asked(), 1);
  assert.equal(t.posts.length, 1);
  assert.equal(second.waiting(), 0);
});

test("a message its channel refuses goes to the owner's DM, and is given up only there", async () => {
  const t = setup(({ channel }) =>
    channel === OWNER ? ok : { ok: false, error: "channel_not_found" },
  );
  const outbox = t.make();
  outbox.add(message("m1", "the report"));
  await outbox.flush();
  assert.equal(t.posts.length, 2);
  assert.equal(t.posts[1]!.channel, OWNER);
  assert.match(t.posts[1]!.text, /^I couldn't post this in <#C1>:\n\nthe report$/);
  assert.equal(t.posts[1]!.thread_ts, undefined);

  const refusing = setup(() => ({ ok: false, error: "account_inactive" }));
  const other = refusing.make();
  other.add(message("m1", "the report"));
  await other.flush();
  assert.equal(other.waiting(), 0);
  assert.match(refusing.logs.at(-1)!, /given up/);
});

test("silence and what is no Slack conversation are not posted", async () => {
  const t = setup(() => ok);
  const outbox = t.make();
  outbox.add(message("m1", " NO_REPLY "));
  outbox.add(message("m2", "  "));
  outbox.add(message("m3", "hi", "agent:other"));
  await outbox.flush();
  assert.equal(t.posts.length, 0);
});
