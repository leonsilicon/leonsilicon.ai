import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqlValue } from "@-/ai.leonsilicon.services.slack22chatgpt";
import { ManualAlarm, ManualClock } from "@-/ai.leonsilicon.testing.beeper-integrations";
import { CodexRelay, type CodexRelaySettings } from "#relay";
import { slackIdentifier } from "#handoff";

for (const committed of [false, true])
  test(`Codex checks the exact Matrix attempt after losing a ${committed ? "committed" : "pre-dispatch"} response and the Slack source`, async (t) => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const clock = new ManualClock();
    const alarm = new ManualAlarm(clock);
    const route = {
      team: "TLOCAL",
      channel: "C12345678",
      root: "1800000000.000001",
      roomId: "!test:example.test",
      idempotencyKey: "initial",
    };
    const ts = "1800000001.000001";
    const receipt = {
      status: "sent" as const,
      room_id: route.roomId,
      event_id: "$event",
      txn_id: "txn",
      deduplicated: false,
      bridge_status: { status: "pending" as const },
      slack_identifier: slackIdentifier(route),
    };
    let deleted = false;
    let calls = 0;
    const effects: string[] = [];
    const settings: CodexRelaySettings = {
      team: route.team,
      enabled: () => true,
      clock,
      alarm,
      sql: {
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
      },
      slack: {
        async thread(_, after, exact) {
          const replies =
            !deleted && (exact === ts || after === route.root)
              ? [
                  {
                    ts,
                    actor: "UOWNER",
                    principal: "owner" as const,
                    text: "Placeholder",
                    files: [],
                  },
                ]
              : [];
          return {
            channel: route.channel,
            cursor: replies.at(-1)?.ts ?? after ?? route.root,
            dedicated: true,
            archived: false,
            more: false,
            replies,
          };
        },
      },
      inbox: {
        policy: async () => ({ allowed: true, generation: 1 }),
        initialReceipt: async () => receipt,
        followUpReceipt: async () => (committed ? { state: "sent", receipt } : { state: "absent" }),
        sendFollowUp: async ({ text }) => {
          if (++calls === 1) {
            if (committed) effects.push(text);
            throw new Error("Fixture dropped the RPC response");
          }
          effects.push(text);
          return { ok: true, value: receipt };
        },
      },
    };
    const relay = new CodexRelay(settings);
    assert.equal((await relay.reserveRoute(route)).ok, true);
    assert.equal((await relay.recordInitialReceipt(route, receipt)).ok, true);
    await alarm.fireDue(() => relay.alarm());
    assert.equal(calls, 1);
    assert.equal(effects.length, Number(committed));

    deleted = true;
    const reopened = new CodexRelay(settings);
    await reopened.slackThreadChanged({ eventId: "EvReplay", thread: route, ts });
    clock.advance(31_000);
    await alarm.fireDue(() => reopened.alarm());
    assert.equal(calls, 1);
    assert.equal(db.prepare("SELECT text FROM replies WHERE ts=?").get(ts)?.text, null);
    assert.equal(effects.length, Number(committed));
  });
