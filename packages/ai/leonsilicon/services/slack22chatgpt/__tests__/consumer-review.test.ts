import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { CodexRouteRequest } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  CodexRelay,
  slackIdentifier,
  type CodexSendReceipt,
  type CodexSql,
  type SqlValue,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import { ManualAlarm, ManualClock } from "@-/ai.leonsilicon.testing.beeper-integrations";

test("a queued Codex reply is checked against current Slack before its first send", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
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
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const clock = new ManualClock();
  const alarm = new ManualAlarm(clock);
  const route: CodexRouteRequest = {
    team: "TLOCAL",
    channel: "C12345678",
    root: "1800000000.000001",
    roomId: "!test:example.test",
    idempotencyKey: "initial",
  };
  const receipt: CodexSendReceipt = {
    status: "sent",
    room_id: route.roomId,
    event_id: "$event",
    txn_id: "txn",
    deduplicated: false,
    bridge_status: { status: "pending" },
    slack_identifier: slackIdentifier(route),
  };
  const writes: string[] = [];
  let archived = false;
  const open = () =>
    new CodexRelay({
      team: route.team,
      enabled: () => true,
      sql,
      clock,
      alarm,
      slack: {
        async thread(_, after) {
          const replies =
            !archived && after === route.root
              ? ["1800000001.000001", "1800000002.000001"].map((ts) => ({
                  ts,
                  actor: "UOWNER",
                  principal: "owner" as const,
                  text: "Task input " + ts,
                  files: [],
                }))
              : [];
          return {
            channel: route.channel,
            cursor: replies.at(-1)?.ts ?? after ?? route.root,
            dedicated: true,
            archived,
            more: false,
            replies,
          };
        },
      },
      inbox: {
        policy: async () => ({ allowed: true, generation: 1 }),
        initialReceipt: async () => receipt,
        sendFollowUp: async (input) => {
          writes.push(input.text);
          return { ok: true, value: receipt };
        },
      },
    });
  const relay = open();
  assert.equal((await relay.reserveRoute(route)).ok, true);
  assert.equal((await relay.recordInitialReceipt(route, receipt)).ok, true);
  await alarm.fireDue(() => relay.alarm());
  assert.equal(writes.length, 1);

  archived = true;
  clock.advance(2_000);
  await alarm.fireDue(() => relay.alarm());
  assert.equal(writes.length, 1);

  clock.advance(15_000);
  await alarm.fireDue(() => relay.alarm());
  assert.equal(writes.length, 1);
  archived = false;
  clock.advance(5 * 60_000);
  const restarted = open();
  assert.equal(await alarm.fireDue(() => restarted.alarm()), true);
  assert.equal(writes.length, 2);
});
