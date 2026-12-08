import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";

/**
 * The Codex sessions Silicon Dot starts on Leon's MacBook (inside the ChatGPT app) reach
 * slack-puppet's agent tools through this: a stdio MCP server Codex launches, which forwards every
 * message to slack-puppet over HTTPS with the Codex token. The local token lives in the login
 * Keychain. Cloud workers get the same restricted token from their environment's secret store.
 */

export const SLACK_PUPPET_URL = "https://slack-puppet.leonsilicon.ai/mcp";
/** Login Keychain service holding slack-puppet's Codex token (`SLACK_AS_LEON_CODEX_TOKEN`). */
export const KEYCHAIN_SERVICE = "silicon-dot-slack-puppet";
/** The server's name in `~/.codex/config.toml`, and so in Codex's tool names. */
export const SERVER_NAME = "slack-puppet";

/** The token from the login Keychain, or null when it isn't there. */
export function keychainToken(): string | null {
  const found = spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-a", userInfo().username, "-s", KEYCHAIN_SERVICE, "-w"],
    { encoding: "utf8" },
  );
  const token = found.status === 0 ? found.stdout.trim() : "";
  return token || null;
}

export function threadToken(): string | null {
  const injected = process.env.SLACK_AS_LEON_CODEX_TOKEN?.trim();
  return injected || (process.platform === "darwin" ? keychainToken() : null);
}

/**
 * Forwards one JSON-RPC message (a line from Codex) and returns the lines to write back: none for a
 * notification, the answer otherwise. A failure becomes a JSON-RPC error for a request with an id,
 * so Codex reports it instead of waiting.
 */
export async function forward(
  line: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  url = SLACK_PUPPET_URL,
): Promise<string[]> {
  let id: unknown = null;
  try {
    const message = JSON.parse(line) as { id?: unknown };
    id = message?.id ?? null;
  } catch {
    return [];
  }
  const failure = (text: string) =>
    id === null || id === undefined
      ? []
      : [JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: text } })];
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: line,
    });
  } catch (error) {
    return failure(`slack-puppet is unreachable: ${(error as Error).message}`);
  }
  if (response.status === 202 || response.status === 204) return [];
  const body = await response.text();
  if (!response.ok)
    return failure(
      response.status === 401
        ? "slack-puppet refused the Codex token; check the environment's token or the Mac installer"
        : `slack-puppet answered HTTP ${response.status}: ${body.slice(0, 200)}`,
    );
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream"))
    return body
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6).trim())
      .filter(Boolean);
  return body.trim() ? [body.trim()] : [];
}

/**
 * Calls one of slack-puppet's agent tools (`paperclip_thread_send`, `paperclip_thread_read`) and
 * returns its result: the JSON the tool answered with, and whether it was an error. The
 * `paperclip-thread` command uses it, for sessions that can run a command but don't get Codex's MCP
 * servers.
 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ isError: boolean; result: unknown }> {
  const [line] = await forward(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    token,
    fetchImpl,
  );
  const message = JSON.parse(line ?? "{}") as {
    result?: { isError?: boolean; content?: { text?: string }[] };
    error?: { message?: string };
  };
  if (message.error) return { isError: true, result: { ok: false, error: message.error.message } };
  const text = message.result?.content?.[0]?.text ?? "{}";
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    result = text;
  }
  return { isError: message.result?.isError === true, result };
}

/** `~/.codex/config.toml` with this server's section added or replaced, and everything else kept. */
export function withServerSection(toml: string, nodePath: string, scriptPath: string): string {
  const lines = toml.split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      const name = header[1]?.trim() ?? "";
      skipping =
        name === `mcp_servers.${SERVER_NAME}` || name.startsWith(`mcp_servers.${SERVER_NAME}.`);
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept.at(-1)?.trim() === "") kept.pop();
  const section = [
    `[mcp_servers.${SERVER_NAME}]`,
    "# Talk to Paperclip in a task's Slack thread (leonsilicon.ai: configs/silicon-dot/paperclip-thread).",
    `command = ${JSON.stringify(nodePath)}`,
    `args = [${JSON.stringify(scriptPath)}]`,
    "startup_timeout_sec = 20",
    // paperclip_thread_send and _read wait up to 150 s for Paperclip.
    "tool_timeout_sec = 180",
  ];
  return `${kept.join("\n")}\n\n${section.join("\n")}\n`;
}
