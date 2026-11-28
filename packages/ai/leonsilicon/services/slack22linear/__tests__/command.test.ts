import assert from "node:assert/strict";
import { test } from "node:test";
import { AWAITING_PREFIX, matchStatus, parseCommand } from "#command";

test("move takes a status, then keys, with quotes for spaces", () => {
  assert.deepEqual(parseCommand("move done"), {
    ok: true,
    command: { verb: "move", status: "done", keys: {} },
  });
  assert.deepEqual(parseCommand('move "Awaiting Date" start="2026-12-01T09:00:00-05:00".'), {
    ok: true,
    command: {
      verb: "move",
      status: "Awaiting Date",
      keys: { start: "2026-12-01T09:00:00-05:00" },
    },
  });
  assert.deepEqual(parseCommand("stay."), { ok: true, command: { verb: "stay" } });
  assert.deepEqual(parseCommand("help"), { ok: true, command: { verb: "help" } });
});

test("Citty reads slash command options", () => {
  assert.deepEqual(parseCommand("move Awaiting Date --start “2026-11-30” --due=2026-12-01"), {
    ok: true,
    command: {
      verb: "move",
      status: "Awaiting Date",
      keys: { start: "2026-11-30", due: "2026-12-01" },
    },
  });
  for (const words of ["--help", "-h", "move --help"])
    assert.deepEqual(parseCommand(words), { ok: true, command: { verb: "help" } });
});

test("a command that doesn't read says why", () => {
  for (const [words, error] of [
    ["", "enter a command after /autolinear"],
    ["done", "`done` isn't a command; use `move`, `stay` or `help`"],
    ["move", "`move` needs a status, such as `move done`"],
    ["move start=x", "`move` needs a status, such as `move done`"],
    ["move date colour=red", "unknown option `--colour`. Use `--start`, `--due`"],
    ["move date --colour red", "unknown option `--colour`. Use `--start`, `--due`"],
    ["move date start=", "`--start` has no value"],
    ["move date --start --due 2026-12-01", "`--start` has no value"],
    ["move date --start what else", "unexpected argument `else`. Quote values with spaces"],
    ["move start=2026-12-01 date", "`move` needs a status, such as `move done`"],
    ['move date start="Apple', "a quote isn't closed"],
    ["stay put", "`stay` takes nothing after it"],
  ])
    assert.deepEqual(parseCommand(words!), { ok: false, error }, words);
});

test("Executing uses the same move syntax without a lease", () => {
  assert.deepEqual(parseCommand("move executing"), {
    ok: true,
    command: { verb: "move", status: "executing", keys: {} },
  });
  assert.equal(parseCommand("move executing --until 2h").ok, false);
});

test("a status matches without regard to case, with or without Awaiting", () => {
  const statuses = ["Awaiting Init", "Awaiting Leon", "Executing", "Done"];
  assert.equal(matchStatus("leon", statuses), "Awaiting Leon");
  assert.equal(matchStatus("awaiting  LEON", statuses), "Awaiting Leon");
  assert.equal(matchStatus("Done", statuses), "Done");
  assert.equal(matchStatus("executing", statuses), "Executing");
  assert.equal(matchStatus("lion", statuses), null);
  assert.equal("[AWAITING: Apple App Review] ship it".replace(AWAITING_PREFIX, ""), "ship it");
});

test("Awaiting Hermes is only available in Linear", () => {
  for (const words of ["move hermes", "move Awaiting Hermes", "MOVE “Awaiting  HERMES”."])
    assert.deepEqual(parseCommand(words), {
      ok: false,
      error: "Awaiting Hermes is only available in Linear",
    });
});

test("AutoLinear rejects trigger moves and accepts the Watcher issue status", () => {
  for (const words of [
    'move trigger --who "Apple App Review"',
    "MOVE “Awaiting  TRIGGER”.",
    "move awaiting others",
    "move listener",
    "move Awaiting Feed",
  ]) {
    assert.deepEqual(parseCommand(words, "Awaiting Feed"), {
      ok: false,
      error: "Use Watcher for an issue that watches an incoming feed",
    });
  }
  assert.deepEqual(parseCommand("move watcher"), {
    ok: true,
    command: { verb: "move", status: "watcher", keys: {} },
  });
});
