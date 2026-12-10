import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PromptContext, SessionUpdate, StopReason } from "#acp";
import { candidate } from "#candidates";
import { CopilotAcp, copilotFusionTier, copilotLabel } from "#copilot-acp";
import { createRouter } from "#orcarouter";
import type { Subagent, SubagentOptions } from "#subagent";

const work = mkdtempSync(join(tmpdir(), "orcarouter-copilot-"));
process.env.ORCAROUTER_LOG = join(work, "test.log");

const text = (updates: SessionUpdate[]) =>
  updates
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => (update.content as { text: string }).text)
    .join("");

function context(sessionId: string, said: string[]): PromptContext {
  const signal = new AbortController().signal;
  return {
    sessionId,
    cwd: "/work/repo",
    allowAll: "auto",
    signal,
    say: (value) => said.push(value),
    update: () => {},
    requestPermission: async () => ({}),
    cancelled: () => signal.aborted,
  };
}

test("@copilot runs GitHub Copilot itself, without routing, and keeps it for follow-ups", async () => {
  const decided: string[] = [];
  const started: { label: string; options: SubagentOptions; tasks: string[]; closed: boolean }[] =
    [];
  const fake = (label: string, options: SubagentOptions): Subagent => {
    const record = { label, options, tasks: [] as string[], closed: false };
    started.push(record);
    return {
      label,
      run: async (task): Promise<StopReason> => {
        record.tasks.push(task);
        return "end_turn";
      },
      close: () => {
        record.closed = true;
      },
    };
  };
  const router = createRouter({
    decide: async (task) => {
      decided.push(task);
      return { choice: candidate("claude", "claude-opus-5-5", "high"), explanation: "why" };
    },
    start: (choice, options) => fake(choice.label, options),
    startCopilot: (options) => fake("GitHub Copilot · Fusion Max", options),
  });
  const said: string[] = [];
  const blocks = (value: string) => [{ type: "text", text: value }];

  // alone, it only says how to use it
  await router.respond(blocks("@copilot"), context("s1", said));
  assert.match(said.join(""), /Usage: `@copilot <task>`/);
  assert.equal(started.length, 0);

  // /dry says what would run and starts nothing
  said.length = 0;
  await router.respond(blocks("/dry @Copilot explain this repo"), context("s1", said));
  assert.match(said.join(""), /\*\*Would run: GitHub Copilot · Fusion/);
  assert.equal(started.length, 0);

  said.length = 0;
  await router.respond(blocks("@copilot explain this repo"), context("s1", said));
  assert.match(said.join(""), /\*\*→ GitHub Copilot · Fusion Max\*\*, working here\./);
  assert.match(said.join(""), /Copilot plan's credits/);
  await router.respond(blocks("now the tests"), context("s1", said));
  assert.deepEqual(decided, [], "Copilot's tasks are never routed");
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]?.tasks, ["explain this repo", "now the tests"]);
  assert.equal(started[0]?.options.cwd, "/work/repo");
  assert.equal(started[0]?.options.allowAll, "auto");

  // a routed task ends Copilot, and @copilot ends the routed agent
  await router.respond(blocks("/new fix the flaky test"), context("s1", said));
  assert.equal(started[0]?.closed, true);
  assert.deepEqual(decided, ["fix the flaky test"]);
  await router.respond(blocks("@copilot review it"), context("s1", said));
  assert.equal(started[1]?.closed, true);
  assert.deepEqual(started[2]?.tasks, ["review it"]);
});

test("the Fusion tier comes from the environment, then Copilot's settings", () => {
  const home = mkdtempSync(join(work, "home-"));
  const env = { COPILOT_HOME: home };
  assert.equal(copilotFusionTier(env), undefined);
  writeFileSync(
    join(home, "settings.json"),
    '{\n  // Copilot allows comments\n  "fusionTier": "Max",\n  "model": "auto"\n}\n',
  );
  assert.equal(copilotFusionTier(env), "max");
  assert.equal(copilotFusionTier({ ...env, ORCAROUTER_COPILOT_TIER: "high" }), "high");
  assert.equal(copilotFusionTier({ ...env, ORCAROUTER_COPILOT_TIER: "turbo" }), "max");
  assert.equal(copilotLabel("max"), "GitHub Copilot · Fusion Max");
  assert.equal(copilotLabel(undefined), "GitHub Copilot · Fusion");
});

/** A stand-in for `copilot --acp` that logs what it gets and answers as Copilot 1.0.123 does. */
const FAKE_COPILOT = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const say = (sessionId, text) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const waiting = new Map();
let asked = 0;
createInterface({ input: process.stdin }).on("line", async (line) => {
  appendFileSync(process.env.FAKE_COPILOT_LOG, line + "\\n");
  const message = JSON.parse(line);
  if (message.method === undefined) return waiting.get(message.id)?.(message.result);
  const { id, method, params } = message;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") {
    say("cs1", "Warning: a skill was redacted.");
    return send({ id, result: { sessionId: "cs1", configOptions: [] } });
  }
  if (method === "session/set_config_option") return send({ id, result: { configOptions: [] } });
  if (method === "session/prompt") {
    const task = params.prompt[0].text;
    if (task.startsWith("/model fusion")) {
      say("cs1", "Model changed to: Copilot Fusion for this session");
      return send({ id, result: { stopReason: "end_turn" } });
    }
    say("cs1", "echo: " + task + "\\n");
    const answer = await new Promise((resolve) => {
      waiting.set(++asked, resolve);
      send({ id: asked, method: "session/request_permission", params: { sessionId: "cs1", toolCall: { toolCallId: "t1", title: "rm -rf build" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
    });
    say("cs1", "permission: " + answer.outcome.optionId);
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, error: { code: -32601, message: method + " isn't supported" } });
});
`;

test("Copilot runs on Fusion with the chat's permissions, and its questions go to Orca", async () => {
  const fake = join(work, "copilot");
  writeFileSync(fake, FAKE_COPILOT);
  chmodSync(fake, 0o755);
  const log = join(work, "copilot-acp.jsonl");
  process.env.ORCAROUTER_REAL_COPILOT = fake;
  process.env.FAKE_COPILOT_LOG = log;

  const updates: SessionUpdate[] = [];
  const asked: Record<string, unknown>[] = [];
  const copilot = new CopilotAcp(
    {
      cwd: work,
      allowAll: "auto",
      update: (update) => updates.push(update),
      requestPermission: async (params) => {
        asked.push(params);
        return { outcome: { outcome: "selected", optionId: "allow" } };
      },
    },
    "max",
  );
  try {
    assert.equal(copilot.label, "GitHub Copilot · Fusion Max");
    assert.equal(await copilot.run("fix it", new AbortController().signal), "end_turn");
    assert.equal(text(updates), "echo: fix it\npermission: allow");
    assert.equal(asked.length, 1);
    assert.equal(
      asked[0]?.sessionId,
      undefined,
      "Orca's chat gets the router's session, not Copilot's",
    );

    // a follow-up goes to the same session, with no second setup
    assert.equal(await copilot.run("and again", new AbortController().signal), "end_turn");
    const received = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, any> });
    const sent = received
      .filter((message) => message.method)
      .map((message) =>
        message.method === "session/prompt"
          ? `prompt ${message.params?.prompt[0].text}`
          : message.method === "session/set_config_option"
            ? `set ${message.params?.configId}=${message.params?.value}`
            : String(message.method),
      );
    assert.deepEqual(sent, [
      "initialize",
      "session/new",
      "set allow_all=auto",
      "prompt /model fusion max",
      "prompt fix it",
      "prompt and again",
    ]);
  } finally {
    copilot.close();
    delete process.env.ORCAROUTER_REAL_COPILOT;
  }
});
