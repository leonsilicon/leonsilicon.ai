// What one check decides, from what it read of Paperclip. No side effects: paperclip-failover.ts
// reads Paperclip, calls `decide`, and does what it says.

export type Json = Record<string, unknown>;

/** Checks in a row that must call for a move before it is made. */
export const CONFIRMATIONS = 2;

/** Codex's own settings, kept aside while the agent runs Claude and put back after. */
export const CODEX_ONLY = [
  "search",
  "fastMode",
  "dangerouslyBypassApprovalsAndSandbox",
  "model",
  "modelReasoningEffort",
] as const;
/** Claude's own settings, dropped when the agent goes back to Codex. */
export const CLAUDE_ONLY = [
  "dangerouslySkipPermissions",
  "effort",
  "model",
  "chrome",
  "maxTurnsPerRun",
  "engine",
] as const;
/**
 * Claude Code refuses --dangerously-skip-permissions as root unless it is told it runs in a
 * sandbox. Paperclip runs as root inside its own microVM container, which is that sandbox.
 */
export const SANDBOX_ENV = "IS_SANDBOX";
/** Env that would make Claude Code bill an API account instead of the subscription. */
export const PAID_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];

/** Why the ChatGPT subscription can't run the agent, from Paperclip's probe of its usage. */
export type Out =
  | { why: "fine" }
  | { why: "limit"; resetsAt: number | null }
  | { why: "signed_out"; detail: string };

/** What Codex's settings were, to put them back: kept in the state file per agent. */
export interface Kept {
  adapterConfig: Json;
  aiConnection: unknown;
  hadSandboxEnv: boolean;
}

export interface Connections {
  /** The ChatGPT subscription. */
  primary: Json | null;
  /** The Claude subscription. */
  claude: Json | null;
  /** Whether an OpenAI API key connection is Leon's OpenAI default. */
  keyIsDefault: boolean;
}

export interface View extends Connections {
  /** How many of the agents this check manages are on each side. */
  onCodex: number;
  onClaude: number;
  /** Agents on Codex that can't be moved (their env names an Anthropic key). */
  blocked: string[];
  out: Out | null;
}

export interface Action {
  do: "subscription_default" | "to_claude" | "to_codex";
  /** What Leon hears once it is done. */
  say: string;
}

export interface State {
  active?: "primary" | "backup";
  since?: number;
  want?: "primary" | "backup";
  wantCount?: number;
  stuck?: string;
  told?: string[];
  pending?: string[];
  moved?: Record<string, Kept>;
  [key: string]: unknown;
}

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Json => (isRecord(value) ? value : {});

/** A string from an answer, or the fallback when it holds none. */
export const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" && value ? value : fallback;

export function isoTime(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at / 1000 : null;
}

/** A time as Slack shows it in the reader's own time zone, with UTC where it can't. */
export function slackTime(at: number): string {
  const date = new Date(at * 1000);
  if (!Number.isFinite(date.getTime())) return "at a time that cannot be read";
  const month = date.toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hm = date.toISOString().slice(11, 16);
  return `<!date^${Math.trunc(at)}^{date_short_pretty} at {time}|${month} ${day} at ${hm} UTC>`;
}

/**
 * Whether the subscription can run the agent, from Paperclip's probe of its usage
 * (`GET .../ai-connections/<id>/usage`). Null when the probe said nothing either way.
 */
export function providerOut(usage: unknown, now: number): Out | null {
  if (!isRecord(usage)) return null;
  if (usage.status === "unavailable") {
    return {
      why: "signed_out",
      detail: text(usage.message, "unavailable").slice(0, 160),
    };
  }
  if (usage.status !== "ok") return null;
  if (isRecord(usage.overage) && usage.overage.available === true) return { why: "fine" };
  const reached: (number | null)[] = [];
  for (const limit of Array.isArray(usage.limits) ? usage.limits : []) {
    if (!isRecord(limit)) continue;
    const used = limit.usedPercent;
    const full = typeof used === "number" && used >= 100;
    if (limit.limitReached === true || limit.allowed === false || full) {
      reached.push(isoTime(limit.resetsAt));
    }
  }
  if (reached.length === 0) return { why: "fine" };
  const holding = reached.filter((at) => at === null || at > now);
  // Each used-up allowance says it has reset already: the provider has not caught up.
  if (holding.length === 0) return null;
  const known = holding.filter((at): at is number => at !== null);
  return {
    why: "limit",
    resetsAt: known.length > 0 ? Math.max(...known) : null,
  };
}

/** Leon's AI connections as the check needs them. */
export function pickConnections(
  connections: unknown,
  primaryGrant = "",
  claudeGrant = "",
): Connections {
  const items = (Array.isArray(connections) ? connections : []).filter(isRecord);
  const one = (provider: string, grant: string): Json | null => {
    const found = items.filter(
      (c) =>
        c.provider === provider &&
        c.status !== "revoked" &&
        (grant ? c.grantId === grant : c.method === "subscription"),
    );
    return found.length === 1 ? found[0]! : null;
  };
  return {
    primary: one("openai", primaryGrant),
    claude: one("anthropic", claudeGrant),
    keyIsDefault: items.some(
      (c) => c.provider === "openai" && c.method === "api_key" && c.isDefault === true,
    ),
  };
}

/**
 * Which side an agent is on: "codex" (Codex on Leon's OpenAI default), "claude" (moved to Claude
 * by this check), or null for an agent set up some other way, which is left alone.
 */
export function agentSide(
  agent: unknown,
  moved: Record<string, unknown>,
): "codex" | "claude" | null {
  if (!isRecord(agent) || agent.status === "terminated") return null;
  const binding = record(record(agent.runtimeConfig).aiConnection);
  if (
    agent.adapterType === "codex_local" &&
    binding.mode === "responsible_user" &&
    binding.provider === "openai"
  ) {
    return "codex";
  }
  if (agent.adapterType === "claude_local" && String(agent.id) in moved) return "claude";
  return null;
}

/** Whether moving this agent to Claude could bill an API account: its env names one. */
export function paidEnv(agent: Json): string[] {
  const env = record(record(agent.adapterConfig).env);
  return PAID_ENV.filter((key) => key in env);
}

export interface ClaudeOptions {
  model: string;
  effort: string;
}

/** The agent's PATCH body that moves it to Claude, and what to keep to move it back. */
export function claudeSettings(
  agent: Json,
  claude: Json,
  options: ClaudeOptions,
): { body: Json; keep: Kept } {
  const adapter: Json = structuredClone(record(agent.adapterConfig));
  const kept: Json = {};
  for (const key of CODEX_ONLY) {
    if (key in adapter) {
      kept[key] = adapter[key];
      delete adapter[key];
    }
  }
  adapter.dangerouslySkipPermissions = true;
  // Never "max": Leon's rule.
  if (options.effort && options.effort !== "max") adapter.effort = options.effort;
  if (options.model) adapter.model = options.model;
  const env = record(adapter.env);
  const hadSandboxEnv = SANDBOX_ENV in env;
  adapter.env = {
    ...env,
    [SANDBOX_ENV]: env[SANDBOX_ENV] ?? { type: "plain", value: "1" },
  };
  const runtime: Json = structuredClone(record(agent.runtimeConfig));
  const aiConnection = runtime.aiConnection ?? null;
  runtime.aiConnection = {
    mode: "shared",
    provider: "anthropic",
    method: "subscription",
    connectionId: claude.id,
    grantId: claude.grantId,
  };
  return {
    body: {
      adapterType: "claude_local",
      adapterConfig: adapter,
      runtimeConfig: runtime,
    },
    keep: { adapterConfig: kept, aiConnection, hadSandboxEnv },
  };
}

/** The agent's PATCH body that puts Codex back as this check found it. */
export function codexSettings(agent: Json, kept: Kept): Json {
  const adapter: Json = structuredClone(record(agent.adapterConfig));
  for (const key of CLAUDE_ONLY) delete adapter[key];
  Object.assign(adapter, structuredClone(kept.adapterConfig ?? {}));
  if (!kept.hadSandboxEnv && isRecord(adapter.env)) {
    const { [SANDBOX_ENV]: _, ...env } = adapter.env;
    adapter.env = env;
  }
  const runtime: Json = structuredClone(record(agent.runtimeConfig));
  runtime.aiConnection = kept.aiConnection ?? {
    mode: "responsible_user",
    provider: "openai",
    method: "subscription",
  };
  return {
    adapterType: "codex_local",
    adapterConfig: adapter,
    runtimeConfig: runtime,
  };
}

function untilReset(out: Out | null): string {
  return out?.why === "limit" && out.resetsAt !== null
    ? `until it resets ${slackTime(out.resetsAt)}`
    : "until it resets";
}

/** Why the subscription can't run the agent, as a sentence for Leon. */
function cause(out: Out | null): string {
  if (out?.why === "signed_out") {
    return `The ChatGPT subscription is signed out in Paperclip (${out.detail}). Sign it in again in Paperclip → Connections.`;
  }
  return `The ChatGPT allowance is used up ${untilReset(out)}.`;
}

/**
 * What one check does: the actions in order, the messages said whatever happens, and the new
 * state. A move needs CONFIRMATIONS checks in a row that call for it, so one odd answer changes
 * nothing; an API key as Leon's default is undone at once.
 */
export function decide(
  view: View,
  state: State,
  now: number,
): { actions: Action[]; messages: string[]; state: State } {
  const next: State = { ...state };
  delete next.want;
  delete next.wantCount;
  const actions: Action[] = [];
  const messages: string[] = [];
  const told = new Set(next.told ?? []);
  // Something Leon hears once, until it is no longer so.
  const tellOnce = (key: string, text: string | null) => {
    if (text === null) told.delete(key);
    else if (!told.has(key)) {
      told.add(key);
      messages.push(text);
    }
  };

  // An API key as Leon's default bills every run per token. Never wait a check for that.
  if (view.keyIsDefault && view.primary) {
    actions.push({
      do: "subscription_default",
      say: ":no_entry: Leon's OpenAI default in Paperclip was an OpenAI API key, which bills every run per token. I made the ChatGPT subscription the default again.",
    });
  }
  tellOnce(
    "no_primary",
    view.primary
      ? null
      : `:warning: I can't find exactly one ChatGPT subscription among Leon's Paperclip connections, so I can't tell whether its allowance is used up${view.keyIsDefault ? ", and Leon's OpenAI default is an API key that bills every run per token: make the subscription the default in Paperclip → Connections" : ""}. Until then the agent stays where it is.`,
  );
  tellOnce(
    "blocked",
    view.blocked.length > 0
      ? `:warning: I won't move ${view.blocked.join(", ")} to Claude: its env names ${PAID_ENV.join(" or ")}, which would bill an API account instead of Leon's Claude subscription.`
      : null,
  );

  const finish = () => {
    next.told = [...told];
    return { actions, messages, state: next };
  };
  if (!view.primary || view.onCodex + view.onClaude === 0) return finish();

  const active = view.onClaude > 0 ? "backup" : "primary";
  if (next.active !== active) {
    next.active = active;
    next.since = now;
  }
  const out = view.out;
  const claudeUsable = view.claude?.status === "connected";

  let want: "primary" | "backup";
  // Without an answer about the allowance the agents stay where they are, unless Claude can't run them.
  if (out === null) want = active === "backup" && !claudeUsable ? "primary" : active;
  else if (out.why === "fine") want = "primary";
  else want = claudeUsable ? "backup" : "primary";

  tellOnce(
    "claude_unusable",
    out !== null && out.why !== "fine" && !claudeUsable
      ? `:warning: ${cause(out)} The agent can't move to Claude: Paperclip's Anthropic (Claude) subscription connection is ${text(view.claude?.status, "missing")}. Connect it again in Paperclip → Connections; until then the agent waits. It never moves to an API key.`
      : null,
  );

  // Where every agent should be, and whether one isn't there yet (a move that half failed too).
  const movable = want === "backup" ? view.onCodex - view.blocked.length : view.onClaude;
  if (movable <= 0) return finish();

  const count = state.want === want ? (state.wantCount ?? 0) + 1 : 1;
  if (count < CONFIRMATIONS) {
    next.want = want;
    next.wantCount = count;
    return finish();
  }
  if (want === "backup") {
    actions.push({
      do: "to_claude",
      say: `:arrows_counterclockwise: ${cause(out)} The agent now runs Claude Code on Leon's Claude subscription, not on API credits. It goes back to Codex by itself.`,
    });
  } else {
    actions.push({
      do: "to_codex",
      say:
        out?.why === "fine"
          ? ":white_check_mark: The ChatGPT subscription can run the agent again: it runs Codex again."
          : `:arrows_counterclockwise: ${cause(out)} The agent is back on Codex and waits for it, as Claude can't run it.`,
    });
  }
  return finish();
}
