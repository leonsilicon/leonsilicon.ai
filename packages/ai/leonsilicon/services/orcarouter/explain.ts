import { EFFORT_NAMES, type Effort, FUSION_PICKER, POOL_NAMES, POOLS } from "#config";
import { type Candidate, type FusionPlan, type Rating, sameCandidate } from "#candidates";
import type { Checked } from "#choosing";
import { fusionName } from "#fusion";
import type { Limits } from "#limits";

/** A duration in seconds, as "2d 5h", "3h 10m" or "45m". */
export function span(seconds: number): string {
  const whole = Math.floor(Math.max(0, seconds));
  const days = Math.floor(whole / 86_400);
  const hours = Math.floor((whole % 86_400) / 3600);
  if (days) return `${days}d ${hours}h`;
  const minutes = Math.floor((whole % 3600) / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** A reset time in seconds, as "today 3:52 PM" or "Sat Dec 12, 9:08 AM", in local time. */
export function when(epochSeconds: number | undefined, now = new Date()): string {
  if (!epochSeconds) return "—";
  const moment = new Date(epochSeconds * 1000);
  const time = moment.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (moment.toDateString() === now.toDateString()) return `today ${time}`;
  const weekday = moment.toLocaleDateString("en-US", { weekday: "short" });
  const date = moment.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${weekday} ${date}, ${time}`;
}

export function limitsTable(limits: Limits): string {
  const rows = ["| Plan | Limit | Used | Resets |", "|---|---|---|---|"];
  for (const pool of POOLS.filter((name) => limits[name] !== undefined)) {
    const state = limits[pool] ?? {};
    const name = POOL_NAMES[pool];
    if (state.error) {
      rows.push(
        `| ${name} | couldn't read | — | ${state.error.replaceAll("|", "/").slice(0, 80)} |`,
      );
      continue;
    }
    for (const window of state.windows ?? []) {
      rows.push(
        `| ${name} | ${window.name} | ${Math.round(window.used)}% | ${when(window.resetsAt)} |`,
      );
    }
    if (!state.windows?.length) rows.push(`| ${name} | — | — | — |`);
  }
  return rows.join("\n");
}

function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function fusionPick(plan: FusionPlan): string {
  const effort = plan.primaryReasoningEffort;
  const effortName = effort ? (EFFORT_NAMES[effort as Effort] ?? effort) : "";
  return fusionName(plan.primaryModel) + (effortName ? ` · ${effortName}` : "");
}

export function fusionText(rating: Rating): string {
  const plan = rating.fusion ?? {};
  const used = rating.fusionTier ?? "max";
  const check =
    plan.pattern !== undefined && plan.pattern !== "single" && plan.secondaryModel
      ? `, with ${fusionName(plan.secondaryModel)} checking its work`
      : "";
  const others = Object.entries(rating.fusionPlans ?? {})
    .filter(([tier]) => tier !== used)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tier, other]) => `${capitalized(tier)} picked ${fusionPick(other)}`);
  const scores = rating.fusionScores ?? plan.scores ?? {};
  const shown = (
    [
      ["reasoning", "reasoning"],
      ["codeGen", "code"],
      ["debugging", "debugging"],
      ["toolUse", "tool use"],
    ] as const
  )
    .filter(([key]) => key in scores)
    .map(([key, name]) => `${name} ${Number(scores[key]).toFixed(2)}`)
    .join(", ");
  return (
    `Copilot Fusion ${capitalized(used)} picked **${fusionPick(plan)}**${check}` +
    (others.length ? ` (${others.join("; ")})` : "") +
    `. Fusion's scores (${shown}) make this a **${rating.tier} · ${rating.kind}** task, and ${rating.tier} ` +
    `tasks take ${capitalized(FUSION_PICKER[rating.tier])}'s pick. Copilot was stopped before its model ran, ` +
    `so no credits were used.`
  );
}

export function decisionText(
  rating: Rating,
  choice: Candidate | undefined,
  checked: readonly Checked[],
  limits: Limits,
): string {
  const lines: string[] = [];
  if (rating.fusion) {
    lines.push(fusionText(rating));
  } else {
    const summary = rating.summary ? `: ${rating.summary}` : "";
    const fusion = rating.fusionError ? `; Copilot Fusion: ${rating.fusionError}` : "";
    lines.push(`Rated **${rating.tier} · ${rating.kind}**${summary} (by ${rating.by}${fusion}).`);
  }
  const skipped: string[] = [];
  for (const entry of checked) {
    if (choice && sameCandidate(entry.candidate, choice)) break;
    if (entry.status === "out" || entry.status === "tight") {
      const state = entry.status === "out" ? "is used up" : "is ahead of pace";
      skipped.push(`${entry.candidate.label} ${state} (${entry.reason})`);
    } else if (entry.status === "unknown") {
      skipped.push(`${entry.candidate.label}: plan unreadable (${entry.reason})`);
    }
  }
  if (skipped.length) lines.push(`Skipped: ${skipped.join("; ")}.`);
  lines.push("", limitsTable(limits));
  return lines.join("\n");
}
