import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PromptContext, SessionUpdate, StopReason } from "#acp";
import { type Candidate, candidate } from "#candidates";
import { ClaudeTranscript, claudeToolCall } from "#claude-terminal";
import { CodexEvents } from "#codex-exec";
import { HiddenTerminal, screenText } from "#hidden-terminal";
import { createRouter } from "#orcarouter";
import { answerPermission, pendingPermissions, permissionHook } from "#permission-hook";
import { sleep } from "#processes";
import type { Subagent, SubagentOptions } from "#subagent";

process.env.ORCAROUTER_LOG = join(mkdtempSync(join(tmpdir(), "orcarouter-")), "test.log");

const text = (updates: SessionUpdate[]) =>
  updates
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text: string }).text)
    .join("");

function context(
  sessionId: string,
  said: string[],
  signal = new AbortController().signal,
): PromptContext {
  return {
    sessionId,
    cwd: "/work/repo",
    allowAll: "on",
    signal,
    say: (value) => said.push(value),
    update: () => {},
    requestPermission: async () => ({}),
    cancelled: () => signal.aborted,
  };
}

test("the first task starts a subagent in the chat; later messages go to it", async () => {
  const started: {
    choice: Candidate;
    options: SubagentOptions;
    tasks: string[];
    closed: boolean;
  }[] = [];
  const router = createRouter({
    decide: async (_task, forced) => ({
      choice: forced?.includes("codex")
        ? candidate("codex", "gpt-6.2-sol", "medium")
        : candidate("claude", "claude-opus-5-5", "high"),
      explanation: "why",
    }),
    start: (choice, options): Subagent => {
      const record = { choice, options, tasks: [] as string[], closed: false };
      started.push(record);
      return {
        label: choice.label,
        run: async (task): Promise<StopReason> => {
          record.tasks.push(task);
          return "end_turn";
        },
        close: () => {
          record.closed = true;
        },
      };
    },
  });
  const said: string[] = [];
  const blocks = (value: string) => [{ type: "text", text: value }];
  await router.respond(blocks("fix the flaky test"), context("s1", said));
  assert.match(said.join(""), /\*\*→ Claude Code · Opus 5\.5 · high\*\*, working here\./);
  await router.respond(blocks("now add a regression test"), context("s1", said));
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]?.tasks, ["fix the flaky test", "now add a regression test"]);
  assert.equal(started[0]?.options.cwd, "/work/repo");
  assert.equal(started[0]?.options.allowAll, "on");

  // /dry never starts anything, and /limits doesn't disturb the agent
  await router.respond(blocks("/dry something else"), context("s1", said));
  assert.equal(started.length, 1);

  // @codex routes afresh and ends the old agent
  await router.respond(blocks("@codex review it"), context("s1", said));
  assert.equal(started.length, 2);
  assert.equal(started[0]?.closed, true);
  assert.deepEqual(started[1]?.tasks, ["review it"]);
  assert.equal(started[1]?.choice.pool, "codex");

  // each chat has its own agent; closing a chat ends it
  await router.respond(blocks("other chat"), context("s2", said));
  assert.equal(started.length, 3);
  router.closeSession("s2");
  assert.equal(started[2]?.closed, true);
});

test("Claude Code's transcript becomes chat text, tool calls and a plan", () => {
  const updates: SessionUpdate[] = [];
  const transcript = new ClaudeTranscript((update) => updates.push(update));
  const assistant = (...content: unknown[]) => ({
    type: "assistant",
    message: { role: "assistant", content },
  });
  transcript.forward({ type: "user", message: { role: "user", content: "fix it" } });
  transcript.forward(assistant({ type: "thinking", thinking: "Look at the test first." }));
  transcript.forward(assistant({ type: "text", text: "Checking the test." }));
  transcript.forward(
    assistant({
      type: "tool_use",
      id: "t1",
      name: "Bash",
      input: { command: "npm test", description: "Run tests" },
    }),
  );
  transcript.forward({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "1 failing" }] },
      ],
    },
  });
  transcript.forward(
    assistant({
      type: "tool_use",
      id: "t2",
      name: "TodoWrite",
      input: { todos: [{ content: "Fix", status: "in_progress" }] },
    }),
  );
  transcript.forward({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] },
  });
  transcript.forward({
    ...assistant({ type: "text", text: "inside a subagent" }),
    isSidechain: true,
  });
  transcript.forward(assistant({ type: "text", text: "Fixed." }));
  assert.deepEqual(
    updates.map((update) => update.sessionUpdate),
    [
      "agent_thought_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "plan",
      "agent_message_chunk",
    ],
  );
  assert.equal(text(updates), "Checking the test.\n\nFixed.");
  assert.deepEqual(
    { ...updates[2], rawInput: undefined },
    {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "npm test",
      kind: "execute",
      status: "in_progress",
      rawInput: undefined,
    },
  );
  assert.deepEqual(updates[3], {
    sessionUpdate: "tool_call_update",
    toolCallId: "t1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "1 failing" } }],
  });
  assert.deepEqual(updates[4], {
    sessionUpdate: "plan",
    entries: [{ content: "Fix", status: "in_progress", priority: "medium" }],
  });
  assert.equal(transcript.texts, 2);
  transcript.startTurn();
  assert.equal(transcript.texts, 0);
});

test("Claude Code's tools get titles and kinds", () => {
  assert.deepEqual(claudeToolCall("Read", { file_path: "/a.ts" }), {
    title: "Read /a.ts",
    kind: "read",
    locations: [{ path: "/a.ts" }],
  });
  assert.equal(claudeToolCall("Edit", { file_path: "/a.ts" }).kind, "edit");
  assert.equal(claudeToolCall("Grep", { pattern: "TODO" }).title, "Search for TODO");
  assert.equal(claudeToolCall("mcp__linear__get_issue", {}).title, "linear: get_issue");
  assert.equal(claudeToolCall("Bash", { command: "x".repeat(300) }).title.length, 120);
});

test("Codex's events become chat text and tool calls, and its failures are shown", () => {
  const updates: SessionUpdate[] = [];
  const events = new CodexEvents((update) => updates.push(update));
  events.forward({ type: "thread.started", thread_id: "th-1" });
  events.forward({ type: "turn.started" });
  events.forward({
    type: "item.started",
    item: { id: "i1", type: "command_execution", command: "ls", status: "in_progress" },
  });
  events.forward({
    type: "item.completed",
    item: {
      id: "i1",
      type: "command_execution",
      command: "ls",
      aggregated_output: "a.ts\n",
      exit_code: 0,
      status: "completed",
    },
  });
  events.forward({
    type: "item.completed",
    item: {
      id: "i2",
      type: "file_change",
      changes: [{ path: "/a.ts", kind: "update" }],
      status: "completed",
    },
  });
  events.forward({
    type: "item.completed",
    item: { id: "i3", type: "agent_message", text: "Done." },
  });
  events.forward({ type: "turn.completed", usage: {} });
  assert.equal(events.threadId, "th-1");
  assert.equal(events.ended, true);
  assert.deepEqual(
    updates.map((update) => [update.sessionUpdate, update.status]),
    [
      ["tool_call", "in_progress"],
      ["tool_call_update", "completed"],
      ["tool_call", "completed"],
      ["agent_message_chunk", undefined],
    ],
  );

  updates.length = 0;
  events.startTurn();
  events.forward({ type: "error", message: "You've hit your usage limit." });
  events.forward({ type: "turn.failed", error: { message: "You've hit your usage limit." } });
  assert.equal(text(updates), "**Codex stopped:** You've hit your usage limit.");
  assert.equal(events.ended, true);
});

test("the permission hook waits for the chat's answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orcarouter-hook-"));
  const env = { ORCAROUTER_HOOK_DIR: dir };
  const input = JSON.stringify({
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "rm -rf build" },
  });
  const allowed = permissionHook({ env, input, timeoutMs: 5000 });
  let requests = pendingPermissions(dir, new Set());
  for (let tries = 0; !requests.length && tries < 50; tries++) {
    await sleep(20);
    requests = pendingPermissions(dir, new Set());
  }
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal((request.input as { tool_name: string }).tool_name, "Bash");
  assert.deepEqual(pendingPermissions(dir, new Set([request.id])), []);
  answerPermission(dir, request.id, { behavior: "allow" });
  assert.deepEqual(JSON.parse(await allowed), {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
  });
  assert.deepEqual(pendingPermissions(dir, new Set()), []);

  // nobody answers: denied; outside a router session: no decision at all
  const unanswered = JSON.parse(await permissionHook({ env, input, timeoutMs: 300 }));
  assert.equal(unanswered.hookSpecificOutput.decision.behavior, "deny");
  assert.equal(await permissionHook({ env: {}, input }), "");
});

test(
  "a hidden terminal runs a program in a real terminal and takes typed input",
  { skip: process.platform !== "darwin" },
  async () => {
    const terminal = new HiddenTerminal(
      "/bin/sh",
      ["-c", 'test -t 0 && echo "a terminal"; stty size; read line; echo "got $line"'],
      {
        cwd: tmpdir(),
        env: process.env,
      },
    );
    await sleep(300);
    terminal.write("hello\r");
    assert.equal(await terminal.exited, 0);
    assert.equal(terminal.running, false);
    const screen = terminal.screen();
    assert.match(screen, /a terminal/);
    assert.match(screen, /50 160/);
    assert.match(screen, /got hello/);
  },
);

test("terminal output reads as text", () => {
  assert.equal(
    screenText("\x1b[1mYes,\x1b[1CI\x1b[2Ctrust\x1b[0m\r\n\x1b]0;title\x07done"),
    "Yes, I  trust\ndone",
  );
});
