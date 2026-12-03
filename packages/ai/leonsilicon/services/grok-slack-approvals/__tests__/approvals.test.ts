import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  isRecord,
  type GrokCard,
  type SlackMarker,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createHandler,
  httpAdmin,
  MatrixVerifier,
  Watcher,
  type WatcherStorage,
} from "@-/ai.leonsilicon.services.grokbot22zami";
import {
  ManualClock,
  createFakeUpstreams,
  dropReply,
  fakeOrigins,
  rateLimit,
  readFakeObject,
  readGoFixture,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import { GrokSlackApprovals } from "#approvals";
import { cardMessage, cardModal, readCard, submittedValues } from "#cards";
import {
  channel,
  click,
  buttonValue,
  dm,
  form,
  key,
  now,
  onePassword,
  owner,
  question,
  root,
  sampleValue,
  settings,
  signed,
  submit,
  viewId,
} from "#fixtures";
import { ApprovalState, type ApprovalSql } from "#state";
import { approvalMarkerType } from "#sweep";
import { approvalRoster, approvalSlack } from "#wire";

const version = async (request: Request) => {
  assert.equal(request.headers.get("authorization"), "Bearer offline");
  return request;
};

function setup(t: TestContext, ...cards: GrokCard[]) {
  const fake = createFakeUpstreams();
  fake.slack.addChannel("task", channel);
  const clock = new ManualClock(now);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql: ApprovalSql = {
    exec: (statement, ...values) => {
      const prepared = db.prepare(statement);
      if (statement.startsWith("SELECT")) {
        const rows = prepared.all(...values);
        return { toArray: () => rows };
      }
      prepared.run(...values);
      return { toArray: () => [] };
    },
    transaction: (run) => {
      db.exec("BEGIN");
      try {
        const value = run();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const pending: Promise<unknown>[] = [];
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const logs: unknown[] = [];
  const markerCalls: SlackMarker[] = [];
  let markerVisible = true;
  let gate = () => true;
  let requireActionVersion = false;
  const unavailableCards = new Set<string>();
  let taskDestination: ((channel: string, root: string) => Promise<boolean>) | undefined;
  let state = new ApprovalState(sql);
  const fetch = async (request: Request) => {
    await version(request);
    const body = await readFakeObject(request.clone());
    calls.push({
      path: new URL(request.url).pathname,
      body,
    });
    if (request.url.endsWith("/cards") && typeof body.exact === "string") {
      const exact = body.exact;
      if (unavailableCards.has(exact))
        return Response.json({ ok: true, cards: [], gone: [], exact, unavailable: [exact] });
      const response = await fake.fetch(request);
      if (!response.ok) return response;
      const result = (await response.json()) as { cards: GrokCard[] };
      return Response.json({
        ...result,
        cards: result.cards.filter(({ key }) => key === exact),
        exact,
      });
    }
    return fake.fetch(request);
  };
  const roster = approvalRoster({ origin: fakeOrigins.grok, token: "offline", fetch });
  const slack = approvalSlack({ origin: fakeOrigins.slack, token: "offline", fetch });
  const create = () =>
    new GrokSlackApprovals({
      settings,
      clock,
      state,
      roster,
      slack,
      markers: {
        async findMarker(marker) {
          markerCalls.push(marker);
          if (!markerVisible) return { uncertain: true };
          const match = fake.slack.messages.find(
            (msg) =>
              msg.channel === marker.channel &&
              !msg.thread_ts &&
              isRecord(msg.metadata) &&
              msg.metadata.event_type === approvalMarkerType &&
              isRecord(msg.metadata.event_payload) &&
              msg.metadata.event_payload.key === marker.key,
          );
          return match ? { ts: match.ts } : { missing: true };
        },
      },
      canWrite: async () => gate(),
      taskDestination,
      requireActionVersion,
      waitUntil: (work) => pending.push(work),
      report: (reason, fields) => logs.push({ reason, fields }),
    });
  let service = create();
  const rows = () =>
    ["approval", "interaction", "approval_meta"].flatMap((table) =>
      db.prepare(`SELECT * FROM ${table}`).all(),
    );
  for (const card of cards) fake.grok.cards.set(card.key, card);
  return {
    fake,
    clock,
    logs,
    calls,
    rows,
    markerCalls,
    get state() {
      return state;
    },
    history: (path: string) => calls.filter((call) => call.path === path).map((call) => call.body),
    restart() {
      state = new ApprovalState(sql);
      service = create();
    },
    markerVisible: (value: boolean) => (markerVisible = value),
    gate: (value: () => boolean) => (gate = value),
    taskDestination: (verify: typeof taskDestination) => {
      taskDestination = verify;
      service = create();
    },
    requireVersion: () => {
      requireActionVersion = true;
      service = create();
    },
    unavailableCards,
    click(ts: string, extra: Parameters<typeof click>[1] = {}) {
      const post =
        calls.findLast(
          (call) =>
            call.path === "/api/chat.update" &&
            call.body.ts === ts &&
            Array.isArray(call.body.blocks),
        ) ?? calls.find((call) => call.path === "/api/chat.postMessage");
      return click(ts, {
        ...extra,
        value: extra.value ?? buttonValue(post?.body.blocks, extra.name ?? "option_0"),
      });
    },
    tick: (activeUntil = 0) => service.tick({ activeUntil }),
    interact: (event: object, at = clock.now()) => service.interactivity(signed(event, at)),
    http: (request: Request) => service.interactivity(request),
    drain: async () => {
      while (pending.length) await Promise.all(pending.splice(0));
    },
    metadata: () => {
      const view = calls.findLast((request) => request.path === "/api/views.open")?.body.view;
      assert.ok(isRecord(view));
      return view.private_metadata;
    },
  };
}

test("a card on a newly shared task root moves to the verified owner DM across restart", async (t) => {
  const f = setup(t, question());
  let shared = false;
  f.taskDestination(async (destination, timestamp) => {
    assert.equal(destination, channel);
    assert.equal(timestamp, root);
    return !shared;
  });
  await f.tick();
  assert.equal(f.fake.slack.messages[0]?.channel, channel);
  shared = true;
  f.fake.grok.cards.set(key, question({ title: "New private content" }));
  f.restart();
  await f.tick();
  await f.tick();
  assert.equal(f.history("/api/chat.update").length, 0);
  assert.equal(f.fake.slack.messages[1]?.channel.startsWith("D"), true);
});

test("a typed Slack rejection retries the card after reopening", async (t) => {
  const f = setup(t, question());
  f.fake.slack.faults.inject(
    (request) => request.url.endsWith("/chat.postMessage"),
    () => Response.json({ ok: false, error: "missing_scope" }),
  );
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 0);
  f.restart();
  f.clock.advance(60_000);
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 1);
  assert.equal(f.markerCalls.length, 0);
});

test("manual absence resolution is pinned to the exact parked approval post", async (t) => {
  const f = setup(t, question());
  f.fake.slack.faults.inject((request) => request.url.endsWith("/chat.postMessage"), dropReply);
  await f.tick();
  f.restart();
  const [parked] = f.state.inspectEffects();
  assert.equal(parked.phase, "parked");
  const input = {
    kind: "post",
    key,
    revision: parked.revision,
    startedAt: parked.startedAt,
    ts: null,
  } as const;
  assert.equal(f.state.resolveEffect({ ...input, revision: parked.revision - 1 }, now), false);
  assert.equal(f.state.resolveEffect(input, now), true);
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 1);
  assert.equal(f.state.resolveEffect(input, now), false);
});

test("a lost final approval gate and a proven pre-provider failure keep an acknowledged click ready", async (t) => {
  const f = setup(t, question());
  await f.tick();
  let reads = 0;
  f.gate(() => {
    if (++reads === 3) throw new Error("gate RPC lost");
    return true;
  });
  assert.equal((await f.interact(f.click(f.fake.slack.messages[0].ts))).status, 200);
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 0);
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/cards/answer"),
    () => Response.json({ ok: false, notAttempted: true }),
  );
  f.clock.advance(4_100);
  f.restart();
  await f.tick();
  assert.equal(f.history("/cards/answer").length, 1);
  f.clock.advance(4_100);
  f.restart();
  await f.tick();
  await f.tick();
  assert.equal(f.history("/cards/answer").length, 2);
  assert.equal(
    f.history("/cards/answer")[0].interactionId,
    f.history("/cards/answer")[1].interactionId,
  );
});

test("an unchanged presentation cannot authorize a changed provider action version", async (t) => {
  const previous = question({ actionVersion: "a".repeat(64) });
  const f = setup(t, previous);
  f.requireVersion();
  await f.tick();
  const click = f.click(f.fake.slack.messages[0].ts);
  f.fake.grok.cards.set(key, { ...previous, actionVersion: "b".repeat(64) });
  f.restart();
  assert.equal((await f.interact(click)).status, 200);
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 0);
});

test("an unavailable exact card answer backs off independently of another acknowledged answer", async (t) => {
  const first = question({ actionVersion: "a".repeat(64) });
  const second = question({ key: "healthy-bot/2", actionVersion: "b".repeat(64) });
  const f = setup(t, first, second);
  f.requireVersion();
  await f.tick();
  for (const row of f.state.snapshot(now)) {
    assert.equal(
      f.state.reserve(
        row.key,
        row.key,
        {
          kind: "option",
          option: "o0",
          slot: 0,
          channel: row.channel,
          ts: row.ts,
          digest: row.digest,
        },
        now,
      ).state,
      "ready",
    );
  }
  f.unavailableCards.add(first.key);
  f.restart();
  await f.tick();
  assert.deepEqual(
    f.history("/cards/answer").map(({ key }) => key),
    [second.key],
  );
  f.unavailableCards.clear();
  f.clock.advance(4_100);
  await f.tick();
  assert.deepEqual(
    f.history("/cards/answer").map(({ key }) => key),
    [second.key, first.key],
  );
});

test("Go card text, choices, Toronto expiry, escaping and form field mapping", async () => {
  // The text fixture has no approval section. Use its decimal Slack timestamp golden too.
  const golden = (await readGoFixture("grokText")) as { iso: { ms: number; slackTs: string }[] };
  const ts = golden.iso.find((row) => row.slackTs === root)?.slackTs ?? golden.iso[0].slackTs;
  const pending = cardMessage(
    question({
      title: "Ping <!channel> and <@U0SOMEONE1>",
      lines: ["<https://evil.test|click>"],
      code: "a ``` b",
      expires_at: Date.UTC(2026, 10, 30, 15, 13),
      slack: { channel, thread_ts: ts },
    }),
    owner,
  );
  const rendered = JSON.stringify(pending);
  assert.match(rendered, /Grok task bot/);
  assert.ok(rendered.includes(`<@${owner}> it's waiting for you`));
  assert.ok(
    rendered.includes(`/archives/${channel}/p${ts.replace(".", "")}|its Slack conversation`),
  );
  assert.match(rendered, /Expires 10:13 a\.m\. Toronto time/);
  assert.match(rendered, /&lt;!channel&gt;/);
  assert.doesNotMatch(rendered, /<!channel>|<@U0SOMEONE1>|<https:\/\/evil/);
  assert.equal(rendered.match(/```/g)?.length, 2);
  assert.match(
    rendered,
    /grok_bot_card_option_0.*Ask 1Password again|Ask 1Password again.*grok_bot_card_option_0/,
  );

  const closed = JSON.stringify(cardMessage(question(), "", "The bot was deleted"));
  assert.match(closed, /⚪ The bot was deleted/);
  assert.doesNotMatch(closed, /grok_bot_card_option|it's waiting for you/);
  const verified = readCard(
    form({
      fields: [
        { key: "region", label: "Region", optional: true, choices: [{ label: "EU", value: "1" }] },
        {
          key: "tags",
          label: "Tags",
          optional: true,
          multiple: true,
          choices: [
            { label: "A", value: "0" },
            { label: "B", value: "1" },
          ],
        },
        { key: "user", label: "Username", initial: "leon" },
        { key: "value", label: "Secret", multiline: true, secret: true, initial: sampleValue },
      ],
    }),
  );
  assert.ok(verified);
  const modal = cardModal(verified, "opener");
  assert.ok(typeof modal.private_metadata === "string");
  assert.deepEqual(JSON.parse(modal.private_metadata), {
    f: ["region", "tags", "user", "value"],
    k: key,
    i: "opener",
  });
  assert.match(JSON.stringify(modal), /static_select.*multi_static_select.*"initial_value":"leon"/);
  assert.doesNotMatch(JSON.stringify(modal), new RegExp(sampleValue));
  const values = submittedValues(verified, {
    values: {
      f0: { v: { selected_option: { value: "1" } } },
      f1: { v: { selected_options: [{ value: "0" }, { value: "1" }] } },
      f2: { v: { value: null } },
      f3: { v: { value: sampleValue } },
    },
  });
  assert.deepEqual(values, { region: "1", tags: "0\n1", value: sampleValue });
});

test("signed HTTP refuses forged, stale, oversized, wrong actor, channel, app, workspace and choice callbacks", async (t) => {
  const f = setup(t, question());
  await f.tick();
  const ts = f.fake.slack.messages[0].ts;
  const event = f.click(ts);
  assert.equal(
    (await f.http(signed(event, now, undefined, { "x-slack-signature": "v0=" + "0".repeat(64) })))
      .status,
    401,
  );
  const legitimate = signed(event);
  const mutated = (await legitimate.text()) + "&extra=%2B";
  assert.equal(
    (
      await f.http(
        new Request(legitimate.url, { method: "POST", headers: legitimate.headers, body: mutated }),
      )
    ).status,
    401,
  );
  assert.equal((await f.interact(event, now - 300_001)).status, 401);
  assert.equal((await f.interact(event, now + 301_000)).status, 401);
  assert.equal((await f.http(signed("payload=" + "a".repeat(256 * 1024)))).status, 413);
  assert.equal((await f.http(signed("payload=%7b%7d&payload=%7b%7d"))).status, 400);
  assert.equal((await f.interact({ ...event, user: { id: "U0SOMEONE01" } })).status, 403);
  assert.equal((await f.interact({ ...event, team: { id: "T0OTHER01" } })).status, 403);
  assert.equal((await f.interact({ ...event, api_app_id: "A0OTHER01" })).status, 403);
  assert.equal((await f.interact(f.click("1796020000.000101"))).status, 403);
  assert.equal((await f.interact(f.click(ts, { channel: dm }))).status, 403);
  assert.equal(
    (await f.interact(f.click(ts, { value: JSON.stringify({ k: key, o: "dismiss" }) }))).status,
    403,
  );
  assert.equal((await f.interact(f.click(ts, { name: "link_0", value: key }))).status, 200);
  await f.drain();
  assert.deepEqual(f.history("/cards/answer"), []);
  assert.equal(f.state.status().waiting, 1);
});

test("Go top-level task channel, one ping, exact DM fallback and same-post updates across reopen", async (t) => {
  const fallback = question({
    key: "agent-1/task-private",
    slack: { channel: "C0MISSING01", thread_ts: root },
    title: "Private task",
  });
  const other = question({ key: "agent-1/dm", slack: undefined, bot: "Instagram Bot" });
  const f = setup(t, question(), fallback, other);
  await f.tick();
  const posts = f.history("/api/chat.postMessage");
  assert.deepEqual(
    posts.map((post) => post.channel),
    [channel, "C0MISSING01", dm, dm],
  );
  assert.ok(posts.every((post) => post.thread_ts === undefined));
  assert.equal(posts[0].text, "Grok Bot needs you: How should I sign in to Google?");
  assert.match(JSON.stringify(posts[0].blocks), /<@U0LEON00001> it's waiting for you/);
  assert.match(JSON.stringify(posts[3].blocks), /Instagram Bot/);
  assert.equal(f.history("/api/conversations.open").length, 1);
  f.restart();
  await f.tick();
  assert.deepEqual(
    new Set(f.history("/cards").at(-1)?.track as string[]),
    new Set([fallback.key, other.key, key]),
  );
  assert.equal(f.history("/api/chat.postMessage").length, 4);
  f.fake.grok.cards.set(key, question({ title: "An edited question" }));
  await f.tick();
  const [edit] = f.history("/api/chat.update");
  assert.equal(edit.ts, f.fake.slack.messages[0].ts);
  assert.match(JSON.stringify(edit), /An edited question/);
  assert.doesNotMatch(JSON.stringify(edit), /<@U0LEON00001>/);
  assert.equal(f.fake.slack.messages.length, 3);
});

test("Go age, terminal rewrite, deleted bot, expiry and 24-hour closed record retention", async (t) => {
  const old = question({ key: "agent-1/old", asked_at: now - 13 * 3_600_000 });
  const expired = question({ key: "agent-1/expires", expires_at: now + 5_000 });
  const gone = question({ key: "agent-1/gone" });
  const finished = question({ key: "agent-1/done", state: "done", outcome: "Skipped" });
  const f = setup(t, question(), old, expired, gone, finished);
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 3);
  // Missing alone is not a closure unless the roster reports gone, or the expiry grace elapsed.
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/cards"),
    () => Response.json({ ok: true, cards: [], gone: [], hot: false }),
  );
  await f.tick();
  assert.equal(f.history("/api/chat.update").length, 0);
  f.fake.grok.cards.set(key, question({ state: "done", outcome: "Answered: Ask 1Password again" }));
  f.fake.grok.cards.delete(gone.key);
  f.fake.grok.cards.delete(expired.key);
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/cards"),
    () =>
      Response.json({
        ok: true,
        cards: [f.fake.grok.cards.get(key)],
        gone: [gone.key],
        hot: false,
      }),
  );
  f.clock.advance(66_000);
  await f.tick();
  const updates = f.history("/api/chat.update");
  assert.equal(updates.length, 3);
  const blocks = JSON.stringify(updates);
  for (const ended of ["✅ Answered: Ask 1Password again", "⚪ The bot was deleted", "⚪ Expired"])
    assert.ok(blocks.includes(ended));
  assert.doesNotMatch(blocks, /<@U0LEON00001>|grok_bot_card_option/);
  assert.equal(f.rows().filter((row) => row.phase === "closed").length, 3);
  assert.ok(
    f
      .rows()
      .filter((row) => row.phase === "closed")
      .every((row) => JSON.parse(String(row.value)).card === null),
  );
  f.clock.advance(24 * 3_600_000 + 1);
  await f.tick();
  assert.equal(f.rows().filter((row) => row.phase === "closed").length, 0);
  assert.equal(f.fake.slack.messages.length, 3);
});

test("Go option ACK does not wait for the roster, concurrent and restarted retries answer once", async (t) => {
  const f = setup(t, question());
  await f.tick();
  const message = f.fake.slack.messages[0];
  const { promise, resolve } = Promise.withResolvers<void>();
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    async (_req, response) => {
      await promise;
      return response!;
    },
    { phase: "after" },
  );
  const event = f.click(message.ts);
  const started = performance.now();
  try {
    const responses = await Promise.all([f.interact(event), f.interact(event)]);
    assert.ok(performance.now() - started < 1_000);
    assert.deepEqual(
      responses.map(({ status }) => status),
      [200, 200],
    );
  } finally {
    resolve();
  }
  await f.drain();
  f.restart();
  f.clock.advance(4_000);
  assert.equal((await f.interact(event)).status, 200);
  await f.drain();
  await f.tick();
  assert.equal(f.history("/cards/answer").length, 1);
  assert.equal(f.history("/cards/answer")[0].option, "o0");
  assert.equal(f.history("/api/chat.update").length, 1);
  assert.equal(f.history("/api/chat.update")[0].ts, message.ts);
  assert.doesNotMatch(JSON.stringify(f.history("/api/chat.update")), /action_id|<@U0LEON00001>/);
});

test("Go refusal is ephemeral in the card channel and a fresh fence suppresses the reserved effect", async (t) => {
  const f = setup(t, question());
  await f.tick();
  const { ts } = f.fake.slack.messages[0];
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    () => Response.json({ ok: false, error: "That question is closed." }),
  );
  assert.equal((await f.interact(f.click(ts))).status, 200);
  await f.drain();
  const notes = f.history("/api/chat.postEphemeral");
  assert.deepEqual(notes, [
    { channel, user: owner, text: "Grok Bot didn't take that: That question is closed." },
  ]);
  assert.equal(f.state.status().waiting, 1);
  let checked = 0;
  f.gate(() => checked++ === 0);
  await f.interact(f.click(ts, { actionTs: "1796050002.000100" }));
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 1);
  assert.equal(f.history("/api/chat.postEphemeral").length, 1);
});

test("Go fast views.open and typed refusal, exact view receipt, fresh retry and no echoed submission", async (t) => {
  const f = setup(t, form());
  await f.tick();
  const opened = f.click(f.fake.slack.messages[0].ts, { name: "open" });
  const start = performance.now();
  assert.equal((await f.interact(opened)).status, 200);
  await f.drain();
  assert.ok(performance.now() - start < 1_000);
  await f.interact(opened);
  await f.drain();
  assert.equal(f.history("/api/views.open").length, 1);
  const metadata = f.metadata();
  assert.equal((await f.interact(submit(metadata, { id: "V000BAD01" }))).status, 403);
  assert.equal((await f.interact(submit(String(metadata).replace("value", "bogus")))).status, 403);
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    () => Response.json({ ok: false, error: "Type the value first." }),
  );
  const refused = submit(metadata, { trigger: "submit.1", value: "x" });
  const response = await f.interact(refused);
  assert.deepEqual(await response.json(), {
    response_action: "errors",
    errors: { f0: "Grok Bot didn't take that: Type the value first." },
  });
  assert.deepEqual(await (await f.interact(refused)).json(), {
    response_action: "errors",
    errors: { f0: "Grok Bot didn't take that: Type the value first." },
  });
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    () => {
      f.fake.grok.cards.set(key, form({ state: "done", title: sampleValue, outcome: sampleValue }));
      return Response.json({ ok: true, done: true, outcome: sampleValue });
    },
  );
  const accepted = submit(metadata, { trigger: "submit.2" });
  assert.equal(await (await f.interact(accepted)).text(), "");
  await f.drain();
  await f.tick();
  const write = f.history("/cards/answer").at(-1);
  assert.match(String(write?.expectedAction), /^[a-f0-9]{64}$/);
  assert.match(String(write?.interactionId), /^[a-f0-9]{64}$/);
  const { expectedAction: _digest, interactionId: _id, ...action } = write ?? {};
  assert.deepEqual(action, {
    key,
    option: "submit",
    values: { value: sampleValue },
  });
  assert.match(JSON.stringify(f.history("/api/chat.update")), /Sent from Slack/);
  assert.doesNotMatch(
    JSON.stringify([f.calls.filter((item) => item.path !== "/cards/answer"), f.rows(), f.logs]),
    new RegExp(sampleValue),
  );
});

test("Go slow form acknowledges at 2.3 seconds, then only Leon sees a safe delayed note", async (t) => {
  const f = setup(t, form());
  await f.tick();
  await f.interact(f.click(f.fake.slack.messages[0].ts, { name: "open" }));
  await f.drain();
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    async () => {
      await setTimeout(2_500);
      return Response.json({ ok: false, error: "Refused answer " + sampleValue });
    },
  );
  const start = performance.now();
  const event = submit(f.metadata(), { id: viewId });
  const response = await f.interact(event);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 2_250 && elapsed < 2_900, `ack took ${elapsed} ms`);
  assert.equal(await response.text(), "");
  assert.equal(f.history("/api/chat.postEphemeral").length, 0);
  await f.drain();
  assert.equal(f.history("/api/chat.postEphemeral")[0].user, owner);
  assert.equal(f.history("/api/chat.postEphemeral")[0].channel, channel);
  assert.equal(f.state.status().waiting, 1);
  assert.doesNotMatch(
    JSON.stringify([f.calls.filter((item) => item.path !== "/cards/answer"), f.rows(), f.logs]),
    new RegExp(sampleValue),
  );
});

test("ambiguous Slack post parks on missing readback, then reconciles the exact original message", async (t) => {
  const f = setup(t, question());
  f.fake.slack.faults.inject((request) => request.url.endsWith("/chat.postMessage"), dropReply, {
    phase: "after",
  });
  f.markerVisible(false);
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 1);
  f.restart();
  f.clock.advance(4_000);
  await f.tick();
  assert.equal(f.state.status().unresolved, 1);
  assert.equal(f.history("/api/conversations.open").length, 0);
  f.markerVisible(true);
  f.clock.advance(60_000);
  await f.tick();
  assert.equal(f.state.status().waiting, 1);
  assert.equal(f.state.status().unresolved, 0);
  assert.equal(f.history("/api/chat.postMessage").length, 1);
  assert.equal(f.markerCalls.at(-1)?.channel, channel);
  assert.equal(f.markerCalls.at(-1)?.threadTs, undefined);
  assert.equal(f.markerCalls.at(-1)?.since, "1796050000.000000");
  const marker = f.fake.slack.messages[0].metadata as { event_payload: { key: string } };
  assert.equal(marker.event_payload.key, f.markerCalls.at(-1)?.key);
});

test("only confirmed rate-limit rejection can retry a post; an unrelated card still gets through", async (t) => {
  const f = setup(t, question(), question({ key: "agent-1/other" }));
  f.fake.slack.faults.inject(
    (request) => request.url.endsWith("/chat.postMessage"),
    rateLimit("30"),
  );
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 1);
  f.clock.advance(29_000);
  await f.tick();
  assert.equal(f.history("/api/chat.postMessage").length, 2);
  f.clock.advance(1_000);
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 2);
});

test("unknown answer stays quarantined even after a fresh pending read", async (t) => {
  const f = setup(t, form());
  await f.tick();
  const { ts } = f.fake.slack.messages[0];
  await f.interact(f.click(ts, { name: "open" }));
  await f.drain();
  const lost = submit(f.metadata());
  f.fake.grok.faults.inject((request) => request.url.endsWith("/answer"), dropReply);
  await f.interact(lost);
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 1);
  f.restart();
  await f.interact(lost);
  assert.equal(f.state.status().unresolved, 1);
  f.clock.advance(180_000);
  await f.tick();
  assert.equal(f.state.status().unresolved, 1);
  await f.interact(lost);
  assert.equal(f.history("/cards/answer").length, 1);
  await f.interact(f.click(ts, { name: "open", actionTs: "1796050181.000010" }));
  await f.drain();
  assert.equal(f.history("/api/views.open").length, 1);
  await f.interact(submit(f.metadata(), { trigger: "submit.after.readback" }));
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 1);
});

test("1Password fixture reaches the existing fake-backed Zami/OpenID flow and is absent from Slack", async (t) => {
  const card = onePassword();
  const f = setup(t, card, question());
  await f.tick();
  assert.equal(f.fake.slack.messages.length, 1);
  assert.doesNotMatch(
    JSON.stringify([f.calls, f.rows(), f.logs]),
    /request-1|grant-brokered-access/,
  );
  const data = new Map<string, unknown>();
  const storage: WatcherStorage = {
    async get<T>(id: string) {
      return structuredClone(data.get(id)) as T | undefined;
    },
    async put<T>(id: string, value: T) {
      data.set(id, structuredClone(value));
    },
  };
  const admin = httpAdmin(fakeOrigins.grok, "offline", f.fake.fetch);
  const watcher = new Watcher(storage, admin, {
    now: f.clock.now.bind(f.clock),
    push: async () => ({ sent: 0, dead: [], errors: [] }),
    log: () => {},
  });
  const verifier = new MatrixVerifier({
    federation: "https://matrix.invalid",
    user: "@leon:matrix.invalid",
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(
        url.origin + url.pathname,
        "https://matrix.invalid/_matrix/federation/v1/openid/userinfo",
      );
      return Response.json({
        sub:
          url.searchParams.get("access_token") === "offline-owner"
            ? "@leon:matrix.invalid"
            : "@other:matrix.invalid",
      });
    },
  });
  const zami = createHandler(watcher, verifier);
  const list = (token: string) =>
    zami(
      new Request("https://zami.invalid/zami/requests", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: "{}",
      }),
    );
  assert.equal((await list("offline-other")).status, 401);
  const response = await list("offline-owner");
  assert.equal(response.status, 200);
  const result = (await response.json()) as { requests: { key: string; app_link: string }[] };
  assert.deepEqual(
    result.requests.map(({ key, app_link }) => ({ key, app_link })),
    [
      {
        key: card.key,
        app_link: card.onepassword?.app_link,
      },
    ],
  );
});

test("an option reserved before ACK survives a restart and is claimed once", async (t) => {
  const f = setup(t, question());
  await f.tick();
  const { ts } = f.fake.slack.messages[0];
  const row = f.state.snapshot(now)[0];
  assert.equal(
    f.state.reserve(
      "durable-option",
      key,
      {
        kind: "option",
        channel,
        ts,
        slot: 0,
        option: "o0",
        digest: row.digest,
      },
      now,
    ).state,
    "ready",
  );
  f.restart();
  await f.tick();
  await f.tick();
  assert.equal(f.history("/cards/answer").length, 1);
  assert.equal(f.history("/cards/answer")[0].interactionId, "durable-option");
});

test("a post-submission title change cannot authorize another answer from the sanitized display", async (t) => {
  const f = setup(t, form());
  await f.tick();
  await f.interact(f.click(f.fake.slack.messages[0].ts, { name: "open" }));
  await f.drain();
  f.fake.grok.faults.inject(
    (request) => request.url.endsWith("/answer"),
    () => Response.json({ ok: false, error: "Type the value first." }),
  );
  const metadata = f.metadata();
  await f.interact(submit(metadata, { trigger: "first-typed" }));
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 1);
  f.fake.grok.cards.set(key, form({ title: "A different approval under the same key" }));
  await f.tick();
  const response = await f.interact(submit(metadata, { trigger: "stale-typed" }));
  assert.equal((await response.json()).response_action, "errors");
  await f.drain();
  assert.equal(f.history("/cards/answer").length, 1);
});
