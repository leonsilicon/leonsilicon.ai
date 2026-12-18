#!/usr/bin/env bun
/**
 * The `leon` plugin's MCP server, run by Bun in the agent's container. Its tools live in the
 * NanoClaw host module (apps/nanoclaw-leon/host.ts), which holds Leon's credentials and the
 * Slack gateway; this server lists them and forwards each call over HTTP, naming the session
 * that made it so a tool can act in that session's Slack thread.
 *
 * No dependencies: it speaks MCP's stdio transport (newline-delimited JSON-RPC) itself, so the
 * plugin is this one file.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const PROTOCOL_VERSION = "2025-06-18";
const pluginData = process.env.PLUGIN_DATA || "/workspace/agent/plugin-data/leon";

interface HostFile {
  url: string;
  token: string;
}

function hostFile(): HostFile {
  // Read on every call: the host module writes a new token each time it starts.
  return JSON.parse(readFileSync(path.join(pluginData, "host.json"), "utf8")) as HostFile;
}

function sessionId(): string {
  try {
    const session = JSON.parse(readFileSync("/app/.nanoclaw-session.json", "utf8")) as {
      sessionId?: string;
    };
    return session.sessionId ?? "";
  } catch {
    return "";
  }
}

async function callHost(route: string, body: unknown): Promise<Record<string, unknown>> {
  const { url, token } = hostFile();
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`leon host answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

type Id = string | number | null;

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion:
          typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "leon", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list": {
      const listed = await callHost("/tools/list", {});
      return { tools: listed.tools ?? [] };
    }
    case "tools/call": {
      const called = await callHost("/tools/call", {
        name: params.name,
        arguments: params.arguments ?? {},
        sessionId: sessionId(),
      });
      const result = called.result;
      return {
        content: [
          {
            type: "text",
            text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
          },
        ],
        ...(result && typeof result === "object" && !Array.isArray(result)
          ? { structuredContent: result }
          : {}),
        isError: called.isError === true,
      };
    }
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

async function onLine(line: string): Promise<void> {
  if (!line.trim()) return;
  let message: { id?: Id; method?: string; params?: Record<string, unknown> };
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  // Notifications (no id) need no answer.
  if (message.id === undefined || typeof message.method !== "string") return;
  try {
    send({ id: message.id, result: await handle(message.method, message.params ?? {}) });
  } catch (err) {
    const code = (err as { code?: number }).code ?? -32603;
    send({
      id: message.id,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    void onLine(line);
    newline = buffered.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
