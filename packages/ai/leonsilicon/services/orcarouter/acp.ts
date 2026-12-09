// Orca's chat talks to its GitHub Copilot agent over ACP (Agent Client Protocol): JSON-RPC, one
// message per line on stdin and stdout. The router answers it in Copilot's place.

import { randomUUID } from "node:crypto";
import { VERSION } from "#config";
import { JsonRpcPeer, ReplyThen, RpcError } from "#json-rpc";
import { debugging, log } from "#log";
import { dig, text } from "#processes";

export type StopReason = "end_turn" | "cancelled";
/** Orca's permission setting for a chat: Manual, Assisted or Allow All. */
export type AllowAll = "off" | "auto" | "on";
/** An ACP `session/update`'s `update`: text, a tool call, a plan. */
export type SessionUpdate = Record<string, unknown>;

/** What a chat session offers whoever answers in it. */
export interface SessionChannel {
  sessionId: string;
  cwd: string;
  /** Sends an update to the chat, during a turn or not. */
  update: (update: SessionUpdate) => void;
  /** Asks the person in Orca (ACP `session/request_permission`, without `sessionId`). */
  requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
}

export interface PromptContext extends SessionChannel {
  allowAll: AllowAll;
  /** Aborts when Orca cancels the turn. */
  signal: AbortSignal;
  /** Streams text into the chat. */
  say: (text: string) => void;
  cancelled: () => boolean;
}

/** Answers one chat message; `prompt` is ACP's list of content blocks. */
export type Responder = (prompt: unknown, context: PromptContext) => Promise<StopReason>;

interface ConfigOption {
  type: "select";
  id: string;
  name: string;
  category: string;
  description: string;
  currentValue: string;
  options: { value: string; name: string; description: string }[];
}

interface Session {
  cwd: string;
  options: ConfigOption[];
  turn?: AbortController;
}

/**
 * The session options Orca's Copilot chat expects. Orca sets `allow_all` right after
 * `session/new`, and shows "GitHub Copilot couldn't start" unless `session/new` and
 * `session/set_config_option` both return the list.
 */
export function configOptions(allowAll: AllowAll = "off"): ConfigOption[] {
  return [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      description: "The router picks the agent and model for each task.",
      currentValue: "router",
      options: [
        {
          value: "router",
          name: "Orca Router",
          description: "Picks the agent whose plan has room",
        },
      ],
    },
    {
      type: "select",
      id: "allow_all",
      name: "Permissions",
      category: "permissions",
      description: "What the agent the router starts may do without asking.",
      currentValue: allowAll,
      options: [
        { value: "off", name: "Manual", description: "Ask before edits and commands" },
        {
          value: "auto",
          name: "Assisted",
          description: "The agent's auto mode: ask only before risky actions",
        },
        { value: "on", name: "Allow All", description: "Never ask" },
      ],
    },
  ];
}

function allowAllOf(session: Session): AllowAll {
  const value = session.options.find((option) => option.id === "allow_all")?.currentValue;
  return value === "on" || value === "auto" ? value : "off";
}

export interface AcpServerOptions {
  input: NodeJS.ReadableStream;
  /** Writes one JSON-RPC message line. */
  write: (line: string) => void;
  respond: Responder;
  /** Called when Orca closes a session, and for every session when the connection ends. */
  closeSession?: (sessionId: string) => void;
  /** The permission setting a new session starts with (Orca's `--yolo`: Allow All). */
  allowAll?: AllowAll;
}

/** Serves ACP until the input closes. */
export async function serveAcp(options: AcpServerOptions): Promise<void> {
  const sessions = new Map<string, Session>();
  const debug = debugging();

  const session = (id: string): Session => {
    let found = sessions.get(id);
    if (!found) {
      found = { cwd: process.cwd(), options: configOptions(options.allowAll) };
      sessions.set(id, found);
    }
    return found;
  };

  const peer: JsonRpcPeer = new JsonRpcPeer({
    input: options.input,
    write: options.write,
    trace: debug ? (line) => log(line.slice(0, 1500)) : undefined,
    handlers: {
      request: (method, params) => handle(method, params),
      notification: (method, params) => notice(method, params),
    },
  });

  const update = (sessionId: string, value: SessionUpdate) =>
    peer.notify("session/update", { sessionId, update: value });

  const channel = (sessionId: string): SessionChannel => ({
    sessionId,
    cwd: session(sessionId).cwd,
    update: (value) => update(sessionId, value),
    requestPermission: (params) =>
      peer.request("session/request_permission", { ...params, sessionId }),
  });

  const prompt = async (params: unknown) => {
    const sessionId = text(dig(params, "sessionId")) ?? "";
    const found = session(sessionId);
    found.turn?.abort();
    const turn = new AbortController();
    found.turn = turn;
    const base = channel(sessionId);
    let stopReason: StopReason = "end_turn";
    try {
      stopReason = await options.respond(dig(params, "prompt"), {
        ...base,
        allowAll: allowAllOf(found),
        signal: turn.signal,
        say: (chunk) =>
          base.update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunk },
          }),
        cancelled: () => turn.signal.aborted,
      });
    } catch (error) {
      log(
        `route failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      base.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "\n\nThe router hit an error; details are in its log." },
      });
    } finally {
      if (found.turn === turn) found.turn = undefined;
    }
    return { stopReason: turn.signal.aborted ? "cancelled" : stopReason };
  };

  const close = (sessionId: string) => {
    const found = sessions.get(sessionId);
    found?.turn?.abort();
    sessions.delete(sessionId);
    try {
      options.closeSession?.(sessionId);
    } catch (error) {
      log(`closing ${sessionId}: ${String(error)}`);
    }
  };

  function notice(method: string, params: unknown): void {
    if (method === "session/cancel")
      sessions.get(text(dig(params, "sessionId")) ?? "")?.turn?.abort();
  }

  function handle(method: string, params: unknown): unknown {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
          },
          agentInfo: { name: "orcarouter", title: "Orca Router", version: VERSION },
          authMethods: [],
        };
      case "session/new": {
        const sessionId = `router-${randomUUID().replaceAll("-", "")}`;
        sessions.set(sessionId, {
          cwd: text(dig(params, "cwd")) || process.cwd(),
          options: configOptions(options.allowAll),
        });
        // the commands go right after the reply, which carries the session's id
        return new ReplyThen({ sessionId, configOptions: session(sessionId).options }, () =>
          update(sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "limits", description: "Show what's left on each plan" },
              {
                name: "dry",
                description: "Show where a task would go, without starting it",
                input: { hint: "task" },
              },
              {
                name: "new",
                description: "Route a task afresh instead of continuing with this agent",
                input: { hint: "task" },
              },
            ],
          }),
        );
      }
      case "session/prompt":
        return prompt(params);
      case "session/list":
        return { sessions: [] };
      case "session/set_config_option": {
        // Orca sets Copilot's options (permissions, model): keep the value and report the list back.
        const found = session(text(dig(params, "sessionId")) ?? "");
        for (const option of found.options) {
          if (option.id === dig(params, "configId"))
            option.currentValue = text(dig(params, "value")) ?? "";
        }
        return { configOptions: found.options };
      }
      case "session/close":
        close(text(dig(params, "sessionId")) ?? "");
        return {};
      case "session/set_model":
      case "session/set_mode":
        return {};
      default:
        throw new RpcError(-32601, `orcarouter doesn't support ${method}`);
    }
  }

  await peer.closed;
  for (const sessionId of sessions.keys()) close(sessionId);
}
