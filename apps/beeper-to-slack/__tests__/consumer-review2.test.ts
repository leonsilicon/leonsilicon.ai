import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeUpstreams } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { networks } from "#networks";
import { localFeed, room } from "#test-feed-harness";

test("a conclusively deleted pinned feed root can be replaced", async (t) => {
  const upstreams = createFakeUpstreams();
  const channel = upstreams.slack.addChannel("feed-wechat");
  let rootState: "present" | "incomplete" | "deleted" = "present";
  const transport: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    switch (new URL(request.url).pathname) {
      case "/api/auth.test":
        return Promise.resolve(Response.json({ ok: true, team_id: "TLOCAL", bot_id: "BWRITER" }));
      case "/api/conversations.info":
        return Promise.resolve(
          Response.json({ ok: true, channel: { ...channel, is_private: true } }),
        );
      case "/api/conversations.history":
        return Promise.resolve(
          Response.json({
            ok: true,
            has_more: rootState === "incomplete",
            messages:
              rootState !== "present"
                ? []
                : upstreams.slack.messages.map((item) => ({ ...item, bot_id: "BWRITER" })),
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
      slackToken: "offline",
      openAIKey: "offline",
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

  inbox.record({ id: "root", room: chat, now: clock.now(), text: "Placeholder" });
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 1);

  rootState = "incomplete";
  inbox.record({ id: "next", room: chat, now: clock.now(), text: "Placeholder" });
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 1);
  fixture.restart();
  rootState = "deleted";
  await fixture.advance(60_000);
  assert.equal(upstreams.slack.messages.length, 2);
  assert.equal(upstreams.slack.messages[1].thread_ts, undefined);
});

test("the final feed snapshot can revoke outdated Slack formatting across restart", async (t) => {
  const fixture = localFeed(networks.wechat2slack);
  t.after(() => fixture.sql.close());
  const { inbox, clock, upstreams } = fixture;
  const chat = inbox.addRoom(room("wechat", "Original title"));
  await fixture.feed.setEnabled(true);
  await fixture.fire();
  const snapshot = inbox.deliverySnapshot.bind(inbox);
  let reads = 0;
  inbox.deliverySnapshot = (input) => {
    if (++reads === 2) inbox.addRoom({ ...chat, name: "Current title" });
    return snapshot(input);
  };
  inbox.record({ id: "renamed", room: chat, now: clock.now(), text: "Placeholder" });
  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 0);
  fixture.restart();
  await fixture.advance(60_000);
  assert.equal(upstreams.slack.messages.length, 1);
  assert.match(upstreams.slack.messages[0].text, /Current title/);
});

test("a redaction during the final mode lookup keeps text out of Decisions", async (t) => {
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

  inbox.record({ id: "target", room: chat, now: clock.now(), text: "Placeholder" });
  const changes = inbox.changes.bind(inbox);
  let staleRead = false;
  inbox.changes = async (query) => {
    const page = await changes(query);
    if (query.roomId && page.entries[0]?.eventId === "$target") staleRead = true;
    return page;
  };
  const mode = inbox.mode.bind(inbox);
  inbox.mode = async () => {
    if (staleRead) inbox.revision("target", { redacted: true, text: "" });
    return mode();
  };

  await fixture.wake();
  await fixture.fire();
  assert.equal(upstreams.slack.messages.length, 0);
  assert.equal(screened, 0);
});
