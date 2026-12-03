import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CodexRelay,
  slackIdentifier,
  type CodexInbox,
  type CodexSendReceipt,
  type CodexSlackReader,
  type CodexSql,
  type SqlValue,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import type { CodexRouteRequest } from "@-/ai.leonsilicon.services.beeper-contracts";
import { ManualAlarm, ManualClock } from "@-/ai.leonsilicon.testing.beeper-integrations";

const route = (channel: string, roomId: string): CodexRouteRequest => ({
  team: "TLOCAL",
  channel,
  root: "1800000000.000001",
  roomId,
  idempotencyKey: "initial",
});
const sent = (input: CodexRouteRequest): CodexSendReceipt => ({
  status: "sent",
  room_id: input.roomId,
  event_id: "$event",
  txn_id: "txn",
  deduplicated: false,
  bridge_status: { status: "pending" },
  slack_identifier: slackIdentifier(input),
});

test("a failed alarm arm can be retried and an ambiguous reply stays parked across an account generation change", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql: CodexSql = {
    exec(statement, ...params) {
      if (statement.includes("CREATE TABLE routes")) {
        db.exec(statement);
        return [];
      }
      return db.prepare(statement).all(...params) as Record<string, SqlValue>[];
    },
    transaction(run) {
      db.exec("BEGIN");
      try {
        const value = run();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const a = route("C1111111", "!one:fake");
  const b = route("C2222222", "!two:fake");
  const initial = new Set<string>();
  const writes: string[] = [];
  let generation = 1;
  const inbox: CodexInbox = {
    policy: async () => ({ allowed: true, generation }),
    initialReceipt: async (input) => (initial.has(input.channel) ? sent(input) : null),
    sendFollowUp: async (input) => {
      writes.push(input.channel);
      if (input.channel === a.channel) throw new Error("lost follow-up receipt");
      return { ok: true, value: sent(input) };
    },
  };
  const slack: CodexSlackReader = {
    async thread(thread, after) {
      const ts = "1800000001.000001";
      const replies =
        after === thread.root
          ? [{ ts, actor: "UOWNER", principal: "owner" as const, text: "reply", files: [] }]
          : [];
      return {
        channel: thread.channel,
        archived: false,
        dedicated: true,
        more: false,
        cursor: replies[0]?.ts ?? after ?? thread.root,
        replies,
      };
    },
  };
  const relay = new CodexRelay({
    team: a.team,
    enabled: () => true,
    alarm,
    clock,
    sql,
    slack,
    inbox,
  });
  alarm.failNextSet();
  await assert.rejects(relay.reserveRoute(a), /injected alarm scheduling failure/);
  assert.equal(relay.status().pendingRoutes, 1);
  assert.equal((await relay.reserveRoute(a)).ok, true);
  assert.equal(alarm.at, clock.now());
  assert.equal((await relay.reserveRoute(b)).ok, true);
  initial.add(a.channel);
  initial.add(b.channel);
  assert.equal((await relay.recordInitialReceipt(a, sent(a))).ok, true);
  assert.equal((await relay.recordInitialReceipt(b, sent(b))).ok, true);

  await alarm.fireDue(() => relay.alarm());
  assert.deepEqual(writes.slice().sort(), [a.channel, b.channel]);
  assert.equal(alarm.at, clock.now() + 15_000);
  generation++;
  clock.advance(30_000);
  await alarm.fireDue(() => relay.alarm());
  const status = relay.status();
  assert.equal(status.activeRoutes, 2);
  assert.equal(status.pendingReplies, 1);
  assert.equal(status.parkedReplies, 1);
  assert.equal(status.parked[0]?.reason, "generation_changed");
  assert.deepEqual(writes.slice().sort(), [a.channel, b.channel]);
  assert.ok(alarm.at !== null && alarm.at > clock.now());
});
