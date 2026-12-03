import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createFakeUpstreams,
  createWorkerdHarness,
  listenLocal,
  waitForAbort,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import type { LinearMetadataStatus } from "#publisher";
import { fakeMatrix } from "./fake-matrix.ts";
import { dataPath, goSnapshot } from "./fixture.ts";

const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));

async function awaitStatus(
  instance: WorkerdInstance,
  check: (status: LinearMetadataStatus) => boolean,
) {
  const deadline = Date.now() + 7_000;
  let status: LinearMetadataStatus;
  do {
    status = (await (
      await instance.fetch(instance.origin, { signal: AbortSignal.timeout(2_000) })
    ).json()) as LinearMetadataStatus;
    if (check(status)) return status;
    await setTimeout(50);
  } while (Date.now() < deadline);
  throw new Error(`Unexpected workerd publisher status ${JSON.stringify(status)}`);
}

test(
  "workerd reconciles a committed PUT after the runtime stops before its receipt",
  { timeout: 45_000 },
  async (t) => {
    const harness = await createWorkerdHarness();
    const upstream = createFakeUpstreams();
    const source = goSnapshot();
    Object.assign(upstream.linear.snapshot, source);
    const matrix = fakeMatrix();
    const issue = dataPath({ type: "ai.leonsilicon.linear.issue", roomId: "!issue:x" });
    matrix.faults.inject(
      (request) => request.method === "PUT" && new URL(request.url).pathname === issue,
      waitForAbort,
      { phase: "after" },
    );
    const server = await listenLocal((request) => {
      if (new URL(request.url).pathname === "/matrix/issue-metadata") {
        if (request.headers.get("authorization") !== "Bearer synthetic-token")
          return new Response(null, { status: 401 });
        return upstream.linear.handle(request);
      }
      return matrix.handle(request);
    });
    t.after(async () => {
      await harness.close();
      await server.close();
    });
    const options = { configs: [config], vars: { FAKE_ORIGIN: server.origin } };

    const first = await harness.start(options);
    assert.equal((await first.fetch(`${first.origin}/enable`, { method: "POST" })).status, 200);
    const interrupted = await awaitStatus(
      first,
      (status) =>
        status.running &&
        status.publishedProjects === 1 &&
        status.projectVisibilityPublished &&
        matrix.accounts.has(issue),
    );
    assert.equal(matrix.accounts.get(issue)?.state, "Executing");
    assert.ok(interrupted.running);
    assert.equal(interrupted.ambiguous, 1);
    assert.equal(interrupted.published, 0);
    await first.stop();
    Object.assign(source.records[0], { state: "Done" });

    const second = await harness.start(options);
    assert.equal((await second.fetch(`${second.origin}/watchdog`, { method: "POST" })).status, 204);
    const status = await awaitStatus(
      second,
      (snapshot) => snapshot.running && snapshot.lastSuccess !== null,
    );
    assert.ok(status.running);
    assert.equal(status.ambiguous, 0);
    assert.equal(status.published, 1);
    assert.equal(status.publishedProjects, 1);
    assert.equal(status.projectVisibilityPublished, true);
    const issueCalls = matrix.transcript.filter(({ path }) => path === issue);
    assert.deepEqual(
      issueCalls.map(({ method, record }) => [method, record?.state ?? null]),
      [
        ["GET", null],
        ["PUT", "Executing"],
        ["GET", "Executing"],
        ["GET", "Executing"],
        ["PUT", "Done"],
        ["GET", "Done"],
      ],
    );
    assert.equal(matrix.transcript.filter(({ method }) => method === "PUT").length, 4);
  },
);
