import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ProviderFailover, RETRY_UNKNOWN_MS, parseResetTime } from "#provider-failover";

const LIMIT =
  "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 21st, 2026 2:51 PM.";

test("Codex's reset time is read in the agent's time zone", () => {
  assert.equal(parseResetTime(LIMIT, "America/Toronto"), Date.UTC(2026, 11, 21, 19, 51));
  assert.equal(
    parseResetTime("try again at Jul 4th, 2026 9:05 AM", "America/Toronto"),
    Date.UTC(2026, 6, 4, 13, 5),
  );
  assert.equal(
    parseResetTime("try again at Jan 1st, 2027 12:30 AM", "UTC"),
    Date.UTC(2027, 0, 1, 0, 30),
  );
  assert.equal(parseResetTime("You've hit your usage limit.", "America/Toronto"), null);
});

function setup(
  options: { backup?: string; busy?: boolean; model?: string; backupModel?: string } = {},
) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "leon-failover-"));
  let provider = "codex";
  let model: string | null = options.model ?? null;
  let refuses = false;
  const models: (string | null)[] = [];
  let now = Date.UTC(2026, 11, 18, 22, 40);
  let busy = options.busy ?? false;
  const moves: string[] = [];
  const told: string[] = [];
  const failover = new ProviderFailover({
    agentGroupId: "ag-1",
    backup: options.backup ?? "claude",
    backupModel: options.backupModel,
    timeZone: "America/Toronto",
    dataDir,
    log: () => {},
    setProvider: async (_id, next, nextModel) => {
      if (refuses) throw new Error("the containers did not stop");
      provider = next;
      model = nextModel;
      models.push(nextModel);
      moves.push(next);
    },
    getProvider: async () => ({ provider, model }),
    busy: () => busy,
    notify: (text) => {
      told.push(text);
    },
    now: () => now,
  });
  return {
    failover,
    moves,
    models,
    told,
    refuse: (value: boolean) => (refuses = value),
    at: (when: number) => (now = when),
    setBusy: (value: boolean) => (busy = value),
    done: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test("a usage limit on Codex moves the agent to Claude until the limit resets", async () => {
  const t = setup();
  try {
    await t.failover.runFailed({ errorCode: "agent_error", error: "something else" });
    assert.deepEqual(t.moves, []);
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    assert.deepEqual(t.moves, ["claude"], "one move for two failures");
    assert.equal(t.failover.state().active, "backup");
    assert.equal(t.failover.state().retryAt, Date.UTC(2026, 11, 21, 19, 53));
    assert.match(t.told[0]!, /on Claude until it resets, around Dec 21, 2026, 2:53/);

    t.at(Date.UTC(2026, 11, 21, 19, 52));
    await t.failover.check();
    assert.deepEqual(t.moves, ["claude"], "not before the reset");

    t.at(Date.UTC(2026, 11, 21, 20, 0));
    t.setBusy(true);
    await t.failover.check();
    assert.deepEqual(t.moves, ["claude"], "not while a run is live");

    t.setBusy(false);
    await t.failover.check();
    assert.deepEqual(t.moves, ["claude", "codex"]);
    assert.equal(t.failover.state().active, "primary");
    assert.match(t.told[1]!, /Codex again/);
  } finally {
    t.done();
  }
});

test("without a reset time Codex is tried again after three hours; without a backup nothing moves", async () => {
  const t = setup();
  try {
    await t.failover.runFailed({ errorCode: "provider_quota", error: "usage limit reached" });
    assert.equal(t.failover.state().retryAt, Date.UTC(2026, 11, 18, 22, 40) + RETRY_UNKNOWN_MS);
  } finally {
    t.done();
  }
  const off = setup({ backup: "" });
  try {
    await off.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    assert.deepEqual(off.moves, []);
  } finally {
    off.done();
  }
});

test("Codex's model is left out on Claude, which does not have it, and set again on the way back", async () => {
  const t = setup({ model: "gpt-6-astra" });
  try {
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    t.at(Date.UTC(2026, 11, 21, 20, 0));
    await t.failover.check();
    assert.deepEqual(t.models, [null, "gpt-6-astra"]);
  } finally {
    t.done();
  }
});

test("the backup runs on the model chosen for it, and Codex gets its own back", async () => {
  const t = setup({ model: "gpt-6-astra", backupModel: "claude-sonnet-5-5" });
  try {
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    t.at(Date.UTC(2026, 11, 21, 20, 0));
    await t.failover.check();
    assert.deepEqual(t.models, ["claude-sonnet-5-5", "gpt-6-astra"]);
  } finally {
    t.done();
  }
});

test("a move that fails is not taken for made, and one back is tried again", async () => {
  const t = setup();
  try {
    t.refuse(true);
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    assert.equal(t.failover.state().active, "primary");
    assert.deepEqual(t.told, []);
    t.refuse(false);
    await t.failover.runFailed({ errorCode: "provider_quota", error: LIMIT });
    t.at(Date.UTC(2026, 11, 21, 20, 0));
    t.refuse(true);
    await t.failover.check();
    assert.equal(t.failover.state().active, "backup");
    t.refuse(false);
    await t.failover.check();
    assert.deepEqual(t.moves, ["claude", "codex"]);
  } finally {
    t.done();
  }
});
