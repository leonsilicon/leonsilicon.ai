/**
 * A trial of this build on a copy of the record another build made, before it is installed over
 * that build. A new build adds columns and tables to `slack-gateway.db` as it starts, and takes up
 * what the last worker left. Here it does that on a copy, with no Slack token and no Paperclip API
 * key, and any request it makes all the same fails the test.
 *
 *   GATEWAY_TRIAL_DB=<a copy of slack-gateway.db> node --test __tests__/gateway-record-trial.test.ts
 *
 * With `GATEWAY_TRIAL_KEEP=<file>` the record as this build left it is written there, for a trial
 * of the build before it on that record: what a rollback would find.
 *
 * Skipped without the variable. The file given is copied again and not changed. A copy with the
 * text columns emptied is enough (`payload`, `reply`, `last_error`, and the held messages'
 * `event` and `request`), so no message needs to leave the server. What it prints is counts,
 * column names and statuses.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { config } from "#fixtures";
import { SlackGateway } from "#slack-gateway";

const SOURCE = process.env.GATEWAY_TRIAL_DB ?? "";
const ENDED = new Set(["done", "failed", "interrupted", "redirected"]);

interface Snapshot {
  tables: Record<string, { rows: number; columns: string[] }>;
  turns: Map<string, string>;
}

function snapshot(file: string): Snapshot {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables: Snapshot["tables"] = {};
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    for (const { name } of names) {
      tables[name] = {
        rows: (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n,
        columns: (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map(
          (column) => column.name,
        ),
      };
    }
    const turns = new Map(
      (
        db.prepare("SELECT turn_id, status FROM active_turns").all() as {
          turn_id: string;
          status: string;
        }[]
      ).map((row) => [row.turn_id, row.status]),
    );
    return { tables, turns };
  } finally {
    db.close();
  }
}

test(
  "this build starts on a copy of another build's record, keeps what is there and sends nothing",
  { skip: SOURCE ? false : "set GATEWAY_TRIAL_DB to a copy of slack-gateway.db" },
  async (t) => {
    assert.ok(existsSync(SOURCE), `${SOURCE} does not exist`);
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-record-trial-"));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const file = path.join(dataDir, "slack-gateway.db");
    copyFileSync(SOURCE, file);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(SOURCE + suffix)) copyFileSync(SOURCE + suffix, file + suffix);
    }
    const before = snapshot(file);
    t.diagnostic(
      `before: ${Object.entries(before.tables)
        .map(([name, table]) => `${name} ${table.rows}`)
        .join(", ")}`,
    );

    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(new URL(String(input instanceof Request ? input.url : input)).host);
      throw new Error("the trial makes no requests");
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = realFetch;
    });

    const asked: string[] = [];
    const logged: string[] = [];
    const say = (message: string) => logged.push(message);
    const ctx = {
      logger: { info: say, warn: say, error: say },
      agents: {
        sessions: {
          async create() {
            asked.push("create");
            throw new Error("the trial starts no agent");
          },
          async sendMessage() {
            asked.push("sendMessage");
            throw new Error("the trial starts no agent");
          },
        },
      },
    } as unknown as PluginContext;
    const boot = async (label: string) => {
      const gateway = new SlackGateway({
        ctx,
        config: config(dataDir, { slackBotToken: "", paperclipApiKey: "" }),
        hooks: {},
        timing: { startupProbesMs: [], hostProbeMs: 3_600_000, followTickMs: 3_600_000 },
      });
      try {
        gateway.start();
        await gateway.followDueTurns({ all: true });
        await gateway.catchUp();
        await gateway.settled();
        const status = gateway.status();
        t.diagnostic(
          `${label}: problems ${JSON.stringify(status.problems)}, stuck ${JSON.stringify(status.stuck)}, queued ${String(status.queuedTurns)}, followed ${String(status.followedTurns)}, delivering ${String(status.deliveringTurns)}, settled at boot ${String(status.settledLostTurnsAtBoot)}`,
        );
        return status;
      } finally {
        await gateway.stop();
      }
    };

    const first = await boot("first start");
    const after = snapshot(file);
    // A second start finds the record the first one left, as the next reload will.
    const second = await boot("second start");
    const again = snapshot(file);
    if (process.env.GATEWAY_TRIAL_KEEP) {
      const kept = new DatabaseSync(file);
      kept.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      kept.close();
      copyFileSync(file, process.env.GATEWAY_TRIAL_KEEP);
    }

    assert.deepEqual(requests, [], "no request was made");
    assert.deepEqual(asked, [], "no agent was started");

    // Every turn is still on record, and one that had ended is as it was.
    for (const [turnId, status] of before.turns) {
      assert.ok(after.turns.has(turnId), "a turn is gone from the record");
      if (ENDED.has(status)) assert.equal(after.turns.get(turnId), status);
    }
    assert.equal(after.turns.size, before.turns.size);
    assert.deepEqual([...again.turns], [...after.turns], "a second start changes no turn");

    // Every table and column the other build had is still there.
    for (const [name, table] of Object.entries(before.tables)) {
      const now = after.tables[name];
      assert.ok(now, `table ${name} is gone`);
      for (const column of table.columns) {
        assert.ok(now.columns.includes(column), `${name}.${column} is gone`);
      }
    }
    assert.equal(after.tables.slack_sessions?.rows, before.tables.slack_sessions?.rows);
    // What this build keeps on record that the build of 2026-12-09 (3401e72) did not.
    for (const column of [
      "start_asked_at",
      "post_began_at",
      "dm_began_at",
      "dm_delivered",
      "start_failed_at",
      "redirect_asked",
    ]) {
      assert.ok(after.tables.active_turns?.columns.includes(column), `no active_turns.${column}`);
    }
    for (const name of ["owed_marks", "own_posts", "unsettled_messages", "gateway_state"]) {
      assert.ok(after.tables[name], `no table ${name}`);
    }
    const added = Object.keys(after.tables).filter((name) => !before.tables[name]);
    const addedColumns = Object.entries(after.tables).flatMap(([name, table]) =>
      table.columns
        .filter((column) => before.tables[name] && !before.tables[name].columns.includes(column))
        .map((column) => `${name}.${column}`),
    );
    t.diagnostic(`tables added: ${added.join(", ") || "none"}`);
    t.diagnostic(`columns added: ${addedColumns.join(", ") || "none"}`);
    t.diagnostic(
      `after: ${Object.entries(after.tables)
        .map(([name, table]) => `${name} ${table.rows}`)
        .join(", ")}`,
    );

    for (const status of [first, second]) {
      // A build older than 2026-12-09 does not report `stuck`.
      assert.equal(status.stuck ?? null, null, "nothing is stuck");
      assert.ok(
        !(status.problems as string[]).some((problem) => problem.includes("reload")),
        `the record holds something a reload should cure: ${JSON.stringify(status.problems)}`,
      );
    }
    const errors = logged.filter((line) => /error|could not|failed/i.test(line));
    t.diagnostic(`log lines: ${logged.length}, of which errors or failures: ${errors.length}`);
    assert.deepEqual(
      errors.map((line) => line.replaceAll(/[CDG][A-Z0-9]{8,}/g, "C…").slice(0, 160)),
      [],
    );
  },
);
