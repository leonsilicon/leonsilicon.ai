import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSessionEvent } from "#agent-sessions";
import { archivedProviderError } from "#host";
import type { NanoclawHostApi } from "#nanoclaw-host-api";
import { LEON_CHANNEL, NanoclawRuns, readOutbound, type NanoclawRunsOptions } from "#nanoclaw-runs";
import type { OutboxSlack } from "#reply-outbox";

type State = "pending" | "processing" | "completed" | "failed" | "unknown";

/** NanoClaw as the run layer sees it: sessions, inbound messages and their states. */
function fakeHost() {
  const states = new Map<string, State>();
  const written: { sessionId: string; messageId: string; text: string; threadId: string }[] = [];
  const cancelled: string[] = [];
  const sessions = new Map<string, string>();
  const answers = new Map<string, string | null>();
  const faults: { cancel?: Error; wake?: Error; write?: Error; writeAfter?: Error } = {};
  let undelivered = 0;
  let activeAt: number | null = null;
  let deliveries = 0;
  const host = {
    version: 1,
    projectRoot: "/nanoclaw",
    ready: Promise.resolve(),
    log() {},
    findAgentGroup: async () => ({ id: "ag-1", folder: "leon", name: "Leon" }),
    ensureConversation: async (opts: { platformId: string }) => `mg-${opts.platformId}`,
    resolveSession: async (opts: { messagingGroupId: string; threadId: string }) => {
      const key = `${opts.messagingGroupId}/${opts.threadId}`;
      const created = !sessions.has(key);
      if (created) sessions.set(key, `sess-${sessions.size + 1}`);
      return { sessionId: sessions.get(key)!, created };
    },
    sessionExists: async (_ag: string, sessionId: string) =>
      [...sessions.values()].includes(sessionId),
    writeMessage: async (opts: {
      sessionId: string;
      messageId: string;
      text: string;
      threadId: string;
    }) => {
      if (faults.write) throw faults.write;
      written.push(opts);
      states.set(opts.messageId, "pending");
      if (faults.writeAfter) throw faults.writeAfter;
    },
    wake: async () => {
      if (faults.wake) throw faults.wake;
      return true;
    },
    messageState: async (_ag: string, _s: string, messageId: string) =>
      states.get(messageId) ?? "unknown",
    undeliveredCount: async () => undelivered,
    replyTarget: async (_ag: string, deliveryId: string) => {
      const colon = deliveryId.indexOf(":");
      if (colon <= 0) return null;
      return {
        sessionId: deliveryId.slice(0, colon),
        messageId: answers.get(deliveryId) ?? null,
      };
    },
    lastActivity: async () => activeAt,
    cancelMessage: async (_ag: string, _s: string, messageId: string) => {
      if (faults.cancel) throw faults.cancel;
      cancelled.push(messageId);
      states.set(messageId, "failed");
    },
    sessionRunning: async () => true,
    setProvider: async () => {},
    getProvider: async () => ({ provider: "codex", model: null }),
    registerWebhook() {},
    groupDir: () => "/nanoclaw/groups/leon",
  } satisfies NanoclawHostApi;
  return {
    host,
    states,
    written,
    cancelled,
    faults,
    setUndelivered: (n: number) => {
      undelivered = n;
    },
    setActive: (at: number | null) => {
      activeAt = at;
    },
    /** The id NanoClaw gives a reply of a session, which answers a message of it. */
    reply: (sessionId: string, answersMessage: string | null = null) => {
      const id = `${sessionId}:out-${++deliveries}`;
      answers.set(id, answersMessage);
      return id;
    },
  };
}

/** Slack, as the outbox sees it. */
function fakeSlack() {
  const posts: { channel: string; text: string; thread_ts?: string }[] = [];
  const refusals: Record<string, unknown>[] = [];
  const slack = {
    postMessage: async (params) => {
      const refusal = refusals.shift();
      if (refusal) return { ok: false, ...refusal };
      posts.push(params);
      return { ok: true, ts: `${posts.length}.000` };
    },
    findOwnPost: async () => null,
  } satisfies OutboxSlack;
  return { slack, posts, refusals };
}

type Fake = ReturnType<typeof fakeHost>;
type Slack = ReturnType<typeof fakeSlack>;

function openRuns(
  dir: string,
  fake: Fake,
  slack: Slack,
  opts: Partial<NanoclawRunsOptions> = {},
): NanoclawRuns {
  const runs = new NanoclawRuns({
    host: fake.host,
    agentGroupId: "ag-1",
    dataDir: dir,
    log: () => {},
    slack: () => slack.slack,
    ownerUserId: "UOWNER",
    pollMs: 5,
    deliveryWaitMs: 50,
    settleMs: 20,
    quietMs: 40,
    silentCapMs: 1_000,
    unknownGraceMs: 30,
    ...opts,
  });
  runs.start();
  return runs;
}

async function withRuns(
  fn: (runs: NanoclawRuns, fake: Fake, slack: Slack, dir: string) => Promise<void>,
  opts: Partial<NanoclawRunsOptions> = {},
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nanoclaw-runs-"));
  const fake = fakeHost();
  const slack = fakeSlack();
  const runs = openRuns(dir, fake, slack, opts);
  try {
    await fn(runs, fake, slack, dir);
  } finally {
    await runs.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Ask the agent something in a conversation, noting what comes of it. */
async function ask(runs: NanoclawRuns, conversation = "C1/1.000", prompt = "hi") {
  const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
    taskKey: `key:${conversation}`,
    reason: `Slack conversation ${conversation}`,
  });
  const events: AgentSessionEvent[] = [];
  const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
    prompt,
    onEvent: (event) => events.push(event),
  });
  const ended = () => events.find((e) => e.eventType === "done" || e.eventType === "error");
  return { sessionId, runId, messageId: `leon-${runId}`, events, ended };
}

const say = (text: string, deliveryId?: string) => ({
  kind: "chat",
  content: { text },
  ...(deliveryId && { deliveryId }),
});

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("never happened");
    await sleep(5);
  }
}

test("a run ends with the replies NanoClaw delivered for it, as Paperclip's done event", async () => {
  await withRuns(async (runs, fake) => {
    const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
      taskKey: "plugin:leonsilicon.leon:session:slack:C1:1.000",
      reason: "Slack conversation C1/1.000",
    });
    const events: AgentSessionEvent[] = [];
    const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
      prompt: "hello",
      reason: "Slack message in #general (turn t1)",
      onEvent: (event) => events.push(event),
    });
    assert.equal(fake.written[0]!.text, "hello");
    assert.equal(fake.written[0]!.threadId, "1.000");

    fake.states.set(`leon-${runId}`, "processing");
    await until(() => events.some((e) => e.eventType === "status"));
    assert.equal((await runs.getRun(runId))!.status, "running");

    await runs.adapter.deliver("C1", "1.000", { kind: "chat", content: { text: "Hi Leon" } });
    await runs.adapter.deliver("C1", "1.000", { kind: "chat", content: { text: "Done." } });
    fake.states.set(`leon-${runId}`, "completed");
    await until(() => events.some((e) => e.eventType === "done"));

    const done = events.find((e) => e.eventType === "done")!;
    assert.equal(done.message, "Hi Leon\n\nDone.");
    assert.equal(done.runId, runId);
    const run = (await runs.getRun(runId))!;
    assert.equal(run.status, "succeeded");
    assert.equal(run.terminal, true);
    assert.equal(run.finalText, "Hi Leon\n\nDone.");
    assert.deepEqual(await runs.startReasons(runId), ["Slack message in #general (turn t1)"]);
    assert.equal(
      await runs.findTaskSession("ag-1", "plugin:leonsilicon.leon:session:slack:C1:1.000"),
      sessionId,
    );
    assert.equal((await runs.listRuns("nanoclaw", "ag-1"))!.length, 1);
  });
});

test("a run waits for replies NanoClaw has yet to deliver before it ends", async () => {
  await withRuns(
    async (runs, fake) => {
      const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
        reason: "Slack conversation C1/top",
      });
      const events: AgentSessionEvent[] = [];
      const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
        prompt: "hi",
        onEvent: (event) => events.push(event),
      });
      fake.setUndelivered(1);
      fake.states.set(`leon-${runId}`, "completed");
      await sleep(30);
      assert.ok(
        !events.some((e) => e.eventType === "done"),
        "ended before its reply was delivered",
      );
      await runs.adapter.deliver("C1", "top", { kind: "chat", content: { text: "late" } });
      fake.setUndelivered(0);
      await until(() => events.some((e) => e.eventType === "done"));
      assert.equal(events.find((e) => e.eventType === "done")!.message, "late");
    },
    { deliveryWaitMs: 60_000 },
  );
});

test("a failure notice ends the run as an error with the provider's words", async () => {
  await withRuns(async (runs, fake) => {
    const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
      reason: "Slack conversation C2/top",
    });
    const events: AgentSessionEvent[] = [];
    const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
      prompt: "hi",
      onEvent: (event) => events.push(event),
    });
    await runs.adapter.deliver("C2", "top", {
      kind: "chat",
      content: { text: "You've hit your usage limit.", failureNotice: true },
    });
    fake.states.set(`leon-${runId}`, "completed");
    await until(() => events.some((e) => e.eventType === "error"));
    assert.equal(
      events.find((e) => e.eventType === "error")!.message,
      "You've hit your usage limit.",
    );
    const run = (await runs.getRun(runId))!;
    assert.equal(run.status, "failed");
    assert.equal(run.succeeded, false);
    assert.equal(run.error, "You've hit your usage limit.");
  });
});

test("stopping a run fails its message so NanoClaw does not retry it", async () => {
  await withRuns(async (runs, fake) => {
    const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
      reason: "Slack conversation C3/top",
    });
    const events: AgentSessionEvent[] = [];
    const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
      prompt: "hi",
      onEvent: (event) => events.push(event),
    });
    const stopped = await runs.cancelRun(runId);
    assert.equal(stopped!.status, "cancelled");
    assert.deepEqual(fake.cancelled, [`leon-${runId}`]);
    assert.ok(events.some((e) => e.eventType === "error"));
    // A run that is over is not stopped again.
    assert.equal((await runs.cancelRun(runId))!.status, "cancelled");
    assert.equal(fake.cancelled.length, 1);
  });
});

test("a reply that belongs to no run goes to the conversation it was written in", async () => {
  await withRuns(async (runs, fake, slack) => {
    const id = fake.reply("sess-9", "task-1");
    await runs.adapter.deliver("C9", "2.000", say("**task** result", id));
    await until(() => slack.posts.length === 1);
    assert.deepEqual(slack.posts, [{ channel: "C9", text: "*task* result", thread_ts: "2.000" }]);
    // NanoClaw offers one again when it was not told in time that it was delivered.
    await runs.adapter.deliver("C9", "2.000", say("**task** result", id));
    await sleep(30);
    assert.equal(slack.posts.length, 1);
  });
});

test("a finished message is not the end of its run until the reply is there", async () => {
  // Seen in production: a follow-up to a warm container was completed after 1 s, its run ended
  // with no text, and its answer was posted 10 s later as a message of its own.
  await withRuns(
    async (runs, fake, slack) => {
      const run = await ask(runs);
      // At work for as long as this test takes, however busy the machine is.
      fake.setActive(Date.now() + 60_000);
      fake.states.set(run.messageId, "completed");
      await sleep(120);
      assert.equal(run.ended(), undefined, "ended while its agent was still at work");
      const id = fake.reply(run.sessionId, run.messageId);
      await runs.adapter.deliver("C1", "1.000", say("here it is", id));
      await until(() => run.ended() !== undefined);
      assert.equal(run.ended()!.eventType, "done");
      assert.equal(run.ended()!.message, "here it is");
      assert.equal(slack.posts.length, 0);
    },
    { silentCapMs: 60_000 },
  );
});

test("a run whose agent has nothing to say ends once the agent is quiet", async () => {
  await withRuns(async (runs, fake) => {
    const run = await ask(runs);
    fake.setActive(Date.now());
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined);
    assert.equal(run.ended()!.eventType, "done");
    assert.equal(run.ended()!.message, null);
  });
});

test("a reply is of the run whose message it answers, and of no other in the channel", async () => {
  await withRuns(async (runs, fake, slack) => {
    const first = await ask(runs, "C1/1.000");
    const second = await ask(runs, "C1/2.000");
    // The agent names the channel and no thread. The message it answers says which run it is of.
    const id = fake.reply(first.sessionId, first.messageId);
    await runs.adapter.deliver("C1", null, say("for the first", id));
    fake.states.set(first.messageId, "completed");
    fake.states.set(second.messageId, "completed");
    await until(() => first.ended() !== undefined && second.ended() !== undefined);
    assert.equal(first.ended()!.message, "for the first");
    assert.equal(second.ended()!.message, null);
    assert.equal(slack.posts.length, 0);
  });
});

test("a scheduled task's post in a channel is not taken for the answer of a run there", async () => {
  await withRuns(async (runs, fake, slack) => {
    const run = await ask(runs, "C1/top");
    await runs.adapter.deliver("C1", null, say("daily report", fake.reply("sess-7", "task-1")));
    const id = fake.reply(run.sessionId, run.messageId);
    await runs.adapter.deliver("C1", "top", say("the answer", id));
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined && slack.posts.length === 1);
    assert.equal(run.ended()!.message, "the answer");
    assert.equal(slack.posts[0]!.text, "daily report");
  });
});

test("a run's message to another channel is posted there, and is no answer here", async () => {
  await withRuns(async (runs, fake, slack) => {
    const run = await ask(runs, "C1/1.000");
    const id = fake.reply(run.sessionId, run.messageId);
    await runs.adapter.deliver("CFEED", null, say("an update", id));
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined && slack.posts.length === 1);
    assert.equal(run.ended()!.message, "NO_REPLY");
    assert.deepEqual(slack.posts, [{ channel: "CFEED", text: "an update" }]);
  });
});

test("a reply that comes after its run ended is posted in the run's conversation", async () => {
  await withRuns(async (runs, fake, slack) => {
    const run = await ask(runs);
    await runs.adapter.deliver("C1", "1.000", say("one", fake.reply(run.sessionId, run.messageId)));
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined);
    const late = fake.reply(run.sessionId, run.messageId);
    await runs.adapter.deliver("C1", "1.000", say("two", late));
    await until(() => slack.posts.length === 1);
    assert.deepEqual(slack.posts, [{ channel: "C1", text: "two", thread_ts: "1.000" }]);
  });
});

test("a stopped run's late reply is not posted", async () => {
  await withRuns(async (runs, fake, slack) => {
    const run = await ask(runs);
    await runs.cancelRun(run.runId);
    const late = fake.reply(run.sessionId, run.messageId);
    await runs.adapter.deliver("C1", "1.000", say("never mind", late));
    await sleep(30);
    assert.equal(slack.posts.length, 0);
  });
});

test("replies survive a restart in the middle of a run, and are not taken twice", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nanoclaw-runs-"));
  const fake = fakeHost();
  const slack = fakeSlack();
  const before = openRuns(dir, fake, slack);
  const run = await ask(before);
  fake.states.set(run.messageId, "processing");
  const first = fake.reply(run.sessionId, run.messageId);
  await before.adapter.deliver("C1", "1.000", say("part one", first));
  await before.stop();
  await assert.rejects(
    async () => before.adapter.deliver("C1", "1.000", say("part two", "x:y")),
    /stopping/,
  );
  const after = openRuns(dir, fake, slack);
  try {
    await after.adapter.deliver("C1", "1.000", say("part one", first));
    const second = fake.reply(run.sessionId, run.messageId);
    await after.adapter.deliver("C1", "1.000", say("part two", second));
    fake.states.set(run.messageId, "completed");
    let stored = await after.getRun(run.runId);
    for (let i = 0; i < 200 && !stored!.terminal; i++) {
      await sleep(5);
      stored = await after.getRun(run.runId);
    }
    assert.equal(stored!.status, "succeeded");
    assert.equal(stored!.finalText, "part one\n\npart two");
    // Offered once more after the end: it is in the answer already.
    await after.adapter.deliver("C1", "1.000", say("part two", second));
    await sleep(30);
    assert.equal(slack.posts.length, 0);
  } finally {
    await after.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message NanoClaw gave up on fails its run, and what was said is still posted", async () => {
  await withRuns(async (runs, fake, slack) => {
    const run = await ask(runs);
    await runs.adapter.deliver(
      "C1",
      "1.000",
      say("so far", fake.reply(run.sessionId, run.messageId)),
    );
    fake.states.set(run.messageId, "failed");
    await until(() => run.ended() !== undefined);
    assert.equal(run.ended()!.eventType, "error");
    assert.equal((await runs.getRun(run.runId))!.errorCode, "run_failed");
    await until(() => slack.posts.length === 1);
    assert.equal(slack.posts[0]!.text, "so far");
  });
});

test("a message NanoClaw does not have is a failed run, not an answered one", async () => {
  await withRuns(async (runs, fake) => {
    const run = await ask(runs);
    fake.states.delete(run.messageId);
    await until(() => run.ended() !== undefined);
    assert.equal(run.ended()!.eventType, "error");
    assert.equal((await runs.getRun(run.runId))!.errorCode, "session_gone");
  });
});

test("a run that could not be stopped goes on, and can be stopped again", async () => {
  await withRuns(async (runs, fake) => {
    const run = await ask(runs);
    fake.faults.cancel = new Error("docker is away");
    assert.equal(await runs.cancelRun(run.runId), undefined);
    assert.equal((await runs.getRun(run.runId))!.terminal, false);
    fake.faults.cancel = undefined;
    assert.equal((await runs.cancelRun(run.runId))!.status, "cancelled");
  });
});

test("stopping a run that has its answer leaves it answered", async () => {
  await withRuns(
    async (runs, fake) => {
      const run = await ask(runs);
      await runs.adapter.deliver(
        "C1",
        "1.000",
        say("done", fake.reply(run.sessionId, run.messageId)),
      );
      fake.states.set(run.messageId, "completed");
      const stopped = await runs.cancelRun(run.runId);
      assert.equal(stopped!.status, "succeeded");
      assert.equal(stopped!.finalText, "done");
      assert.equal(fake.cancelled.length, 0);
    },
    { settleMs: 60_000 },
  );
});

test("a run whose container does not start waits for NanoClaw to start it", async () => {
  await withRuns(async (runs, fake) => {
    fake.faults.wake = new Error("no image");
    const run = await ask(runs);
    await sleep(30);
    assert.equal(run.ended(), undefined);
    await runs.adapter.deliver("C1", "1.000", say("ok", fake.reply(run.sessionId, run.messageId)));
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined);
    assert.equal(run.ended()!.message, "ok");
  });
});

test("a message that was written although writing it failed is not sent again", async () => {
  await withRuns(async (runs, fake) => {
    fake.faults.writeAfter = new Error("disk was slow");
    const run = await ask(runs);
    assert.equal((await runs.getRun(run.runId))!.terminal, false);
    fake.faults.writeAfter = undefined;
    fake.faults.write = new Error("disk is full");
    const before = (await runs.listRuns("nanoclaw", "ag-1"))!.length;
    await assert.rejects(ask(runs, "C2/top"), /disk is full/);
    // No run is on record for it, so the gateway sends the message again.
    assert.equal((await runs.listRuns("nanoclaw", "ag-1"))!.length, before);
  });
});

test("a question card is refused, so its agent does not wait for an answer", async () => {
  await withRuns(async (runs, fake) => {
    const run = await ask(runs);
    await assert.rejects(
      async () =>
        runs.adapter.deliver("C1", "1.000", {
          kind: "chat-sdk",
          content: { type: "ask_question", questionId: "q1", title: "Which?", options: ["a"] },
          deliveryId: fake.reply(run.sessionId, run.messageId),
        }),
      /ask in a plain message/,
    );
  });
});

test("cards read as text, and an edit replaces the reply it names", async () => {
  assert.equal(readOutbound({ type: "card", card: {}, fallbackText: "plain" }).text, "plain");
  assert.equal(
    readOutbound({
      type: "card",
      fallbackText: "",
      card: {
        title: "Build",
        children: [{ type: "text", text: "It passed" }],
        actions: [{ label: "Open", url: "https://example.com" }],
      },
    }).text,
    "Build\nIt passed\n[Open](https://example.com)",
  );
  await withRuns(async (runs, fake) => {
    const run = await ask(runs);
    const first = fake.reply(run.sessionId, run.messageId);
    await runs.adapter.deliver("C1", "1.000", say("3 of 5", first));
    await runs.adapter.deliver("C1", "1.000", {
      kind: "chat",
      content: { operation: "edit", messageId: first, text: "5 of 5" },
      deliveryId: fake.reply(run.sessionId, run.messageId),
    });
    fake.states.set(run.messageId, "completed");
    await until(() => run.ended() !== undefined);
    assert.equal(run.ended()!.message, "5 of 5");
  });
});

test("a file that could not be attached is named in the answer, whose text is kept", async () => {
  await withRuns(
    async (runs, fake) => {
      const run = await ask(runs);
      await runs.adapter.deliver("C1", "1.000", {
        ...say("the report", fake.reply(run.sessionId, run.messageId)),
        files: [{ filename: "a.pdf", data: Buffer.from("x") }],
      });
      fake.states.set(run.messageId, "completed");
      await until(() => run.ended() !== undefined);
      assert.equal(run.ended()!.message, "the report\n\nI couldn't attach a.pdf (Slack is away).");
    },
    {
      onFiles: async () => {
        throw new Error("Slack is away");
      },
    },
  );
});

test("one run's stuck check holds up no other", async () => {
  await withRuns(async (runs, fake) => {
    const stuck = await ask(runs, "C1/1.000");
    const other = await ask(runs, "C2/1.000");
    const state = fake.host.messageState;
    let answer!: (state: State) => void;
    const never = new Promise<State>((resolve) => (answer = resolve));
    fake.host.messageState = (ag, session, messageId) =>
      messageId === stuck.messageId ? never : state(ag, session, messageId);
    await sleep(20);
    fake.states.set(other.messageId, "completed");
    await until(() => other.ended() !== undefined);
    assert.equal(stuck.ended(), undefined);
    answer("pending");
  });
});

test("a session NanoClaw no longer has is refused in the words the gateway's host probe expects", async () => {
  await withRuns(async (runs) => {
    await assert.rejects(
      runs.sessions.sendMessage("sess-unknown", "nanoclaw", { prompt: "hi" }),
      /Session not found/,
    );
  });
});

test("the channel is the leon-slack channel and threads", async () => {
  await withRuns(async (runs) => {
    assert.equal(runs.adapter.channelType, LEON_CHANNEL);
    assert.equal(runs.adapter.supportsThreads, true);
  });
});

test("a failed run carries the provider's own words, and a usage limit is coded as one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nanoclaw-runs-"));
  const fake = fakeHost();
  const runs = openRuns(dir, fake, fakeSlack(), {
    explainFailure: async ({ platformId }) =>
      platformId === "C4"
        ? "You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM."
        : undefined,
  });
  try {
    const { sessionId } = await runs.sessions.create("ag-1", "nanoclaw", {
      reason: "Slack conversation C4/top",
    });
    const events: AgentSessionEvent[] = [];
    const { runId } = await runs.sessions.sendMessage(sessionId, "nanoclaw", {
      prompt: "hi",
      onEvent: (event) => events.push(event),
    });
    await runs.adapter.deliver("C4", "top", {
      kind: "chat",
      content: { text: "Sorry, something went wrong and I couldn't answer.", failureNotice: true },
    });
    fake.states.set(`leon-${runId}`, "completed");
    await until(() => events.some((e) => e.eventType === "error"));
    const failed = events.find((e) => e.eventType === "error")!;
    assert.match(String(failed.payload?.error), /usage limit/);
    assert.equal(failed.payload?.errorCode, "provider_quota");
    assert.equal((await runs.getRun(runId))!.errorCode, "provider_quota");
  } finally {
    await runs.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provider's error is read from the newest archive of the conversation that ended in one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leon-archive-"));
  try {
    const archive = (from: string, status: string, reply: string) =>
      [
        "# Codex Conversation",
        "",
        "Provider: codex",
        "",
        "---",
        "",
        `Archived: 2026-12-18 17:40 · Status: ${status}`,
        "",
        `**User**: <message id="2" from="${from}" sender="Slack">hi</message>`,
        "",
        `**Assistant**: ${reply}`,
        "",
      ].join("\n");
    writeFileSync(
      path.join(dir, "a.md"),
      archive(
        "unknown:leon-slack:C1",
        "error",
        "Error: You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM.",
      ),
    );
    writeFileSync(path.join(dir, "b.md"), archive("slack-c2", "error", "Error: something else"));
    writeFileSync(path.join(dir, "c.md"), archive("slack-c3", "ok", "pong"));
    writeFileSync(path.join(dir, "d.md"), archive("feed-nanoclaw", "error", "Error: a limit"));
    const since = Date.now() - 60_000;
    assert.equal(
      await archivedProviderError(dir, { platformId: "C1", startedAt: since }),
      "You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM.",
    );
    assert.equal(
      await archivedProviderError(dir, { platformId: "C2", startedAt: since }),
      "something else",
      "a conversation is named by its destination",
    );
    assert.equal(
      await archivedProviderError(dir, {
        platformId: "C4",
        startedAt: since,
        localName: "feed-nanoclaw",
      }),
      "a limit",
      "or by the name it was given",
    );
    assert.equal(
      await archivedProviderError(dir, { platformId: "C4", startedAt: since }),
      undefined,
    );
    assert.equal(
      await archivedProviderError(dir, { platformId: "C3", startedAt: since }),
      undefined,
    );
    assert.equal(
      await archivedProviderError(dir, { platformId: "C1", startedAt: Date.now() + 60_000 }),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
