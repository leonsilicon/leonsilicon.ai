import assert from "node:assert/strict";
import { FeedSlack } from "@-/ai.leonsilicon.services.beeper-to-slack";
import { test } from "node:test";
import { createFakeUpstreams, dropReply } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { networks } from "#networks";
import { localFeed, room } from "#test-feed-harness";

test("a redaction observed before the Decisions call keeps the text out of the request", async (t) => {
  const upstreams = createFakeUpstreams();
  let screened = 0;
  const transport: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/v1/decisions") screened++;
    return upstreams.fetch(request);
  };
  const fixture = localFeed(networks.wechat2slack, { upstreams, transport });
  t.after(() => fixture.sql.close());
  const { clock, inbox } = fixture;
  const chat = inbox.addRoom(room("wechat"));
  await fixture.feed.setEnabled(true);
  await fixture.fire();

  inbox.record({ id: "redacted", room: chat, now: clock.now(), text: "A canceled appointment" });
  inbox.senderNames = async () => {
    inbox.revision("redacted", { redacted: true, text: "" });
    return inbox.names;
  };

  await fixture.wake();
  await fixture.fire();
  assert.equal(screened, 0);
  assert.equal(upstreams.slack.messages.length, 0);
});

test("a pinned, renamed or shared feed destination never receives a post", async (t) => {
  const upstreams = createFakeUpstreams();
  const channel = upstreams.slack.addChannel("feed-wechat");
  const transport: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    switch (new URL(request.url).pathname) {
      case "/api/auth.test":
        return Promise.resolve(Response.json({ ok: true, team_id: "TLOCAL", bot_id: "BWRITER" }));
      case "/api/conversations.info":
        return Promise.resolve(
          Response.json({
            ok: true,
            channel: {
              ...channel,
              is_private: true,
              is_ext_shared: true,
            },
          }),
        );
    }
    return upstreams.fetch(request);
  };
  const fixture = localFeed(networks.wechat2slack, {
    upstreams,
    transport,
    destination: false,
    settings: {
      slackToken: "fake-s",
      openAIKey: "fake-o",
      roomIds: null,
      invite: [],
      destination: { team: "TLOCAL", channel: channel.id, private: true },
    },
  });
  t.after(() => fixture.sql.close());
  const { clock, inbox } = fixture;
  const chat = inbox.addRoom(room("wechat"));
  await fixture.feed.setEnabled(true);
  await fixture.fire();
  inbox.record({ id: "shared", room: chat, now: clock.now(), text: "A private appointment" });
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 0);
});

test("a stalled profile lookup delivers with the Beeper sender ID", async (t) => {
  const fixture = localFeed(networks.wechat2slack);
  t.after(() => fixture.sql.close());
  const { clock, inbox, upstreams } = fixture;
  const chat = inbox.addRoom(room("wechat"));
  await fixture.feed.setEnabled(true);
  await fixture.fire();
  inbox.record({ id: "stalled-profile", room: chat, now: clock.now(), text: "An appointment" });
  inbox.senderNames = () => new Promise(() => {});
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 1);
  assert.match(upstreams.slack.messages[0].text, /@/);
});

test("a fenced feed can clear an explicitly absent delivery after an inconclusive reply", async (t) => {
  const fixture = localFeed(networks.wechat2slack);
  t.after(() => fixture.sql.close());
  const { clock, inbox, upstreams } = fixture;
  const chat = inbox.addRoom(room("wechat"));
  upstreams.slack.faults.inject((request) => request.url.endsWith("/chat.postMessage"), dropReply);
  await fixture.feed.setEnabled(true);
  await fixture.fire();
  inbox.record({ id: "absent", room: chat, now: clock.now(), text: "An appointment" });
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 0);
  assert.equal(fixture.feed.status().unresolvedCount, 1);
  await fixture.feed.setEnabled(false);
  const [delivery] = fixture.feed.status().unresolved;
  await fixture.feed.resolve(delivery.event_id, null);
  assert.equal(fixture.feed.status().unresolvedCount, 0);
});

test("history recovery ignores another app's matching marker and refuses duplicates", async () => {
  const marker = { channel: "CLOCAL001", key: "bf_test", since: "1800000000.000000" };
  const message = {
    ts: "1800000001.000001",
    bot_id: "BOTHER",
    channel: marker.channel,
    metadata: { event_type: "beeper_feed_delivery", event_payload: { key: marker.key } },
  };
  const trusted = { ...message, ts: "1800000001.000002", bot_id: "BTRUSTED" };
  const history = [message, trusted];
  const slack = new FeedSlack({
    token: "offline",
    baseURL: "https://slack.invalid",
    fetch: async () => Response.json({ ok: true, messages: history, has_more: false }),
  });
  assert.equal(await slack.findMarker(marker, "BTRUSTED"), trusted.ts);
  history.push({ ...trusted, ts: "1800000001.000003" });
  assert.equal(await slack.findMarker(marker, "BTRUSTED"), null);
});
