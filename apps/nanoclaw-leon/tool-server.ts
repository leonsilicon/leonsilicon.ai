import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import type { ToolRunContext } from "#agent-sessions";
import type { RegisteredTool } from "#tools";

export interface ToolServerOptions {
  /** The address on the Docker bridge that agent containers reach the host at. */
  host: string;
  port: number;
  tools: () => Map<string, RegisteredTool> | null;
  /** The run a session is working on, for tools that act in its Slack thread. */
  runOf: (sessionId: string) => string;
  agentGroupId: string;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

/** What the plugin's MCP server reads from `$PLUGIN_DATA/host.json` to reach this server. */
export interface HostFile {
  url: string;
  token: string;
}

const MAX_BODY = 4 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The host side of the `leon` plugin's tools. Agent containers cannot import the host module, so
 * the plugin ships a small stdio MCP server that lists and calls these over HTTP. The server binds
 * the Docker bridge only, and a call must carry the token the module writes into the agent
 * group's plugin data, where only that group's containers can read it.
 */
export class ToolServer {
  private server: Server | undefined;
  readonly token = randomBytes(32).toString("hex");

  private readonly opts: ToolServerOptions;

  constructor(opts: ToolServerOptions) {
    this.opts = opts;
  }

  /** Write the address and token where the plugin's MCP server looks for them. */
  writeHostFile(pluginDataDir: string): void {
    mkdirSync(pluginDataDir, { recursive: true });
    const file: HostFile = {
      url: `http://host.docker.internal:${this.opts.port}`,
      token: this.token,
    };
    writeFileSync(path.join(pluginDataDir, "host.json"), JSON.stringify(file), { mode: 0o600 });
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" || !this.authorized(req)) return reply(404, { error: "not found" });
      void (async () => {
        try {
          const body = asObj(JSON.parse((await readBody(req)) || "{}"));
          const tools = this.opts.tools();
          if (!tools) return reply(503, { error: "leon host module is starting" });
          if (req.url === "/tools/list") {
            return reply(200, {
              tools: [...tools.values()].map(({ declaration }) => ({
                name: declaration.name,
                title: declaration.displayName,
                description: declaration.description,
                inputSchema: declaration.parametersSchema,
              })),
            });
          }
          if (req.url === "/tools/call") {
            const name = typeof body.name === "string" ? body.name : "";
            const tool = tools.get(name);
            if (!tool)
              return reply(200, { isError: true, result: { error: `Unknown tool ${name}` } });
            const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
            const run: ToolRunContext = {
              agentId: this.opts.agentGroupId,
              runId: sessionId ? this.opts.runOf(sessionId) : "",
              companyId: "nanoclaw",
              projectId: "",
              sessionId,
            };
            try {
              const result = await tool.handler(asObj(body.arguments), run);
              const isError =
                Boolean(asObj(result).error) && Object.keys(asObj(result)).length === 1;
              return reply(200, { isError, result: result ?? null });
            } catch (err) {
              return reply(200, {
                isError: true,
                result: { error: err instanceof Error ? err.message : String(err) },
              });
            }
          }
          return reply(404, { error: "not found" });
        } catch (err) {
          this.opts.log("warn", `leon tools: bad request: ${String(err)}`);
          if (!res.headersSent) reply(400, { error: "bad request" });
        }
      })();
    });
    // A tool can take minutes (a Muse handoff waits for its answer, Orca runs a CLI).
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, this.opts.host, () => resolve());
    });
    this.opts.log("info", `leon tools: listening on ${this.opts.host}:${this.opts.port}`);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }
}
