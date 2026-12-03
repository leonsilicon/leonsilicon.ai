import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  dropReply,
  listenLocal,
  readFakeObject,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  buttonValue,
  channel,
  click,
  form,
  key,
  now,
  sampleValue,
  signed,
  submit,
} from "#fixtures";
import { approvalMarkerType } from "#sweep";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));

async function eventually<T>(
  read: () => T | Promise<T>,
  ready: (value: T) => boolean,
  message: string,
) {
  const deadline = performance.now() + 18_000;
  let latest: T;
  do {
    latest = await read();
    if (ready(latest)) return latest;
    await setTimeout(70);
  } while (performance.now() < deadline);
  assert.fail(message);
}

async function inspect(worker: WorkerdInstance) {
  const response = await worker.fetch(worker.origin + "/state");
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<{
    approval: { phase: string; value: string }[];
    interaction: { value: string }[];
    meta: { value: string }[];
  }>;
}

test(
  "real workerd alarm and SQLite recover after lost Slack and typed roster replies across restarts",
  { timeout: 125_000 },
  async (t) => {
    const fake = createFakeUpstreams();
    fake.slack.addChannel("task", channel);
    fake.grok.cards.set(key, form());
    fake.slack.faults.inject((request) => request.url.endsWith("/chat.postMessage"), dropReply, {
      phase: "after",
    });
    const answer = Promise.withResolvers<void>();
    const inbox = { answerCalls: 0, markerReads: 0 };
    const emitted: Record<string, unknown>[] = [];
    let values: unknown;
    let view: unknown;
    const listener = await listenLocal(async (request) => {
      const path = new URL(request.url).pathname;
      const body = await readFakeObject(request.clone());
      if (path === "/marker") {
        inbox.markerReads++;
        assert.equal(body.channel, channel);
        assert.equal(body.threadTs, undefined);
        const hit = fake.slack.messages.find(
          (message) =>
            message.channel === body.channel &&
            !message.thread_ts &&
            isRecord(message.metadata) &&
            message.metadata.event_type === approvalMarkerType &&
            isRecord(message.metadata.event_payload) &&
            message.metadata.event_payload.key === body.key,
        );
        return Response.json(hit ? { ts: hit.ts } : { uncertain: true });
      }
      if (path === "/slack/api/views.open") view = body.view;
      if (path.startsWith("/slack/")) emitted.push(body);
      if (path === "/grok/cards/answer") {
        inbox.answerCalls++;
        values = body.values;
        await (await fake.handle(request)).body?.cancel();
        fake.grok.cards.set(
          key,
          form({ state: "done", outcome: sampleValue, lines: [sampleValue] }),
        );
        await answer.promise;
        return Response.json({ ok: true, done: true, outcome: sampleValue });
      }
      return fake.handle(request);
    });
    const harness = await createWorkerdHarness();
    t.after(async () => {
      answer.resolve();
      await harness.close();
      await listener.close();
    });
    const start = Date.now();
    const options = {
      configs: [config],
      vars: { TEST_START: String(start), FAKE_ORIGIN: listener.origin },
      readyTimeoutMs: 40_000,
    };
    const send = (worker: WorkerdInstance, event: object) =>
      worker.fetch(signed(event, now + Date.now() - start, worker.origin));
    const first = await harness.start(options);
    assert.deepEqual(await (await first.fetch(first.origin + "/capabilities")).json(), {
      denied: [true, true],
      waiting: 0,
    });
    assert.equal((await first.fetch(first.origin + "/arm", { method: "POST" })).status, 204);
    await eventually(
      () => inspect(first),
      (state) => state.approval[0]?.phase === "parked",
      "post was never parked",
    );
    assert.equal(fake.slack.messages.length, 1);
    await first.stop();

    const second = await harness.start(options);
    await eventually(
      () => inspect(second),
      (state) =>
        state.approval[0]?.phase === "posted" &&
        state.approval[0]?.value.includes("renderedDigest"),
      "alarm did not reconcile the original Slack post",
    );
    assert.equal(fake.slack.messages.length, 1);
    assert.ok(inbox.markerReads > 0);
    const blocks = emitted.findLast((body) => body.ts === fake.slack.messages[0].ts)?.blocks;
    const opened = click(fake.slack.messages[0].ts, {
      name: "open",
      value: buttonValue(blocks, "open"),
    });
    assert.equal((await send(second, opened)).status, 200);
    await eventually(
      () => inspect(second),
      (state) => state.interaction.some((row) => row.value.includes('"kind":"opened"')),
      "modal receipt did not persist",
    );
    assert.ok(isRecord(view));
    const submission = submit(view.private_metadata);
    const started = performance.now();
    const secondAck = await send(second, submission);
    assert.equal(secondAck.status, 200);
    assert.equal(await secondAck.text(), "");
    assert.ok(performance.now() - started < 3_000);
    assert.equal(inbox.answerCalls, 1);
    assert.deepEqual(values, { value: sampleValue });
    const beforeStop = await inspect(second);
    assert.doesNotMatch(JSON.stringify(beforeStop), new RegExp(sampleValue));
    await second.stop(); // The answer committed upstream but the response still hasn't reached workerd.
    answer.resolve();

    const third = await harness.start(options);
    assert.equal((await send(third, submission)).status, 200);
    const final = await eventually(
      () => inspect(third),
      (state) => {
        const row = state.approval[0];
        return row?.phase === "closed" && JSON.parse(row.value).dirty === false;
      },
      "alarm did not close the original message from roster readback",
    );
    assert.equal(fake.slack.messages.length, 1);
    assert.equal(inbox.answerCalls, 1);
    assert.match(fake.slack.messages[0].text, /No longer waiting/);
    assert.doesNotMatch(JSON.stringify([final, emitted]), new RegExp(sampleValue));
  },
);
