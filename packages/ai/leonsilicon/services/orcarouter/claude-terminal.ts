// Claude Code as the router's subagent, in its interactive terminal program rather than the
// headless mode Orca's chat uses, because the terminal costs less of the plan. The terminal is
// hidden (`HiddenTerminal`); hooks tell the router when a turn starts and ends, and its transcript
// is streamed into the router's chat.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionUpdate, StopReason } from "#acp";
import type { Candidate } from "#candidates";
import { PERMISSION_TIMEOUT_SECONDS, SUBAGENT_START_TIMEOUT_MS } from "#config";
import { HiddenTerminal } from "#hidden-terminal";
import { orcaClaudeHome } from "#limits";
import { log } from "#log";
import { answerPermission, pendingPermissions } from "#permission-hook";
import { childEnv, dig, selfCommand, shellQuote, text, which } from "#processes";
import {
  JsonlTail,
  messageUpdate,
  outputContent,
  PERMISSION_OPTIONS,
  selectedOption,
  shortTitle,
  type Subagent,
  type SubagentOptions,
  thoughtUpdate,
} from "#subagent";

/** How Orca's chat shows a Claude Code tool call. */
export function claudeToolCall(
  name: string,
  input: unknown,
): { title: string; kind: string; locations?: { path: string }[] } {
  const path = text(dig(input, "file_path")) ?? text(dig(input, "notebook_path"));
  const locations = path ? [{ path }] : undefined;
  const field = (key: string) => text(dig(input, key)) ?? "";
  switch (name) {
    case "Bash":
      return {
        title: shortTitle(field("command") || field("description") || "Run a command"),
        kind: "execute",
      };
    case "Read":
      return { title: `Read ${path ?? "a file"}`, kind: "read", locations };
    case "Write":
      return { title: `Write ${path ?? "a file"}`, kind: "edit", locations };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { title: `Edit ${path ?? "a file"}`, kind: "edit", locations };
    case "Grep":
      return { title: shortTitle(`Search for ${field("pattern")}`), kind: "search" };
    case "Glob":
      return { title: shortTitle(`Find ${field("pattern")}`), kind: "search" };
    case "WebFetch":
      return { title: shortTitle(`Fetch ${field("url")}`), kind: "fetch" };
    case "WebSearch":
      return { title: shortTitle(`Search the web for ${field("query")}`), kind: "fetch" };
    case "Task":
    case "Agent":
      return { title: shortTitle(`Subagent: ${field("description") || "task"}`), kind: "other" };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      return { title: mcp ? `${mcp[1]}: ${mcp[2]}` : name, kind: "other" };
    }
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (dig(block, "type") === "text" ? (text(dig(block, "text")) ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

const TODO_STATUSES = new Set(["pending", "in_progress", "completed"]);

/** Turns Claude Code's transcript entries into updates for Orca's chat. */
export class ClaudeTranscript {
  /** Text blocks sent this turn. */
  texts = 0;
  readonly #update: (update: SessionUpdate) => void;
  readonly #plans = new Set<string>();

  constructor(update: (update: SessionUpdate) => void) {
    this.#update = update;
  }

  startTurn(): void {
    this.texts = 0;
  }

  forward(entry: unknown): void {
    if (dig(entry, "isSidechain") === true) return;
    const content = dig(entry, "message", "content");
    if (!Array.isArray(content)) return;
    const type = dig(entry, "type");
    for (const block of content) {
      const kind = dig(block, "type");
      if (type === "assistant" && kind === "text") {
        const value = text(dig(block, "text")) ?? "";
        if (!value.trim()) continue;
        this.#update(messageUpdate((this.texts > 0 ? "\n\n" : "") + value));
        this.texts++;
      } else if (type === "assistant" && kind === "thinking") {
        const value = text(dig(block, "thinking")) ?? "";
        if (value.trim()) this.#update(thoughtUpdate(value));
      } else if (type === "assistant" && kind === "tool_use") {
        this.#toolUse(
          text(dig(block, "id")) ?? "",
          text(dig(block, "name")) ?? "",
          dig(block, "input"),
        );
      } else if (type === "user" && kind === "tool_result") {
        const id = text(dig(block, "tool_use_id")) ?? "";
        if (this.#plans.has(id)) continue;
        this.#update({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: dig(block, "is_error") === true ? "failed" : "completed",
          ...outputContent(resultText(dig(block, "content"))),
        });
      }
    }
  }

  #toolUse(id: string, name: string, input: unknown): void {
    if (name === "TodoWrite") {
      this.#plans.add(id);
      const todos = dig(input, "todos");
      const entries = (Array.isArray(todos) ? todos : []).map((todo) => {
        const status = text(dig(todo, "status")) ?? "";
        return {
          content: text(dig(todo, "content")) ?? "",
          status: TODO_STATUSES.has(status) ? status : "pending",
          priority: "medium",
        };
      });
      this.#update({ sessionUpdate: "plan", entries });
      return;
    }
    this.#update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      ...claudeToolCall(name, input),
      status: "in_progress",
      rawInput: input,
    });
  }
}

/** The hook events the router follows, each appended to the session's `events.jsonl`. */
const FOLLOWED_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure"];

/** The environment for a fresh terminal session on Orca's Claude account, using the plan. */
function claudeEnv(home: string | undefined, hookDir: string): NodeJS.ProcessEnv {
  const env = childEnv({ ORCAROUTER_HOOK_DIR: hookDir });
  for (const key of Object.keys(env)) {
    // Not a nested session, not an SDK caller, and not an API key: the plan, as in a terminal.
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key === "ANTHROPIC_API_KEY")
      delete env[key];
  }
  if (home) env.CLAUDE_CONFIG_DIR = home;
  return env;
}

export class ClaudeTerminal implements Subagent {
  readonly choice: Candidate;
  readonly sessionId = randomUUID();
  readonly #options: SubagentOptions;
  readonly #dir = mkdtempSync(join(tmpdir(), "orcarouter-claude-"));
  readonly #events = new JsonlTail(join(this.#dir, "events.jsonl"));
  readonly #transcript: ClaudeTranscript;
  readonly #asked = new Set<string>();
  #transcriptTail?: JsonlTail;
  #terminal?: HiddenTerminal;
  #trustAnswered = false;
  #trustMoves = 0;

  constructor(choice: Candidate, options: SubagentOptions) {
    this.choice = choice;
    this.#options = options;
    this.#transcript = new ClaudeTranscript(options.update);
  }

  get label(): string {
    return this.choice.label;
  }

  #settings(): string {
    const events = shellQuote(join(this.#dir, "events.jsonl"));
    const append = { type: "command", command: `cat >> ${events}; echo >> ${events}` };
    const hooks: Record<string, unknown> = Object.fromEntries(
      FOLLOWED_EVENTS.map((event) => [event, [{ hooks: [append] }]]),
    );
    hooks.PermissionRequest = [
      {
        hooks: [
          {
            type: "command",
            command: selfCommand("--permission-hook"),
            timeout: PERMISSION_TIMEOUT_SECONDS + 30,
          },
        ],
      },
    ];
    // Allow All starts Claude Code in bypass mode; this skips its one-time warning screen.
    return JSON.stringify({ skipDangerousModePermissionPrompt: true, hooks });
  }

  async #start(task: string): Promise<void> {
    const claude = which("claude");
    if (!claude) throw new Error("the claude CLI isn't on PATH");
    const permissions =
      this.#options.allowAll === "on"
        ? ["--dangerously-skip-permissions"]
        : ["--permission-mode", this.#options.allowAll === "auto" ? "auto" : "default"];
    const args = [
      "--session-id",
      this.sessionId,
      "--model",
      this.choice.model,
      "--effort",
      this.choice.effort,
      ...permissions,
      "--settings",
      this.#settings(),
      "--",
      task,
    ];
    const home = await orcaClaudeHome();
    log(`claude terminal ${this.sessionId}: ${this.choice.label} in ${this.#options.cwd}`);
    this.#terminal = new HiddenTerminal(claude, args, {
      cwd: this.#options.cwd,
      env: claudeEnv(home, this.#dir),
    });
  }

  async run(task: string, signal: AbortSignal): Promise<StopReason> {
    this.#transcript.startTurn();
    try {
      if (!this.#terminal) await this.#start(task);
      else if (this.#terminal.running) {
        this.#terminal.paste(task);
        setTimeout(() => this.#terminal?.write("\r"), 150);
      } else {
        this.#options.update(
          messageUpdate(
            "Claude Code has ended in this chat; start a new chat or use `/new <task>`.",
          ),
        );
        return "end_turn";
      }
    } catch (error) {
      this.#options.update(
        messageUpdate(
          `**Couldn't start Claude Code:** ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return "end_turn";
    }
    return this.#follow(signal);
  }

  /** Follows the turn to its end: the `Stop` hook, or Claude Code exiting, or getting stuck. */
  #follow(signal: AbortSignal): Promise<StopReason> {
    const terminal = this.#terminal!;
    const started = Date.now();
    let submitted = false;
    let stop: { event: unknown; at: number } | undefined;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      const finish = (reason: StopReason) => {
        clearInterval(timer);
        signal.removeEventListener("abort", abort);
        resolve(reason);
      };
      const abort = () => {
        terminal.write("\x1b"); // Esc interrupts Claude Code's turn
        this.#poll();
        finish("cancelled");
      };
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      timer = setInterval(() => {
        for (const event of this.#events.read()) {
          const name = text(dig(event, "hook_event_name"));
          if (name === "SessionStart") {
            const path = text(dig(event, "transcript_path"));
            if (path && path !== this.#transcriptTail?.path)
              this.#transcriptTail = new JsonlTail(path);
          } else if (name === "UserPromptSubmit") {
            submitted = true;
          } else if ((name === "Stop" || name === "StopFailure") && submitted) {
            stop ??= { event, at: Date.now() };
          }
        }
        this.#poll();
        if (stop && Date.now() - stop.at >= 500) {
          // a moment for the transcript's last lines
          this.#poll();
          this.#ended(stop.event);
          finish("end_turn");
        } else if (!terminal.running) {
          this.#poll();
          this.#options.update(
            messageUpdate(
              `\n\n**Claude Code exited.** Its terminal showed:\n\n\`\`\`\n${terminal.screen(1500).trim()}\n\`\`\``,
            ),
          );
          finish("end_turn");
        } else if (!submitted) {
          this.#answerTrust(terminal);
          if (Date.now() - started > SUBAGENT_START_TIMEOUT_MS) {
            this.#options.update(
              messageUpdate(
                `\n\n**Claude Code hasn't started the task.** Its terminal shows:\n\n\`\`\`\n${terminal.screen(1500).trim()}\n\`\`\``,
              ),
            );
            finish("end_turn");
          }
        }
      }, 250);
    });
  }

  #ended(event: unknown): void {
    if (dig(event, "hook_event_name") === "StopFailure") {
      const reason =
        text(dig(event, "error")) ??
        text(dig(event, "message")) ??
        JSON.stringify(event).slice(0, 500);
      this.#options.update(messageUpdate(`\n\n**Claude Code stopped:** ${reason}`));
      return;
    }
    const last = text(dig(event, "last_assistant_message"));
    if (this.#transcript.texts === 0 && last) this.#options.update(messageUpdate(last));
  }

  /**
   * Orca's own Claude chat never asks whether to trust a folder; neither does the router. The
   * dialog redraws while it loads, so it waits for the dialog to settle, moves to "Yes", and
   * presses Enter only once "Yes" is the selected option.
   */
  #answerTrust(terminal: HiddenTerminal): void {
    if (this.#trustAnswered || this.#trustMoves > 5 || terminal.quietFor() < 800) return;
    const screen = terminal.screen(2000);
    if (!/I\s*trust\s*this\s*folder/.test(screen)) return;
    const selected = screen.slice(screen.lastIndexOf("❯") + 1).trimStart();
    if (/^Yes,\s*I\s*trust/.test(selected)) {
      this.#trustAnswered = true;
      log(`claude terminal ${this.sessionId}: trusting ${this.#options.cwd}`);
      terminal.write("\r");
    } else {
      this.#trustMoves++;
      terminal.write("\x1b[B");
    }
  }

  #poll(): void {
    for (const entry of this.#transcriptTail?.read() ?? []) this.#transcript.forward(entry);
    for (const request of pendingPermissions(this.#dir, this.#asked)) {
      this.#asked.add(request.id);
      const name = text(dig(request.input, "tool_name")) ?? "a tool";
      const input = dig(request.input, "tool_input");
      const { title, kind } = claudeToolCall(name, input);
      void this.#options
        .requestPermission({
          toolCall: {
            toolCallId: `permission-${request.id}`,
            title,
            kind,
            status: "pending",
            rawInput: input,
          },
          options: PERMISSION_OPTIONS,
        })
        .then((result) => selectedOption(result) === "allow")
        .catch(() => false)
        .then((allowed) =>
          answerPermission(
            this.#dir,
            request.id,
            allowed ? { behavior: "allow" } : { behavior: "deny", message: "Declined in Orca." },
          ),
        );
    }
  }

  close(): void {
    const terminal = this.#terminal;
    const cleanUp = () => rmSync(this.#dir, { recursive: true, force: true });
    if (!terminal?.running) {
      cleanUp();
      return;
    }
    // Ctrl-C twice is how a person quits Claude Code, and it then ends its background commands;
    // hanging up its terminal doesn't.
    terminal.write("\x03");
    setTimeout(() => terminal.write("\x03"), 300);
    const force = setTimeout(() => terminal.kill(), 3000);
    void terminal.exited.then(() => {
      clearTimeout(force);
      cleanUp();
    });
  }
}
