import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { type AcpServerOptions, type Responder, serveAcp } from "#acp";

process.env.ORCAROUTER_LOG = join(mkdtempSync(join(tmpdir(), "orcarouter-")), "test.log");

type Message = Record<string, any>;

/** An ACP conversation with the server, as Orca has it. */
function conversation(respond: Responder, extra: Partial<AcpServerOptions> = {}) {
  const input = new PassThrough();
  const messages: Message[] = [];
  const waiters: { match: (message: Message) => boolean; resolve: (message: Message) => void }[] =
    [];
  const served = serveAcp({
    input,
    write: (line) => {
      const message = JSON.parse(line) as Message;
      messages.push(message);
      for (const waiter of waiters.slice()) {
        if (waiter.match(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    },
    respond,
    ...extra,
  });
  const next = (match: (message: Message) => boolean) =>
    new Promise<Message>((resolve) => {
      const found = messages.find(match);
      if (found) resolve(found);
      else waiters.push({ match, resolve });
    });
  return {
    messages,
    send: (message: Message) => input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"),
    reply: (id: number) => next((message) => message.id === id && message.method === undefined),
    next,
    close: async () => {
      input.end();
      await served;
    },
  };
}

test("Orca's handshake: initialize, a session with its options, and setting one", async () => {
  const acp = conversation(async () => "end_turn");
  acp.send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  const initialized = await acp.reply(1);
  assert.equal(initialized.result.agentInfo.name, "orcarouter");
  assert.equal(initialized.result.protocolVersion, 1);

  acp.send({ id: 2, method: "session/new", params: { cwd: "/work/repo", mcpServers: [] } });
  const created = await acp.reply(2);
  const sessionId = created.result.sessionId as string;
  assert.match(sessionId, /^router-[0-9a-f]{32}$/);
  assert.deepEqual(
    created.result.configOptions.map((option: Message) => option.id),
    ["model", "allow_all"],
  );
  const commands = await acp.next(
    (message) => message.params?.update?.sessionUpdate === "available_commands_update",
  );
  assert.deepEqual(
    commands.params.update.availableCommands.map((command: Message) => command.name),
    ["limits", "dry", "new"],
  );
  // the session's id reaches Orca before anything about the session
  assert.ok(acp.messages.indexOf(created) < acp.messages.indexOf(commands));

  // Orca turns on allow_all right away and needs the list back, or it says Copilot couldn't start.
  acp.send({
    id: 3,
    method: "session/set_config_option",
    params: { sessionId, configId: "allow_all", value: "on" },
  });
  const set = await acp.reply(3);
  assert.equal(
    set.result.configOptions.find((option: Message) => option.id === "allow_all").currentValue,
    "on",
  );

  acp.send({ id: 4, method: "session/list", params: {} });
  assert.deepEqual((await acp.reply(4)).result, { sessions: [] });
  acp.send({ id: 5, method: "session/load", params: {} });
  assert.equal((await acp.reply(5)).error.code, -32601);
  acp.send({ method: "some/notification", params: {} }); // no reply to a notification
  await acp.close();
  assert.equal(acp.messages.filter((message) => message.error).length, 1);
});

test("a prompt gets the session's folder and permission setting, and streams back", async () => {
  const seen: Message[] = [];
  const acp = conversation(
    async (prompt, context) => {
      seen.push({ prompt, cwd: context.cwd, allowAll: context.allowAll });
      context.say("Reading your plans…");
      context.update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "ls",
        kind: "execute",
        status: "in_progress",
      });
      return "end_turn";
    },
    { allowAll: "on" },
  );
  acp.send({ id: 1, method: "session/new", params: { cwd: "/work/repo" } });
  const sessionId = (await acp.reply(1)).result.sessionId as string;
  const prompt = [{ type: "text", text: "fix the bug" }];
  acp.send({ id: 2, method: "session/prompt", params: { sessionId, prompt } });
  assert.deepEqual((await acp.reply(2)).result, { stopReason: "end_turn" });
  assert.deepEqual(seen, [{ prompt, cwd: "/work/repo", allowAll: "on" }]);
  const updates = acp.messages
    .filter(
      (message) => message.method === "session/update" && message.params.sessionId === sessionId,
    )
    .map((message) => message.params.update.sessionUpdate as string);
  assert.deepEqual(updates, ["available_commands_update", "agent_message_chunk", "tool_call"]);
  await acp.close();
});

test("a permission request goes to Orca and its answer comes back", async () => {
  const acp = conversation(async (_prompt, context) => {
    const answer = await context.requestPermission({
      toolCall: { toolCallId: "p1", title: "rm -rf build" },
      options: [],
    });
    context.say(JSON.stringify(answer));
    return "end_turn";
  });
  acp.send({ id: 1, method: "session/new", params: { cwd: "/work" } });
  const sessionId = (await acp.reply(1)).result.sessionId as string;
  acp.send({
    id: 2,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "clean" }] },
  });
  const asked = await acp.next((message) => message.method === "session/request_permission");
  assert.equal(asked.params.sessionId, sessionId);
  assert.equal(asked.params.toolCall.title, "rm -rf build");
  acp.send({ id: asked.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  await acp.reply(2);
  assert.ok(
    acp.messages.some(
      (message) =>
        message.params?.update?.content?.text ===
        '{"outcome":{"outcome":"selected","optionId":"allow"}}',
    ),
  );
  await acp.close();
});

test("cancelling aborts the turn; a failing turn still ends; closing ends every session", async () => {
  const closed: string[] = [];
  const acp = conversation(
    async (prompt, context) => {
      if (JSON.stringify(prompt).includes("fail")) throw new Error("boom");
      await new Promise((resolve) =>
        context.signal.addEventListener("abort", resolve, { once: true }),
      );
      return "end_turn";
    },
    { closeSession: (sessionId) => closed.push(sessionId) },
  );
  acp.send({ id: 1, method: "session/new", params: { cwd: "/work" } });
  const sessionId = (await acp.reply(1)).result.sessionId as string;
  acp.send({
    id: 2,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "long task" }] },
  });
  acp.send({ method: "session/cancel", params: { sessionId } });
  assert.deepEqual((await acp.reply(2)).result, { stopReason: "cancelled" });

  acp.send({
    id: 3,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "fail" }] },
  });
  assert.deepEqual((await acp.reply(3)).result, { stopReason: "end_turn" });
  assert.ok(
    acp.messages.some((message) =>
      String(message.params?.update?.content?.text ?? "").includes("router hit an error"),
    ),
  );

  acp.send({ id: 4, method: "session/new", params: { cwd: "/other" } });
  const second = (await acp.reply(4)).result.sessionId as string;
  acp.send({ id: 5, method: "session/close", params: { sessionId: second } });
  await acp.reply(5);
  assert.deepEqual(closed, [second]);
  await acp.close();
  assert.deepEqual(closed, [second, sessionId]);
});
