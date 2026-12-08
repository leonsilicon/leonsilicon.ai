import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

const WATCHER = {
  id: "project-reminders",
  name: "Reminders",
  url: "https://linear.app/example/project/reminders",
  icon: null,
  color: "#000000",
  createdAt: "2026-11-01T00:00:00.000Z",
  archivedAt: null,
  trashed: null,
  status: { name: "Watcher", type: "backlog" },
  slackChannelId: "C0WATCHER1",
  teams: { nodes: [{ key: "LEON" }] },
  description: "Things Leon asked to be reminded of.",
  content: "Muse schedule: `tripod`\n\nRemind Leon to bring the tripod.",
};
const MUSE_RUN = {
  channel: SOURCE,
  name: "feed-muse",
  threadTs: null,
  ts: TS,
  text: "Muse reminder due: Bring the tripod\nMuse schedule: tripod\nMuse run: run-1",
  files: [],
  museRun: { scheduleId: "tripod", runId: "run-1" },
};

interface Cases {
  /** The team's statuses in Linear, by name. */
  states?: string[];
  /** What Linear answers when asked to make the issue, in place of making it. */
  refuse?: () => Response;
}

/** Linear and Slack as a Muse run's selection asks them. `made` is every issue Linear was asked for. */
function watcherOutside(t: TestContext, cases: Cases = {}) {
  const made: Record<string, unknown>[] = [];
  const states = (cases.states ?? ["Watching", "Awaiting Paperclip", "Awaiting Start"]).map(
    (name) => ({ id: `state:${name}`, name, type: "unstarted" }),
  );
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/chat.getPermalink"))
      return Response.json({
        ok: true,
        permalink: `https://example.slack.com/archives/${SOURCE}/p1`,
      });
    assert.equal(url.hostname, "api.linear.app", "nothing but Linear and Slack is asked");
    const { query, variables } = (await request.json()) as {
      query: string;
      variables: { input?: Record<string, unknown>; status?: string };
    };
    if (query.includes("issueCreate")) {
      if (cases.refuse) return cases.refuse();
      if (made.some((issue) => issue.id === variables.input!.id))
        return Response.json({ errors: [{ message: "Entity already exists" }] });
      made.push(variables.input!);
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: {
              ...issue,
              id: variables.input!.id,
              number: 2,
              url: "https://linear.app/example/issue/LEON-2",
              priority: 0,
              archivedAt: null,
              trashed: null,
              dueDate: null,
              state: states[0],
            },
          },
        },
      });
    }
    if (query.includes("teams(")) {
      return Response.json({
        data: { teams: { nodes: [{ id: "team-leon", states: { nodes: states } }] } },
      });
    }
    if (query.includes("project(id:")) return Response.json({ data: { project: WATCHER } });
    assert.ok(query.includes("projects("), query);
    assert.equal(variables.status, "Watcher");
    return Response.json({
      data: { projects: { nodes: [WATCHER], pageInfo: { hasNextPage: false, endCursor: null } } },
    });
  });
  const select = async (settings: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`${ORIGIN}/select`, {
        method: "POST",
        headers: { authorization: await feedWakerAuthorization(env.LINEAR_SYNC_ADMIN_TOKEN) },
        body: JSON.stringify(MUSE_RUN),
      }),
      { ...env, ...settings },
    );
  return { made, select };
}

test("a Watcher's new case is opened here, and is not handed back for slack22linear to open", async (t) => {
  // The sync that runs can be a build older than Linear's statuses. On 2026-12-08 it looked for a
  // status under a name Linear no longer had and gave every case up, saying so nowhere.
  const { made, select } = watcherOutside(t);
  const response = await select();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
  assert.equal(made.length, 1);
  assert.equal(made[0]!.teamId, "team-leon");
  assert.equal(made[0]!.projectId, WATCHER.id);
  assert.equal(made[0]!.stateId, "state:Awaiting Paperclip");
  assert.match(String(made[0]!.description), /Remind Leon to bring the tripod/);
});

test("a selection that is asked for again opens no second case", async (t) => {
  const { made, select } = watcherOutside(t);
  for (let asked = 0; asked < 3; asked++) {
    const response = await select();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  }
  assert.equal(made.length, 1);
});

test("the case opens in the status this Worker is told to use", async (t) => {
  const { made, select } = watcherOutside(t);
  assert.equal((await select({ PAPERCLIP_STATE: "Awaiting Start" })).status, 200);
  assert.equal(made[0]!.stateId, "state:Awaiting Start");
});

test("a case that could not be opened fails the selection, so that it is asked for again", async (t) => {
  // slack22linear tries a failed selection again. An answer of 200 with nothing in it would be the
  // end of the message.
  const refused = watcherOutside(t, {
    refuse: () => Response.json({ errors: [{ message: "Internal server error" }] }),
  });
  await assert.rejects(refused.select(), /Internal server error/);
  t.mock.restoreAll();
  const noStatus = watcherOutside(t, { states: ["Watching"] });
  await assert.rejects(noStatus.select(), /no Awaiting Paperclip status in LEON/);
  assert.equal(noStatus.made.length, 0);
});

/** What the root .env.schema gives an app: the plain values of the settings tagged for it. */
function given(app: string): Record<string, string> {
  const schema = readFileSync(new URL("../../../.env.schema", import.meta.url), "utf8");
  const settings: Record<string, string> = {};
  let tags: string[] = [];
  for (const line of schema.split("\n")) {
    const tag = /^#.*@tag\(([^)]*)\)/.exec(line);
    const setting = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (tag) tags = tag[1]!.split(",").map((name) => name.trim());
    else if (setting) {
      if (tags.includes(app)) settings[setting[1]!] = setting[2]!.replace(/^"(.*)"$/, "$1");
      tags = [];
    } else if (!line.startsWith("#")) tags = [];
  }
  return settings;
}

test("until slack22linear's deploy is released, a Watcher's case opens in a status the running sync wakes Paperclip for", () => {
  // The build that runs (2026-12-02) mentions Paperclip in a new issue's channel for Awaiting Start
  // and for a status under a name Linear no longer has. A case opened in Awaiting Paperclip would
  // get its channel and wake nobody. Delete this test together with the PAPERCLIP_STATE line in
  // .env.schema once slack22linear has been deployed.
  assert.equal(given("feedwaker").PAPERCLIP_STATE, "Awaiting Start");
  // The names the two Workers behind the same monitor must agree on are untouched by it.
  assert.equal(given("slack22linear").PAPERCLIP_STATE, undefined);
  assert.equal(given("autolinear").PAPERCLIP_STATE, undefined);
});
