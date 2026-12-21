import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * What NanoClaw's host gives the `leon` host module. The fork's `add-leon` skill installs
 * `src/modules/leon/index.ts`, which registers the `leon-slack` channel and, in its factory (run
 * once NanoClaw's database is up), builds this from NanoClaw's own functions, calls
 * `startLeon(api)` from this app's bundle and returns its `channel` as the adapter. Keeping the seam
 * this narrow means the bundle imports nothing of NanoClaw, and an upstream change to NanoClaw shows up as a type error in that one
 * file of the fork, which the fork's typecheck and the skill's test catch.
 */
export interface NanoclawHostApi {
  /** Bumped when a member changes meaning. The module refuses a host it was not built for. */
  version: 1;
  /** The NanoClaw checkout, e.g. /home/exedev/nanoclaw. */
  projectRoot: string;
  log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ): void;

  /**
   * Resolves once NanoClaw has adopted the containers its last run left and opened its gateway.
   * `startLeon` is called before that, and a message written then could be given a second container
   * beside the one still running. NanoClaw waits for `startLeon` first, so it must not wait for this.
   */
  ready: Promise<void>;

  /** The agent group with this folder or id. */
  findAgentGroup(folderOrId: string): Promise<{ id: string; folder: string; name: string } | null>;

  /**
   * The messaging group for `platformId` on `channelType`, created when absent, and wired to the
   * agent group with per-thread sessions, and an agent destination for it, named `localName`
   * (default `slack-<platform id>`). Returns its id.
   */
  ensureConversation(opts: {
    channelType: string;
    platformId: string;
    name: string;
    agentGroupId: string;
    localName?: string;
  }): Promise<string>;

  /** The session for one thread of a messaging group, created when absent. */
  resolveSession(opts: {
    agentGroupId: string;
    messagingGroupId: string;
    threadId: string;
  }): Promise<{ sessionId: string; created: boolean }>;

  /** Whether NanoClaw still has this session. */
  sessionExists(agentGroupId: string, sessionId: string): Promise<boolean>;

  /** Write one chat message into a session's inbox; it wakes the agent. */
  writeMessage(opts: {
    agentGroupId: string;
    sessionId: string;
    messageId: string;
    channelType: string;
    platformId: string;
    threadId: string;
    text: string;
    sender: string;
    senderId: string;
  }): Promise<void>;

  /** Start the session's container if it is not running. */
  wake(agentGroupId: string, sessionId: string): Promise<boolean>;

  /**
   * How far the agent has got with one inbound message. "unknown": NanoClaw does not have it.
   * "completed" comes as the turn ends, a moment before its replies are written, and a turn whose
   * text was addressed to nobody is then asked to send it again.
   */
  messageState(
    agentGroupId: string,
    sessionId: string,
    messageId: string,
  ): Promise<"pending" | "processing" | "completed" | "failed" | "unknown">;

  /** Replies of the session not yet delivered. */
  undeliveredCount(agentGroupId: string, sessionId: string): Promise<number>;

  /**
   * The session a delivery comes from and the inbound message it answers (null when it answers
   * none, as a scheduled task's result). Null for an id that is no session's.
   */
  replyTarget(
    agentGroupId: string,
    deliveryId: string,
  ): Promise<{ sessionId: string; messageId: string | null } | null>;

  /**
   * When the session's agent last did something (ms), as its container notes it. Null when it has
   * no container running.
   */
  lastActivity(agentGroupId: string, sessionId: string): Promise<number | null>;

  /**
   * Stop work on one message: mark it failed so it is not retried, and stop the session's
   * container, which ends the turn working on it. Resolves when the container is gone.
   */
  cancelMessage(agentGroupId: string, sessionId: string, messageId: string): Promise<void>;

  /** The session's current container state, for status. */
  sessionRunning(agentGroupId: string, sessionId: string): Promise<boolean>;

  /** Set the agent group's provider (and model), and restart its containers to apply it. */
  setProvider(agentGroupId: string, provider: string, model?: string | null): Promise<void>;
  getProvider(agentGroupId: string): Promise<{ provider: string; model: string | null }>;

  /** Serve `handler` at /webhook/<path> on NanoClaw's webhook server. */
  registerWebhook(
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): void;

  /** The agent group's folder on the host (groups/<folder>). */
  groupDir(agentGroupId: string): string;
}

/** The parts of NanoClaw's ChannelAdapter the module implements (`setup` gets NanoClaw's callbacks, unused). */
export interface LeonChannelAdapter {
  name: string;
  channelType: string;
  supportsThreads: true;
  setup(config?: unknown): Promise<void>;
  teardown(): Promise<void>;
  isConnected(): boolean;
  deliver(
    platformId: string,
    threadId: string | null,
    message: {
      kind: string;
      content: unknown;
      files?: { filename: string; data: Buffer }[];
      deliveryId?: string;
    },
  ): Promise<string | undefined>;
}

export const HOST_API_VERSION = 1;

/**
 * Members added since the host API's first version. A bundle can meet a NanoClaw that has yet to
 * be updated, and says so by name instead of failing in the middle of a turn.
 */
export const ADDED_MEMBERS = ["ready", "replyTarget", "lastActivity"] as const;
