/**
 * The agent-session contract the Slack gateway was written against (Paperclip's
 * `ctx.agents.sessions`), kept so the gateway and its tests carry over unchanged. On NanoClaw it is
 * implemented by `nanoclaw-runs.ts`: a session is a NanoClaw session of the `leon-slack` channel,
 * and a run is one message the gateway wrote into it, from the moment it is written until the
 * agent's container has finished it and its replies are delivered.
 */

export interface AgentSessionEvent {
  sessionId: string;
  runId: string;
  seq: number;
  /** "chunk" for output, "status" for run state changes, "done" at the end, "error" for failures. */
  eventType: "chunk" | "status" | "done" | "error";
  stream: "stdout" | "stderr" | "system" | null;
  /** On a successful `done`: the agent's final reply, or null when it wrote none. */
  message: string | null;
  payload: Record<string, unknown> | null;
}

export interface AgentSessionSendResult {
  runId: string;
}

export interface AgentSessions {
  create(
    agentId: string,
    companyId: string,
    opts?: { taskKey?: string; reason?: string },
  ): Promise<{ sessionId: string }>;
  sendMessage(
    sessionId: string,
    companyId: string,
    opts: { prompt: string; reason?: string; onEvent?: (event: AgentSessionEvent) => void },
  ): Promise<AgentSessionSendResult>;
}

type LogFn = (message: string, meta?: Record<string, unknown>) => void;

/** What the gateway is given in place of a Paperclip plugin context. */
export interface PluginContext {
  agents: { sessions: AgentSessions };
  logger: { info: LogFn; warn: LogFn; error: LogFn; debug: LogFn };
}

/** The run a tool call belongs to: the turn of the agent's session that is running. */
export interface ToolRunContext {
  /** The NanoClaw agent group. */
  agentId: string;
  /** The gateway's run of that session, or "" when the session has none (a scheduled task). */
  runId: string;
  companyId: string;
  projectId: string;
  /** The NanoClaw session that called the tool. */
  sessionId?: string;
}
