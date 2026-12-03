import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeUpstreams } from "@-/ai.leonsilicon.testing.beeper-integrations";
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
