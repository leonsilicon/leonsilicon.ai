import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ToolRunContext } from "#agent-sessions";
import { ToolServer, type HostFile } from "#tool-server";
import type { RegisteredTool } from "#tools";

const SERVER = path.join(import.meta.dirname, "..", "plugin", "leon", "server.ts");

function echoTools(calls: string[] = []) {
  return new Map<string, RegisteredTool>([
    [
      "echo",
      {
        declaration: {
          name: "echo",
          displayName: "Echo",
          description: "Say it back",
          parametersSchema: { type: "object" },
        },
        handler: async (params) => {
          calls.push(String(params.text));
          return { said: params.text };
        },
      },
    ],
  ]);
}

function toolServer(port: number, calls: string[] = [], logs: string[] = []) {
  return new ToolServer({
    host: "127.0.0.1",
    port,
    tools: () => echoTools(calls),
    runOf: () => "run-1",
    agentGroupId: "ag-1",
    log: (_level, message) => logs.push(message),
  });
}

/** What the plugin's server reads, with loopback in place of Docker's name for the host. */
function writeHost(server: ToolServer, dir: string, port: number): void {
  server.writeHostFile(dir);
  const file = path.join(dir, "host.json");
  const { token } = JSON.parse(readFileSync(file, "utf8")) as HostFile;
  writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${port}`, token }));
}

/** Talk MCP over stdio to the plugin's server, as the agent's runtime does. */
function mcpClient(env: Record<string, string>) {
  const child = spawn("bun", [SERVER], { env: { ...process.env, ...env }, stdio: "pipe" });
  let buffered = "";
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const message = JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>;
      buffered = buffered.slice(newline + 1);
      waiting.get(message.id as number)?.(message);
      newline = buffered.indexOf("\n");
    }
  });
  let next = 1;
  return {
    request(method: string, params: Record<string, unknown> = {}) {
      const id = next++;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 10_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method: string) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

test("the plugin's MCP server lists the host's tools and calls them with the session's run", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leon-tools-"));
  const calls: { params: Record<string, unknown>; run: ToolRunContext }[] = [];
  const tools = new Map<string, RegisteredTool>([
    [
      "echo",
      {
        declaration: {
          name: "echo",
          displayName: "Echo",
          description: "Say it back",
          parametersSchema: { type: "object", properties: { text: { type: "string" } } },
        },
        handler: async (params, run) => {
          calls.push({ params, run });
          return { said: params.text };
        },
      },
    ],
    [
      "broken",
      {
        declaration: {
          name: "broken",
          displayName: "Broken",
          description: "Throws",
          parametersSchema: { type: "object" },
        },
        handler: async () => {
          throw new Error("it broke");
        },
      },
    ],
  ]);
  const port = 17_000 + Math.floor(Math.random() * 2_000);
  const server = new ToolServer({
    host: "127.0.0.1",
    port,
    tools: () => tools,
    runOf: (sessionId) => (sessionId === "sess-1" ? "run-1" : ""),
    agentGroupId: "ag-1",
    log: () => {},
  });
  await server.start();
  server.writeHostFile(dir);
  const written = JSON.parse(readFileSync(path.join(dir, "host.json"), "utf8")) as HostFile;
  assert.equal(written.url, `http://host.docker.internal:${port}`);
  // The test reaches the server on loopback instead of the Docker bridge.
  writeFileSync(
    path.join(dir, "host.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: written.token }),
  );
  // The session file the container gets is at a fixed path; without it, the call names no session.
  const client = mcpClient({ PLUGIN_DATA: dir });
  try {
    const init = await client.request("initialize", { protocolVersion: "2025-06-18" });
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "leon");
    client.notify("notifications/initialized");

    const listed = await client.request("tools/list");
    const names = (listed.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    assert.deepEqual(names, ["echo", "broken"]);

    const called = await client.request("tools/call", {
      name: "echo",
      arguments: { text: "hi" },
    });
    const result = called.result as { content: { text: string }[]; isError: boolean };
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0]!.text), { said: "hi" });
    assert.deepEqual(calls[0]!.params, { text: "hi" });
    assert.equal(calls[0]!.run.agentId, "ag-1");

    const failed = await client.request("tools/call", { name: "broken", arguments: {} });
    const failure = failed.result as { content: { text: string }[]; isError: boolean };
    assert.equal(failure.isError, true);
    assert.match(failure.content[0]!.text, /it broke/);

    const unknown = await client.request("nope");
    assert.equal((unknown.error as { code: number }).code, -32601);

    // A wrong token is not answered.
    const refused = await fetch(`http://127.0.0.1:${port}/tools/list`, {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
      body: "{}",
    });
    assert.equal(refused.status, 404);
  } finally {
    client.close();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const freePort = () => 19_000 + Math.floor(Math.random() * 5_000);

test("a call made while NanoClaw restarts waits for it, and is made once", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leon-tools-"));
  const port = freePort();
  const calls: string[] = [];
  const before = toolServer(port, calls);
  await before.start();
  writeHost(before, dir, port);
  const client = mcpClient({ PLUGIN_DATA: dir });
  let after: ToolServer | undefined;
  try {
    await client.request("initialize");
    await before.stop();
    const call = client.request("tools/call", { name: "echo", arguments: { text: "late" } });
    // An agent that starts meanwhile still gets its tools, as they were last written down.
    const listed = await client.request("tools/list");
    assert.deepEqual(
      (listed.result as { tools: { name: string }[] }).tools.map(({ name }) => name),
      ["echo"],
    );
    assert.deepEqual(calls, []);
    after = toolServer(port, calls);
    await after.start();
    writeHost(after, dir, port);
    assert.equal(((await call).result as { isError: boolean }).isError, false);
    assert.deepEqual(calls, ["late"]);
  } finally {
    client.close();
    await after?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a call to a NanoClaw that does not come back says that nothing was done", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "leon-tools-"));
  const client = mcpClient({ PLUGIN_DATA: dir, LEON_HOST_WAIT_MS: "600" });
  try {
    const answer = await client.request("tools/call", { name: "echo", arguments: {} });
    assert.match((answer.error as { message: string }).message, /away.*Nothing was done/);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the tool server takes its port once the process that held it is gone", async () => {
  const port = freePort();
  const holder = toolServer(port);
  await holder.start();
  const logs: string[] = [];
  const server = toolServer(port, [], logs);
  try {
    await server.start();
    assert.equal(server.listening, false);
    assert.match(logs[0]!, /cannot listen on/);
    await holder.stop();
    for (let n = 0; n < 1_000 && !server.listening; n++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(server.listening, true);
  } finally {
    await holder.stop();
    await server.stop();
  }
});
