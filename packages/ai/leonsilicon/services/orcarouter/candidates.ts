import {
  AGENT_NAMES,
  CANDIDATES,
  EFFORT_NAMES,
  EFFORTS,
  type Effort,
  type FusionTier,
  MODEL_NAMES,
  type Pool,
  POOL_AGENTS,
  type Tier,
} from "#config";

/** An agent and model on one of the plans, as Orca launches it. */
export interface Candidate {
  label: string;
  pool: Pool;
  agent: string;
  model: string;
  effort: Effort;
}

/** What Copilot Fusion decided for a task (its `session.fusion_resolved` event). */
export interface FusionPlan {
  primaryModel?: string;
  primaryReasoningEffort?: string | null;
  secondaryModel?: string | null;
  fallbackModel?: string | null;
  fallbackReasoningEffort?: string | null;
  pattern?: string;
  ruleId?: string;
  scores?: Record<string, number>;
}

export interface Rating {
  tier: Tier;
  kind: string;
  summary: string;
  by: string;
  /** The Fusion plan whose pick the router follows. */
  fusion?: FusionPlan;
  fusionTier?: FusionTier;
  fusionPlans?: Partial<Record<FusionTier, FusionPlan>>;
  fusionScores?: Record<string, number>;
  /** Why Fusion wasn't used, when it wasn't. */
  fusionError?: string;
}

/** The most effort Orca offers for a model: Antigravity's Claude and Gemini Carbon stop at high. */
export function maxEffort(pool: Pool, model: string): Effort {
  return pool === "agy-claude" || model === "gemini-4-carbon" ? "high" : "xhigh";
}

export function lowerEffort(effort: Effort, cap: Effort): Effort {
  return EFFORTS.indexOf(effort) <= EFFORTS.indexOf(cap) ? effort : cap;
}

export function candidate(pool: Pool, model: string, wanted: Effort): Candidate {
  const effort = lowerEffort(wanted, maxEffort(pool, model));
  const name = (pool === "agy-claude" ? "Claude " : "") + (MODEL_NAMES[model] ?? model);
  return {
    label: `${AGENT_NAMES[pool]} · ${name} · ${EFFORT_NAMES[effort]}`,
    pool,
    agent: POOL_AGENTS[pool],
    model,
    effort,
  };
}

export function fromRoutes(keys: readonly string[]): Candidate[] {
  return keys.flatMap((key) => {
    const entry = CANDIDATES[key];
    return entry ? [candidate(...entry)] : [];
  });
}

export function sameCandidate(a: Candidate, b: Candidate): boolean {
  return a.pool === b.pool && a.model === b.model && a.effort === b.effort;
}
