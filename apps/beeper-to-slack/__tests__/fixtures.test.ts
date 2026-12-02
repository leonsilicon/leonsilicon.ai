import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv } from "node:util";
import {
  isRecord,
  type JournalEntry,
  type RoomInfo,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  cut,
  mirrorText,
  parseLegacyState,
  ruleVerdict,
  screenRequest,
  verdictFrom,
  type ScreenInput,
  type Verdict,
} from "@-/ai.leonsilicon.services.beeper-to-slack";
import { readGoFixture } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { localFeed, room, testNow } from "#test-feed-harness";
import { networks } from "#networks";

interface Reference {
  env: { input: string; output: Record<string, string> }[];
  mirror: {
    message: JournalEntry;
    room: RoomInfo;
    sender: string;
    verdict: Verdict;
    output: string;
  }[];
  screen: {
    input: ScreenInput;
    prompt: { context: string; wake?: string; maxText: number };
    rule: Verdict | null;
    request?: string;
    data: string;
    questions: number;
  }[];
  rules: { where: "text" | "from" | "title" | "owner"; text: string; hit: boolean }[];
  verdicts: {
    decision: unknown;
    thresholds: { unsafe: number; wake: number };
    result: Verdict | null;
    error?: string;
  }[];
  exchange: {
    message: JournalEntry;
    decisionsRequest: string;
    slackText: string;
    slackForms: Record<string, string>;
  };
}

async function reference(): Promise<Reference> {
  const data = await readGoFixture("feedTypeScript");
  assert.ok(
    isRecord(data) &&
      Array.isArray(data.env) &&
      Array.isArray(data.mirror) &&
      Array.isArray(data.screen) &&
      Array.isArray(data.rules) &&
      Array.isArray(data.verdicts) &&
      isRecord(data.exchange),
  );
  return data as unknown as Reference;
}

const fromGo = (json: string): unknown =>
  JSON.parse(json, (_key, value: unknown) =>
    typeof value === "string" ? value.toWellFormed() : value,
  );

test("Go wire fixtures preserve settings parsing, UTF-16 snapshots, requests, rules and verdicts", async () => {
  const fixture = await reference();
  for (const item of fixture.env) assert.deepEqual({ ...parseEnv(item.input) }, item.output);
  for (const item of fixture.mirror)
    assert.equal(
      mirrorText(item.message, item.room, item.sender, item.verdict),
      item.output.toWellFormed(),
    );
  assert.equal(cut("012345678😀", 10), "012345678�");
  for (const item of fixture.screen) {
    assert.deepEqual(ruleVerdict(item.input), item.rule);
    const request = screenRequest(item.input, "gpt-6-luna", item.prompt);
    if (item.request) assert.deepEqual(request, fromGo(item.request));
    else {
      const content = request.input[1]?.content;
      assert.ok(Array.isArray(content));
      assert.deepEqual(content[0]?.data, fromGo(item.data));
      assert.equal(request.questions.length, item.questions);
    }
  }
  for (const item of fixture.rules) {
    const input: ScreenInput = {
      chat: { title: "Family", network: "whatsapp", type: "direct" },
      messages: [{ from: "Alice", owner: false, text: "hi", type: "m.text" }],
    };
    if (item.where === "title") input.chat.title = item.text;
    else if (item.where === "owner")
      Object.assign(input.messages[0]!, { text: item.text, owner: true });
    else input.messages[0]![item.where] = item.text;
    assert.equal(!!ruleVerdict(input), item.hit, item.text);
  }
  for (const item of fixture.verdicts) {
    if (item.error)
      assert.throws(() => verdictFrom(item.decision, item.thresholds), { message: item.error });
    else assert.deepEqual(verdictFrom(item.decision, item.thresholds), item.result);
  }
});

test("the golden Go exchange matches Decisions and Slack, with an out-of-band delivery marker", async (t) => {
  const { exchange } = await reference();
  const { createFakeUpstreams } = await import("@-/ai.leonsilicon.testing.beeper-integrations");
  const upstreams = createFakeUpstreams();
  const invite = new URLSearchParams(exchange.slackForms.invite).get("users")!.split(",");
  const envelopes = new Map<string, string>();
  const world = localFeed(networks.whatsapp2slack, {
    upstreams,
    destination: false,
    settings: { slackToken: "fixture", openAIKey: "fixture", roomIds: null, invite },
    async transport(input, init) {
      const request = new Request(input, init);
      const key = new URL(request.url).pathname.split("/").at(-1)!;
      envelopes.set(key, await request.clone().text());
      if (key === "conversations.create") {
        upstreams.slack.addChannel("feed-whatsapp", "C0NEWFEED1");
        return Response.json({ ok: true, channel: { id: "C0NEWFEED1" } });
      }
      return upstreams.fetch(request);
    },
  });
  t.after(() => world.sql.close());
  await world.feed.setEnabled(true);
  await world.fire();
  const chat = world.inbox.addRoom(room("whatsapp"));
  world.inbox.record({
    ...exchange.message,
    id: "golden",
    room: chat,
    now: testNow,
    seq: 1,
    rev: 1,
    ts: testNow,
  });
  await world.wake();
  for (let i = 0; i < 5; i++) await world.fire();
  assert.deepEqual(JSON.parse(envelopes.get("decisions")!), JSON.parse(exchange.decisionsRequest));
  for (const [fixture, method] of [
    ["list", "conversations.list"],
    ["create", "conversations.create"],
    ["purpose", "conversations.setPurpose"],
    ["invite", "conversations.invite"],
  ])
    assert.equal(envelopes.get(method), exchange.slackForms[fixture]);
  const { metadata, ...post } = JSON.parse(envelopes.get("chat.postMessage")!);
  assert.equal(new URLSearchParams(post).toString(), exchange.slackForms.post);
  assert.match(metadata.event_payload.key, /^bf_[a-f0-9]{64}$/);
  assert.equal(world.upstreams.slack.messages[0]?.text, exchange.slackText);
});

test("a fenced consumer imports the old Go state fixture and reuses the saved verdicts and queue order", async (t) => {
  const source = await readGoFixture("feedState");
  const state = parseLegacyState(source);
  assert.deepEqual(state, source);
  const world = localFeed(networks.whatsapp2slack);
  t.after(() => world.sql.close());
  for (const { message } of Object.values(state.pending))
    world.inbox.entries.set(message.eventId, message);
  world.inbox.head = state.cursor;
  world.inbox.state.mode = "shadow";
  await world.feed.importLegacy(source);
  await world.feed.importLegacy(source);
  assert.deepEqual(world.feed.exportLegacy(), state);
  const here = world.inbox.addRoom(room("whatsapp"));
  world.restart();
  world.inbox.state.mode = "live";
  await world.feed.setEnabled(true);
  await world.fire();
  await world.advance(state.pending.$first!.retryAt - testNow);
  const [first, second] = world.upstreams.slack.messages;
  assert.equal(
    first?.text,
    mirrorText(state.pending.$first!.message, here, "Alice", state.pending.$first!.verdict!),
  );
  assert.equal(
    second?.text,
    mirrorText(state.pending.$second!.message, here, "Alice", state.pending.$second!.verdict!),
  );
  assert.equal(second?.thread_ts, first?.ts);
  assert.equal(world.feed.status().posted, 3);
  assert.equal(world.feed.status().pending, 1);
  assert.equal(world.upstreams.openai.callCount(), 0);
  assert.equal(world.inbox.refreshes, 1);
});
