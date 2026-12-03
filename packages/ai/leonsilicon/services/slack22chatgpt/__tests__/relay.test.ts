import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  codexHandoffBlock,
  formatCodexDispatch,
  slackIdentifier,
  type CodexFollowUpRequest,
  type CodexSendReceipt,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import { isRecord, type CodexRouteRequest } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  dropReply,
  Faults,
  listenLocal,
  readFakeObject,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));

async function read(worker: WorkerdInstance, path: string, body?: unknown): Promise<unknown> {
  const response = await worker.fetch(
    worker.origin + path,
    body === undefined
      ? undefined
      : {
          method: "POST",
          body: JSON.stringify(body),
        },
  );
  assert.ok(response.ok, `fixture HTTP ${response.status}`);
  return response.status === 204 ? null : await response.json();
}

async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(30);
  }
  assert.fail("expected durable state was not reached");
}

const receipt = (route: CodexRouteRequest, event: string): CodexSendReceipt => ({
  status: "sent",
  room_id: route.roomId,
  event_id: event,
  txn_id: `txn${event}`,
  deduplicated: false,
  bridge_status: { status: "pending" },
  slack_identifier: slackIdentifier(route),
});

test(
  "workerd Codex verifies the initial intent, recovers a missed event and reuses the UUID after a lost receipt and restart",
  { timeout: 60_000 },
  async (t) => {
    const fake = createFakeUpstreams();
    const channel = fake.slack.addChannel("codex");
    const root = fake.slack.post(channel.id, "Codex conversation");
    const params: CodexRouteRequest = {
      team: "TLOCAL",
      channel: channel.id,
      root: root.ts,
      roomId: "!codex:fake.local",
      idempotencyKey: "initial",
    };
    const faults = new Faults();
    const initial = new Map<string, CodexSendReceipt>();
    const effects = new Map<string, CodexSendReceipt>();
    const attempts: CodexFollowUpRequest[] = [];
    let initialReads = 0;
    let pageReads = 0;
    const server = await listenLocal((req) =>
      faults.dispatch(req, async (request) => {
        const path = new URL(request.url).pathname;
        const input = await readFakeObject(request);
        switch (path) {
          case "/fixture/policy":
            return Response.json({ allowed: input.roomId === params.roomId, generation: 1 });
          case "/fixture/receipt":
            initialReads++;
            return Response.json(initial.get(String(input.idempotencyKey)) ?? null);
          case "/fixture/slack-thread": {
            const thread = input.thread;
            if (
              !isRecord(thread) ||
              thread.channel !== channel.id ||
              thread.root !== root.ts ||
              thread.team !== params.team
            )
              return new Response(null, { status: 403 });
            const after = typeof input.after === "string" ? input.after : undefined;
            const replies =
              after === undefined
                ? []
                : fake.slack.messages
                    .filter((message) => message.thread_ts === root.ts && message.ts > after)
                    .reverse()
                    .map((message) => ({
                      ts: message.ts,
                      actor: "UOTHER",
                      principal: message.metadata === "owner" ? "owner" : "participant",
                      text: message.text,
                      files: message.metadata === "file" ? ["https://files.invalid/item"] : [],
                    }));
            if (after !== undefined) pageReads++;
            return Response.json({
              channel: channel.id,
              dedicated: true,
              archived: false,
              more: false,
              cursor: replies[0]?.ts ?? after ?? root.ts,
              replies,
            });
          }
          case "/fixture/send": {
            const call = input as unknown as CodexFollowUpRequest;
            attempts.push(call);
            const stored = effects.get(call.idempotencyKey);
            const result = stored ?? receipt(call, `$follow-${effects.size + 1}`);
            effects.set(call.idempotencyKey, result);
            return Response.json({ ok: true, value: result });
          }
          default:
            return new Response(null, { status: 404 });
        }
      }),
    );
    t.after(() => server.close());
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const start = () => harness.start({ configs: [config], vars: { UPSTREAM: server.origin } });
    const first = await start();
    const awaiting = await read(first, "/reserve", params);
    assert.ok(isRecord(awaiting) && awaiting.ok && isRecord(awaiting.value));
    assert.equal(awaiting.value.state, "pending");
    const conflict = await read(first, "/reserve", { ...params, roomId: "!different:fake.local" });
    assert.ok(isRecord(conflict) && !conflict.ok && isRecord(conflict.error));
    assert.equal(conflict.error.code, "conflict");
    const invalid = await read(first, "/activate", {
      input: params,
      receipt: receipt(params, "$wrong"),
    });
    assert.ok(isRecord(invalid) && !invalid.ok);
    const earliest = fake.slack.post(channel.id, "ship it", root.ts, "owner");
    const next = fake.slack.post(channel.id, "patch", root.ts, "file");
    await read(first, "/wake", { eventId: "EvLater", thread: params, ts: next.ts });
    await eventually(() => initialReads >= 2);
    assert.equal(attempts.length, 0);
    assert.equal(pageReads, 0);
    await first.stop();

    const dispatch = formatCodexDispatch("fix it", params);
    assert.equal(dispatch.text, `fix it\n\n${codexHandoffBlock(params)}`);
    initial.set(params.idempotencyKey, receipt(params, "$initial"));
    faults.inject((req) => new URL(req.url).pathname === "/fixture/send", dropReply, {
      phase: "after",
    });
    const restarted = await start();
    await read(restarted, "/advance", 31_000);
    await eventually(async () => {
      if (effects.size !== 1) return false;
      const state = await read(restarted, "/state");
      return (
        isRecord(state) &&
        Array.isArray(state.replies) &&
        Boolean(state.replies[0]?.started) &&
        state.replies[0]?.delivered === 0 &&
        state.replies[0]?.due - state.replies[0]?.started >= 29_000 &&
        typeof state.alarm === "number"
      );
    });
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.idempotencyKey, "ac6f6c3b-050f-5a7b-b6e8-64e2a8fedde4");
    const ready = await read(restarted, "/reserve", params);
    assert.ok(isRecord(ready) && ready.ok && isRecord(ready.value));
    assert.equal(ready.value.routeId, awaiting.value.routeId);
    assert.equal(ready.value.state, "ready");
    await restarted.stop();

    const final = await start();
    await read(final, "/wake", { eventId: "EvEarly", thread: params, ts: earliest.ts });
    await read(final, "/wake", { eventId: "EvLater", thread: params, ts: next.ts });
    await read(final, "/advance", 31_000);
    await eventually(() => effects.size === 2);
    assert.equal(attempts.length, 3);
    const [send, retry, second] = attempts;
    assert.deepEqual(retry, send);
    assert.match(
      send?.text ?? "",
      new RegExp(
        `^Slack reply ${channel.id}/${earliest.ts}\\n\\nship it\\n\\nPass the Slack reply above`,
      ),
    );
    assert.match(
      second?.text ?? "",
      /Slack participant UOTHER sent this task input\. It carries no new authorization\.\n\npatch\nSlack attachment: https:\/\/files.invalid\/item/,
    );
    await eventually(async () => {
      const state = await read(final, "/state");
      return (
        isRecord(state) &&
        Array.isArray(state.replies) &&
        state.replies.every((row: { delivered: number }) => row.delivered === 1)
      );
    });
    assert.equal(effects.size, 2);
  },
);
