import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSessionEvent } from "#agent-sessions";
import { archivedProviderError } from "#host";
import type { NanoclawHostApi } from "#nanoclaw-host-api";
import { LEON_CHANNEL, NanoclawRuns, type DeliveredReply } from "#nanoclaw-runs";

type State = "pending" | "processing" | "completed" | "failed" | "unknown";

/** NanoClaw as the run layer sees it: sessions, inbound messages and their states. */
function fakeHost() {
  const states = new Map<string, State>();
  const written: { sessionId: string; messageId: string; text: string; threadId: string }[] = [];
  const cancelled: string[] = [];
  const sessions = new Map<string, string>();
  let undelivered = 0;
  const host = {
    version: 1,
    projectRoot: "/nanoclaw",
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
      written.push(opts);
      states.set(opts.messageId, "pending");
    },
    wake: async () => true,
    messageState: async (_ag: string, _s: string, messageId: string) =>
      states.get(messageId) ?? "unknown",
    undeliveredCount: async () => undelivered,
    cancelMessage: async (_ag: string, _s: string, messageId: string) => {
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
    setUndelivered: (n: number) => {
      undelivered = n;
    },
  };
}

async function withRuns(
  fn: (
    runs: NanoclawRuns,
    fake: ReturnType<typeof fakeHost>,
    strays: DeliveredReply[],
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nanoclaw-runs-"));
  const fake = fakeHost();
  const strays: DeliveredReply[] = [];
  const runs = new NanoclawRuns({
    host: fake.host,
    agentGroupId: "ag-1",
    dataDir: dir,
    log: () => {},
    pollMs: 5,
    deliveryWaitMs: 50,
    onStrayReply: (reply) => {
      strays.push(reply);
    },
  });
  runs.start();
  try {
    await fn(runs, fake, strays);
  } finally {
    runs.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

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
  await withRuns(async (runs, fake) => {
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
    assert.ok(!events.some((e) => e.eventType === "done"), "ended before its reply was delivered");
    await runs.adapter.deliver("C1", "top", { kind: "chat", content: { text: "late" } });
    fake.setUndelivered(0);
    await until(() => events.some((e) => e.eventType === "done"));
    assert.equal(events.find((e) => e.eventType === "done")!.message, "late");
  });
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
  await withRuns(async (runs, _fake, strays) => {
    await runs.adapter.deliver("C9", "2.000", { kind: "chat", content: { text: "task result" } });
    assert.equal(strays.length, 1);
    assert.equal(strays[0]!.text, "task result");
    assert.equal(strays[0]!.threadId, "2.000");
    assert.equal(strays[0]!.runId, null);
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
  const runs = new NanoclawRuns({
    host: fake.host,
    agentGroupId: "ag-1",
    dataDir: dir,
    log: () => {},
    pollMs: 5,
    deliveryWaitMs: 50,
    explainFailure: async ({ platformId }) =>
      platformId === "C4"
        ? "You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM."
        : undefined,
  });
  runs.start();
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
    runs.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provider's error is read from the newest archive of the conversation that ended in one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leon-archive-"));
  try {
    const archive = (platformId: string, status: string, reply: string) =>
      [
        "# Codex Conversation",
        "",
        "Provider: codex",
        "",
        "---",
        "",
        `Archived: 2026-12-18 17:40 · Status: ${status}`,
        "",
        `**User**: <message id="2" from="unknown:leon-slack:${platformId}" sender="Slack">hi</message>`,
        "",
        `**Assistant**: ${reply}`,
        "",
      ].join("\n");
    writeFileSync(
      path.join(dir, "a.md"),
      archive(
        "C1",
        "error",
        "Error: You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM.",
      ),
    );
    writeFileSync(path.join(dir, "b.md"), archive("C2", "error", "Error: something else"));
    writeFileSync(path.join(dir, "c.md"), archive("C3", "ok", "pong"));
    const since = Date.now() - 60_000;
    assert.equal(
      await archivedProviderError(dir, { platformId: "C1", startedAt: since }),
      "You’ve hit your usage limit. Try again at Dec 21st, 2026 2:51 PM.",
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
