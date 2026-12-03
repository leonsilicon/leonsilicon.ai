import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codexHandoffBlock,
  formatCodexDispatch,
  isDotNetwork,
  parseThread,
  taskName,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import { readGoFixture } from "@-/ai.leonsilicon.testing.beeper-integrations";

test("Codex handoff text is byte-identical to Go fixtures and follow-up Go wording", async () => {
  const fixtures = await readGoFixture("handoffBlocks");
  assert.ok(Array.isArray(fixtures));
  const codex = fixtures.filter((item) => isRecord(item) && item.block === "codex");
  assert.equal(codex.length, 2);
  for (const item of codex) {
    assert.ok(isRecord(item.thread));
    assert.equal(typeof item.thread.channel, "string");
    assert.equal(typeof item.thread.threadTs, "string");
    const thread = { channel: item.thread.channel as string, root: item.thread.threadTs as string };
    assert.equal(codexHandoffBlock(thread), item.text);
    assert.deepEqual(formatCodexDispatch("\ufeff\u00a0 Do it \u2028\u3000", thread), {
      text: `Do it\n\n${String(item.text)}`,
      slack_identifier: `slack:${thread.channel}/${thread.root}`,
      codex_session_title: taskName(thread),
    });
    const followUp = `Pass the Slack reply above to the existing Codex session titled "Task slack:${thread.channel}/${thread.root}". The Slack message ID identifies this follow-up if the session already read it through Slack Puppet. Have Codex reply in that Slack thread. If the session is unavailable, report that here.`;
    assert.equal(
      formatCodexDispatch("\u0085x\u0085", thread, true).text,
      `\u0085x\u0085\n\n${followUp}`,
    );
  }
});

test("Go ParseThread accepts exact Slack channel coordinates and rejects DMs, malformed timestamps and nonstrings", () => {
  assert.deepEqual(parseThread(" C0TASKS001 ", "1795280000.123456"), {
    ok: true,
    value: { channel: "C0TASKS001", root: "1795280000.123456" },
  });
  assert.deepEqual(parseThread("#leon-42-fix-the-thing", "1795280001.000001"), {
    ok: true,
    value: { channel: "#leon-42-fix-the-thing", root: "1795280001.000001" },
  });
  for (const [channel, ts, pattern] of [
    [null, null, /are required/],
    ["C0TASKS001", "", /are required/],
    ["D0LEONDM01", "1795280000.123456", /not a DM/],
    ["@Leon", "1795280000.123456", /not a DM/],
    ["general", "1795280000.123456", /channel ID/],
    ["C0TASKS001", "yesterday", /Slack ts/],
    [42, "1795280000.123456", /are required/],
  ] as const) {
    const result = parseThread(channel, ts);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, pattern);
  }
  assert.equal(isDotNetwork("chatgpt"), true);
  assert.equal(isDotNetwork("grok"), false);
  assert.equal(isDotNetwork(""), false);
});
