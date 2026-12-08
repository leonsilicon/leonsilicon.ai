import {
  isRecord,
  readBoundedJson,
  type GrokTool,
  type GrokToolInput,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import catalog from "#catalog" with { type: "json" };
import type { ToolSnapshot } from "#tools";

const oldDeployment =
  "It runs on the Paperclip host, inside the Beeper inbox, and needs none of Leon's computers.";
export const grokCatalog = {
  ...catalog,
  instructions: catalog.instructions.replace(
    oldDeployment,
    "It runs on Cloudflare Workers and uses the Beeper inbox service.",
  ),
};
const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface ToolEndpoint {
  start<N extends GrokTool>(name: N, args: GrokToolInput[N], key?: string): Promise<ToolSnapshot>;
  snapshot(key: string): Promise<ToolSnapshot>;
}

interface McpOptions {
  origin: string;
  token?: string;
  tools: ToolEndpoint;
  pause: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export async function authorized(request: Request, token?: string): Promise<boolean> {
  const header = request.headers.get("authorization");
  if (!token || !header?.startsWith("Bearer ") || header.length > 4096) return false;
  const bytes = new TextEncoder();
  const [want, got] = await Promise.all(
    [token, header.slice(7)].map((text) => crypto.subtle.digest("SHA-256", bytes.encode(text))),
  );
  const a = new Uint8Array(want);
  const b = new Uint8Array(got);
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i];
  return different === 0;
}

export async function serveMcp(request: Request, options: McpOptions): Promise<Response> {
  if (!(await authorized(request, options.token)))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const origin = request.headers.get("origin");
  if (origin && origin !== options.origin)
    return Response.json({ error: "origin_denied" }, { status: 403 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const protocol = request.headers.get("mcp-protocol-version");
  if (protocol && !supportedVersions.includes(protocol))
    return Response.json({ error: "unsupported_protocol_version" }, { status: 400 });
  const accept = request.headers.get("accept") ?? "*/*";
  const json = accept.includes("application/json") || accept.includes("*/*");
  const sse = accept.includes("text/event-stream");
  if (!json && !sse) return new Response(null, { status: 406 });
  let rpc: unknown;
  try {
    rpc = await readBoundedJson(request, 64 * 1024);
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid or oversized JSON" } },
      { status: 400 },
    );
  }
  const response = (envelope: unknown, status = 200) =>
    json
      ? Response.json(envelope, { status })
      : new Response("event: message\ndata: " + JSON.stringify(envelope) + "\n\n", {
          status,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
        });
  if (
    !isRecord(rpc) ||
    rpc.jsonrpc !== "2.0" ||
    typeof rpc.method !== "string" ||
    (rpc.id !== undefined &&
      rpc.id !== null &&
      typeof rpc.id !== "string" &&
      typeof rpc.id !== "number")
  ) {
    return response(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } },
      400,
    );
  }
  const { id, method } = rpc;
  if (id === undefined || id === null) return new Response(null, { status: 202 });
  const params = isRecord(rpc.params) ? rpc.params : {};
  const answer = (result: unknown) => response({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) =>
    response({ jsonrpc: "2.0", id, error: { code, message } });
  switch (method) {
    case "initialize":
      return answer({
        protocolVersion:
          typeof params.protocolVersion === "string" &&
          supportedVersions.includes(params.protocolVersion)
            ? params.protocolVersion
            : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: catalog.name, version: catalog.version },
        instructions: grokCatalog.instructions,
      });
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools: catalog.tools });
    case "tools/call": {
      if (!catalog.tools.some((tool) => tool.name === params.name))
        return fail(-32602, "Unknown Grok tool");
      const name = params.name as GrokTool;
      const args = (
        isRecord(params.arguments) ? params.arguments : {}
      ) as GrokToolInput[typeof name];
      const key = request.headers.get("idempotency-key") ?? undefined;
      try {
        let result = await options.tools.start(name, args, key);
        // The request observes SQLite snapshots. All waiting and upstream work is driven by alarms.
        for (
          let checks = 0;
          "pending" in result && key && checks < 174 && !request.signal.aborted;
          checks++
        ) {
          await options.pause(1_000, request.signal);
          if (!request.signal.aborted) result = await options.tools.snapshot(key);
        }
        if ("pending" in result) {
          return answer({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: {
                    code: "pending",
                    message: `Grok operation is still pending. Reconnect with Idempotency-Key ${key}.`,
                    idempotency_key: key,
                  },
                }),
              },
            ],
            isError: true,
          });
        }
        const value = result.ok
          ? result.value
          : result.error.code === "unknown" && key
            ? { ...result, error: { ...result.error, idempotency_key: key } }
            : result;
        return answer({
          content: [{ type: "text", text: JSON.stringify(value) }],
          isError: !result.ok,
        });
      } catch {
        return fail(
          -32603,
          key
            ? `Grok relay is temporarily unavailable. Retry with Idempotency-Key ${key}.`
            : "Grok relay is temporarily unavailable.",
        );
      }
    }
    default:
      return fail(-32601, "Method not found");
  }
}
