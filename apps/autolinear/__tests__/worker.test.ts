import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import worker from "../worker.ts";

const ORIGIN = "https://autolinear.leonsilicon.ai";
const SYNC_WEBHOOK = "https://linear-slack.leonsilicon.ai/linear/webhook";
const env = {
  ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  INTAKE: null,
  SYNC: null,
  AUTOLINEAR_TOKEN: "autolinear-test",
  AUTOLINEAR_SLACK_SIGNING_SECRET: "signing-test",
  LINEAR_API_KEY: "linear-test",
  SLACK_SESSION_TOKEN: "xoxc-test",
  SLACK_SESSION_COOKIE: "xoxd-test",
  SLACK_LEON_USER_ID: "ULEON",
  SLACK_PAPERCLIP_USER_ID: "UPAPERCLIP",
};

interface Outside {
  /** Linear's webhooks, or what Linear answers when asked for them. */
  hooks?: { url: string; enabled: boolean }[] | (() => Response);
}

/** Slack and Linear as the health check asks them, each well unless told otherwise. */
function outside(t: TestContext, answers: Outside = {}) {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.linear.app") {
      assert.equal(request.headers.get("authorization"), env.LINEAR_API_KEY);
      const { query } = (await request.json()) as { query: string };
      if (query.includes("webhooks")) {
        asked.push("linear webhooks");
        const hooks = answers.hooks ?? [{ url: SYNC_WEBHOOK, enabled: true }];
        return typeof hooks === "function"
          ? hooks()
          : Response.json({ data: { webhooks: { nodes: hooks } } });
      }
      asked.push("linear team");
      const states = [{ id: "state-1", name: "Awaiting Init", type: "backlog" }];
      return Response.json({
        data: { teams: { nodes: [{ id: "team-1", states: { nodes: states } }] } },
      });
    }
    assert.equal(url.href, "https://slack.com/api/auth.test");
    asked.push("slack session");
    return Response.json({ ok: true, user_id: "ULEON" });
  });
  const health = async () => {
    const response = await worker.fetch(new Request(`${ORIGIN}/healthz`), env as never, {
      waitUntil: () => {},
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { asked, health };
}

const well = { token: "ok", events: "ok", session: "ok", linear: "ok", statuses: "ok" };

test("the health check passes when Slack, Linear and Linear's webhook to the sync are well", async (t) => {
  const { asked, health } = outside(t);
  assert.deepEqual(await health(), { status: 200, body: { ok: true, ...well, webhook: "ok" } });
  assert.deepEqual(asked.toSorted(), ["linear team", "linear webhooks", "slack session"]);
});

test("a webhook that Linear has turned off fails the health check, with the way to turn it on", async (t) => {
  // Linear does this when deliveries keep failing. Issues are then made and no channel follows.
  const { health } = outside(t, { hooks: [{ url: SYNC_WEBHOOK, enabled: false }] });
  const { status, body } = await health();
  assert.equal(status, 503);
  assert.deepEqual(body, {
    ok: false,
    ...well,
    webhook: "turned off in Linear: turn it on again under Settings, API, Webhooks",
  });
});

test("a workspace without a webhook to the sync fails the health check", async (t) => {
  for (const hooks of [[], [{ url: "https://example.test/other", enabled: true }]]) {
    const { health } = outside(t, { hooks });
    const { status, body } = await health();
    assert.equal(status, 503);
    assert.equal(body.webhook, "Linear has no webhook to the sync");
    t.mock.restoreAll();
  }
});

test("one webhook to the sync that is on is enough, beside one that is off", async (t) => {
  const { health } = outside(t, {
    hooks: [
      { url: SYNC_WEBHOOK, enabled: false },
      { url: SYNC_WEBHOOK, enabled: true },
    ],
  });
  assert.equal((await health()).status, 200);
});

test("a Linear that does not say what its webhooks are fails the health check and says why", async (t) => {
  const refused = () => Response.json({ errors: [{ message: "Invalid scope: `admin` required" }] });
  const { health } = outside(t, { hooks: refused });
  const { status, body } = await health();
  assert.equal(status, 503);
  assert.match(String(body.webhook), /admin/);
  // What it could ask is still answered.
  assert.equal(body.linear, "ok");
  assert.equal(body.session, "ok");
});
