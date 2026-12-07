import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const readTools = new Set([
  "list_conversations",
  "get_conversation",
  "list_messages",
  "get_message",
  "inbox_status",
  "grok_bots",
  "grok_bot_read",
]);
const maxResponseBytes = 8 * 1024 * 1024;

export class RemoteError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, code = "unavailable", status?: number, retryable = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export class RemoteEndpoint {
  readonly url: URL;
  private readonly token: string;
  private readonly transport: typeof fetch;

  constructor(url: string, token: string, transport: typeof fetch = fetch) {
    this.url = new URL(url);
    this.token = token;
    this.transport = transport;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.url.hostname);
    if (
      !token.trim() ||
      (this.url.protocol !== "https:" && !(this.url.protocol === "http:" && loopback)) ||
      this.url.username ||
      this.url.password ||
      this.url.search ||
      this.url.hash
    )
      throw new RemoteError("Invalid remote Beeper endpoint configuration.", "bad_configuration");
  }

  async request(pathname: string | null, init: RequestInit, timeout: number): Promise<Response> {
    const url = pathname === null ? this.url : new URL(pathname, this.url.origin);
    if (url.origin !== this.url.origin)
      throw new RemoteError("Invalid remote request destination.");
    const headers = new Headers(init.headers);
    headers.set("Authorization", "Bearer " + this.token);
    const deadline = AbortSignal.timeout(timeout);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    let response: Response;
    try {
      response = await this.transport(url, { ...init, headers, signal, redirect: "error" });
    } catch {
      throw new RemoteError(
        "The remote Beeper request did not complete.",
        "unavailable",
        undefined,
        !init.signal?.aborted,
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RemoteError(
        "Remote Beeper returned HTTP " + response.status + ".",
        "unavailable",
        response.status,
        [502, 503, 504].includes(response.status) && !response.headers.has("Retry-After"),
      );
    }
    return response;
  }

  async json(
    pathname: string,
    input?: object,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await this.request(
      pathname,
      input === undefined
        ? { method: "GET", signal }
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
            signal,
          },
      15_000,
    );
    return jsonResponse(response);
  }
}

async function* responseText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new RemoteError("Remote Beeper returned an empty response.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxResponseBytes)
        throw new RemoteError("Remote Beeper response exceeded its size limit.");
      yield decoder.decode(chunk.value, { stream: true });
    }
    yield decoder.decode();
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError(
      "Remote Beeper returned an incomplete response.",
      "unavailable",
      undefined,
      true,
    );
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseRecord(data: string): Record<string, unknown> {
  try {
    const decoded: unknown = JSON.parse(data);
    if (isRecord(decoded)) return decoded;
  } catch {
    // Leave an invalid upstream response out of logs and transport errors.
  }
  throw new RemoteError("Remote Beeper returned invalid JSON.", "unavailable", undefined, true);
}

export async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  let data = "";
  for await (const chunk of responseText(response)) data += chunk;
  return parseRecord(data);
}

async function rpcResponse(response: Response, id: number): Promise<Record<string, unknown>> {
  const type = response.headers.get("Content-Type")?.split(";")[0]?.trim();
  if (type === "application/json") return jsonResponse(response);
  if (type !== "text/event-stream") {
    await response.body?.cancel().catch(() => {});
    throw new RemoteError("Remote MCP returned an unsupported content type.");
  }
  let pending = "";
  let fields: string[] = [];
  for await (const chunk of responseText(response)) {
    pending += chunk;
    let end = pending.indexOf("\n");
    while (end >= 0) {
      const line = pending.slice(0, end).replace(/\r$/, "");
      pending = pending.slice(end + 1);
      if (line.startsWith("data:")) fields.push(line.slice(5).replace(/^ /, ""));
      if (!line && fields.length) {
        const message = parseRecord(fields.join("\n"));
        if (message.id === id) return message;
        fields = [];
      }
      end = pending.indexOf("\n");
    }
  }
  throw new RemoteError(
    "Remote MCP closed before returning the request result.",
    "unavailable",
    undefined,
    true,
  );
}

interface Session {
  version: string;
  id?: string;
}

export class McpClient {
  private readonly endpoint: RemoteEndpoint;
  private session?: Promise<Session>;
  private nextId = 0;

  constructor(endpoint: RemoteEndpoint) {
    this.endpoint = endpoint;
  }

  private async post(
    method: string,
    params: object,
    options: {
      session?: Session;
      notification?: boolean;
      key?: string;
      signal?: AbortSignal;
      timeout?: number;
    } = {},
  ) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (options.session) headers["MCP-Protocol-Version"] = options.session.version;
    if (options.session?.id) headers["Mcp-Session-Id"] = options.session.id;
    if (options.key) headers["Idempotency-Key"] = options.key;
    const id = options.notification ? undefined : ++this.nextId;
    const response = await this.endpoint.request(
      null,
      {
        method: "POST",
        headers,
        signal: options.signal,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      },
      options.timeout ?? 20_000,
    );
    if (id === undefined) {
      await response.body?.cancel().catch(() => {});
      return { result: {}, sessionId: undefined };
    }
    const envelope = await rpcResponse(response, id);
    if (
      envelope.jsonrpc !== "2.0" ||
      envelope.id !== id ||
      !isRecord(envelope.result) ||
      "error" in envelope
    ) {
      throw new RemoteError("Remote MCP returned a JSON-RPC error or invalid request result.");
    }
    return {
      result: envelope.result,
      sessionId: response.headers.get("Mcp-Session-Id") ?? undefined,
    };
  }

  private async negotiate(): Promise<Session> {
    const { result, sessionId } = await this.post("initialize", {
      protocolVersion: versions[0],
      capabilities: {},
      clientInfo: { name: "leon-beeper-client", version: "1.0.0" },
    });
    const version = result.protocolVersion;
    if (typeof version !== "string" || !versions.includes(version)) {
      throw new RemoteError("Remote MCP selected an unsupported protocol version.");
    }
    const session = { version, id: sessionId };
    await this.post("notifications/initialized", {}, { session, notification: true });
    return session;
  }

  private async request(
    method: string,
    params: object,
    readOnly: boolean,
    options: { key?: string; signal?: AbortSignal; timeout?: number } = {},
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const current = (this.session ??= this.negotiate());
      let session: Session | undefined;
      try {
        session = await current;
        return (await this.post(method, params, { ...options, session })).result;
      } catch (error) {
        const expired =
          error instanceof RemoteError && error.status === 404 && Boolean(session?.id);
        if ((!session || expired) && this.session === current) this.session = undefined;
        const transient = error instanceof RemoteError && error.retryable;
        if (
          attempt < 1 &&
          !options.signal?.aborted &&
          (readOnly || !session) &&
          (expired || transient)
        )
          continue;
        const uncertain =
          error instanceof RemoteError &&
          (error.status === undefined || error.status >= 500 || error.status === 429);
        if (method === "tools/call" && !readOnly && session && uncertain) {
          throw new RemoteError(
            options.key
              ? `The remote tool outcome is unknown. Retry with idempotency key ${options.key} to check its receipt.`
              : "The remote tool outcome is unknown. Check its receipt before retrying.",
            "unknown",
          );
        }
        throw error;
      }
    }
  }

  listTools(cursor?: string): Promise<Record<string, unknown>> {
    return this.request("tools/list", cursor ? { cursor } : {}, true);
  }

  callTool(
    name: string,
    args: Record<string, unknown>,
    options: { key?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return this.request("tools/call", { name, arguments: args }, readTools.has(name), {
      ...options,
      timeout: name === "grok_bot_send" ? 175_000 : 90_000,
    });
  }
}

/** Go exposes structured JSON on success, text-only JSON for coded errors. */
export function toolValue(result: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const part = content.find((item: unknown) => isRecord(item) && item.type === "text");
  if (!isRecord(part) || typeof part.text !== "string") {
    throw new RemoteError("Remote MCP returned no tool result.");
  }
  return parseRecord(part.text);
}
