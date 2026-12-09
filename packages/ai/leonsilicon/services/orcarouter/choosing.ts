import {
  CODE_KINDS,
  FIVE_HOUR_TIGHT,
  FIVE_HOURS,
  type Group,
  OUT_AT,
  PACE_MARGIN,
  type Pool,
  ROUTES,
} from "#config";
import { type Candidate, fromRoutes, type Rating } from "#candidates";
import { span } from "#explain";
import { fusionCandidates } from "#fusion";
import type { LimitWindow, Limits, PoolState } from "#limits";

export type Status = "ok" | "tight" | "out" | "unknown";

export interface Checked {
  candidate: Candidate;
  status: Status;
  reason: string;
}

function applies(window: LimitWindow, model: string): boolean {
  return window.scope === undefined || model.includes(window.scope);
}

/** Whether a plan has room for a model now: ok, tight (ahead of pace), out (used up) or unknown. */
export function assess(
  state: PoolState | undefined,
  model: string,
  nowSeconds: number,
): { status: Status; reason: string } {
  if (!state || state.error) return { status: "unknown", reason: state?.error ?? "not read" };
  if (state.reached) return { status: "out", reason: "limit reached" };
  let status: Status = "ok";
  let reason = "";
  for (const window of (state.windows ?? []).filter((entry) => applies(entry, model))) {
    if (window.used >= OUT_AT) return { status: "out", reason: `${window.name} used up` };
    if (window.length <= FIVE_HOURS) {
      if (window.used >= FIVE_HOUR_TIGHT) {
        status = "tight";
        reason = `${window.name} at ${Math.round(window.used)}%`;
      }
      continue;
    }
    if (window.resetsAt !== undefined) {
      const left = Math.max(0, window.resetsAt - nowSeconds);
      const elapsed = Math.max(0, Math.min(1, 1 - left / window.length));
      if (window.used > elapsed * 100 + PACE_MARGIN) {
        status = "tight";
        reason = `${window.name} at ${Math.round(window.used)}% with ${span(left)} left`;
      }
    }
  }
  return { status, reason };
}

/** Fusion's pick on each plan that has it, then ROUTES for the rating; one entry per plan and model. */
export function candidatesFor(rating: Rating, forcedPools?: readonly Pool[]): Candidate[] {
  const group: Group = CODE_KINDS.includes(rating.kind)
    ? "code"
    : rating.kind === "research"
      ? "research"
      : "other";
  let found = [...fusionCandidates(rating), ...fromRoutes(ROUTES[rating.tier][group])];
  if (forcedPools) {
    // Keep this tier's models for the chosen agent; add any other tier's if none match.
    found = found.filter((entry) => forcedPools.includes(entry.pool));
    if (found.length === 0) {
      for (const tier of ["standard", "hard", "simple"] as const) {
        found.push(
          ...fromRoutes(ROUTES[tier].other).filter((entry) => forcedPools.includes(entry.pool)),
        );
      }
    }
  }
  const seen = new Set<string>();
  return found.filter((entry) => {
    const key = `${entry.pool} ${entry.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Hard tasks take the first candidate whose plan isn't used up, except that the same model on a
 * plan with room beats it on a plan running ahead. Other tasks take the first with room, then one
 * whose plan couldn't be read, then one running ahead.
 */
export function choose(
  rating: Rating,
  limits: Limits,
  forcedPools?: readonly Pool[],
  nowSeconds = Date.now() / 1000,
): { choice: Candidate | undefined; checked: Checked[] } {
  const checked = candidatesFor(rating, forcedPools).map((entry) => ({
    candidate: entry,
    ...assess(limits[entry.pool], entry.model, nowSeconds),
  }));
  const usable = checked.filter((entry) => entry.status !== "out");
  const first = usable[0];
  if (!first) return { choice: undefined, checked };
  if (rating.tier === "hard") {
    if (first.status === "tight") {
      const same = usable.find(
        (entry) => entry.status === "ok" && entry.candidate.model === first.candidate.model,
      );
      if (same) return { choice: same.candidate, checked };
    }
    return { choice: first.candidate, checked };
  }
  for (const wanted of ["ok", "unknown", "tight"] as const) {
    const entry = usable.find((option) => option.status === wanted);
    if (entry) return { choice: entry.candidate, checked };
  }
  return { choice: first.candidate, checked };
}
