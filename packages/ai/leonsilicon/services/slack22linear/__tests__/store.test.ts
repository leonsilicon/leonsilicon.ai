import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Store, type Sql, type SqlValue } from "#store";

const START = Date.UTC(2026, 11, 7, 8, 0);
const HOUR = 3_600_000;

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query: string, ...params: SqlValue[]) => db.prepare(query).all(...params) as never,
  };
}

/** Fails the one queued job until the queue gives it up. Returns the time it ended at. */
function failForGood(store: Store, from: number): number {
  let now = from;
  for (let attempt = 0; attempt < 6; attempt++) {
    now += HOUR;
    const [job] = store.dueJobs(now, 50);
    assert.ok(job, `attempt ${attempt + 1} has a job to fail`);
    store.fail(job, "no Linear status named Awaiting Start", now);
  }
  assert.deepEqual(store.dueJobs(now + 24 * HOUR, 50), []);
  return now;
}

test("a job that fails for good again is counted again, though it keeps its one dead row", () => {
  const store = new Store(memorySql());
  assert.equal(store.stats().deaths, 0);
  store.setTimer("timer:issue-1", "timer", { issueId: "issue-1" }, START, START);
  let now = failForGood(store, START);
  assert.equal(store.stats().deaths, 1);

  // The daily tick sets the same time again, and nothing has changed in Linear.
  store.setTimer("timer:issue-1", "timer", { issueId: "issue-1" }, START, now);
  now = failForGood(store, now);
  const stats = store.stats();
  assert.deepEqual(
    stats.dead.map((job) => job.id),
    [`timer:issue-1@${START}`],
  );
  assert.equal(stats.deaths, 2);
});

test("a failure that is retried and then succeeds is not counted", () => {
  const store = new Store(memorySql());
  store.enqueue("linear:1", "linear", {}, START);
  const [job] = store.dueJobs(START, 50);
  assert.ok(job);
  store.fail(job, "HTTP 502", START);
  const [again] = store.dueJobs(START + HOUR, 50);
  assert.ok(again);
  store.finish(again.id);
  assert.equal(store.stats().deaths, 0);
});

test("the count goes past the 20 dead jobs the status lists", () => {
  const store = new Store(memorySql());
  let now = START;
  for (let n = 0; n < 23; n++) {
    store.enqueue(`linear:${n}`, "linear", {}, now);
    now = failForGood(store, now);
  }
  const stats = store.stats();
  assert.equal(stats.dead.length, 20);
  assert.equal(stats.deaths, 23);
});

test("the count goes on from the jobs that had failed before there was one", () => {
  const sql = memorySql();
  const store = new Store(sql);
  for (const id of ["a", "b", "c"])
    sql.exec(
      `INSERT INTO dead (id, kind, payload, error, at) VALUES (?, 'timer', '{}', 'old', ?)`,
      id,
      START,
    );
  assert.equal(store.stats().deaths, 3);
  store.enqueue("linear:1", "linear", {}, START);
  failForGood(store, START);
  assert.equal(store.stats().deaths, 4);
  // A row that is replaced does not lower it.
  assert.equal(new Store(sql).stats().deaths, 4);
});
