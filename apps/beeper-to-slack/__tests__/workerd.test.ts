import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  dropReply,
  listenLocal,
  rateLimit,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { room, TestInbox } from "#test-feed-harness";

const configs = ["workerd.jsonc", "workerd-inbox.jsonc"].map((name) =>
  fileURLToPath(new URL(name, import.meta.url)),
);
const post = (request: Request) => new URL(request.url).pathname === "/api/chat.postMessage";

async function until<T>(read: () => Promise<T>, check: (value: T) => boolean): Promise<T> {
  const end = Date.now() + 14_000;
  let last: T | undefined;
  while (Date.now() < end) {
    const value = await read();
    last = value;
    if (check(value)) return value;
    await setTimeout(100);
  }
  assert.fail("workerd fixture did not reach the expected durable state " + JSON.stringify(last));
}

async function status(instance: WorkerdInstance) {
  const response = await instance.fetch(instance.origin + "/status");
  assert.equal(response.status, 200, (await response.clone().text()).slice(0, 300));
  return (await response.json()) as {
    startAt: number | null;
    posted: number;
    pending: number;
    unresolvedCount: number;
  };
}

test(
  "real workerd restarts between ambiguous root/reply acceptance and receipts and serializes concurrent retries",
  { timeout: 70_000 },
  async (t) => {
    const inbox = new TestInbox();
    const upstreams = createFakeUpstreams();
    const chat = inbox.addRoom(room("whatsapp"));
    const destination = upstreams.slack.addChannel("feed-whatsapp");
    const server = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      if (!path.startsWith("/inbox/")) return upstreams.handle(request);
      const value: unknown = await request.json();
      let data: unknown;
      switch (path) {
        case "/inbox/head":
          data = await inbox.journalHead();
          break;
        case "/inbox/mode":
          data = await inbox.mode();
          break;
        case "/inbox/names":
          data = await inbox.senderNames();
          break;
        case "/inbox/rooms":
          data = await inbox.rooms(value as string[]);
          break;
        case "/inbox/changes":
          data = await inbox.changes(value as Parameters<TestInbox["changes"]>[0]);
          break;
        case "/inbox/snapshot":
          data = await inbox.deliverySnapshot(
            value as Parameters<TestInbox["deliverySnapshot"]>[0],
          );
          break;
        default:
          return new Response(null, { status: 404 });
      }
      return Response.json(data);
    });
    const harness = await createWorkerdHarness();
    t.after(async () => {
      await harness.close();
      await server.close();
    });
    const start = () =>
      harness.start({
        configs,
        vars: { FIXTURE_ORIGIN: server.origin, SLACK_BOT_TOKEN: "fake", OPENAI_API_KEY: "fake" },
      });
    let instance = await start();
    const command = async (path: string): Promise<void> => {
      const response = await instance.fetch(instance.origin + path, { method: "POST" });
      const body = await response.text();
      assert.ok(response.ok, body.slice(0, 300));
    };
    await command("/wake");
    await command("/enable");
    await until(
      () => status(instance),
      (value) => value.startAt !== null,
    );

    for (const [index, id] of ["root", "reply"].entries()) {
      const accepted = Promise.withResolvers<void>();
      const hang = Promise.withResolvers<void>();
      upstreams.slack.faults.inject(
        post,
        async () => {
          accepted.resolve();
          await hang.promise;
          return dropReply();
        },
        { phase: "after" },
      );
      inbox.record({ id, room: chat, now: Date.now(), isMe: index === 1 });
      await command("/wake");
      await accepted.promise;
      assert.equal(upstreams.slack.messages.length, index + 1);
      await instance.stop();
      hang.resolve();
      instance = await start();
      const recovered = await until(
        () => status(instance),
        (value) => value.posted === index + 1,
      );
      assert.equal(recovered.unresolvedCount, 0);
    }

    upstreams.slack.faults.inject(post, rateLimit("1"));
    inbox.record({ id: "rate-limited", room: chat, now: Date.now() });
    await Promise.all([command("/wake"), command("/wake"), command("/run"), command("/run")]);
    await until(
      () => status(instance),
      (value) => value.posted === 3,
    );
    await Promise.all([command("/wake"), command("/run"), command("/run")]);
    const [root, reply, retried] = upstreams.slack.messages;
    assert.equal(upstreams.slack.messages.length, 3);
    assert.equal(root?.channel, destination.id);
    assert.equal(root?.thread_ts, undefined);
    assert.equal(reply?.thread_ts, root?.ts);
    assert.equal(retried?.thread_ts, root?.ts);
    assert.equal(upstreams.openai.callCount(), 3);
    const final = await status(instance);
    assert.equal(final.posted, 3);
    assert.equal(final.pending, 0);
    assert.equal(final.unresolvedCount, 0);
  },
);
