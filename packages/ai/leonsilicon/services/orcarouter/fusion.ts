// Copilot decides Fusion's plan (model, effort, scores) before it sends the task to any model, and
// logs it to the session's events.jsonl as `session.fusion_resolved`. Copilot then runs
// userPromptSubmitted hooks, and only after they finish does it call the model. So the probe runs
// `copilot -p <task>` with its own COPILOT_HOME (one per Fusion tier, since the tier is a setting),
// whose only hook is the router itself (`--fusion-hook`): it copies the plan out and kills Copilot.
// Routing is not billed; the model call that would be never happens.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  EFFORTS,
  type Effort,
  FUSION_PICKER,
  FUSION_TIMEOUT_MS,
  type FusionTier,
  fusionHome,
  HARD_SCORE,
  MODEL_NAMES,
  type Pool,
  POOL_MODELS,
  SIMPLE_SCORE,
  type Tier,
  TIER_MAX_EFFORT,
} from "#config";
import { type Candidate, candidate, type FusionPlan, lowerEffort, type Rating } from "#candidates";
import { childEnv, dig, parseJson, realCopilot, selfCommand, sleep, text } from "#processes";

const PLAN_EVENT = '"session.fusion_resolved"';

function writeJsonIfChanged(path: string, content: unknown): void {
  const wanted = JSON.stringify(content, undefined, 2);
  try {
    if (readFileSync(path, "utf8") === wanted) return;
  } catch {
    // Not written yet.
  }
  writeFileSync(path, wanted);
}

export function ensureFusionHome(tier: FusionTier, env: NodeJS.ProcessEnv = process.env): string {
  const home = join(fusionHome(env), tier);
  for (const directory of ["hooks", "work", "plans"])
    mkdirSync(join(home, directory), { recursive: true });
  writeJsonIfChanged(join(home, "settings.json"), { fusionTier: tier, model: "auto" });
  writeJsonIfChanged(join(home, "hooks", "fusion-plan.json"), {
    version: 1,
    hooks: {
      userPromptSubmitted: [
        { type: "command", bash: selfCommand("--fusion-hook"), timeoutSec: 20 },
      ],
    },
  });
  return home;
}

/** The nearest ancestor process that is Copilot. */
function copilotAncestor(): number | undefined {
  let pid = process.ppid;
  for (let step = 0; step < 4; step++) {
    let line: string;
    try {
      line = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
    } catch {
      return undefined;
    }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) return undefined;
    if (basename(match[2].trim()).startsWith("copilot")) return pid;
    pid = Number(match[1]);
  }
  return undefined;
}

export interface FusionHookOptions {
  env: NodeJS.ProcessEnv;
  /** The hook's input from Copilot: JSON with the session's id. */
  input: string;
  /** How long to wait for the plan to reach the event log. */
  waitMs?: number;
  /** Stops Copilot; tests leave it out. */
  stopCopilot?: () => void;
}

/** Copilot's userPromptSubmitted hook in a probe's COPILOT_HOME. */
export async function fusionHook(options: FusionHookOptions): Promise<number> {
  const out = options.env.ORCAROUTER_PLAN_OUT;
  if (!out) return 0; // not a router probe: leave the session alone
  const session = text(dig(parseJson(options.input), "sessionId")) ?? "";
  const events = join(options.env.COPILOT_HOME ?? "", "session-state", session, "events.jsonl");
  let plan: unknown;
  // The event log is written a moment after the hook starts.
  const deadline = Date.now() + (options.waitMs ?? 8000);
  while (plan === undefined && Date.now() < deadline) {
    try {
      for (const line of readFileSync(events, "utf8").split("\n")) {
        if (line.includes(PLAN_EVENT)) plan = dig(parseJson(line), "data");
      }
    } catch {
      // Not written yet.
    }
    if (plan === undefined) await sleep(50);
  }
  writeFileSync(out + ".tmp", JSON.stringify({ sessionId: session, plan: plan ?? null }));
  renameSync(out + ".tmp", out);
  // Stop Copilot before it sends the task to a model. The router also kills the probe's process
  // group as soon as it sees the plan file.
  (options.stopCopilot ?? stopCopilot)();
  return 0;
}

function stopCopilot(): void {
  const pid = copilotAncestor();
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export interface FusionResult {
  plan?: FusionPlan;
  error?: string;
}

/** Asks one Copilot Fusion tier which model fits the task. */
export async function fusionPlan(task: string, tier: FusionTier): Promise<FusionResult> {
  if (process.env.ORCAROUTER_FUSION === "0") return { error: "turned off" };
  const copilot = realCopilot();
  if (!copilot) return { error: "copilot isn't installed" };
  const home = ensureFusionHome(tier);
  const out = join(home, "plans", `${randomUUID()}.json`);
  const env = childEnv({ COPILOT_HOME: home, ORCAROUTER_PLAN_OUT: out });
  delete env.COPILOT_ALLOW_ALL; // the probe must never run tools
  const child = spawn(copilot, ["-p", task.slice(0, 20_000), "--no-auto-update"], {
    cwd: join(home, "work"),
    env,
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  let spawnError: string | undefined;
  const exited = new Promise<void>((resolve) => {
    child.on("error", (error) => {
      spawnError = error.message;
      resolve();
    });
    child.on("close", () => resolve());
  });
  const deadline = Date.now() + FUSION_TIMEOUT_MS;
  while (
    Date.now() < deadline &&
    !existsSync(out) &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    if (spawnError) break;
    await sleep(50);
  }
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await Promise.race([exited, sleep(5000)]);
  const result = existsSync(out) ? parseJson(readFileSync(out, "utf8")) : undefined;
  rmSync(out, { force: true });
  const session = dig(result, "sessionId");
  if (typeof session === "string" && session) {
    rmSync(join(home, "session-state", session), { recursive: true, force: true });
  }
  const plan = dig(result, "plan");
  if (plan !== null && typeof plan === "object") return { plan: plan as FusionPlan };
  if (result === undefined) {
    const last = (spawnError ?? stderr).trim().split("\n").at(-1);
    return {
      error: `no plan (copilot exited ${child.exitCode ?? child.signalCode}${last ? `: ${last.slice(0, 200)}` : ""})`,
    };
  }
  return { error: "Copilot didn't log a Fusion plan" };
}

/** Asks every tier FUSION_PICKER uses, at once. */
export async function fusionPlans(
  task: string,
): Promise<Partial<Record<FusionTier, FusionResult>>> {
  const tiers = [...new Set(Object.values(FUSION_PICKER))].sort();
  const answers = await Promise.all(
    tiers.map((tier) =>
      fusionPlan(task, tier).catch((error: unknown) => ({ error: String(error) })),
    ),
  );
  return Object.fromEntries(tiers.map((tier, index) => [tier, answers[index]]));
}

/** Where a model Fusion picked runs on your plans. */
export function fusionTargets(name: string | null | undefined): { pool: Pool; model: string }[] {
  const lower = (name ?? "").toLowerCase();
  if (lower.startsWith("claude-")) {
    let model: string | undefined = lower.replaceAll(".", "-");
    if (!POOL_MODELS.claude.includes(model)) {
      model = POOL_MODELS.claude.find((known) => lower.includes(known.split("-")[1] ?? "\0"));
    }
    if (!model) return [];
    const found = model;
    return (["claude", "agy-claude"] as const)
      .filter((pool) => POOL_MODELS[pool].includes(found))
      .map((pool) => ({ pool, model: found }));
  }
  if (lower.startsWith("gpt-")) {
    if (POOL_MODELS.codex.includes(lower)) return [{ pool: "codex", model: lower }];
    for (const family of ["astra", "sol", "luna"]) {
      const newest = POOL_MODELS.codex.find((known) => known.includes(family));
      if (lower.includes(family) && newest) return [{ pool: "codex", model: newest }];
    }
    return [];
  }
  if (lower.startsWith("gemini")) {
    const light = ["flash", "lite", "mini", "carbon"].some((word) => lower.includes(word));
    return [{ pool: "agy-gemini", model: light ? "gemini-4-carbon" : "gemini-4-neon" }];
  }
  return [];
}

export function fusionName(name: string | null | undefined): string {
  const target = fusionTargets(name)[0];
  if (!target) return name || "?";
  const pretty = MODEL_NAMES[target.model] ?? target.model;
  return target.model.startsWith("claude-") ? `Claude ${pretty}` : pretty;
}

function isEffort(value: string): value is Effort {
  return (EFFORTS as readonly string[]).includes(value);
}

/** Fusion's effort, at least medium and at most what the tier allows. */
export function fusionEffort(asked: string | null | undefined, tier: Tier): Effort {
  const cap = TIER_MAX_EFFORT[tier];
  const effort = asked === "max" ? "xhigh" : (asked ?? "");
  if (!isEffort(effort)) return cap; // Fusion left it to the model's default
  return lowerEffort(effort === "low" ? "medium" : effort, cap);
}

/** Rates a task from Fusion's scores. */
export function fusionRating(plan: FusionPlan): Rating {
  const score = (key: string) => Number(plan.scores?.[key] ?? 0);
  const [reasoning, code, debugging, tools] = ["reasoning", "codeGen", "debugging", "toolUse"].map(
    score,
  ) as [number, number, number, number];
  // Low scores win over the pattern: Fusion Max sometimes adds a checking model even to a
  // one-line task, which would otherwise make it hard (extra high effort).
  let tier: Tier = "standard";
  if (Math.max(reasoning, code, debugging, tools) < SIMPLE_SCORE) {
    tier = "simple";
  } else if (
    (plan.pattern !== undefined && plan.pattern !== "single") ||
    Math.max(reasoning, debugging) >= HARD_SCORE
  ) {
    tier = "hard";
  }
  const kind = debugging >= 0.4 && debugging >= code ? "debug" : code >= 0.4 ? "code" : "general";
  return { tier, kind, summary: "", by: "Copilot Fusion", fusion: plan };
}

/** Fusion's pick on each plan that has it, then its fallback model for tasks above simple. */
export function fusionCandidates(rating: Rating): Candidate[] {
  const plan = rating.fusion;
  if (!plan) return [];
  const picks: [string | null | undefined, string | null | undefined][] = [
    [plan.primaryModel, plan.primaryReasoningEffort],
  ];
  if (rating.tier !== "simple" && plan.fallbackModel)
    picks.push([plan.fallbackModel, plan.fallbackReasoningEffort]);
  return picks.flatMap(([name, effort]) =>
    fusionTargets(name).map(({ pool, model }) =>
      candidate(pool, model, fusionEffort(effort, rating.tier)),
    ),
  );
}

/** Rates a task with Fusion: Max's scores, and the pick of the tier FUSION_PICKER names. */
export function ratingFromPlans(
  plans: Partial<Record<FusionTier, FusionPlan>>,
): Rating | undefined {
  const scorer = plans.max ?? plans.high;
  if (!scorer) return undefined;
  const rating = fusionRating(scorer);
  const wanted = FUSION_PICKER[rating.tier];
  const used: FusionTier = plans[wanted] ? wanted : plans.max ? "max" : "high";
  return {
    ...rating,
    fusion: plans[used],
    fusionTier: used,
    fusionPlans: plans,
    fusionScores: scorer.scores ?? {},
  };
}
