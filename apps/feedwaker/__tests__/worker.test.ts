import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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
  SLACK_PAPERCLIP_USER_ID: "UPAPERCLIP",
};

// The Worker keeps a health answer for 30 s, so each health check here is a minute after the last.
let clock = 1_796_680_000_000;

interface Outside {
  states?: string[];
  projectStatuses?: string[];
  linear?: () => Response;
  slack?: (session: boolean) => Response;
  openai?: () => Response;
}

/** Linear, Slack and OpenAI as the health check asks them, each healthy unless told otherwise. */
function outside(t: TestContext, answers: Outside = {}) {
  clock += 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.linear.app") {
      const { query } = (await request.json()) as { query: string };
      const forProjects = query.includes("projectStatuses");
      asked.push(forProjects ? "linear project statuses" : "linear team");
      if (answers.linear) return answers.linear();
      const named = (names: string[]) => names.map((name) => ({ id: name, name, type: "started" }));
      return Response.json({
        data: forProjects
          ? { projectStatuses: { nodes: named(answers.projectStatuses ?? ["Watcher"]) } }
          : {
              teams: {
                nodes: [
                  {
                    id: "team-1",
                    states: { nodes: named(answers.states ?? ["Watching", "Awaiting Paperclip"]) },
                  },
                ],
              },
            },
      });
    }
    if (url.hostname === "slack.com") {
      assert.equal(url.pathname, "/api/auth.test");
      const session = request.headers.has("cookie");
      asked.push(session ? "slack session" : "slack bot");
      return answers.slack?.(session) ?? Response.json({ ok: true, user_id: "UBOT" });
    }
    assert.equal(url.href, "https://api.openai.com/v1/models/gpt-6-luna");
    assert.equal(request.headers.get("authorization"), `Bearer ${env.OPENAI_API_KEY}`);
    asked.push("openai model");
    return answers.openai?.() ?? Response.json({ id: "gpt-6-luna" });
  });
  const health = async (settings: Record<string, unknown> = env) => {
    const response = await worker.fetch(new Request(`${ORIGIN}/healthz`), settings as typeof env);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { asked, health };
}

test("the health check passes when Linear, Slack and OpenAI each accept what a selection needs", async (t) => {
  const { asked, health } = outside(t);
  assert.deepEqual(await health(), {
    status: 200,
    body: { ok: true, settings: "ok", linear: "ok", statuses: "ok", bot: "ok", openai: "ok" },
  });
  assert.deepEqual(asked.toSorted(), [
    "linear project statuses",
    "linear team",
    "openai model",
    "slack bot",
  ]);
  // Asked again within 30 s, it answers from what it kept.
  assert.equal((await health()).status, 200);
  assert.equal(asked.length, 4);
});

test("a missing setting fails the health check, and nobody is asked", async (t) => {
  const { asked, health } = outside(t);
  assert.deepEqual(await health({ ...env, OPENAI_API_KEY: "", LINEAR_API_KEY: undefined }), {
    status: 503,
    body: { ok: false, settings: "missing: OPENAI_API_KEY, LINEAR_API_KEY" },
  });
  assert.deepEqual(asked, []);
});

test("a status Linear no longer has fails the health check", async (t) => {
  const { health } = outside(t, { states: ["Awaiting Paperclip"], projectStatuses: ["Planned"] });
  const { status, body } = await health();
  assert.equal(status, 503);
  assert.equal(body.linear, "ok");
  assert.equal(body.statuses, "not in Linear: Watching, project status Watcher");
});

test("a key or a token that is refused fails the health check, each by its own name", async (t) => {
  const { health } = outside(t, {
    linear: () => Response.json({ errors: [{ message: "Authentication required" }] }),
    slack: () => Response.json({ ok: false, error: "invalid_auth" }),
    openai: () => Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }),
  });
  assert.deepEqual(await health(), {
    status: 503,
    body: {
      ok: false,
      settings: "ok",
      linear: "LinearError: Authentication required",
      bot: "SlackError: Slack auth.test failed: invalid_auth",
      openai: "HTTP 401",
    },
  });
});

test("Leon's Slack session is asked when there is one, and a refused one fails the health check", async (t) => {
  const withSession = { ...env, SLACK_SESSION_TOKEN: "xoxc-test", SLACK_SESSION_COOKIE: "d-test" };
  const { asked, health } = outside(t, {
    slack: (session) =>
      Response.json(session ? { ok: false, error: "invalid_auth" } : { ok: true }),
  });
  const { status, body } = await health(withSession);
  assert.equal(status, 503);
  assert.equal(body.bot, "ok");
  assert.equal(body.session, "SlackError: Slack auth.test failed: invalid_auth");
  assert.ok(asked.includes("slack session"));
});

test("a model the key cannot use fails the health check", async (t) => {
  const { health } = outside(t, { openai: () => new Response("{}", { status: 404 }) });
  assert.equal((await health()).body.openai, "no model gpt-6-luna");
});

test("only the scoped credential reaches FeedWaker selection", async () => {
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
