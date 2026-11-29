import assert from "node:assert/strict";
import { test } from "node:test";
import { feedWakerAuthorization } from "@-/ai.leonsilicon.services.waker";
import worker from "../worker.ts";

const ORIGIN = "https://feedwaker.leonsilicon.ai";
const SOURCE = "C0123456789";
const DESTINATION = "C9876543210";
const ROOT = "1795521000.000001";
const TS = "1795521000.000003";
const issue = {
  id: "issue-1",
  identifier: "LEON-1",
  title: "Wait for App Review",
  description: "Expect an approval or rejection.",
  state: { name: "Watching" },
  team: { key: "LEON" },
};
const env = {
  ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  SYNC: {
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: async (request: Request) => {
        assert.equal(id, "sync");
        assert.equal(new URL(request.url).pathname, "/waker-channel");
        assert.deepEqual(await request.json(), { issueId: issue.id });
        return Response.json({ channel: DESTINATION });
      },
    }),
  },
  LINEAR_API_KEY: "linear-test",
  LINEAR_SYNC_ADMIN_TOKEN: "sync-test",
  LINEAR_SYNC_SLACK_BOT_TOKEN: "slack-test",
  OPENAI_API_KEY: "decisions-test",
  SLACK_LEON_USER_ID: "ULEON",
  SLACK_HERMES_USER_ID: "UHERMES",
};

test("only the scoped credential reaches FeedWaker selection", async () => {
  const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), env);
  assert.equal(health.status, 200);
  const request = new Request(`${ORIGIN}/select`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.LINEAR_SYNC_ADMIN_TOKEN}` },
  });
  assert.equal((await worker.fetch(request, env)).status, 401);
});

test("the selector matches a short reply with prior Slack context and returns the mapped task", async (t) => {
  let decided = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.linear.app") {
      const { variables } = (await request.json()) as { variables: { state?: string } };
      const pageInfo = { hasNextPage: false, endCursor: null };
      return Response.json({
        data: variables.state
          ? { issues: { nodes: [issue], pageInfo } }
          : { projects: { nodes: [], pageInfo } },
      });
    }
    if (url.pathname.endsWith("/conversations.replies")) {
      assert.equal((await request.formData()).get("ts"), ROOT);
      return Response.json({
        ok: true,
        messages: [
          { ts: ROOT, text: "Did App Review approve our mobile app?" },
          { ts: "1795521000.000002", text: "[Flagged · scam] Suspicious earlier message" },
        ],
      });
    }
    if (url.pathname.endsWith("/chat.getPermalink")) {
      assert.equal((await request.formData()).get("message_ts"), TS);
      return Response.json({
        ok: true,
        permalink: `https://example.slack.com/archives/${SOURCE}/p1795521000000003`,
      });
    }
    assert.equal(url.hostname, "api.openai.com");
    assert.ok(url.pathname.endsWith("/decisions"));
    const prompt = await request.text();
    assert.match(prompt, /Did App Review approve our mobile app/);
    assert.match(prompt, /Yes, it passed/);
    assert.doesNotMatch(prompt, /Suspicious earlier message/);
    decided = true;
    return Response.json({
      answers: [
        {
          type: "choice",
          name: "trigger",
          choice: issue.identifier,
          probabilities: [{ value: issue.identifier, probability: 0.99 }],
        },
      ],
    });
  });
  const response = await worker.fetch(
    new Request(`${ORIGIN}/select`, {
      method: "POST",
      headers: { authorization: await feedWakerAuthorization(env.LINEAR_SYNC_ADMIN_TOKEN) },
      body: JSON.stringify({
        channel: SOURCE,
        name: "feed-whatsapp",
        threadTs: ROOT,
        ts: TS,
        text: "Yes, it passed",
        files: [],
      }),
    }),
    env,
  );
  assert.equal(response.status, 200);
  const [delivery] = (await response.json()) as { issueId: string; channel: string }[];
  assert.equal(delivery?.issueId, issue.id);
  assert.equal(delivery?.channel, DESTINATION);
  assert.ok(decided);
});
