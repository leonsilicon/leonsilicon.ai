import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { loadConfig, statusesInUse } from "@-/ai.leonsilicon.services.slack22linear";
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

/** The statuses slack22linear moves issues into, with the one new issues start in. */
const STATUSES = [
  "Awaiting Init",
  "Awaiting Date",
  "Awaiting Start",
  "Awaiting Paperclip",
  "Awaiting Leon",
  "Executing",
  "Watching",
];

interface Outside {
  /** Linear's webhooks, or what Linear answers when asked for them. */
  hooks?: { url: string; enabled: boolean }[] | (() => Response);
  /** The names of the team's statuses in Linear. */
  statuses?: string[];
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
      const states = (answers.statuses ?? STATUSES).map((name, at) => ({
        id: `state-${at}`,
        name,
        type: "backlog",
      }));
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

test("a status slack22linear moves issues into that Linear lacks fails the health check by name", async (t) => {
  // 2026-12-07: the team had no Awaiting Start, six issues never started, and every check passed.
  for (const gone of STATUSES.filter((name) => name !== "Awaiting Init")) {
    const { health } = outside(t, { statuses: STATUSES.filter((name) => name !== gone) });
    const { status, body } = await health();
    assert.equal(status, 503, gone);
    assert.deepEqual(body, {
      ok: false,
      ...well,
      statuses: `not in Linear: ${gone}`,
      webhook: "ok",
    });
    t.mock.restoreAll();
  }
});

test("every missing status is named, and statuses nothing moves an issue into are not asked for", async (t) => {
  const { health } = outside(t, {
    statuses: ["Awaiting Init", "Awaiting Leon", "Done", "Watching"],
  });
  const { body } = await health();
  assert.equal(
    body.statuses,
    "not in Linear: Awaiting Date, Awaiting Start, Executing, Awaiting Paperclip",
  );
  // Awaiting Clarification is a sidebar section and a status Leon is mentioned in, never a move.
  t.mock.restoreAll();
  assert.equal((await outside(t).health()).body.statuses, "ok");
});

test("the status new issues start in is answered for first, as before", async (t) => {
  const { health } = outside(t, { statuses: ["Awaiting Leon"] });
  const { status, body } = await health();
  assert.equal(status, 503);
  assert.equal(body.statuses, "not in Linear: Awaiting Init");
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

test("this Worker reads the same status names as slack22linear, so it asks Linear for the right ones", () => {
  // The health check stands in for slack22linear's own. A status renamed for one Worker alone in
  // .env.schema would have it ask for a name the sync no longer uses.
  const { SLACK_LEON_USER_ID, SLACK_PAPERCLIP_USER_ID } = env;
  const names = (app: string) =>
    statusesInUse(
      loadConfig({ SLACK_LEON_USER_ID, SLACK_PAPERCLIP_USER_ID, ...given(app) }),
    ).toSorted();
  assert.equal(given("autolinear").INTAKE_STATE, "Awaiting Init");
  assert.equal(given("slack22linear").SECTION_ORDER?.split(",").length, 8);
  assert.deepEqual(names("autolinear"), names("slack22linear"));
  assert.deepEqual(names("autolinear"), STATUSES.toSorted());
});
