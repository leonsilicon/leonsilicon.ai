import { CLASSIFIER_MODEL, CLASSIFY_TIMEOUT_MS, ROUTES, type Tier } from "#config";
import type { Rating } from "#candidates";
import { fusionPlans, ratingFromPlans } from "#fusion";
import { orcaClaudeHome } from "#limits";
import { log } from "#log";
import { childEnv, dig, parseJson, run, text, which } from "#processes";

const CLASSIFY_PROMPT = `You route tasks to coding agents. Rate the task between the markers.
Reply with only one JSON object, no prose:
{"tier": "simple" | "standard" | "hard", "kind": "code" | "debug" | "frontend" | "research" | "writing" | "ops" | "question", "summary": "<at most 6 words>"}

tier:
- simple: a quick question, lookup, explanation, rename, one small edit or one command.
- standard: an ordinary feature, fix or change across a few files.
- hard: architecture or design, a tricky or intermittent bug, a large refactor or migration, performance, security, concurrency, or anything needing deep reasoning across many files.
kind:
- code: writing or changing code. debug: finding why something fails. frontend: UI, CSS, visual design.
- research: reading docs or the web, comparing options. writing: prose, docs, messages.
- ops: shell, deploys, machine or config admin. question: answering without changing files.

<<<TASK
{task}
TASK>>>`;

const HARD_WORDS =
  /\b(architect\w*|design doc|refactor\w*|migrat\w*|race condition|deadlock|concurren\w*|memory leak|perf\w*|optimi[sz]\w*|security|vulnerab\w*|intermittent|flaky|rewrite|from scratch|end[- ]to[- ]end)\b/i;
const DEBUG_WORDS =
  /\b(bug|error|crash\w*|fail\w*|broken|doesn'?t work|not working|debug\w*|fix\w*|stack ?trace|exception)\b/i;
const FRONTEND_WORDS =
  /\b(ui|css|tailwind|layout|style|styling|component|page|screen|design|animation|frontend|react)\b/i;
const RESEARCH_WORDS =
  /\b(research|compare|look up|find out|docs|documentation|which (library|tool)|best way|search)\b/i;
const WRITING_WORDS =
  /\b(write up|readme|blog|email|message|copy|docs? for|summari[sz]e|explain)\b/i;
const OPS_WORDS =
  /\b(deploy\w*|install\w*|configure|config|shell|brew|ssh|server|docker|ci|workflow|cron)\b/i;

/** The last resort: keyword rules. */
export function heuristicRating(task: string): Rating {
  const words = task.split(/\s+/).filter(Boolean).length;
  let tier: Tier = "standard";
  if (HARD_WORDS.test(task) || words > 250) tier = "hard";
  else if (words < 25 && !DEBUG_WORDS.test(task)) tier = "simple";
  let kind = "code";
  if (DEBUG_WORDS.test(task)) kind = "debug";
  else if (FRONTEND_WORDS.test(task)) kind = "frontend";
  else if (RESEARCH_WORDS.test(task)) kind = "research";
  else if (OPS_WORDS.test(task)) kind = "ops";
  else if (WRITING_WORDS.test(task)) kind = "writing";
  else if (task.trimEnd().endsWith("?")) kind = "question";
  return { tier, kind, summary: "", by: "keyword rules" };
}

function isTier(value: unknown): value is Tier {
  return typeof value === "string" && Object.hasOwn(ROUTES, value);
}

/** When Fusion can't be reached: Claude Haiku on Orca's Claude account, else keyword rules. */
export async function haikuRating(task: string): Promise<Rating> {
  const claude = which("claude");
  if (claude) {
    const home = await orcaClaudeHome();
    const { stdout, stderr } = await run(
      claude,
      [
        "-p",
        "--model",
        CLASSIFIER_MODEL,
        "--output-format",
        "json",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--tools",
        "",
        "--disable-slash-commands",
        "--no-session-persistence",
      ],
      {
        timeoutMs: CLASSIFY_TIMEOUT_MS,
        env: childEnv(home ? { CLAUDE_CONFIG_DIR: home } : {}),
        input: CLASSIFY_PROMPT.replace("{task}", task.slice(0, 6000)),
      },
    );
    const reply = text(dig(parseJson(stdout), "result")) ?? "";
    const answer = parseJson(/\{.*\}/s.exec(reply)?.[0] ?? "");
    const tier = dig(answer, "tier");
    const kind = text(dig(answer, "kind"));
    if (isTier(tier) && kind) {
      return { tier, kind, summary: text(dig(answer, "summary")) ?? "", by: "Claude Haiku" };
    }
    log(`rating fell back to keyword rules: ${(stderr || stdout).slice(0, 300)}`);
  }
  return heuristicRating(task);
}

/** Fusion's plans when they're available, else Claude Haiku, else keyword rules. */
export async function rate(task: string): Promise<Rating> {
  const results = await fusionPlans(task);
  const plans = Object.fromEntries(
    Object.entries(results).flatMap(([tier, result]) =>
      result?.plan ? [[tier, result.plan]] : [],
    ),
  );
  const rating = ratingFromPlans(plans);
  if (rating) return rating;
  const error =
    Object.entries(results)
      .map(([tier, result]) => `${tier}: ${result?.error ?? "no answer"}`)
      .join("; ") || "no answer";
  log(`Copilot Fusion unavailable: ${error}`);
  return { ...(await haikuRating(task)), fusionError: error };
}
