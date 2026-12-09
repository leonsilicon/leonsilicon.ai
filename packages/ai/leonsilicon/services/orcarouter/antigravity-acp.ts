// Antigravity as the router's subagent, through its own ACP server (`agy acp`): its updates are
// already ACP, so they go to the router's chat as they are, and its permission requests go on to
// Orca.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { StopReason } from "#acp";
import type { Candidate } from "#candidates";
import { VERSION } from "#config";
import { JsonRpcPeer, RpcError } from "#json-rpc";
import { log } from "#log";
import { childEnv, dig, guarded, text, which } from "#processes";
import { messageUpdate, type Subagent, type SubagentOptions } from "#subagent";

/** The updates passed on to Orca; the rest (commands, modes, options) are Antigravity's own. */
const FORWARDED = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

export class AntigravityAcp implements Subagent {
  readonly choice: Candidate;
  readonly #options: SubagentOptions;
  #child?: ChildProcessWithoutNullStreams;
  #peer?: JsonRpcPeer;
  #sessionId?: string;
  #starting?: Promise<void>;
  #stderr = "";

  constructor(choice: Candidate, options: SubagentOptions) {
    this.choice = choice;
    this.#options = options;
  }

  async #start(): Promise<void> {
    const agy = which("agy");
    if (!agy) throw new Error("the agy CLI isn't on PATH");
    const flags = this.#options.allowAll === "on" ? ["--dangerously-skip-permissions"] : [];
    const [command, args] = guarded(agy, ["acp", ...flags]);
    log(`antigravity acp: ${this.choice.label} in ${this.#options.cwd}`);
    const child = spawn(command, args, {
      cwd: this.#options.cwd,
      env: childEnv({ ORCAROUTER_PARENT: String(process.pid) }),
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
          if (FORWARDED.has(String(dig(update, "sessionUpdate"))))
            this.#options.update(update as Record<string, unknown>);
        },
        request: (method, params) => {
          if (method !== "session/request_permission")
            throw new RpcError(-32601, `${method} isn't supported`);
          const { sessionId: _, ...request } = (params ?? {}) as Record<string, unknown>;
          return this.#options.requestPermission(request);
        },
      },
    });
    this.#peer = peer;
    // If Antigravity exits, the next message starts it again (as a new conversation).
    void peer.closed.then(() => {
      if (this.#peer !== peer) return;
      log(`antigravity acp exited: ${this.#stderr.trim().split("\n").slice(-2).join(" | ")}`);
      this.#peer = undefined;
      this.#child = undefined;
      this.#starting = undefined;
    });
    await peer.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "orcarouter", version: VERSION },
    });
    const created = await peer.request("session/new", { cwd: this.#options.cwd, mcpServers: [] });
    const sessionId = text(dig(created, "sessionId"));
    if (!sessionId) throw new Error("Antigravity didn't start a session");
    this.#sessionId = sessionId;
    const set = (configId: string, value: string) =>
      peer.request("session/set_config_option", { sessionId, configId, value });
    await set("model", this.choice.model);
    await set("thought_level", this.choice.effort);
    if (this.#options.allowAll === "auto") await set("mode", "auto");
  }

  async run(task: string, signal: AbortSignal): Promise<StopReason> {
    try {
      await (this.#starting ??= this.#start());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const detail = this.#stderr.trim().split("\n").slice(-3).join("\n");
      this.#options.update(
        messageUpdate(`**Couldn't start Antigravity:** ${reason}${detail ? `\n\n${detail}` : ""}`),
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
      this.#options.update(messageUpdate(`\n\n**Antigravity stopped:** ${reason}`));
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
