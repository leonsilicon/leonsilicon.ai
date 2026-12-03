import assert from "node:assert/strict";
import { test } from "node:test";
import { grokApprovalDigest, normalizeGrokCard } from "@-/ai.leonsilicon.services.beeper-contracts";
import { GrokBotApi, memorySessionStore } from "#api";
import { CardRefused, Cards } from "#cards";

test("a scoped answer refuses a changed provider action behind identical Slack content", async () => {
  const now = Date.UTC(2026, 10, 30, 12);
  const agentId = "517c4b91-0000-4000-8000-000000000002";
  const entryId = "t1s1";
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(now / 1_000) + 50 * 86_400 }),
  ).toString("base64url");
  const token = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
  const store = memorySessionStore({ accessToken: token, refreshToken: token });
  let requestId = "request-a";
  const writes: unknown[] = [];
  const api = new GrokBotApi(store, {
    now: () => now,
    fetch: async (input, init) => {
      const address = input instanceof Request ? input.url : input;
      switch (new URL(address).pathname.split("/").at(-1)) {
        case "ListGrokBotAgents":
          return Response.json({ agents: [{ id: "2", agentId, name: "Task" }] });
        case "ListGrokBotAgentStatuses":
          return Response.json({
            statuses: [{ agentId, client: { lastActivityAtMs: String(now) } }],
          });
        case "ListGrokBotTranscriptEntries": {
          const row = {
            kind: "send-message",
            id: entryId,
            timestampMs: now - 60_000,
            message: {
              type: "auto-review-approval",
              approval: { requestId, summary: "Placeholder", status: "pending" },
            },
          };
          return Response.json({
            entries: [{ seq: "1", body: Buffer.from(JSON.stringify(row)).toString("base64") }],
          });
        }
        case "ResolveGrokBotAutoReviewApproval":
          writes.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
          return Response.json({ dispatched: true });
        default:
          throw new Error("Unexpected fixture request");
      }
    },
  });
  const cards = new Cards(api, { now: () => now, log: () => {} });
  const key = `${agentId}/${entryId}`;
  const shown = normalizeGrokCard((await cards.list([key], true)).cards[0]);
  assert.ok(shown);
  assert.ok(shown.actionVersion);
  const expectedAction = await grokApprovalDigest(shown);

  requestId = "request-b";
  await assert.rejects(async () => {
    try {
      await cards.answer({
        key,
        option: "approve",
        scoped: true,
        expectedVersion: shown.actionVersion,
        expectedAction,
        interactionId: "signed-action",
      });
    } finally {
      assert.deepEqual(writes, []);
    }
  }, CardRefused);
});
