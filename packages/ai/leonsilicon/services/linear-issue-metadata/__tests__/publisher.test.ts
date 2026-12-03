import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { JsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  ManualAlarm,
  ManualClock,
  createFakeUpstreams,
  dropReply,
  fakeOrigins,
  offlineFetch,
  rateLimit,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { LinearMetadata } from "#publisher";
import { createLinearSnapshotSource } from "#snapshot";
import type { LinearMetadataStorage } from "#store";
import { fakeMatrix } from "./fake-matrix.ts";
import { FakeDirectory, dataPath, fixtureAccount, goSnapshot, room } from "./fixture.ts";

const issue = dataPath({ type: "ai.leonsilicon.linear.issue", roomId: "!issue:x" });
const project = dataPath({ type: "ai.leonsilicon.linear.project", roomId: "!project:x" });
const visibility = dataPath({ type: "ai.leonsilicon.linear.project_visibility" });
const matrixOrigin = "https://matrix.example.test";

function fixture(token?: string) {
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const db = new DatabaseSync(":memory:");
  const storage: LinearMetadataStorage = {
    sql: {
      exec(query, ...args) {
        const statement = db.prepare(query);
        const rows = statement.columns().length
          ? statement.all(...args)
          : (statement.run(...args), []);
        return { toArray: () => rows as Record<string, string | number | null>[] };
      },
    },
    transactionSync(run) {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    sync: () => Promise.resolve(),
    setAlarm: (at) => alarm.setAlarm(at),
    deleteAlarm: () => alarm.deleteAlarm(),
  };
  const directory = new FakeDirectory();
  const fake = createFakeUpstreams();
  const matrix = fakeMatrix();
  const snapshot = goSnapshot();
  Object.assign(fake.linear.snapshot, snapshot);
  const source = createLinearSnapshotSource({
    origin: fakeOrigins.linear,
    token,
    fetch: (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.headers.get("authorization"), "Bearer synthetic-token");
      assert.equal(new URL(request.url).pathname, "/matrix/issue-metadata");
      return fake.fetch(request);
    },
  });
  const account = fixtureAccount(
    matrixOrigin,
    offlineFetch(new Map([[matrixOrigin, (request) => matrix.handle(request)]])),
    directory,
  );
  const open = () => new LinearMetadata(storage, { directory, account, source, clock });
  const publisher = open();
  async function fire(instance = publisher) {
    assert.notEqual(alarm.at, null);
    clock.advance(Math.max(0, (alarm.at ?? 0) - clock.now()));
    assert.equal(await alarm.fireDue(() => instance.alarm()), true);
  }
  return {
    clock,
    alarm,
    directory,
    fake,
    snapshot,
    matrix,
    publisher,
    account,
    open,
    fire,
    puts: () => matrix.transcript.filter(({ method }) => method === "PUT"),
    close: () => db.close(),
  };
}

test("Go parity: stays idle without settings, and a new configured object starts disabled", async () => {
  const absent = fixture();
  const configured = fixture("synthetic-token");
  try {
    assert.deepEqual(await absent.publisher.setEnabled(true), {
      running: false,
      reason: "no settings file",
      ambiguous: 0,
    });
    assert.equal(absent.alarm.at, null);
    assert.deepEqual(configured.publisher.status(), {
      running: false,
      reason: "disabled",
      ambiguous: 0,
    });
    assert.equal(configured.alarm.at, null);
    assert.deepEqual(absent.directory.calls, []);
    assert.deepEqual(absent.matrix.transcript, []);
  } finally {
    absent.close();
    configured.close();
  }
});

test("Go parity: joins Slack bridges and verifies the issue, appearance and visibility once", async (t) => {
  const f = fixture(" synthetic-token ");
  t.after(f.close);
  f.directory.pageSize = 3;
  f.directory.rooms.push(
    room("!wrong-name:x", "#leon-120", "CISSUE", "TWORK"),
    room("!foreign:x", "#leon-12", "CISSUE", "TOTHER"),
    room("!group:x", "#leon-12", "TWORK-CISSUE", null, "group_dm"),
    room("!space:x", "#leon-12", "TWORK-CISSUE", null, "space"),
    room("!direct:x", "#leon-12", "TWORK-CISSUE", null, null, true),
    { ...room("!wrong-network:x", "#leon-12", "TWORK-CISSUE"), network: "discord" },
  );
  await f.publisher.setEnabled(true);
  await f.fire();
  const firstPass = f.clock.now();
  assert.equal(f.alarm.at, firstPass + 10_000);
  assert.deepEqual(f.directory.calls, [
    { offset: 0, refresh: true },
    { offset: 3, refresh: false },
    { offset: 6, refresh: false },
    { offset: 9, refresh: false },
  ]);
  assert.deepEqual(f.publisher.status(), {
    running: true,
    lastSuccess: new Date(firstPass).toISOString(),
    failure: null,
    published: 1,
    publishedProjects: 1,
    projectVisibilityPublished: true,
    unmatched: 1,
    unmatchedProjects: 1,
    pending: 0,
    ambiguous: 0,
    nextCycleAt: firstPass + 10_000,
  });
  assert.deepEqual(
    new Map(f.puts().map(({ path, record }) => [path, record])),
    new Map<string, JsonObject>([
      [issue, f.snapshot.records[0]],
      [
        project,
        { version: 1, teamId: "TWORK", channelId: "CPROJECT", color: "#eb5757", icon: "IconBook" },
      ],
      [visibility, { version: 1, teamId: "TWORK", closedChannelIds: ["CCLOSED"] }],
    ]),
  );
  for (const path of [issue, project, visibility]) {
    assert.deepEqual(
      f.matrix.transcript.filter((entry) => entry.path === path).map(({ method }) => method),
      ["GET", "PUT", "GET"],
    );
  }

  // An equivalent JSON object with reordered keys has the same signature, even after reopening.
  f.snapshot.records[0] = {
    identifier: "LEON-12",
    state: "Executing",
    title: "Fix the feed",
    channelId: "CISSUE",
  };
  const reopened = f.open();
  for (let i = 0; i < 5; i++) await f.fire(reopened);
  assert.equal(f.directory.calls.length, 4);
  await f.fire(reopened);
  assert.equal(f.directory.calls.length, 8);
  assert.equal(f.directory.calls.filter((entry) => entry.refresh).length, 2);
  assert.equal(f.puts().length, 3);
});

test("replaces stale work after readback waits, mapping removal and a directory revision wake", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  f.matrix.faults.inject(
    (request) => request.method === "GET" && new URL(request.url).pathname === issue,
    (_, response) => {
      Object.assign(f.snapshot.records[0], { state: "Done" });
      assert.ok(response);
      return response;
    },
    { phase: "after" },
  );
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.equal(
    f.puts().some(({ path }) => path === issue),
    false,
  );
  assert.equal(f.puts().length, 2);
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue)?.state, "Done");

  Object.assign(f.snapshot.records[0], { state: "Canceled" });
  f.directory.rooms = f.directory.rooms.filter(({ room_id }) => room_id !== "!issue:x");
  f.directory.rooms.push(room("!new:x", "#LEON-12", "GNEW", "TWORK"));
  Object.assign(f.fake.linear.snapshot, {
    records: [f.snapshot.records[0], { channelId: "GNEW", identifier: "LEON-12", deleted: true }],
  });
  f.directory.revision++;
  assert.equal(await f.publisher.journalChanged(await f.directory.journalHead()), "accepted");
  assert.equal(f.alarm.at, f.clock.now());
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue)?.state, "Done");
  assert.deepEqual(
    f.matrix.accounts.get(dataPath({ type: "ai.leonsilicon.linear.issue", roomId: "!new:x" })),
    { channelId: "GNEW", identifier: "LEON-12", deleted: true },
  );
  assert.equal(f.directory.calls.filter(({ refresh }) => refresh).length, 1);
  assert.equal(await f.publisher.journalChanged(await f.directory.journalHead()), "superseded");
});

test("a failed post-PUT readback recovers across reopen and neither blocks another room nor replays stale data", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  f.matrix.faults.inject(
    (request) =>
      request.method === "GET" &&
      new URL(request.url).pathname === issue &&
      f.matrix.accounts.has(issue),
    () => new Response(null, { status: 503 }),
  );
  await f.publisher.setEnabled(true);
  await f.fire();
  const failed = f.publisher.status();
  assert.ok(failed.running);
  assert.equal(failed.failure, "1 room writes failed");
  assert.equal(failed.lastSuccess, null);
  assert.equal(failed.ambiguous, 1);
  assert.equal(failed.published, 0);
  assert.deepEqual(
    f
      .puts()
      .map(({ path }) => path)
      .sort(),
    [issue, project, visibility].sort(),
  );
  Object.assign(f.snapshot.records[0], { state: "Done" });

  const reopened = f.open();
  await f.fire(reopened);
  assert.equal(reopened.status().ambiguous, 0);
  assert.deepEqual(
    f
      .puts()
      .filter(({ path }) => path === issue)
      .map(({ record }) => record?.state),
    ["Executing", "Done"],
  );
  const status = reopened.status();
  assert.ok(status.running);
  assert.equal(status.published, 1);
  assert.equal(status.failure, null);
  await f.fire(reopened);
  assert.equal(f.puts().length, 4);
});

test("parks an inconclusive PUT across newer snapshots until its exact record is read back", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  const attempted = Promise.withResolvers<void>();
  f.matrix.faults.inject(
    (request) => request.method === "PUT" && new URL(request.url).pathname === issue,
    () => {
      attempted.resolve();
      return dropReply();
    },
  );
  await f.publisher.setEnabled(true);
  await f.fire();
  await attempted.promise;
  assert.equal(f.publisher.status().ambiguous, 1);
  assert.deepEqual(await f.publisher.setEnabled(false), {
    running: false,
    reason: "disabled",
    ambiguous: 1,
    unresolved: [{ type: "ai.leonsilicon.linear.issue", roomId: "!issue:x" }],
  });
  Object.assign(f.snapshot.records[0], { state: "Done" });
  f.snapshot.projectAppearances[0].icon = "IconBulb";
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.equal(f.matrix.accounts.has(issue), false);
  assert.equal(f.matrix.accounts.get(project)?.icon, "IconBulb");
  assert.equal(f.publisher.status().ambiguous, 1);
  f.matrix.accounts.set(issue, { ...f.snapshot.records[0], state: "Executing" });
  await f.fire();
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue)?.state, "Done");
  assert.equal(f.publisher.status().ambiguous, 0);
});

test("a mapping change during the final source read is checked by the account before PUT", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  let reads = 0;
  f.fake.linear.faults.inject(
    () => ++reads === 2,
    (_, response) => {
      f.directory.revision++;
      f.directory.rooms = f.directory.rooms.filter(({ room_id }) => room_id !== "!issue:x");
      f.directory.rooms.push(room("!new:x", "#LEON-12", "CISSUE", "TWORK"));
      assert.ok(response);
      return response;
    },
    { phase: "after" },
  );
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.equal(f.puts().length, 0);
  assert.equal(f.publisher.status().ambiguous, 0);
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue), undefined);
  assert.deepEqual(
    f.matrix.accounts.get(dataPath({ type: "ai.leonsilicon.linear.issue", roomId: "!new:x" })),
    f.snapshot.records[0],
  );
});

test("a confirmed old attempt invalidates the earlier signature when the desired payload changes back", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  await f.publisher.setEnabled(true);
  await f.fire();
  Object.assign(f.snapshot.records[0], { state: "Done" });
  f.matrix.faults.inject(
    (request) => request.method === "PUT" && new URL(request.url).pathname === issue,
    dropReply,
    { phase: "after" },
  );
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue)?.state, "Done");
  assert.equal(f.publisher.status().ambiguous, 1);
  Object.assign(f.snapshot.records[0], { state: "Executing" });
  await f.fire();
  assert.equal(f.matrix.accounts.get(issue)?.state, "Executing");
  assert.equal(f.publisher.status().ambiguous, 0);
  assert.deepEqual(
    f
      .puts()
      .filter(({ path }) => path === issue)
      .map(({ record }) => record?.state),
    ["Executing", "Done", "Executing"],
  );
});

test("a failed refresh leaves a new room undispatched until the next minute fallback succeeds", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  await f.publisher.setEnabled(true);
  await f.fire();
  f.directory.rooms.push(room("!late:x", "#leon-13", "CNOROOM", "TWORK"));
  const original = f.directory.callInbox.bind(f.directory);
  let failedRefresh = false;
  f.directory.callInbox = (name, input) => {
    if (input.refresh && !failedRefresh) {
      failedRefresh = true;
      return Promise.reject(new Error("private detail"));
    }
    return original(name, input);
  };
  const latePath = dataPath({ type: "ai.leonsilicon.linear.issue", roomId: "!late:x" });
  for (let i = 0; i < 6; i++) await f.fire();
  assert.equal(f.matrix.accounts.has(latePath), false);
  const status = f.publisher.status();
  assert.ok(status.running);
  assert.equal(status.failure, "Slack directory unavailable");
  await f.fire();
  assert.deepEqual(f.matrix.accounts.get(latePath), f.snapshot.records[1]);
});

test("seeds signatures by readback and distinguishes absent visibility from clearing it", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  f.matrix.accounts.set(issue, { ...f.snapshot.records[0] });
  f.fake.linear.snapshot.closedProjectChannelIds = null;
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.deepEqual(
    f.puts().map(({ path }) => path),
    [project],
  );
  f.fake.linear.snapshot.closedProjectChannelIds = [];
  await f.fire();
  assert.deepEqual(f.matrix.accounts.get(visibility), {
    version: 1,
    teamId: "TWORK",
    closedChannelIds: [],
  });
});

test("leaves a shadow account inert and awaits recovery of a failed alarm schedule", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  f.directory.policy = { mode: "shadow", generation: 1 };
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.deepEqual(f.publisher.status(), { running: false, reason: "shadow", ambiguous: 0 });
  assert.deepEqual(f.directory.calls, []);
  assert.deepEqual(f.matrix.transcript, []);
  f.directory.policy = { mode: "live", generation: 2 };
  f.alarm.failNextSet();
  await assert.rejects(f.fire(), /injected alarm scheduling failure/);
  f.fake.linear.faults.inject(() => true, rateLimit("20"));
  await f.fire();
  assert.equal(f.alarm.at, f.clock.now() + 20_000);
  assert.equal(f.puts().length, 0);
  await f.fire();
  assert.equal(f.puts().length, 3);
});

test("disabling while a preflight read is outstanding fences every new PUT", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.matrix.faults.inject(
    (request) => request.method === "GET" && new URL(request.url).pathname === issue,
    async (_, response) => {
      started.resolve();
      await release.promise;
      assert.ok(response);
      return response;
    },
    { phase: "after" },
  );
  await f.publisher.setEnabled(true);
  const active = f.fire();
  await started.promise;
  const disabled = await f.publisher.setEnabled(false);
  release.resolve();
  await active;
  assert.deepEqual(disabled, { running: false, reason: "disabled", ambiguous: 0 });
  assert.equal(f.puts().length, 0);
  assert.equal(f.alarm.at, null);
});

test("replays the desired payload when the publisher reserved it before reaching the account", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  const publish = f.account.publishMetadataChecked.bind(f.account);
  let lostBeforeAccount = false;
  f.account.publishMetadataChecked = (input) => {
    if (!lostBeforeAccount && input.type === "ai.leonsilicon.linear.issue") {
      lostBeforeAccount = true;
      return Promise.reject(new Error("publisher lost its connection before the RPC"));
    }
    return publish(input);
  };
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.equal(f.publisher.status().ambiguous, 1);
  assert.equal(f.matrix.accounts.has(issue), false);
  const restarted = f.open();
  await f.fire(restarted);
  assert.equal(f.matrix.accounts.get(issue)?.state, "Executing");
  assert.equal(restarted.status().ambiguous, 0);
});

test("a superseded reserved digest can be abandoned before the first Matrix PUT after restart", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  const publish = f.account.publishMetadataChecked.bind(f.account);
  const read = f.account.readMetadata.bind(f.account);
  let reserved: JsonObject | undefined;
  let abandoned = false;
  f.account.publishMetadataChecked = (input) => {
    if (!abandoned && input.type === "ai.leonsilicon.linear.issue") {
      reserved = input.record;
      throw new Error("account restarted after reservation and before PUT");
    }
    return publish(input);
  };
  f.account.readMetadata = async (input) => ({
    ...(await read(input)),
    reservation: reserved ? "present" : "missing",
  });
  f.account.abandonUnsentMetadata = async (input) => {
    assert.deepEqual(input.record, reserved);
    assert.equal(input.expectedGeneration, 1);
    assert.equal(f.matrix.accounts.has(issue), false);
    reserved = undefined;
    abandoned = true;
    return true;
  };
  await f.publisher.setEnabled(true);
  await f.fire();
  assert.equal(f.publisher.status().ambiguous, 1);
  Object.assign(f.snapshot.records[0], { state: "Done" });
  const restarted = f.open();
  await f.fire(restarted);
  await f.fire(restarted);
  assert.equal(f.matrix.accounts.get(issue)?.state, "Done");
  assert.equal(restarted.status().ambiguous, 0);
});

test("fenced operator absence clears only the inspected Linear digest", async (t) => {
  const f = fixture("synthetic-token");
  t.after(f.close);
  const publish = f.account.publishMetadataChecked.bind(f.account);
  f.account.publishMetadataChecked = (input) =>
    input.type === "ai.leonsilicon.linear.issue" ? Promise.resolve("unknown") : publish(input);
  await f.publisher.setEnabled(true);
  await f.fire();
  const inspected = f.open();
  const [attempt] = inspected.inspectAttempts();
  let resolutions = 0;
  f.account.resolveAbsentMetadata = async (input) => {
    assert.equal(input.expectedGeneration, 2);
    assert.equal(input.record.state, "Executing");
    resolutions++;
    return true;
  };
  assert.equal(await inspected.resolveAbsent({ ...attempt, expectedGeneration: 2 }), false);
  await inspected.setEnabled(false);
  f.directory.policy.mode = "off";
  f.directory.policy.generation = 2;
  assert.equal(
    await inspected.resolveAbsent({ ...attempt, signature: "a".repeat(64), expectedGeneration: 2 }),
    false,
  );
  assert.equal(await inspected.resolveAbsent({ ...attempt, expectedGeneration: 2 }), true);
  assert.equal(resolutions, 1);
  assert.deepEqual(inspected.inspectAttempts(), []);
});
