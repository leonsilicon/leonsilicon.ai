import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { AllowAll, SessionUpdate, StopReason } from "#acp";
import { TOOL_OUTPUT_LIMIT } from "#config";
import { dig, parseJson, text } from "#processes";

/** Where a subagent works and how it reaches the router's chat. */
export interface SubagentOptions {
  cwd: string;
  allowAll: AllowAll;
  /** Sends an ACP session update to the router's chat. */
  update: (update: SessionUpdate) => void;
  /** Asks the person in Orca (ACP `session/request_permission`, without `sessionId`). */
  requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
}

/**
 * The agent the router chose (or `@copilot` asked for), working inside the router's chat instead
 * of a tab of its own. Its turn is the router's turn, so the chat shows it running until the agent
 * finishes.
 */
export interface Subagent {
  /** What runs, for the chat: the agent, and its model and effort when the router chose them. */
  readonly label: string;
  /** Runs one turn, the first or a follow-up, until the agent finishes or the signal aborts. */
  run: (task: string, signal: AbortSignal) => Promise<StopReason>;
  close: () => void;
}

export function messageUpdate(value: string): SessionUpdate {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } };
}

export function thoughtUpdate(value: string): SessionUpdate {
  return { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: value } };
}

/** A tool call's output as ACP content, cut to `TOOL_OUTPUT_LIMIT`. */
export function outputContent(output: string | undefined): { content?: unknown[] } {
  const trimmed = (output ?? "").trim();
  if (!trimmed) return {};
  const shown =
    trimmed.length > TOOL_OUTPUT_LIMIT
      ? `${trimmed.slice(0, TOOL_OUTPUT_LIMIT)}\n… (${trimmed.length - TOOL_OUTPUT_LIMIT} more characters)`
      : trimmed;
  return { content: [{ type: "content", content: { type: "text", text: shown } }] };
}

export function shortTitle(value: string, limit = 120): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export const PERMISSION_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

/** The option the person picked in a `session/request_permission` answer, if any. */
export function selectedOption(result: unknown): string | undefined {
  return dig(result, "outcome", "outcome") === "selected"
    ? (text(dig(result, "outcome", "optionId")) ?? "")
    : undefined;
}

/** Reads the lines appended to a JSONL file since the last read. */
export class JsonlTail {
  readonly path: string;
  #offset = 0;
  #rest: Buffer = Buffer.alloc(0);

  constructor(path: string) {
    this.path = path;
  }

  read(): unknown[] {
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch {
      return [];
    }
    try {
      const size = fstatSync(fd).size;
      if (size < this.#offset) {
        this.#offset = 0;
        this.#rest = Buffer.alloc(0);
      }
      if (size === this.#offset) return [];
      const chunk = Buffer.alloc(size - this.#offset);
      const read = readSync(fd, chunk, 0, chunk.length, this.#offset);
      this.#offset += read;
      const data = Buffer.concat([this.#rest, chunk.subarray(0, read)]);
      const end = data.lastIndexOf(0x0a);
      if (end < 0) {
        this.#rest = data;
        return [];
      }
      this.#rest = data.subarray(end + 1);
      return data
        .subarray(0, end)
        .toString("utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => parseJson(line))
        .filter((entry) => entry !== undefined);
    } finally {
      closeSync(fd);
    }
  }
}
