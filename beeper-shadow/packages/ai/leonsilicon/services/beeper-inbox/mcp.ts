import {
  InvalidBody,
  isRecord,
  readBoundedJson,
  type InboxTool,
  type InboxCallOptions,
  type ToolInput,
  type ToolOutput,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { inboxCatalog } from "#catalog";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

type McpScope = { mediaCapability: string };
type Call = (
  name: InboxTool,
  args: ToolInput[InboxTool],
  scope: McpScope & InboxCallOptions,
) => Promise<ToolResult<ToolOutput[InboxTool]>>;

export function createInboxMcp(options: {
  authorize(request: Request): Promise<McpScope | null>;
  allowedOrigins?: readonly string[];
  call: Call;
}) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    if (origin && !options.allowedOrigins?.includes(origin))
      return new Response(null, { status: 403 });
    const scope = await options.authorize(request);
    if (!scope)
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    const protocol = request.headers.get("mcp-protocol-version");
    if (protocol && !versions.includes(protocol)) return new Response(null, { status: 400 });
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return new Response(null, { status: 415 });
    const accepted = request.headers
      .get("accept")
      ?.split(",")
      .map((item) => item.split(";")[0].trim().toLowerCase());
    const json =
      !accepted ||
      accepted.includes("*/*") ||
      accepted.includes("application/json") ||
      accepted.includes("application/*");
    const sse = accepted?.includes("text/event-stream") ?? false;
    if (!json && !sse) return new Response(null, { status: 406 });
    let message: unknown;
    try {
      message = await readBoundedJson(request, 128 * 1024);
    } catch (error) {
      if (error instanceof InvalidBody && error.status === 413)
        return new Response(null, { status: 413 });
      return respond(null, { error: { code: -32700, message: "parse error" } }, !json);
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return respond(null, { error: { code: -32600, message: "invalid request" } }, !json);
    }
    const { id, method, params } = message;
    if (id === undefined) return new Response(null, { status: 202 });
    if (id !== null && typeof id !== "string" && typeof id !== "number") {
      return respond(null, { error: { code: -32600, message: "invalid request ID" } }, !json);
    }
    switch (method) {
      case "initialize": {
        const requested = isRecord(params) ? params.protocolVersion : null;
        return respond(
          id,
          {
            result: {
              protocolVersion:
                typeof requested === "string" && versions.includes(requested)
                  ? requested
                  : versions[0],
              capabilities: { tools: {} },
              serverInfo: { name: inboxCatalog.name, version: inboxCatalog.version },
              instructions: inboxCatalog.instructions,
            },
          },
          !json,
        );
      }
      case "ping":
        return respond(id, { result: {} }, !json);
      case "tools/list":
        return respond(id, { result: { tools: inboxCatalog.tools } }, !json);
      case "tools/call": {
        if (
          !isRecord(params) ||
          typeof params.name !== "string" ||
          (params.arguments != null && !isRecord(params.arguments))
        ) {
          return respond(id, { error: { code: -32602, message: "invalid params" } }, !json);
        }
        const key = request.headers.get("idempotency-key");
        let outcome: ToolResult<ToolOutput[InboxTool]>;
        try {
          outcome = await options.call(
            params.name as InboxTool,
            (params.arguments ?? {}) as ToolInput[InboxTool],
            { ...scope, ...(key !== null ? { idempotencyKey: key } : {}) },
          );
        } catch {
          outcome = {
            ok: false,
            error: { code: "unavailable", message: "the inbox is unavailable" },
          };
        }
        const result = outcome.ok
          ? {
              content: [{ type: "text", text: JSON.stringify(outcome.value, null, " ") }],
              structuredContent: outcome.value,
            }
          : {
              isError: true,
              content: [
                { type: "text", text: JSON.stringify({ error: outcome.error }, null, " ") },
              ],
            };
        return respond(id, { result }, !json);
      }
      default:
        return respond(
          id,
          { error: { code: -32601, message: "method not found: " + method } },
          !json,
        );
    }
  };
}

function respond(
  id: string | number | null,
  body: { result?: unknown; error?: { code: number; message: string } },
  sse: boolean,
) {
  const message = { jsonrpc: "2.0", id, ...body };
  if (sse)
    return new Response("event: message\ndata: " + JSON.stringify(message) + "\n\n", {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
    });
  return Response.json(message, { headers: { "cache-control": "no-store" } });
}
