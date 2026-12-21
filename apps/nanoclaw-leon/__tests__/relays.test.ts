import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CodexRelay } from "#agent-threads";
import { museAppProblem, MuseService, operationId } from "#muse";
import { Slack22OrcaService } from "#slack22orca";
import type { SlackApiResponse, SlackWebClient } from "#slack-client";
import { config as testConfig } from "./fixtures.ts";

const DAY = 86_400;
const nowSec = () => Date.now() / 1000;
const ts = (at: number) => at.toFixed(6);

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "relays-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function slackStub(answer: (text: string, n: number) => SlackApiResponse = () => ({ ok: true })) {
  const posts: { channel: string; thread_ts?: string; text: string }[] = [];
  const client = {
    token: "xoxb-test",
    postMessage: async (params: { channel: string; thread_ts?: string; text: string }) => {
      posts.push(params);
      return { ts: "1.000001", ...answer(params.text, posts.length) };
    },
    call: async () => ({ ok: true }),
    authTest: async () => ({ userId: "UBOT", botId: "BBOT", teamId: "T1" }),
  };
  return { posts, client: client as unknown as SlackWebClient };
}

// ── Muse ─────────────────────────────────────────────────────────────────────────────────────

/** muse-mcp as the plugin sees it: sessions that end, a link that may be down, and one chat. */
function fakeMuse(t: TestContext) {
  const state = {
    paired: true,
    session: 1,
    sent: [] as { chat: string; text: string }[],
    messages: [] as { id: string; role: string; text: string }[],
    calls: [] as string[],
  };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      method: string;
      params: { name: string; arguments: Record<string, string> };
    };
    const answer = (value: unknown) =>
      Response.json({
        result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false },
      });
    if (body.method === "initialize") {
      return new Response('{"result":{}}', { headers: { "mcp-session-id": `s${state.session}` } });
    }
    const session = new Headers(init.headers).get("mcp-session-id");
    if (session !== `s${state.session}`) return new Response("Session not found", { status: 404 });
    const { name, arguments: args } = body.params;
    state.calls.push(name);
    if (name === "muse_link_status") {
      return answer({ ok: true, paired: state.paired, vm_fetch_status: state.paired ? 200 : null });
    }
    if (!state.paired) return answer({ ok: false, error: "not paired" });
    if (name === "muse_directory_get")
      return answer({ ok: true, found: true, chat: {}, entry: {} });
    if (name === "muse_directory_set") return answer({ ok: true });
    if (name === "muse_chat_exists") return answer({ ok: true, exists: state.sent.length > 0 });
    if (name === "muse_chat_send") {
      state.sent.push({ chat: args.chat!, text: args.text! });
      const id = `u${state.sent.length}`;
      state.messages.push({ id, role: "user", text: args.text! });
      return answer({ ok: true, session_id: args.chat, message_id: id });
    }
    return answer({ ok: false, error: `unexpected ${name}` });
  });
  return state;
}

function museService(t: TestContext, dataDir: string, slack = slackStub()) {
  const logs: string[] = [];
  const muse = new MuseService({
    config: testConfig(dataDir, {
      museMcpUrl: "http://muse.test/mcp",
      museMcpSecret: "x".repeat(32),
    }),
    slack: slack.client,
    getActiveTurn: () => undefined,
    log: (_level, message) => logs.push(message),
  });
  t.after(() => muse.stop());
  const inner = muse as unknown as {
    pollTick(): Promise<void>;
    db: DatabaseSync;
    linkDown: { askAt: number } | null;
    mcp: { ensureRegistered(id: string): Promise<void>; history(id: string): Promise<unknown> };
  };
  // The directory and the history have parsers with tests of their own.
  t.mock.method(inner.mcp, "ensureRegistered", async () => {});
  return { muse, inner, logs, slack };
}

function handoff(db: DatabaseSync, request: string): string {
  const id = operationId("T1", "C1", request);
  db.prepare(
    "INSERT INTO handoffs(id, team, channel, request, root, actor, busy, polled, changed, next_poll) VALUES (?, 'T1', 'C1', ?, ?, 'UOWNER', 0, 0, ?, 1e12)",
  ).run(id, request, request, nowSec());
  return id;
}

const queue = (db: DatabaseSync, id: string, at: string, text: string, queuedAt = nowSec()) =>
  db
    .prepare(
      "INSERT INTO inbound(handoff_id, ts, text, attempted, due, queued_at) VALUES (?, ?, ?, 0, 0, ?)",
    )
    .run(id, at, text, queuedAt);

test("Muse: a session the daemon ended is renewed, and the message goes out once", async (t) => {
  const muse = fakeMuse(t);
  const { inner } = museService(t, tempDir(t));
  const first = ts(nowSec() - 60);
  const id = handoff(inner.db, first);
  queue(inner.db, id, first, "one");
  await inner.pollTick();
  assert.equal(muse.sent.length, 1);
  muse.session = 2;
  queue(inner.db, id, ts(nowSec()), "two");
  await inner.pollTick();
  assert.equal(muse.sent.length, 2);
  assert.match(muse.sent[1]!.text, /two$/);
});

test("Muse: while the link is down nothing is tried but the link, and all goes out in order once it is back", async (t) => {
  const muse = fakeMuse(t);
  muse.paired = false;
  const { inner, logs } = museService(t, tempDir(t));
  const first = ts(nowSec() - 60);
  const id = handoff(inner.db, first);
  queue(inner.db, id, first, "one");
  queue(inner.db, id, ts(nowSec() - 30), "two");
  for (let n = 0; n < 5; n++) await inner.pollTick();
  assert.equal(muse.sent.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /Muse is out of reach \(not paired\)/);
  const asked = muse.calls.length;
  await inner.pollTick();
  assert.equal(muse.calls.length, asked);

  muse.paired = true;
  inner.linkDown!.askAt = 0;
  await inner.pollTick();
  await inner.pollTick();
  assert.deepEqual(
    muse.sent.map(({ text }) => text.split("\n").at(-1)),
    ["one", "two"],
  );
});

test("Muse: a message that waited a day is given up with one notice, and a new one still opens the chat", async (t) => {
  const muse = fakeMuse(t);
  muse.paired = false;
  const { inner, slack } = museService(t, tempDir(t));
  const first = ts(nowSec() - 2 * DAY);
  const id = handoff(inner.db, first);
  queue(inner.db, id, first, "old", nowSec() - 2 * DAY);
  await inner.pollTick();
  await inner.pollTick();
  assert.equal(slack.posts.length, 1);
  assert.match(slack.posts[0]!.text, /will not be sent any more/);
  assert.equal(slack.posts[0]!.thread_ts, first);

  muse.paired = true;
  queue(inner.db, id, ts(nowSec()), "new");
  if (inner.linkDown) inner.linkDown.askAt = 0;
  await inner.pollTick();
  assert.equal(muse.sent.length, 1);
  assert.match(muse.sent[0]!.text, /new$/);
});

test("Muse: what piled up before this version is retired without a notice, and kept on record", (t) => {
  const dataDir = tempDir(t);
  const before = museService(t, dataDir);
  const id = handoff(before.inner.db, ts(nowSec() - 5 * DAY));
  queue(before.inner.db, id, ts(nowSec() - 5 * DAY), "stale");
  queue(before.inner.db, id, ts(nowSec() - 60), "fresh");
  for (const column of ["failures", "gave_up", "queued_at"]) {
    before.inner.db.exec(`ALTER TABLE inbound DROP COLUMN ${column}`);
  }
  before.muse.stop();
  const after = museService(t, dataDir);
  assert.deepEqual(
    after.inner.db
      .prepare("SELECT text, gave_up FROM inbound ORDER BY ts")
      .all()
      .map((row) => ({ ...row })),
    [
      { text: "stale", gave_up: 1 },
      { text: "fresh", gave_up: 0 },
    ],
  );
  assert.equal(after.slack.posts.length, 0);
  assert.match(after.logs.join(), /1 message\(s\) from before today/);
});

test("Muse: an answer Slack does not take is posted by a later poll, once", async (t) => {
  const muse = fakeMuse(t);
  const slack = slackStub((_text, n) =>
    n === 1 ? { ok: false, error: "ratelimited" } : { ok: true },
  );
  const { inner } = museService(t, tempDir(t), slack);
  const first = ts(nowSec() - 60);
  const id = handoff(inner.db, first);
  queue(inner.db, id, first, "question");
  await inner.pollTick();
  t.mock.method(inner.mcp, "history", async () => ({
    messages: [...muse.messages, { id: "a1", role: "assistant", text: "the answer" }],
    full: false,
    busy: false,
  }));
  for (let n = 0; n < 3; n++) {
    inner.db.exec("UPDATE handoffs SET next_poll = 0");
    await inner.pollTick();
  }
  assert.equal(slack.posts.length, 2);
  assert.ok(slack.posts.every(({ text }) => text.includes("the answer")));
});

// ── Orca ─────────────────────────────────────────────────────────────────────────────────────

/** An `orca` that writes down its arguments and answers from `answers.json`, by command. */
function fakeOrca(dir: string) {
  const cli = path.join(dir, "orca");
  const answers = path.join(dir, "answers.json");
  const calls = path.join(dir, "calls.jsonl");
  writeFileSync(calls, "");
  writeFileSync(
    cli,
    `#!${process.execPath}
const fs = require("node:fs"); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const all = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"));
const answer = all[args.slice(0, 2).join(" ")];
process.stdout.write(typeof answer === "string" ? answer : JSON.stringify(answer));
process.exit(answer && answer.ok === false ? 1 : 0);
`,
  );
  chmodSync(cli, 0o755);
  return {
    cli,
    answer: (value: Record<string, unknown>) => writeFileSync(answers, JSON.stringify(value)),
    calls: () =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  };
}

function orcaService(t: TestContext, slack = slackStub()) {
  const dir = tempDir(t);
  const orca = fakeOrca(dir);
  const logs: string[] = [];
  const service = new Slack22OrcaService({
    config: testConfig(dir, { slack22orcaDeviceCli: orca.cli, slack22orcaCloudCli: orca.cli }),
    slack: slack.client,
    getActiveTurn: () => undefined,
    log: (_level, message) => logs.push(message),
  });
  t.after(() => service.stop());
  const { db } = service as unknown as { db: DatabaseSync };
  const job = (id: string, fields: Record<string, string | number> = {}) => {
    const row = {
      id,
      team: "T1",
      channel: "C1",
      thread_ts: "1797800000.000100",
      message_ts: id,
      actor: "UOWNER",
      state: "reading",
      repo: "leonsilicon.ai",
      target: "macbook",
      host: "macbook",
      session: `session-${id}`,
      ...fields,
    };
    db.prepare(
      `INSERT INTO jobs(${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
        .map(() => "?")
        .join(", ")})`,
    ).run(...Object.values(row));
  };
  const due = () =>
    db.exec("UPDATE jobs SET due = 0; UPDATE outbox SET due = 0; UPDATE inbox SET due = 0");
  return { service, db, job, orca, slack, logs, due };
}

const said = (...texts: string[]) => ({
  ok: true,
  result: {
    limited: texts.length >= 60,
    entries: texts.map((text) => ({ kind: "message", role: "assistant", text })),
    state: "working",
  },
});

test("Orca: a transcript longer than its window is posted once, new messages only", async (t) => {
  const { service, job, orca, slack, due } = orcaService(t);
  job("a");
  const all = Array.from({ length: 70 }, (_, n) => `message ${n}`);
  orca.answer({ "agent read": said(...all.slice(0, 59)) });
  await service.tick();
  for (const end of [62, 66, 70]) {
    orca.answer({ "agent read": said(...all.slice(end - 60, end)) });
    due();
    await service.tick();
  }
  for (let n = 0; n < 10; n++) {
    due();
    await service.tick();
  }
  assert.deepEqual(
    slack.posts.map(({ text }) => text.replace("Orca\n", "")),
    all,
  );
});

test("Orca: one job's broken answer does not stop the others", async (t) => {
  const { service, job, orca, slack, logs } = orcaService(t);
  job("a", { previous_json: "not json" });
  job("b");
  orca.answer({ "agent read": said("hello") });
  await service.tick();
  assert.deepEqual(
    slack.posts.map(({ text }) => text),
    ["Orca\nhello"],
  );
  assert.match(logs.join(), /job a failed a step/);
});

test("Orca: messages keep their order when Slack is busy, and one it refuses is not tried for ever", async (t) => {
  const answers: SlackApiResponse[] = [{ ok: false, error: "ratelimited", retryAfter: "1" }];
  const slack = slackStub((text) =>
    text.endsWith("two") ? { ok: false, error: "is_archived" } : (answers.shift() ?? { ok: true }),
  );
  const { service, job, orca, due, db } = orcaService(t, slack);
  job("a");
  orca.answer({ "agent read": said("one", "two", "three") });
  await service.tick();
  assert.equal(slack.posts.length, 1);
  due();
  await service.tick();
  assert.deepEqual(
    slack.posts.map(({ text }) => text.replace("Orca\n", "")),
    ["one", "one", "two", "three"],
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox WHERE sent = 0").get()!.n, 0);
});

test("Orca: a reply in the thread goes to the chat, on the host it runs on", async (t) => {
  const { service, job, orca, db, due } = orcaService(t);
  job("a", { state: "done", target: "cloud", host: "cloud" });
  orca.answer({ "agent send": { ok: true, result: { status: "accepted" } }, "agent read": said() });
  const reply = (at: string, text: string) =>
    service.receiveSlackReply({}, "T1", "C1", "1797800000.000100", at, "UOWNER", text);
  assert.equal(reply(ts(nowSec()), "--now do it"), true);
  await service.tick();
  assert.deepEqual(orca.calls()[0], [
    "agent",
    "send",
    "--id",
    "orca_session_id:session-a",
    "--text=--now do it",
    "--json",
    "--environment",
    "Paperclip",
  ]);
  assert.equal(db.prepare("SELECT state FROM jobs").get()!.state, "reading");

  // One whose outcome is unknown is asked about, and never sent as new.
  orca.answer({
    "agent send": {
      ok: false,
      error: { code: "runtime_timeout", data: { orchestrationRequestId: "req-1" } },
    },
    "agent read": said(),
  });
  reply(ts(nowSec() + 1), "second");
  await service.tick();
  due();
  await service.tick();
  const sends = orca.calls().filter(([, verb]) => verb === "send");
  assert.ok(!sends[1]!.includes("--retry-request"));
  assert.deepEqual(sends[2]!.slice(5, 7), ["--retry-request", "req-1"]);
});

test("Orca: a reply the host cannot take is told in the thread", async (t) => {
  const { service, job, orca, slack } = orcaService(t);
  job("a", { state: "done" });
  orca.answer({ "agent send": { ok: false, error: { code: "invalid_argument" } } });
  service.receiveSlackReply({}, "T1", "C1", "1797800000.000100", ts(nowSec()), "UOWNER", "hi");
  await service.tick();
  await service.tick();
  await service.tick();
  assert.deepEqual(
    slack.posts.map(({ text }) => text),
    ["The reply above was not passed on to Orca on macbook (invalid_argument)."],
  );
});

test("Orca: stopping during a pass, and twice, is no error", async (t) => {
  const { service, job, orca, logs } = orcaService(t);
  job("a");
  orca.answer({ "agent read": said("hello") });
  const pass = service.tick();
  service.stop();
  service.stop();
  await pass;
  assert.deepEqual(logs, []);
});

// ── Codex ────────────────────────────────────────────────────────────────────────────────────

test("Codex: a reply that does not arrive is tried less and less often, logged once without its text, and given up with a notice", async (t) => {
  const dir = tempDir(t);
  const beeperd = path.join(dir, "beeperd");
  writeFileSync(beeperd, "#!/bin/sh\nexit 3\n");
  chmodSync(beeperd, 0o755);
  const logs: string[] = [];
  const told: string[] = [];
  const relay = new CodexRelay({
    dataDir: dir,
    beeperBin: beeperd,
    beeperHome: dir,
    notify: async (_channel, _root, text) => {
      told.push(text);
      return true;
    },
    log: (_level, message) => logs.push(message),
  });
  t.after(() => relay.stop());
  const { db } = relay as unknown as { db: DatabaseSync };
  relay.route("T1", "C1", "1.000001", "!room");
  relay.accepted("C1", "1.000001", "!room");
  relay.enqueue("T1", "C1", "1.000001", ts(nowSec()), "my private words");
  const waits: number[] = [];
  for (let n = 0; n < 3; n++) {
    await relay.tick();
    waits.push(Number(db.prepare("SELECT due FROM replies").get()!.due) - nowSec());
    db.exec("UPDATE replies SET due = 0");
  }
  assert.ok(waits[0]! > 25 && waits[1]! > 55 && waits[2]! > 115, waits.join());
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0]!, /private/);

  relay.enqueue("T1", "C1", "1.000001", ts(nowSec() - 2 * DAY), "older");
  await relay.tick();
  assert.equal(told.length, 1);
  assert.match(told[0]!, /was not passed on/);
});

test("a failure of the Muse app client is told by its last word, without what was sent to Muse", () => {
  const failed = Object.assign(
    new Error("Command failed: python3 -c import json … my private words"),
    {
      code: 1,
      stderr:
        "Traceback (most recent call last):\n  File \"x\"\nModuleNotFoundError: No module named 'httpx'\n",
    },
  );
  assert.equal(museAppProblem(failed), "ModuleNotFoundError: No module named 'httpx'");
  assert.match(museAppProblem(Object.assign(new Error("x"), { killed: true })), /did not answer/);
  assert.doesNotMatch(museAppProblem(new Error("Command failed: my private words")), /private/);
});
