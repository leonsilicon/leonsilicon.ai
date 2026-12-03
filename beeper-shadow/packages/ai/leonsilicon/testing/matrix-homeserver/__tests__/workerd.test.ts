import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { matrixLimits } from "@-/ai.leonsilicon.services.beeper-matrix";
import { createWorkerdHarness, listenLocal } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { createFakeHomeserver, type FakeHomeserver } from "#homeserver";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));

test(
  "local workerd captures a large split sync and streams a 50 MiB fixed-length media round trip",
  { timeout: 60_000 },
  async (t) => {
    let handle!: FakeHomeserver["handle"];
    const local = await listenLocal((request) => handle(request));
    t.after(() => local.close());
    const fake = createFakeHomeserver({
      session: {
        homeserver: local.origin,
        userId: "@test:example.test",
        deviceId: "TRANSPORT",
        accessToken: "matrix-transport-fixture",
      },
      syncWire: { seed: 993, chunkSize: 32_768, roomsFirst: true },
    });
    handle = fake.handle;
    const rooms = 2401;
    const body = "界😀".repeat(1600);
    for (let index = 0; index < rooms; index++) {
      const roomId = "!r" + index + ":example.test";
      fake.addRoom(roomId);
      fake.injectTimelineEvent(roomId, {
        type: "m.bridge",
        sender: "@bridge:example.test",
        state_key: "fixture",
        content: { protocol: { id: "slack" }, padding: body },
      });
      fake.injectTimelineEvent(roomId, {
        type: "m.room.message",
        sender: "@bridge:example.test",
        content: { msgtype: "m.text", body: "fixture" },
      });
    }
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const worker = await harness.start({
      configs: [config],
      vars: { MATRIX_TEST_ORIGIN: local.origin },
    });
    const sync = () => worker.fetch(worker.origin + "/sync");
    fake.injectFault(
      "/_matrix/client/v3/sync",
      { kind: "truncate", afterBytes: 80_000 },
      1,
      "after",
    );
    const partial = await sync();
    assert.equal(partial.status, 502);
    const incomplete = (await partial.json()) as { staged: number; complete: boolean };
    assert.equal(incomplete.complete, false);
    assert.ok(incomplete.staged > 0);

    const response = await sync();
    assert.equal(response.status, 200);
    const result = (await response.json()) as { bytes: number };
    assert.partialDeepStrictEqual(result, {
      rooms,
      bridgeState: rooms,
      timeline: rooms,
      complete: true,
    });
    assert.ok(result.bytes > 25 * 1024 * 1024);
    const media = await worker.fetch(worker.origin + "/media", { method: "POST" });
    assert.equal(media.status, 200, await media.clone().text());
    assert.deepEqual(await media.json(), {
      bytes: matrixLimits.uploadBytes,
      contentLength: matrixLimits.uploadBytes,
    });
  },
);
