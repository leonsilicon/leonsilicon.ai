import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InvalidBody,
  matrixPushLimits,
  readBoundedJson,
  readMatrixPush,
} from "@-/ai.leonsilicon.services.beeper-contracts";

const active = "synthetic-active-push-key";
const appId = "example.test.beeper";
const url = "https://worker.invalid/_matrix/push/v1/notify";
const check = { appId, isActiveKey: async (key: string) => key === active };
const request = (notification: object) =>
  new Request(url, {
    method: "POST",
    body: JSON.stringify({ notification }),
  });
const event = { room_id: "!room:example.test", event_id: "$event" };

test("a valid wake coexists with stale entries and never reflects any active key", async () => {
  const wrongApp = { app_id: "wrong.app", pushkey: active };
  const valid = { app_id: appId, pushkey: active };
  const stale = { app_id: appId, pushkey: "stale-push-key" };
  assert.deepEqual(
    await readMatrixPush(request({ ...event, devices: [wrongApp, stale, valid] }), check),
    {
      wake: { roomId: event.room_id, eventId: event.event_id },
      rejected: [stale.pushkey],
    },
  );
  assert.deepEqual(await readMatrixPush(request({ ...event, devices: [wrongApp] }), check), {
    wake: null,
    rejected: [],
  });
  assert.deepEqual(await readMatrixPush(request({ devices: [valid] }), check), {
    wake: null,
    rejected: [],
  });
});

test("a slow JSON body releases its reader even when upstream cancellation never settles", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    cancel() {
      cancelled = true;
      return new Promise<void>(() => {});
    },
  });
  await assert.rejects(readBoundedJson({ headers: new Headers(), body }, 64, 20), InvalidBody);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test("streamed size and device count are checked before auth work", async () => {
  let cancelled = false;
  const exceeding = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(matrixPushLimits.maxBytes / 2));
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = { method: "POST", body: exceeding, duplex: "half" };
  const assertTooLarge = (error: unknown) => error instanceof InvalidBody && error.status === 413;
  await assert.rejects(readMatrixPush(new Request(url, streamed), check), assertTooLarge);
  assert(cancelled);
  const devices = Array.from({ length: matrixPushLimits.maxDevices + 1 }, () => ({
    app_id: appId,
    pushkey: active,
  }));
  await assert.rejects(
    readMatrixPush(request({ ...event, devices }), {
      appId,
      isActiveKey: async () => {
        throw new Error("should not attempt auth");
      },
    }),
    assertTooLarge,
  );
});
