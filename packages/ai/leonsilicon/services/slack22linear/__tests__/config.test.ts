import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, statusCheck, statusesInUse, webhookCheck } from "#config";

const config = loadConfig({ SLACK_LEON_USER_ID: "ULEON", SLACK_PAPERCLIP_USER_ID: "UPAPERCLIP" });
const named = (...names: string[]) => names.map((name) => ({ name }));

test("the statuses in use are the ones the sync moves an issue into or waits in, each once", () => {
  assert.deepEqual(statusesInUse(config), [
    "Awaiting Date",
    "Awaiting Start",
    "Watching",
    "Awaiting Leon",
    "Executing",
    "Awaiting Init",
    "Awaiting Paperclip",
  ]);
  // A status that only reacts to where an issue already is does not have to exist.
  assert.ok(config.mentionLeonStates.includes("Awaiting Clarification"));
  assert.ok(!statusesInUse(config).includes("Awaiting Clarification"));
});

test("a status Linear lacks is named, as on 2026-12-07 when the team had no Awaiting Start", () => {
  const all = named(...statusesInUse(config), "Backlog", "Done");
  assert.equal(statusCheck(statusesInUse(config), all), "ok");
  assert.equal(
    statusCheck(
      statusesInUse(config),
      all.filter((status) => !["Awaiting Start", "Watching"].includes(status.name)),
    ),
    "not in Linear: Awaiting Start, Watching",
  );
});

test("a status named in the environment is the one checked", () => {
  const renamed = loadConfig({
    SLACK_LEON_USER_ID: "ULEON",
    SLACK_PAPERCLIP_USER_ID: "UPAPERCLIP",
    DATE_TARGET: "Ready",
  });
  assert.ok(statusesInUse(renamed).includes("Ready"));
  assert.ok(!statusesInUse(renamed).includes("Awaiting Start"));
});

test("Linear's webhook to the sync has to be there and on", () => {
  const ours = "https://linear-slack.example.com/linear/webhook";
  const other = { url: "https://elsewhere.example.com/hooks/linear", enabled: true };
  assert.equal(webhookCheck([other, { url: ours, enabled: true }]), "ok");
  assert.match(webhookCheck([other, { url: ours, enabled: false }]), /^turned off in Linear/);
  assert.equal(webhookCheck([other]), "Linear has no webhook to the sync");
  assert.equal(
    webhookCheck([{ url: "not a url", enabled: true }]),
    "Linear has no webhook to the sync",
  );
});
