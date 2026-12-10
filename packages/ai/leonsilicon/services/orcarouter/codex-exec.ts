// Codex as the router's subagent: `codex exec --json`, and `codex exec resume` for follow-ups,
// with its events streamed into the router's chat.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { SessionUpdate, StopReason } from "#acp";
import type { Candidate } from "#candidates";
import { log } from "#log";
import { childEnv, dig, guarded, parseJson, text, which } from "#processes";
import {
  messageUpdate,
  outputContent,
  shortTitle,
  type Subagent,
  type SubagentOptions,
  thoughtUpdate,
} from "#subagent";

/** Turns `codex exec --json` events into updates for Orca's chat. */
export class CodexEvents {
  threadId: string | undefined;
  /** The turn ended, with `turn.completed` or `turn.failed`. */
  ended = false;
  /** The last error Codex reported. */
  error: string | undefined;
  readonly #update: (update: SessionUpdate) => void;
  readonly #announced = new Set<string>();
  #texts = 0;

  constructor(update: (update: SessionUpdate) => void) {
    this.#update = update;
  }

  startTurn(): void {
    this.ended = false;
    this.error = undefined;
    this.#texts = 0;
  }

  forward(event: unknown): void {
    const type = text(dig(event, "type"));
    if (type === "thread.started") {
      this.threadId = text(dig(event, "thread_id")) ?? this.threadId;
    } else if (type === "turn.completed") {
      this.ended = true;
    } else if (type === "turn.failed") {
      this.ended = true;
      const reason = text(dig(event, "error", "message")) ?? this.error ?? "unknown error";
      this.#update(messageUpdate(`${this.#texts > 0 ? "\n\n" : ""}**Codex stopped:** ${reason}`));
    } else if (type === "error") {
      this.error = text(dig(event, "message"));
    } else if (type?.startsWith("item.")) {
      this.#item(type.slice("item.".length), dig(event, "item"));
    }
  }

  #toolCall(id: string, done: boolean, fields: Record<string, unknown>): void {
    if (this.#announced.has(id)) {
      this.#update({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields });
    } else {
      this.#announced.add(id);
      this.#update({
        sessionUpdate: "tool_call",
        toolCallId: id,
        status: done ? "completed" : "in_progress",
        ...fields,
      });
    }
  }

  #item(phase: string, item: unknown): void {
    const id = text(dig(item, "id")) ?? "";
    const done = phase === "completed";
    const failed = dig(item, "status") === "failed";
    switch (dig(item, "type")) {
      case "agent_message": {
        const value = text(dig(item, "text"));
        if (done && value?.trim()) {
          this.#update(messageUpdate((this.#texts > 0 ? "\n\n" : "") + value));
          this.#texts++;
        }
        return;
      }
      case "reasoning": {
        const value = text(dig(item, "text"));
        if (done && value?.trim()) this.#update(thoughtUpdate(value));
        return;
      }
      case "command_execution": {
        const exitCode = dig(item, "exit_code");
        const status = !done
          ? "in_progress"
          : failed || (typeof exitCode === "number" && exitCode !== 0)
            ? "failed"
            : "completed";
        this.#toolCall(id, done, {
          title: shortTitle(text(dig(item, "command")) ?? "Run a command"),
          kind: "execute",
          status,
          ...(done ? outputContent(text(dig(item, "aggregated_output"))) : {}),
        });
        return;
      }
      case "file_change": {
        const changes = dig(item, "changes");
        const paths = (Array.isArray(changes) ? changes : []).map(
          (change) => text(dig(change, "path")) ?? "",
        );
        this.#toolCall(id, done, {
          title: shortTitle(`Edit ${paths.join(", ") || "files"}`),
          kind: "edit",
          status: !done ? "in_progress" : failed ? "failed" : "completed",
          locations: paths.map((path) => ({ path })),
        });
        return;
      }
      case "mcp_tool_call":
        this.#toolCall(id, done, {
          title: `${text(dig(item, "server")) ?? "MCP"}: ${text(dig(item, "tool")) ?? "tool"}`,
          kind: "other",
          status: !done ? "in_progress" : failed ? "failed" : "completed",
        });
        return;
      case "web_search":
        this.#toolCall(id, done, {
          title: shortTitle(`Search the web for ${text(dig(item, "query")) ?? ""}`),
          kind: "fetch",
          status: done ? "completed" : "in_progress",
        });
        return;
      case "todo_list": {
        const items = dig(item, "items");
        const entries = (Array.isArray(items) ? items : []).map((entry) => ({
          content: text(dig(entry, "text")) ?? "",
          status: dig(entry, "completed") === true ? "completed" : "pending",
          priority: "medium",
        }));
        this.#update({ sessionUpdate: "plan", entries });
        return;
      }
      case "error": {
        const value = text(dig(item, "message"));
        if (done && value) this.#update(messageUpdate(`\n\n⚠️ ${value}`));
        return;
      }
    }
  }
}

export class CodexExec implements Subagent {
  readonly choice: Candidate;
  readonly #options: SubagentOptions;
  readonly #events: CodexEvents;
  #stop: (() => void) | undefined;

  constructor(choice: Candidate, options: SubagentOptions) {
    this.choice = choice;
    this.#options = options;
    this.#events = new CodexEvents(options.update);
  }

  get label(): string {
    return this.choice.label;
  }

  #args(): string[] {
    // `codex exec` can't ask for approval, so Manual and Assisted get the workspace-write sandbox.
    const access =
      this.#options.allowAll === "on"
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : ["-c", 'sandbox_mode="workspace-write"'];
    const common = [
      "--json",
      "--skip-git-repo-check",
      "-m",
      this.choice.model,
      "-c",
      `model_reasoning_effort="${this.choice.effort}"`,
      ...access,
    ];
    // `-`: the task comes on stdin
    const thread = this.#events.threadId;
    return thread ? ["exec", "resume", ...common, thread, "-"] : ["exec", ...common, "-"];
  }

  run(task: string, signal: AbortSignal): Promise<StopReason> {
    const codex = which("codex");
    if (!codex) {
      this.#options.update(messageUpdate("**Couldn't start Codex:** the codex CLI isn't on PATH"));
      return Promise.resolve("end_turn");
    }
    this.#events.startTurn();
    const [command, args] = guarded(codex, this.#args());
    log(
      `codex exec ${this.#events.threadId ?? "(new)"}: ${this.choice.label} in ${this.#options.cwd}`,
    );
    const child = spawn(command, args, {
      cwd: this.#options.cwd,
      env: childEnv({ ORCAROUTER_PARENT: String(process.pid) }),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(task);
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = parseJson(line);
      if (event !== undefined) this.#events.forward(event);
    });
    const stop = () => {
      try {
        process.kill(-child.pid!, "SIGINT");
      } catch {
        // already gone
      }
    };
    this.#stop = stop;
    return new Promise((resolve) => {
      signal.addEventListener("abort", stop, { once: true });
      child.on("error", (error) => {
        this.#options.update(messageUpdate(`**Couldn't start Codex:** ${error.message}`));
      });
      child.on("close", () => {
        signal.removeEventListener("abort", stop);
        if (this.#stop === stop) this.#stop = undefined;
        if (signal.aborted) return resolve("cancelled");
        if (!this.#events.ended) {
          const reason =
            this.#events.error ??
            (stderr.trim().split("\n").slice(-5).join("\n") || "no reason given");
          this.#options.update(messageUpdate(`\n\n**Codex exited early:** ${reason}`));
        }
        resolve("end_turn");
      });
    });
  }

  close(): void {
    this.#stop?.();
  }
}
