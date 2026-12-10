import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "2.2.0";

/** Points a weekly limit may run ahead of the share of the week that has passed. */
export const PACE_MARGIN = 15;
/** A limit at or above this percentage is used up. */
export const OUT_AT = 98;
/** A five-hour limit at or above this percentage is tight. */
export const FIVE_HOUR_TIGHT = 90;
export const LIMIT_TIMEOUT_MS = 25_000;
export const CLASSIFY_TIMEOUT_MS = 40_000;
export const CLASSIFIER_MODEL = "claude-haiku-5-5";
export const FUSION_TIMEOUT_MS = 30_000;

/** How long a subagent may take to start a turn before the router shows what it's stuck on. */
export const SUBAGENT_START_TIMEOUT_MS = 60_000;
/** How long Claude Code's hidden terminal waits for an answer to a permission request. */
export const PERMISSION_TIMEOUT_SECONDS = 900;
/** The most of a tool's output shown in the chat. */
export const TOOL_OUTPUT_LIMIT = 2000;

export const WEEK = 7 * 24 * 3600;
export const FIVE_HOURS = 5 * 3600;

export type Tier = "simple" | "standard" | "hard";
export type FusionTier = "max" | "high";
export type Effort = "low" | "medium" | "high" | "xhigh";
export type Pool = "claude" | "codex" | "agy-claude" | "agy-gemini";
export type Group = "code" | "research" | "other";

/**
 * Copilot Fusion picks the model. The router asks two of its tiers at once (both free): Max
 * picks for quality alone (Astra or Opus for nearly everything), High also weighs cost (Sol or
 * Luna for easy tasks). Max's scores rate the task; this says whose pick each rating uses.
 */
export const FUSION_PICKER: Record<Tier, FusionTier> = {
  simple: "high",
  standard: "max",
  hard: "max",
};
/** Fusion scores each task 0-1 for reasoning, code, debugging and tool use. Reasoning or debugging at least this: hard. */
export const HARD_SCORE = 0.7;
/** Every score below this: simple. */
export const SIMPLE_SCORE = 0.3;
/**
 * The most effort a task of each tier gets, whatever Fusion asked for. Fusion Max asks for high
 * or extra high on nearly everything, which burns a weekly limit fast.
 */
export const TIER_MAX_EFFORT: Record<Tier, Effort> = {
  simple: "medium",
  standard: "high",
  hard: "xhigh",
};

/**
 * The efforts the router gives, lowest first. Never max: extra high at most, even when Fusion asks
 * for max. `Effort` has no `max`, so nothing can pass it on.
 */
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh"];
export const EFFORT_NAMES: Record<Effort, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "extra high",
};

/** The Orca agent that runs on each plan. */
export const POOL_AGENTS: Record<Pool, string> = {
  claude: "claude",
  codex: "codex",
  "agy-claude": "antigravity",
  "agy-gemini": "antigravity",
};
export const AGENT_NAMES: Record<Pool, string> = {
  claude: "Claude Code",
  codex: "Codex",
  "agy-claude": "Antigravity",
  "agy-gemini": "Antigravity",
};
export const POOL_NAMES: Record<Pool, string> = {
  claude: "Claude",
  codex: "Codex",
  "agy-claude": "Antigravity · Claude/GPT",
  "agy-gemini": "Antigravity · Gemini",
};
export const POOLS: readonly Pool[] = ["claude", "codex", "agy-claude", "agy-gemini"];
/** The agent each CLI runs. */
export const CLI_AGENTS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};
/** The CLI each plan needs; a plan whose CLI isn't installed is never used. */
export const POOL_CLIS: Record<Pool, string> = {
  claude: "claude",
  codex: "codex",
  "agy-claude": "agy",
  "agy-gemini": "agy",
};

/** Models each plan offers in Orca (`orca agent models --agent <id>`), newest of each family first. */
export const POOL_MODELS: Record<Pool, readonly string[]> = {
  claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"],
  codex: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"],
  "agy-claude": ["claude-opus-5-5", "claude-sonnet-5-5"],
  "agy-gemini": ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"],
};
export const MODEL_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-fable-5-2": "Fable 5.2",
  "gpt-6.2-astra": "GPT-6.2-Astra",
  "gpt-6.2-sol": "GPT-6.2-Sol",
  "gpt-6.1-sol": "GPT-6.1-Sol",
  "gpt-6-astra": "GPT-6-Astra",
  "gpt-6-sol": "GPT-6-Sol",
  "gpt-6-luna": "GPT-6-Luna",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-carbon": "Gemini 4 Carbon",
};

/** The agents and models ROUTES picks from: plan, model id, effort. */
export const CANDIDATES: Record<string, readonly [Pool, string, Effort]> = {
  "cc-opus-xhigh": ["claude", "claude-opus-5-5", "xhigh"],
  "cc-opus-high": ["claude", "claude-opus-5-5", "high"],
  "cc-sonnet-medium": ["claude", "claude-sonnet-5-5", "medium"],
  "codex-astra-xhigh": ["codex", "gpt-6.2-astra", "xhigh"],
  "codex-sol-high": ["codex", "gpt-6.2-sol", "high"],
  "codex-luna-medium": ["codex", "gpt-6-luna", "medium"],
  "agy-opus-high": ["agy-claude", "claude-opus-5-5", "high"],
  "agy-opus-medium": ["agy-claude", "claude-opus-5-5", "medium"],
  "agy-sonnet-medium": ["agy-claude", "claude-sonnet-5-5", "medium"],
  "agy-neon-xhigh": ["agy-gemini", "gemini-4-neon", "xhigh"],
  "agy-neon-high": ["agy-gemini", "gemini-4-neon", "high"],
  "agy-carbon-medium": ["agy-gemini", "gemini-4-carbon", "medium"],
};

/** Task kinds that count as code work. */
export const CODE_KINDS: readonly string[] = ["code", "debug", "ops"];
/**
 * Preference order per task, after Fusion's pick. Earlier entries are better for the job; the
 * plan check then skips the ones without room.
 */
export const ROUTES: Record<Tier, Record<Group, readonly string[]>> = {
  hard: {
    code: ["codex-astra-xhigh", "cc-opus-xhigh", "agy-opus-high", "agy-neon-xhigh"],
    other: ["cc-opus-xhigh", "codex-astra-xhigh", "agy-opus-high", "agy-neon-xhigh"],
    research: ["cc-opus-xhigh", "agy-neon-xhigh", "agy-opus-high", "codex-astra-xhigh"],
  },
  standard: {
    code: ["codex-sol-high", "cc-opus-high", "agy-opus-high", "agy-neon-high"],
    other: ["cc-opus-high", "agy-opus-medium", "agy-neon-high", "codex-sol-high"],
    research: ["agy-neon-high", "cc-opus-high", "agy-opus-medium", "codex-sol-high"],
  },
  simple: {
    code: ["codex-luna-medium", "cc-sonnet-medium", "agy-carbon-medium", "agy-sonnet-medium"],
    other: ["cc-sonnet-medium", "agy-carbon-medium", "agy-sonnet-medium", "codex-luna-medium"],
    research: ["agy-carbon-medium", "cc-sonnet-medium", "agy-sonnet-medium", "codex-luna-medium"],
  },
};

/** Words at the start of a task that pick the agent. */
export const FORCE_PREFIXES: Record<string, readonly Pool[]> = {
  "@claude": ["claude"],
  "@codex": ["codex"],
  "@gemini": ["agy-gemini"],
  "@antigravity": ["agy-claude", "agy-gemini"],
  "@agy": ["agy-claude", "agy-gemini"],
};

/**
 * The word at the start of a task that runs GitHub Copilot itself (on Fusion, billed to the
 * Copilot plan) instead of routing the task to one of the plans above.
 */
export const COPILOT_PREFIX = "@copilot";

/** Where the agent CLIs live when Orca's PATH lacks them. */
export const EXTRA_PATH: readonly string[] = [
  join(homedir(), ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/Applications/Orca.app/Contents/Resources/bin",
];

/** Where the Fusion probes' Copilot homes live, one per tier. */
export function fusionHome(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.ORCAROUTER_COPILOT_HOME || join(homedir(), "Library/Application Support/orcarouter/copilot")
  );
}
