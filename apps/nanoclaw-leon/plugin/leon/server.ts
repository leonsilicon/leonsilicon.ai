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
/** How long a call waits for a host that is restarting, which takes some seconds. */
const HOST_WAIT_MS = Number(process.env.LEON_HOST_WAIT_MS || 60_000);
/** Codex waits 30 s for a server's tools as it starts. */
const LIST_WAIT_MS = Math.min(HOST_WAIT_MS, 10_000);
const RETRY_MS = 500;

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

/** The host did not get the request, so it can be made again. */
class HostAwayError extends Error {}

const NOT_CONNECTED = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "FailedToOpenSocket",
  "EHOSTUNREACH",
  "ENOTFOUND",
]);

async function askHost(route: string, body: unknown): Promise<Record<string, unknown>> {
  let host: HostFile;
  try {
    host = hostFile();
  } catch (err) {
    throw new HostAwayError(`its address is not known (${String(err)})`);
  }
  let res: Response;
  try {
    res = await fetch(`${host.url}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      // Bun ends a request after five minutes otherwise, and a tool may take longer.
      timeout: false,
    } as RequestInit);
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    if (NOT_CONNECTED.has(code)) throw new HostAwayError(`it does not answer (${code})`);
    throw new Error(
      `The leon host went away during the call (${code || String(err)}). It may have done what was asked: check before calling again.`,
    );
  }
  // 404: a token from before the host's last start. 503: it is starting.
  if (res.status === 404 || res.status === 503) {
    throw new HostAwayError(`it answered ${res.status}`);
  }
  if (!res.ok) throw new Error(`leon host answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Ask the host, waiting out a restart of it. Nothing it may have received is asked twice. */
async function callHost(
  route: string,
  body: unknown,
  waitMs = HOST_WAIT_MS,
): Promise<Record<string, unknown>> {
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      return await askHost(route, body);
    } catch (err) {
      if (!(err instanceof HostAwayError)) throw err;
      if (Date.now() + RETRY_MS > end) {
        throw new Error(
          `The leon host is away: ${err.message}. Nothing was done; try again later.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}

/** The tools as the host last wrote them down, for an agent that starts while it is away. */
function writtenTools(): unknown[] | null {
  try {
    const file = path.join(pluginData, "tools.json");
    const { tools } = JSON.parse(readFileSync(file, "utf8")) as { tools?: unknown };
    return Array.isArray(tools) ? tools : null;
  } catch {
    return null;
  }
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
      // An agent lists its tools once: without an answer it has none for as long as it runs.
      const written = writtenTools();
      try {
        const listed = await callHost("/tools/list", {}, written ? RETRY_MS : LIST_WAIT_MS);
        return { tools: listed.tools ?? [] };
      } catch (err) {
        if (written) return { tools: written };
        throw err;
      }
    }
    case "tools/call": {
      const called = await callHost("/tools/call", {
        name: params.name,
        arguments: params.arguments ?? {},
        sessionId: sessionId(),
      });
      const result = called.result ?? null;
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
