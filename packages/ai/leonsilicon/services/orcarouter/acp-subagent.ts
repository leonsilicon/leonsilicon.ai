// An agent that serves ACP itself, as the router's subagent: Antigravity (`agy acp`) and GitHub
// Copilot (`copilot --acp`). Its updates are already ACP, so they go to the router's chat as they
// are, and its permission requests go on to Orca.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { StopReason } from "#acp";
import { VERSION } from "#config";
import { JsonRpcPeer, RpcError } from "#json-rpc";
import { log } from "#log";
import { childEnv, dig, guarded, text } from "#processes";
import { messageUpdate, type Subagent, type SubagentOptions } from "#subagent";

/** The updates passed on to Orca; the rest (commands, modes, options) are the agent's own. */
const FORWARDED = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** The new session, for setting it up before the first task. */
export interface AcpSetup {
  /** Sets one of the session's options (`session/set_config_option`). */
  set: (configId: string, value: string) => Promise<unknown>;
  /** Sends a message the chat never sees, such as a slash command, and returns the agent's reply. */
  quietPrompt: (message: string) => Promise<string>;
}

export abstract class AcpSubagent implements Subagent {
  abstract readonly label: string;
  protected readonly options: SubagentOptions;
  /** The agent's name in the chat and the log. */
  protected abstract readonly agentName: string;
  #child?: ChildProcessWithoutNullStreams;
  #peer?: JsonRpcPeer;
  #sessionId?: string;
  #starting?: Promise<void>;
  #stderr = "";
  /** Collects what the agent says while `quietPrompt` runs, instead of the chat. */
  #quiet?: string[];

  constructor(options: SubagentOptions) {
    this.options = options;
  }

  /** The program and arguments that serve ACP; throws when there is none. */
  protected abstract command(): [string, string[]];

  /** Sets the new session up (model, effort, permissions) before its first task. */
  protected abstract configure(setup: AcpSetup): Promise<void>;

  /** Variables the agent's process gets on top of the router's. */
  protected environment(): Record<string, string> {
    return {};
  }

  async #start(): Promise<void> {
    const [program, args] = this.command();
    const [command, guardedArgs] = guarded(program, args);
    log(`${this.agentName} acp: ${this.label} in ${this.options.cwd}`);
    const child = spawn(command, guardedArgs, {
      cwd: this.options.cwd,
      env: childEnv({ ...this.environment(), ORCAROUTER_PARENT: String(process.pid) }),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.#child = child;
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-4000);
    });
    child.stdin.on("error", () => {});
    const peer = new JsonRpcPeer({
      input: child.stdout,
      write: (line) => child.stdin.write(line),
      handlers: {
        notification: (method, params) => {
          const update = dig(params, "update");
          if (method !== "session/update" || dig(params, "sessionId") !== this.#sessionId) return;
          const kind = String(dig(update, "sessionUpdate"));
          if (this.#quiet) {
            if (kind === "agent_message_chunk")
              this.#quiet.push(text(dig(update, "content", "text")) ?? "");
          } else if (FORWARDED.has(kind)) {
            this.options.update(update as Record<string, unknown>);
          }
        },
        request: (method, params) => {
          if (method !== "session/request_permission")
            throw new RpcError(-32601, `${method} isn't supported`);
          const { sessionId: _, ...request } = (params ?? {}) as Record<string, unknown>;
          return this.options.requestPermission(request);
        },
      },
    });
    this.#peer = peer;
    // If the agent exits, the next message starts it again (as a new conversation).
    void peer.closed.then(() => {
      if (this.#peer !== peer) return;
      log(`${this.agentName} acp exited: ${this.#stderr.trim().split("\n").slice(-2).join(" | ")}`);
      this.#peer = undefined;
      this.#child = undefined;
      this.#starting = undefined;
    });
    await peer.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "orcarouter", version: VERSION },
    });
    const created = await peer.request("session/new", { cwd: this.options.cwd, mcpServers: [] });
    const sessionId = text(dig(created, "sessionId"));
    if (!sessionId) throw new Error(`${this.agentName} didn't start a session`);
    this.#sessionId = sessionId;
    await this.configure({
      set: (configId, value) =>
        peer.request("session/set_config_option", { sessionId, configId, value }),
      quietPrompt: async (message) => {
        const said: string[] = [];
        this.#quiet = said;
        try {
          await peer.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: message }],
          });
        } finally {
          this.#quiet = undefined;
        }
        return said.join("").trim();
      },
    });
  }

  async run(task: string, signal: AbortSignal): Promise<StopReason> {
    try {
      await (this.#starting ??= this.#start());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const detail = this.#stderr.trim().split("\n").slice(-3).join("\n");
      this.options.update(
        messageUpdate(
          `**Couldn't start ${this.agentName}:** ${reason}${detail ? `\n\n${detail}` : ""}`,
        ),
      );
      this.close();
      this.#starting = undefined;
      return "end_turn";
    }
    const sessionId = this.#sessionId!;
    const cancel = () => this.#peer?.notify("session/cancel", { sessionId });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await this.#peer!.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: task }],
      });
      return dig(result, "stopReason") === "cancelled" || signal.aborted ? "cancelled" : "end_turn";
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.update(messageUpdate(`\n\n**${this.agentName} stopped:** ${reason}`));
      return signal.aborted ? "cancelled" : "end_turn";
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  close(): void {
    const pid = this.#child?.pid;
    this.#child = undefined;
    this.#peer = undefined;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}
