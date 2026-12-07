import assert from "node:assert/strict";
import { test } from "node:test";
import { intakeChecks } from "#config";

const team = {
  id: "team-1",
  states: [
    { id: "state-init", name: "Awaiting Init" },
    { id: "state-leon", name: "Awaiting Leon" },
  ],
};
const config = { teamKey: "LEON", teamId: null, intakeStateId: null, intakeState: "Awaiting Init" };

test("the intake status is found by its name when no ID is set", () => {
  assert.deepEqual(intakeChecks(config, team), { linear: "ok", statuses: "ok" });
  assert.deepEqual(intakeChecks({ ...config, intakeState: "Triage" }, team), {
    linear: "ok",
    statuses: "not in Linear: Triage",
  });
});

test("a team Linear does not have, or an ID of another team, is said of Linear", () => {
  assert.deepEqual(intakeChecks(config, null), { linear: "no such team" });
  assert.deepEqual(intakeChecks({ ...config, teamId: "team-2" }, team), {
    linear: "LINEAR_TEAM_ID is not the team LEON",
  });
});

test("an intake status ID is checked against the team, since intake uses it unasked", () => {
  const byIds = { ...config, teamId: "team-1", intakeStateId: "state-init" };
  assert.deepEqual(intakeChecks(byIds, team), { linear: "ok", statuses: "ok" });
  assert.deepEqual(intakeChecks({ ...byIds, intakeStateId: "state-gone" }, team), {
    linear: "ok",
    statuses: "not in Linear: the status LINEAR_INTAKE_STATE_ID names",
  });
  // With both IDs set the name is never looked up, so a renamed status still passes.
  assert.deepEqual(intakeChecks({ ...byIds, intakeState: "Renamed" }, team), {
    linear: "ok",
    statuses: "ok",
  });
  // With one ID the name is still looked up.
  assert.deepEqual(
    intakeChecks({ ...config, intakeStateId: "state-init", intakeState: "Renamed" }, team),
    {
      linear: "ok",
      statuses: "not in Linear: Renamed",
    },
  );
});
