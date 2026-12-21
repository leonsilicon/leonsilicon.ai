import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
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
  /** Called with each tool a run called that did not end in an error. */
  onCalled?: (tool: string, runId: string) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

/** What the plugin's MCP server reads from `$PLUGIN_DATA/host.json` to reach this server. */
export interface HostFile {
  url: string;
  token: string;
}

const MAX_BODY = 4 * 1024 * 1024;
const REBIND_FIRST_MS = 1_000;
const REBIND_CAP_MS = 60_000;

/** Write a file its readers see whole or not at all. */
function writeWhole(file: string, text: string): void {
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, text, { mode: 0o600 });
  renameSync(part, file);
}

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
  private rebindTimer: ReturnType<typeof setTimeout> | undefined;
  private rebindMs = REBIND_FIRST_MS;
  private stopped = false;
  readonly token = randomBytes(32).toString("hex");

  private readonly opts: ToolServerOptions;

  constructor(opts: ToolServerOptions) {
    this.opts = opts;
  }

  get listening(): boolean {
    return this.server?.listening ?? false;
  }

  /**
   * Write the address and token where the plugin's MCP server looks for them, and the list of
   * tools, which it gives an agent that starts while this server is away.
   */
  writeHostFile(pluginDataDir: string): void {
    mkdirSync(pluginDataDir, { recursive: true });
    const file: HostFile = {
      url: `http://host.docker.internal:${this.opts.port}`,
      token: this.token,
    };
    const tools = this.opts.tools();
    if (tools) {
      writeWhole(
        path.join(pluginDataDir, "tools.json"),
        JSON.stringify({ tools: this.listed(tools) }),
      );
    }
    writeWhole(path.join(pluginDataDir, "host.json"), JSON.stringify(file));
  }

  private listed(tools: Map<string, RegisteredTool>): Record<string, unknown>[] {
    return [...tools.values()].map(({ declaration }) => ({
      name: declaration.name,
      title: declaration.displayName,
      description: declaration.description,
      inputSchema: declaration.parametersSchema,
    }));
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /**
   * Listen. The address is on Docker's bridge, which can come up after NanoClaw, and the port can
   * still be held by the process before this one: the server is then bound as soon as it can be.
   * Slack does not need it, so the module does not wait for it either.
   */
  async start(): Promise<void> {
    const server = this.build();
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.opts.port, this.opts.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (err) {
      server.close();
      if (this.stopped) return;
      const level = this.rebindMs === REBIND_FIRST_MS ? "error" : "warn";
      this.opts.log(
        level,
        `leon tools: cannot listen on ${this.opts.host}:${this.opts.port} (${err instanceof Error ? err.message : String(err)}); trying again in ${this.rebindMs / 1000} s`,
      );
      this.rebindTimer = setTimeout(() => void this.start(), this.rebindMs);
      this.rebindTimer.unref();
      this.rebindMs = Math.min(this.rebindMs * 2, REBIND_CAP_MS);
      return;
    }
    // An error with no listener ends the whole host.
    server.on("error", (err) => this.opts.log("error", `leon tools: ${err.message}`));
    this.rebindMs = REBIND_FIRST_MS;
    this.opts.log("info", `leon tools: listening on ${this.opts.host}:${this.opts.port}`);
  }

  private build(): Server {
    const server = createServer((req, res) => {
      const reply = (status: number, body: unknown) => {
        if (res.destroyed || res.headersSent) return;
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
            return reply(200, { tools: this.listed(tools) });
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
              if (!isError && run.runId) this.opts.onCalled?.(name, run.runId);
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
          reply(400, { error: "bad request" });
        }
      })();
    });
    // A tool can take minutes (a Muse handoff waits for its answer, Orca runs a CLI).
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    return server;
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.rebindTimer);
    return new Promise((resolve) => {
      if (!this.server?.listening) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }
}
