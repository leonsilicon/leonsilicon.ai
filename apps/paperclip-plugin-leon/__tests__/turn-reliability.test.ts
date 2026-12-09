import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import type { LeonPluginConfig } from "#config";
import { API, config, OWNER } from "#fixtures";
import { MuseService } from "#muse";
import { PaperclipApi } from "#paperclip-api";
import { SlackSocketModeClient, SlackWebClient, type SocketEnvelope } from "#slack-client";
import { SlackGateway, type SlackGatewayHooks, type SlackTurnContext } from "#slack-gateway";
import {
  classifyTurnFailure,
  failedNotice,
  HOST_DISPOSED_MESSAGE,
  NOTICE_OPENINGS,
  queuedNotice,
  resendDelaySeconds,
  TurnRunError,
  waitingNotice,
} from "#turn-failures";

/** Run IDs, as Paperclip issues them. */
const RUN = {
  quota: "11111111-1111-4111-8111-000000000001",
  refused: "11111111-1111-4111-8111-000000000002",
  later: "11111111-1111-4111-8111-000000000003",
  earlier: "11111111-1111-4111-8111-000000000004",
  one: "11111111-1111-4111-8111-000000000005",
  two: "11111111-1111-4111-8111-000000000006",
} as const;
const QUOTA_ERROR =
  "ACP agent reported a terminal limit failure.\nYou’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 12th, 2026 9:08 AM.";

interface StoredRun {
  id: string;
  status: string;
  error?: string;
  errorCode?: string;
  retryOfRunId?: string;
  scheduledRetryAt?: string;
  finishedAt?: string;
  resultJson?: { summary?: string };
}

type Send = (opts: {
  sessionId: string;
  prompt: string;
  emit: (event: Partial<AgentSessionEvent> & { runId: string }) => void;
}) => Promise<{ runId: string }>;

/** A gateway wired to a scripted Paperclip host, Paperclip REST API and Slack. */
function harness(
  t: TestContext,
  opts: {
    send: Send;
    overrides?: Partial<LeonPluginConfig>;
    hooks?: SlackGatewayHooks;
    dataDir?: string;
    /** Paperclip's answer to a board operator's request to stop a run; null refuses it. */
    cancel?: (runId: string) => StoredRun | null;
  },
) {
  const dataDir = opts.dataDir ?? mkdtempSync(path.join(os.tmpdir(), "paperclip-turns-test-"));
  const cfg = config(dataDir, opts.overrides);
  const runs = new Map<string, StoredRun>();
  const slack: { method: string; body: Record<string, unknown> }[] = [];
  const sent: { sessionId: string; prompt: string }[] = [];
  const errors: string[] = [];
  const cancels: string[] = [];

  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === API) {
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${cfg.paperclipApiKey}`,
      );
      const cancel = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/);
      if (cancel && init?.method === "POST") {
        cancels.push(cancel[1] ?? "");
        const run = opts.cancel?.(cancel[1] ?? "") ?? null;
        return run ? Response.json(run) : Response.json({ error: "conflict" }, { status: 409 });
      }
      const one = url.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
      if (one) {
        const run = runs.get(one[1] ?? "");
        return run ? Response.json(run) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (url.pathname === "/api/companies/company-1/heartbeat-runs") {
        assert.equal(url.searchParams.get("agentId"), "agent-1");
        return Response.json([...runs.values()].reverse());
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    }
    assert.equal(url.hostname, "slack.com");
    const method = url.pathname.replace("/api/", "");
    if (method === "auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    slack.push({ method, body });
    if (method === "conversations.info") {
      return Response.json({ ok: true, channel: { id: "DOWNER", name: "dm", is_im: true } });
    }
    return Response.json({ ok: true, ts: `${900 + slack.length}.000001` });
  });

  const ctx = {
    logger: {
      info() {},
      warn() {},
      error(message: string) {
        errors.push(message);
      },
    },
    agents: {
      sessions: {
        async create() {
          return { sessionId: "session-1" };
        },
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent?: (event: AgentSessionEvent) => void },
        ) {
          sent.push({ sessionId, prompt: options.prompt });
          return opts.send({
            sessionId,
            prompt: options.prompt,
            emit: (event) =>
              options.onEvent?.({
                sessionId,
                seq: 0,
                eventType: "status",
                stream: "system",
                message: null,
                payload: null,
                ...event,
              }),
          });
        },
      },
    },
  } as unknown as PluginContext;

  const gateway = new SlackGateway({
    ctx,
    config: cfg,
    hooks: opts.hooks ?? {},
    timing: {
      runPollMs: 15,
      runEventGraceMs: 5,
      followTickMs: 15,
      retryAppearsWithinMs: 0,
      startupProbesMs: [],
      hostProbeMs: 3_600_000,
      redirectCheckMs: 5,
    },
  });
  t.after(() => {
    gateway.stop();
    if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  const posts = () =>
    slack
      .filter((call) => call.method === "chat.postMessage")
      .map((call) => String(call.body.text));
  const reactions = () =>
    slack
      .filter((call) => call.method.startsWith("reactions."))
      .map((call) => `${call.method === "reactions.add" ? "+" : "-"}${String(call.body.name)}`);
  const ownerMessage = (ts: string, text: string, user = OWNER) =>
    gateway.handleSlackMessage(
      { type: "message", channel: "DOWNER", channel_type: "im", ts, user, text },
      "TTEST",
    );
  /** Check every queued and followed turn until `done` holds. */
  const follow = async (done: () => boolean) => {
    for (let step = 0; step < 200 && !done(); step++) {
      await gateway.followDueTurns({ all: true });
      await gateway.settled();
      await delay(5);
    }
    assert.ok(done(), "the gateway did not reach the expected state");
  };
  const turns = () => {
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return db
        .prepare("SELECT status, run_id, failure_kind, payload FROM active_turns ORDER BY rowid")
        .all() as { status: string; run_id: string | null; failure_kind: string | null }[];
    } finally {
      db.close();
    }
  };

  return {
    gateway,
    cfg,
    dataDir,
    runs,
    slack,
    sent,
    errors,
    cancels,
    posts,
    reactions,
    ownerMessage,
    follow,
    turns,
  };
}

test("a usage limit and a refused message are told apart, with the provider's own words", () => {
  const quota = classifyTurnFailure(
    new TurnRunError("failed", { errorCode: "provider_quota", runError: QUOTA_ERROR }),
  );
  assert.equal(quota.kind, "provider_limit");
  assert.equal(quota.resend, false);
  assert.match(
    quota.providerHint ?? "",
    /^You’ve hit your usage limit\..*Dec 12th, 2026 9:08 AM\.$/,
  );

  // Paperclip refuses later runs with its own one-hour guess, which is not the provider's.
  const refused = classifyTurnFailure(
    new TurnRunError("cancelled", {
      errorCode: "provider_limit_wait",
      runError:
        "The provider usage limit for this agent is expected to reset at 2026-12-07T17:13:04.921Z",
    }),
  );
  assert.equal(refused.kind, "provider_limit");
  assert.equal(refused.providerHint, undefined);

  const disposed = classifyTurnFailure(new Error(HOST_DISPOSED_MESSAGE));
  assert.deepEqual([disposed.kind, disposed.resend], ["host_unavailable", true]);
  assert.equal(classifyTurnFailure(new TurnRunError("cancelled")).kind, "run_cancelled");
  assert.equal(classifyTurnFailure(new TurnRunError("interrupted")).kind, "outcome_unknown");
  assert.equal(
    classifyTurnFailure(new Error("Run event delivery unavailable")).kind,
    "outcome_unknown",
  );
  assert.deepEqual(
    [classifyTurnFailure(new Error("boom")).kind, classifyTurnFailure(new Error("boom")).resend],
    ["unknown", false],
  );

  assert.match(
    waitingNotice(quota, new Date("2026-12-07T17:13:05Z")),
    /try again around <!date\^1796663585\^\{time\}\|17:13 UTC>.*The provider said: “You’ve hit your usage limit/,
  );
  assert.match(failedNotice(quota), /stopped retrying.*Send it again once the limit has reset/);
  assert.deepEqual([0, 1, 2, 9].map(resendDelaySeconds), [15, 30, 60, 300]);
});

test("every notice opens with a phrase the relays to Grok bots and Codex skip", () => {
  const failures = [
    new Error(HOST_DISPOSED_MESSAGE),
    new Error("Agent wakeup was skipped by heartbeat policy"),
    new TurnRunError("failed", { errorCode: "provider_quota", runError: QUOTA_ERROR }),
    new Error("Run event delivery unavailable"),
    new TurnRunError("failed", { runError: "adapter crashed" }),
    new TurnRunError("cancelled"),
    new TurnRunError("interrupted"),
    new Error("something else"),
  ].map(classifyTurnFailure);
  const notices = failures.flatMap((failure) => [
    queuedNotice(failure),
    waitingNotice(failure, null),
    waitingNotice(failure, new Date(1_796_663_585_000)),
    failedNotice(failure),
    failedNotice(failure, { gaveUp: true }),
  ]);
  assert.equal(notices.length, 40);
  for (const notice of notices) {
    const opening = /^:[a-z_]+: ([^:.]+)[:.]/.exec(notice)?.[1] ?? "";
    assert.ok(
      NOTICE_OPENINGS.some((known) => opening.startsWith(known)),
      `unknown opening: ${notice}`,
    );
  }
});

test("a message Paperclip refuses while its plugin host is disposed is queued and answered once the host is back", async (t) => {
  let hostDisposed = true;
  const h = harness(t, {
    send: async ({ emit }) => {
      if (hostDisposed) throw new Error(HOST_DISPOSED_MESSAGE);
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "It is due Sunday." }));
      return { runId: RUN.one };
    },
  });

  await h.ownerMessage("100.000001", "can i submit late?");

  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["queued"],
  );
  assert.equal(h.posts().length, 1);
  assert.match(
    h.posts()[0] ?? "",
    /couldn't start on this yet: Paperclip's plugin host was restarting\. Your message is queued/,
  );
  assert.deepEqual(h.reactions(), ["+eyes", "+hourglass_flowing_sand"]);
  assert.equal(h.gateway.status().healthy, false);
  assert.equal(h.gateway.status().hostState, "disposed");

  // Still broken: the message stays queued and the owner is not told twice.
  await h.gateway.followDueTurns({ all: true });
  await h.gateway.settled();
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["queued"],
  );
  assert.equal(h.posts().length, 1);

  hostDisposed = false;
  await h.follow(() => h.turns()[0]?.status === "done");

  assert.deepEqual(h.posts().slice(1), ["It is due Sunday."]);
  assert.deepEqual(h.reactions().slice(2), [
    "-eyes",
    "-hourglass_flowing_sand",
    "+white_check_mark",
  ]);
  assert.equal(h.sent.length, 3);
  assert.equal(new Set(h.sent.map((call) => call.prompt)).size, 1, "the same prompt is sent again");
  assert.match(h.sent[0]?.prompt ?? "", /can i submit late\?$/);
});

test("the answer from Paperclip's own retry after a usage limit reaches Slack, and the message is never sent twice", async (t) => {
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      h.runs.set(RUN.quota, {
        id: RUN.quota,
        status: "failed",
        error: QUOTA_ERROR,
        errorCode: "provider_quota",
        finishedAt: new Date().toISOString(),
      });
      setImmediate(() =>
        emit({
          runId: RUN.quota,
          eventType: "error",
          message: "Run failed",
          payload: { status: "failed", error: QUOTA_ERROR, errorCode: "provider_quota" },
        }),
      );
      return { runId: RUN.quota };
    },
  });
  const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
  // What Paperclip does next: a retry it cancels at once, then one scheduled for the reset time.
  h.runs.set(RUN.refused, {
    id: RUN.refused,
    status: "cancelled",
    errorCode: "provider_limit_wait",
    error: `The provider usage limit for this agent is expected to reset at ${inAnHour}`,
    retryOfRunId: RUN.quota,
    finishedAt: new Date().toISOString(),
  });
  h.runs.set(RUN.later, {
    id: RUN.later,
    status: "scheduled_retry",
    retryOfRunId: RUN.refused,
    scheduledRetryAt: inAnHour,
  });

  await h.ownerMessage("100.000001", "what is due this week?");
  await h.follow(() => h.turns()[0]?.run_id === RUN.later && h.posts().length === 1);

  assert.equal(h.turns()[0]?.status, "following");
  assert.match(
    h.posts()[0] ?? "",
    /^:hourglass_flowing_sand: I can't answer yet: the model provider's usage limit was reached\. Paperclip will try again around <!date\^\d+\^\{time\}\|\d\d:\d\d UTC>, and I'll post the answer here\. The provider said: “You’ve hit your usage limit\..*Dec 12th, 2026 9:08 AM\.”$/,
  );
  assert.equal(h.gateway.getActiveSlackTurn(RUN.later, false)?.message_id, "100.000001");
  const limit = h.gateway.status().providerLimit as { hint?: string } | null;
  assert.match(limit?.hint ?? "", /Dec 12th, 2026 9:08 AM/);

  // More checks while waiting change nothing.
  await h.gateway.followDueTurns({ all: true });
  assert.equal(h.posts().length, 1);

  h.runs.set(RUN.later, {
    id: RUN.later,
    status: "succeeded",
    retryOfRunId: RUN.refused,
    resultJson: { summary: "CSCA67 A3 is due Sunday." },
  });
  await h.follow(() => h.turns()[0]?.status === "done");

  assert.deepEqual(h.posts().slice(1), ["CSCA67 A3 is due Sunday."]);
  assert.deepEqual(h.reactions(), [
    "+eyes",
    "+hourglass_flowing_sand",
    "-eyes",
    "-hourglass_flowing_sand",
    "+white_check_mark",
  ]);
  assert.equal(h.sent.length, 1, "Paperclip retried; the gateway did not send the message again");
  assert.equal(h.gateway.status().providerLimit, null);
  assert.equal(h.gateway.getActiveSlackTurn(RUN.later, false), undefined);
});

test("a reply is delivered from the run's stored result when its event stream is lost", async (t) => {
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      h.runs.set(RUN.one, { id: RUN.one, status: "running" });
      setImmediate(() => {
        emit({
          runId: RUN.one,
          eventType: "error",
          message: "Run event delivery unavailable",
          payload: { reason: "delivery_unavailable" },
        });
        setTimeout(() => {
          h.runs.set(RUN.one, {
            id: RUN.one,
            status: "succeeded",
            resultJson: { summary: "Done." },
          });
        }, 30);
      });
      return { runId: RUN.one };
    },
  });

  await h.ownerMessage("100.000001", "do the thing");

  assert.deepEqual(h.posts(), ["Done."]);
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["done"],
  );
  assert.deepEqual(h.reactions(), ["+eyes", "-eyes", "+white_check_mark"]);
});

test("another run's events in the same session do not end a turn", async (t) => {
  const h = harness(t, {
    send: async ({ emit }) => {
      setImmediate(() => {
        emit({ runId: RUN.earlier, eventType: "done", message: "An older answer." });
        emit({ runId: RUN.two, eventType: "done", message: "The answer." });
      });
      return { runId: RUN.two };
    },
  });

  await h.ownerMessage("100.000001", "question");

  assert.deepEqual(h.posts(), ["The answer."]);
});

test("without Paperclip's API to stop a run, the owner's messages sent while it runs are answered together by the next turn", async (t) => {
  // On 2026-12-08 a 4-minute turn left six messages waiting in an issue channel. Each got a
  // turn of its own, so every reply arrived after the next message and seemed one behind.
  // With the API, the owner's message stops the run instead (see the redirect tests below).
  let release = () => {};
  const firstTurnHeld = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answers = ["Added your classes.", "I'm here: 123.", "Hi friend.", "Yes."];
  const h = harness(t, {
    send: async ({ emit }) => {
      const turn = h.sent.length;
      const runId = `11111111-1111-4111-8111-00000000010${turn}`;
      void (turn === 1 ? firstTurnHeld : Promise.resolve()).then(() =>
        setImmediate(() => emit({ runId, eventType: "done", message: answers[turn - 1] })),
      );
      return { runId };
    },
  });
  const say = (ts: string, text: string, user = OWNER) =>
    h.gateway.handleSlackMessage({ type: "message", channel: "CISSUE", ts, user, text }, "TTEST");

  const first = say("100.000001", "add my classes");
  while (h.sent.length < 1) await delay(5);
  const later = [
    say("100.000002", "hello?"),
    say("100.000003", "reply 123"),
    say("100.000004", "hi", "UFRIEND1"),
    say("100.000005", "did it work?"),
  ];
  await delay(30);
  assert.equal(h.sent.length, 1, "nothing more is sent while the first turn runs");
  release();
  await Promise.all([first, ...later]);

  const prompts = h.sent.map((call) => call.prompt);
  assert.equal(prompts.length, 4, "the owner's two waiting messages share one turn");
  assert.match(prompts[0] ?? "", /\n---\n\nadd my classes$/);
  assert.match(prompts[1] ?? "", /These 2 messages arrived while you were still answering/);
  assert.match(
    prompts[1] ?? "",
    /ts=100\.000003 .*\n[\s\S]*\n---\n\nMessage 1 of 2 \(ts=100\.000002\):\nhello\?\n\nMessage 2 of 2 \(ts=100\.000003\):\nreply 123$/,
  );
  // Someone else's message keeps a turn of its own, and so does what the owner said after it.
  assert.match(prompts[2] ?? "", /user=UFRIEND1[\s\S]*\n---\n\nhi$/);
  assert.match(prompts[3] ?? "", /\n---\n\ndid it work\?$/);
  assert.doesNotMatch(prompts[3] ?? "", /Message 1 of/);
  assert.deepEqual(h.posts(), answers);

  const checked = h.slack
    .filter((call) => call.method === "reactions.add" && call.body.name === "white_check_mark")
    .map((call) => String(call.body.timestamp));
  assert.deepEqual(checked.toSorted(), [
    "100.000001",
    "100.000002",
    "100.000003",
    "100.000004",
    "100.000005",
  ]);
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["done", "done", "done", "done"],
  );
});

/** An issue channel where the owner talks to the agent, as on 2026-12-08. */
function sayIn(h: ReturnType<typeof harness>) {
  return (ts: string, text: string, user = OWNER) =>
    h.gateway.handleSlackMessage({ type: "message", channel: "CISSUE", ts, user, text }, "TTEST");
}

test("the owner's newer message stops the owner's running turn, and the next turn answers both, as Hermes did", async (t) => {
  let emitFirst: Parameters<Send>[0]["emit"] = () => {};
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      if (h.sent.length === 1) {
        emitFirst = emit;
        h.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      setImmediate(() =>
        emit({ runId: RUN.two, eventType: "done", message: "Only Mondays, done." }),
      );
      return { runId: RUN.two };
    },
    // Paperclip takes the request at once and the process ends a moment later.
    cancel: (runId) => {
      setTimeout(() => {
        h.runs.set(runId, {
          id: runId,
          status: "cancelled",
          error: "Cancelled by a board operator",
        });
        emitFirst({
          runId,
          eventType: "error",
          message: "Cancelled by a board operator",
          payload: { status: "cancelled", error: "Cancelled by a board operator" },
        });
      }, 20);
      return { id: runId, status: "running" };
    },
  });
  const say = sayIn(h);

  const first = say("100.000001", "add my classes to todoist");
  for (let step = 0; step < 100 && h.turns()[0]?.run_id !== RUN.one; step++) await delay(5);
  await say("100.000002", "actually only the monday ones");
  await first;

  assert.deepEqual(h.cancels, [RUN.one]);
  assert.equal(h.sent.length, 2);
  const redirected = h.sent[1]?.prompt ?? "";
  assert.match(
    redirected,
    /Your run on the messages marked below was stopped because the owner sent a newer message/,
  );
  assert.match(redirected, /check before repeating anything/);
  assert.match(
    redirected,
    /\n---\n\nMessage 1 of 2 \(ts=100\.000001; you were answering it when a newer message stopped you\):\nadd my classes to todoist\n\nMessage 2 of 2 \(ts=100\.000002\):\nactually only the monday ones$/,
  );
  // One reply, and no notice that the stopped run failed.
  assert.deepEqual(h.posts(), ["Only Mondays, done."]);
  const added = h.slack
    .filter((call) => call.method === "reactions.add")
    .map((call) => `${String(call.body.timestamp)} ${String(call.body.name)}`);
  assert.deepEqual(added.filter((reaction) => !reaction.endsWith("eyes")).toSorted(), [
    "100.000001 white_check_mark",
    "100.000002 white_check_mark",
  ]);
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["redirected", "done"],
  );
});

test("a run that finishes before it can be stopped keeps its reply, and the newer message gets its own turn", async (t) => {
  let emitFirst: Parameters<Send>[0]["emit"] = () => {};
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      if (h.sent.length === 1) {
        emitFirst = emit;
        h.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Second." }));
      return { runId: RUN.two };
    },
    cancel: (runId) => {
      const done = { id: runId, status: "succeeded", resultJson: { summary: "First." } };
      h.runs.set(runId, done);
      setImmediate(() => emitFirst({ runId, eventType: "done", message: "First." }));
      return done;
    },
  });
  const say = sayIn(h);

  const first = say("100.000001", "what's on today?");
  for (let step = 0; step < 100 && h.turns()[0]?.run_id !== RUN.one; step++) await delay(5);
  await say("100.000002", "and tomorrow?");
  await first;

  assert.deepEqual(h.posts(), ["First.", "Second."]);
  assert.match(h.sent[1]?.prompt ?? "", /\n---\n\nand tomorrow\?$/);
  assert.doesNotMatch(h.sent[1]?.prompt ?? "", /stopped/);
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["done", "done"],
  );
});

test("when Paperclip refuses to stop the run, it goes on and the newer message waits for it", async (t) => {
  let emitFirst: Parameters<Send>[0]["emit"] = () => {};
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      if (h.sent.length === 1) {
        emitFirst = emit;
        h.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Second." }));
      return { runId: RUN.two };
    },
    cancel: () => null,
  });
  const say = sayIn(h);

  const first = say("100.000001", "draft the email");
  for (let step = 0; step < 100 && h.turns()[0]?.run_id !== RUN.one; step++) await delay(5);
  const second = say("100.000002", "make it shorter");
  for (let step = 0; step < 100 && h.cancels.length < 1; step++) await delay(5);
  await delay(20);
  assert.equal(h.sent.length, 1, "nothing more is sent while the run goes on");
  h.runs.set(RUN.one, { id: RUN.one, status: "succeeded", resultJson: { summary: "First." } });
  emitFirst({ runId: RUN.one, eventType: "done", message: "First." });
  await Promise.all([first, second]);

  assert.deepEqual(h.cancels, [RUN.one]);
  assert.deepEqual(h.posts(), ["First.", "Second."]);
  assert.match(h.sent[1]?.prompt ?? "", /\n---\n\nmake it shorter$/);
});

test("someone else's message does not stop the owner's turn, and the owner's after it waits", async (t) => {
  let release = () => {};
  const firstTurnHeld = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      const turn = h.sent.length;
      const runId = `11111111-1111-4111-8111-00000000020${turn}`;
      h.runs.set(runId, { id: runId, status: "running" });
      void (turn === 1 ? firstTurnHeld : Promise.resolve()).then(() =>
        setImmediate(() => emit({ runId, eventType: "done", message: `Answer ${turn}.` })),
      );
      return { runId };
    },
    cancel: () => {
      throw new Error("nothing should be stopped");
    },
  });
  const say = sayIn(h);

  const first = say("100.000001", "plan my week");
  for (let step = 0; step < 100 && !h.turns()[0]?.run_id; step++) await delay(5);
  const later = [say("100.000002", "hi", "UFRIEND1"), say("100.000003", "and add gym")];
  await delay(30);
  assert.deepEqual(h.cancels, []);
  release();
  await Promise.all([first, ...later]);

  assert.deepEqual(h.cancels, []);
  assert.deepEqual(h.posts(), ["Answer 1.", "Answer 2.", "Answer 3."]);
});

test("a stored turn that answers several messages still answers all of them when it is sent again", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-turns-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  {
    // A worker that queued the turn, because Paperclip refused it, and then stopped.
    const h = harness(t, { dataDir, send: async () => ({ runId: RUN.refused }) });
    h.gateway.stop();
    const joined = {
      convKey: "CISSUE:top",
      turnContext: {
        platform: "slack",
        user_id: OWNER,
        scope_id: "TTEST",
        chat_id: "CISSUE",
        channel_name: "leon-711",
        message_id: "100.000003",
        is_dm: false,
        is_issue_channel: true,
        is_agent_report: false,
      },
      event: { text: "reply 123" },
      initialFiles: [],
      autolinearPrefix: "",
      replyFlat: true,
      reportRoute: "existing",
      trackReaction: true,
      earlier: [{ ts: "100.000002", text: "hello?", trackReaction: true }],
    };
    const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
    db.prepare(
      "INSERT INTO active_turns(turn_id, conv_key, channel, ts, started_at, status, payload, attempts, next_check_at, updated_at) VALUES ('t1', 'CISSUE:top', 'CISSUE', '100.000003', ?, 'queued', ?, 1, 0, ?)",
    ).run(Math.floor(Date.now() / 1000), JSON.stringify(joined), Math.floor(Date.now() / 1000));
    db.close();
  }

  const h = harness(t, {
    dataDir,
    send: async ({ emit }) => {
      setImmediate(() => emit({ runId: RUN.one, eventType: "done", message: "123" }));
      return { runId: RUN.one };
    },
  });
  await h.follow(() => h.turns()[0]?.status === "done");

  assert.match(
    h.sent[0]?.prompt ?? "",
    /Message 1 of 2 \(ts=100\.000002\):\nhello\?\n\nMessage 2 of 2 \(ts=100\.000003\):\nreply 123$/,
  );
  assert.deepEqual(h.posts(), ["123"]);
  const checked = h.slack
    .filter((call) => call.method === "reactions.add" && call.body.name === "white_check_mark")
    .map((call) => String(call.body.timestamp));
  assert.deepEqual(checked, ["100.000002", "100.000003"]);
});

test("a run that fails with no retry is reported to the owner, and only to the owner", async (t) => {
  let runNumber = 0;
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      const id = `11111111-1111-4111-8111-00000000010${++runNumber}`;
      h.runs.set(id, {
        id,
        status: "failed",
        error: "adapter exited with code 1",
        errorCode: "adapter_failed",
        finishedAt: new Date().toISOString(),
      });
      setImmediate(() =>
        emit({
          runId: id,
          eventType: "error",
          message: "Run failed",
          payload: {
            status: "failed",
            error: "adapter exited with code 1",
            errorCode: "adapter_failed",
          },
        }),
      );
      return { runId: id };
    },
  });

  await h.ownerMessage("100.000001", "do the thing");
  await h.follow(() => h.turns()[0]?.status === "failed");

  assert.deepEqual(h.posts(), [
    ":x: I couldn't complete this: the run failed: adapter exited with code 1. Reply here to have me try again.",
  ]);
  assert.deepEqual(h.reactions(), ["+eyes", "-eyes", "+x"]);
  assert.equal(h.turns()[0]?.failure_kind, "run_failed");
  assert.equal((h.gateway.status().lastTurn as { ok: boolean }).ok, false);

  await h.ownerMessage("100.000002", "from someone else", "UFRIEND1");
  await h.follow(() => h.turns()[1]?.status === "failed");
  assert.equal(h.posts().length, 1, "a failure notice is for the owner's own requests");
  assert.deepEqual(h.reactions().slice(3), ["+eyes", "-eyes", "+x"]);
});

test("after a restart, a run that was in flight still delivers its reply and an unsent message is sent", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-turns-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  // The first worker starts a run and is stopped before the run reports anything.
  const first = harness(t, {
    dataDir,
    overrides: { paperclipApiKey: "board-key" },
    send: async () => {
      first.runs.set(RUN.one, { id: RUN.one, status: "running" });
      return { runId: RUN.one };
    },
  });
  const interrupted = first.ownerMessage("100.000001", "long task").catch(() => {});
  for (let step = 0; step < 100 && first.turns()[0]?.run_id !== RUN.one; step++) await delay(5);
  assert.deepEqual(
    first.turns().map((turn) => [turn.status, turn.run_id]),
    [["running", RUN.one]],
  );
  first.gateway.stop();
  void interrupted;

  // A second message was accepted but its worker died before Paperclip took it.
  const db = new DatabaseSync(path.join(dataDir, "slack-gateway.db"));
  const stored = db.prepare("SELECT payload FROM active_turns").get() as { payload: string };
  const unsent = JSON.parse(stored.payload) as {
    convKey: string;
    turnContext: SlackTurnContext;
    event: { text: string; ts: string };
  };
  unsent.convKey = "DOWNER:200.000001";
  unsent.turnContext.message_id = "200.000001";
  unsent.event = { ...unsent.event, text: "second question", ts: "200.000001" };
  db.prepare(
    "INSERT INTO active_turns(turn_id, conv_key, channel, ts, started_at, status, payload) VALUES ('t2', ?, 'DOWNER', '200.000001', ?, 'running', ?)",
  ).run(unsent.convKey, Math.floor(Date.now() / 1000), JSON.stringify(unsent));
  db.close();

  const second = harness(t, {
    dataDir,
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      setImmediate(() => emit({ runId: RUN.two, eventType: "done", message: "Second answer." }));
      return { runId: RUN.two };
    },
  });
  second.runs.set(RUN.one, {
    id: RUN.one,
    status: "succeeded",
    resultJson: { summary: "The long task is finished." },
  });
  second.gateway.start();
  await second.follow(() => second.turns().every((turn) => turn.status === "done"));

  assert.deepEqual(second.posts().sort(), ["Second answer.", "The long task is finished."]);
  assert.equal(
    second.sent.length,
    1,
    "only the unsent message is sent; the finished run is not repeated",
  );
  assert.match(second.sent[0]?.prompt ?? "", /second question$/);
  assert.equal(second.gateway.status().settledLostTurnsAtBoot, 2);

  // Slack redelivers the first message after the restart. It is not run again.
  await second.ownerMessage("100.000001", "long task");
  assert.equal(second.sent.length, 1);
});

test("a waiting turn is still reported to Autolinear as the gateway's, so it is not asked for again", async (t) => {
  const h = harness(t, {
    overrides: { autolinearToken: "autolinear-token" },
    send: async () => {
      throw new Error(HOST_DISPOSED_MESSAGE);
    },
  });
  await h.ownerMessage("100.000001", "question");
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["queued"],
  );

  const reported: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    assert.equal(String(input), "https://autolinear.leonsilicon.ai/turns");
    reported.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
    return Response.json({ ok: true });
  });
  await h.gateway.reportActiveTurns();
  assert.deepEqual(reported, [{ chats: ["DOWNER"] }]);
});

test("the Task Progress card says why there is no answer yet, until there is one", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-turns-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slack = new SlackWebClient("");
  const call = t.mock.method(slack, "call", async () => ({ ok: true, ts: "1795000001.000001" }));
  const muse = new MuseService({
    config: config(dir),
    slack,
    getActiveTurn: () => undefined,
    log: () => undefined,
  });
  const turn: SlackTurnContext = {
    platform: "slack",
    user_id: OWNER,
    scope_id: "T1",
    chat_id: "C1234567",
    channel_name: "leon-702-late-submission",
    message_id: "1795000000.000001",
    is_dm: false,
    is_issue_channel: true,
    is_agent_report: false,
  };
  const cardText = () => String(call.mock.calls.at(-1)?.arguments[1]?.text);
  await muse.onStartTaskThread(turn);
  assert.equal(cardText(), "Thinking…");

  const notice =
    ":hourglass_flowing_sand: I can't answer yet: the model provider's usage limit was reached.";
  assert.equal(await muse.onTaskTurnNotice(turn, notice), true);
  assert.equal(call.mock.calls.at(-1)?.arguments[0], "chat.update");
  assert.equal(cardText(), `*Update from Paperclip*\n${notice}`);
  // No command for Autolinear hides in a notice.
  assert.doesNotMatch(cardText(), /<@|^@/m);

  assert.equal(await muse.onTaskTurnNotice(turn, null), false);
  assert.equal(cardText(), "Thinking…");

  await muse.onTaskTurnNotice(turn, notice);
  await muse.onTaskTurnFinished(turn, "It is due Sunday.");
  assert.equal(cardText(), "*Update from Paperclip*\nIt is due Sunday.");

  // Once the card has an answer it keeps it; the gateway posts a later notice as a message.
  const updates = call.mock.calls.length;
  assert.equal(await muse.onTaskTurnNotice(turn, ":x: I couldn't complete this."), false);
  assert.equal(call.mock.calls.length, updates);
  assert.equal(await muse.onTaskTurnNotice({ ...turn, chat_id: "CNOCARD" }, notice), false);
});

test("the host probe tells a healthy plugin host from a disposed one without waking an agent", async (t) => {
  let disposed = false;
  const probes: string[] = [];
  const h = harness(t, {
    send: async ({ sessionId }) => {
      probes.push(sessionId);
      throw new Error(disposed ? HOST_DISPOSED_MESSAGE : `Session not found: ${sessionId}`);
    },
  });

  assert.equal(await h.gateway.probeHost(), "ok");
  assert.equal(h.gateway.status().healthy, true);
  assert.deepEqual(probes, ["00000000-0000-4000-8000-000000000000"]);

  disposed = true;
  assert.equal(await h.gateway.probeHost(), "disposed");
  const status = h.gateway.status();
  assert.equal(status.healthy, false);
  assert.match(String((status.problems as string[])[0]), /no longer accepts messages/);
  assert.equal(h.errors.length, 1);

  disposed = false;
  assert.equal(await h.gateway.probeHost(), "ok");
  assert.equal(h.gateway.status().healthy, true);
});

test("a self-reload disables and enables the plugin through the API, at most once in ten minutes", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-reload-test-"));
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { port } = server.address() as AddressInfo;
  const api = new PaperclipApi({ baseUrl: `http://127.0.0.1:${port}/`, apiKey: "admin-key" });
  const request = { pluginKey: "leonsilicon.leon", dataDir, reason: "host services disposed" };

  assert.equal(new PaperclipApi({ baseUrl: API, apiKey: "" }).requestSelfReload(request), false);
  assert.equal(api.requestSelfReload(request), true);
  assert.equal(api.requestSelfReload(request), false, "a second reload so soon is refused");

  for (let step = 0; step < 200 && calls.length < 2; step++) await delay(50);
  assert.deepEqual(calls, [
    "POST /api/plugins/leonsilicon.leon/disable Bearer admin-key",
    "POST /api/plugins/leonsilicon.leon/enable Bearer admin-key",
  ]);
  for (let step = 0; step < 40; step++) {
    if (/enable 200/.test(readFileSync(path.join(dataDir, "self-reload.log"), "utf8"))) break;
    await delay(50);
  }
  assert.match(
    readFileSync(path.join(dataDir, "self-reload.log"), "utf8"),
    /disable 200\n.* enable 200\n/,
  );
});

test("Socket Mode opens the replacement connection before the old one closes", async (t) => {
  const sockets: FakeSocket[] = [];
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    readonly acks: string[] = [];
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    receive(envelope: SocketEnvelope) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(envelope) }));
    }
    send(data: string) {
      this.acks.push(data);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  let opens = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, url: `wss://slack.test/${++opens}` }),
  );
  const received: string[] = [];
  const client = new SlackSocketModeClient({
    appToken: "xapp-test",
    onEnvelope: async (envelope) => {
      received.push(String(envelope.payload?.name));
    },
    log() {},
  });
  t.after(() => {
    client.stop();
    globalThis.WebSocket = realWebSocket;
  });
  const until = async (done: () => boolean) => {
    for (let step = 0; step < 200 && !done(); step++) await delay(5);
    assert.ok(done());
  };

  client.start();
  assert.notEqual(client.disconnectedSince, 0);
  await until(() => sockets.length === 1);
  sockets[0]?.open();
  assert.equal(client.connected, true);
  assert.equal(client.disconnectedSince, 0);

  // Slack announces a refresh. The old connection keeps serving until the new one is open.
  sockets[0]?.receive({ type: "disconnect", reason: "refresh_requested" });
  await until(() => sockets.length === 2);
  assert.equal(sockets[0]?.readyState, 1);
  sockets[0]?.receive({
    type: "events_api",
    envelope_id: "e1",
    payload: { name: "on the old one" },
  });
  sockets[1]?.open();
  sockets[1]?.receive({
    type: "events_api",
    envelope_id: "e2",
    payload: { name: "on the new one" },
  });
  await until(() => received.length === 2);
  assert.deepEqual(received, ["on the old one", "on the new one"]);
  assert.deepEqual(sockets[0]?.acks, ['{"envelope_id":"e1"}']);
  assert.equal(client.connected, true);
  assert.equal(client.reconnects, 1);
  assert.notEqual(client.lastEnvelopeAt, 0);

  // The replaced connection closing is not an outage.
  sockets[0]?.close();
  assert.equal(client.connected, true);

  // Losing the live connection is, and it reconnects at once.
  sockets[1]?.close();
  assert.equal(client.connected, false);
  assert.notEqual(client.disconnectedSince, 0);
  await until(() => sockets.length === 3);
  sockets[2]?.open();
  assert.equal(client.connected, true);
});

test("a stopped turn's messages stay held while another turn of the conversation runs before the one that takes them", async (t) => {
  // A message queued earlier in the conversation is sent again between the stopped turn and the
  // turn that takes its messages over. For that whole turn the stopped messages are in memory
  // only, so they stay on record as received and not started.
  let emitSecond: Parameters<Send>[0]["emit"] = () => {};
  let emitQueued: Parameters<Send>[0]["emit"] = () => {};
  let hostDisposed = true;
  const h = harness(t, {
    overrides: { paperclipApiKey: "board-key" },
    send: async ({ emit }) => {
      if (hostDisposed) throw new Error(HOST_DISPOSED_MESSAGE);
      if (h.sent.length === 2) {
        emitSecond = emit;
        h.runs.set(RUN.one, { id: RUN.one, status: "running" });
        return { runId: RUN.one };
      }
      if (h.sent.length === 3) {
        emitQueued = emit;
        h.runs.set(RUN.two, { id: RUN.two, status: "running" });
        return { runId: RUN.two };
      }
      h.runs.set(RUN.later, { id: RUN.later, status: "running" });
      return { runId: RUN.later };
    },
    cancel: (runId) => {
      setTimeout(() => {
        h.runs.set(runId, {
          id: runId,
          status: "cancelled",
          error: "Cancelled by a board operator",
        });
        emitSecond({
          runId,
          eventType: "error",
          message: "Cancelled by a board operator",
          payload: { status: "cancelled", error: "Cancelled by a board operator" },
        });
      }, 20);
      return { id: runId, status: "running" };
    },
  });
  const say = sayIn(h);
  const unsettled = (): string[] => {
    const db = new DatabaseSync(path.join(h.dataDir, "slack-gateway.db"), { readOnly: true });
    try {
      return (
        db.prepare("SELECT message_key FROM unsettled_messages ORDER BY message_key").all() as {
          message_key: string;
        }[]
      ).map((row) => row.message_key);
    } finally {
      db.close();
    }
  };

  await say("100.000001", "can i submit late?");
  assert.deepEqual(
    h.turns().map((turn) => turn.status),
    ["queued"],
  );
  hostDisposed = false;

  void say("100.000002", "add my classes to todoist").catch(() => {});
  for (let step = 0; step < 100 && h.turns()[1]?.run_id !== RUN.one; step++) await delay(5);
  // The queued message is due and takes its place behind the running turn.
  await h.gateway.followDueTurns({ all: true });
  void say("100.000003", "actually only the monday ones").catch(() => {});
  for (let step = 0; step < 200 && h.sent.length < 3; step++) await delay(5);

  assert.deepEqual(h.cancels, [RUN.one]);
  assert.equal(h.sent.length, 3, "the queued message runs before the turn that takes over");
  assert.match(h.sent[2]?.prompt ?? "", /can i submit late\?/);
  await delay(20);
  assert.deepEqual(unsettled(), ["CISSUE:100.000002", "CISSUE:100.000003"]);

  // The queued message is answered, and the turn that takes both over goes on record.
  emitQueued({ runId: RUN.two, eventType: "done", message: "Yes, until Sunday." });
  for (let step = 0; step < 200 && h.sent.length < 4; step++) await delay(5);
  assert.match(
    h.sent[3]?.prompt ?? "",
    /add my classes to todoist[\s\S]*actually only the monday ones/,
  );
  assert.deepEqual(unsettled(), []);
});

test("a message that cannot be answered because the plugin is not configured is not kept for the next worker", async (t) => {
  const h = harness(t, { overrides: { agentId: "" }, send: async () => ({ runId: RUN.one }) });
  await sayIn(h)("100.000001", "are you there?");
  assert.equal(h.sent.length, 0);
  const db = new DatabaseSync(path.join(h.dataDir, "slack-gateway.db"), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT message_key FROM unsettled_messages").all(), []);
  assert.equal((db.prepare("SELECT count(*) AS n FROM seen_messages").get() as { n: number }).n, 1);
});
