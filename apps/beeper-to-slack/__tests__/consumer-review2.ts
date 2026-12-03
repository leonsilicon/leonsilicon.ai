import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeUpstreams } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { networks } from "#networks";
import { localFeed, room } from "#test-feed-harness";

test("a conclusively deleted pinned feed root can be replaced", async (t) => {
  const upstreams = createFakeUpstreams();
  const channel = upstreams.slack.addChannel("feed-wechat");
  let deleted = false;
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
            has_more: false,
            messages: deleted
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

  deleted = true;
  inbox.record({ id: "next", room: chat, now: clock.now(), text: "Placeholder" });
  await fixture.wake();
  await fixture.fire();
  fixture.restart();
  await fixture.advance(60_000);
  assert.equal(upstreams.slack.messages.length, 2);
  assert.equal(upstreams.slack.messages[1].thread_ts, undefined);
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
