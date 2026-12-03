import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { GrokCard } from "@-/ai.leonsilicon.services.beeper-contracts";
import { ApprovalState } from "#state";

test("a click from the displayed approval cannot authorize a different card revision", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const state = new ApprovalState({
    exec: (sql, ...params) => {
      const rows = db.prepare(sql).all(...params);
      return { toArray: () => rows };
    },
    transaction: (work) => {
      db.exec("BEGIN");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  });
  const now = 1_800_000_000_000;
  const card: GrokCard = {
    key: "bot:card",
    state: "pending",
    bot: "Test Bot",
    title: "Approve the first action",
    type: "approval",
    options: [{ id: "approve", label: "Approve" }],
  };
  const address = { channel: "C12345678", ts: "1800000000.000001" };
  const shown = state.replace({
    ...address,
    key: card.key,
    revision: 0,
    card,
    digest: "shown",
    renderedDigest: "shown",
    phase: "posted",
    dueAt: now,
    startedAt: now,
  });
  assert.ok(shown);

  // The sweep saved new contents but Slack still displays the first action.
  const next = state.replace({
    ...shown,
    card: { ...card, title: "Approve the second action" },
    digest: "different",
    dirty: true,
  });
  assert.ok(next);

  const clicked = state.reserve(
    "click-from-old-card",
    card.key,
    { ...address, kind: "option", option: "approve", slot: 0, digest: "shown" },
    now + 1,
  );
  assert.notEqual(clicked.state, "ready");
});
