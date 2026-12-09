import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FusionPlan, Rating } from "#candidates";
import { assess, choose } from "#choosing";
import { decisionText, span } from "#explain";
import { fusionEffort, fusionRating, fusionTargets, ratingFromPlans } from "#fusion";
import {
  limitWindow,
  type Limits,
  parseAntigravityUsage,
  parseClaudeReset,
  parseClaudeUsage,
  parseCodexLimits,
} from "#limits";
import { promptText } from "#orcarouter";
import { heuristicRating } from "#rating";

process.env.ORCAROUTER_LOG = join(mkdtempSync(join(tmpdir(), "orcarouter-")), "test.log");

const NOW = Date.parse("2026-12-09T16:00:00Z") / 1000;
const DAY = 86_400;
const weekly = (used: number, daysLeft: number) => limitWindow("week", used, NOW + daysLeft * DAY);

// Codex used up, Claude Max ahead of pace, Antigravity's Claude pool nearly unused, Gemini ahead.
const LIMITS: Limits = {
  claude: { windows: [weekly(87, 5.6)] },
  codex: { windows: [weekly(100, 2.7)], reached: true },
  "agy-claude": { windows: [weekly(1, 6.5)] },
  "agy-gemini": { windows: [weekly(82, 3.6)] },
};

// Plans Copilot Fusion returned on 2026-12-09.
const PLANS: Record<string, FusionPlan> = {
  offByOne: {
    pattern: "single",
    primaryModel: "gpt-6.2-astra",
    primaryReasoningEffort: "high",
    fallbackModel: "claude-opus-5.5",
    scores: { reasoning: 0.49, codeGen: 0.69, debugging: 0.44, toolUse: 0.09 },
  },
  race: {
    pattern: "cascade",
    primaryModel: "claude-opus-5.5",
    primaryReasoningEffort: "xhigh",
    secondaryModel: "gpt-6.2-sol",
    fallbackModel: "claude-opus-5.5",
    scores: { reasoning: 0.75, codeGen: 0.5, debugging: 0.77, toolUse: 0.23 },
  },
  rebaseMax: {
    pattern: "single",
    primaryModel: "gpt-6.2-astra",
    primaryReasoningEffort: "high",
    fallbackModel: "claude-opus-5.5",
    scores: { reasoning: 0.27, codeGen: 0.21, debugging: 0.01, toolUse: 0.28 },
  },
  rebaseHigh: {
    pattern: "single",
    primaryModel: "gpt-6.2-sol",
    primaryReasoningEffort: "medium",
    scores: { reasoning: 0.27, codeGen: 0.21, debugging: 0.01, toolUse: 0.28 },
  },
  summarize: {
    pattern: "single",
    primaryModel: "claude-sonnet-5.5",
    primaryReasoningEffort: "high",
    fallbackModel: "claude-opus-5.5",
    scores: { reasoning: 0.09, codeGen: 0.06, debugging: 0, toolUse: 0.18 },
  },
};

const chosen = (rating: Rating, limits: Limits = LIMITS, forced?: Parameters<typeof choose>[2]) =>
  choose(rating, limits, forced, NOW).choice?.label;

test("a plan is out when used up, tight when ahead of the week, ok otherwise", () => {
  assert.equal(assess({ windows: [weekly(98, 3)] }, "m", NOW).status, "out");
  assert.equal(assess({ windows: [weekly(10, 3)], reached: true }, "m", NOW).status, "out");
  // 3.5 days left of 7: half the week gone, so up to 65% is on pace.
  assert.equal(assess({ windows: [weekly(64, 3.5)] }, "m", NOW).status, "ok");
  assert.deepEqual(assess({ windows: [weekly(66, 3.5)] }, "m", NOW), {
    status: "tight",
    reason: "week at 66% with 3d 12h left",
  });
  assert.equal(
    assess({ windows: [limitWindow("5-hour", 91, NOW + 3600, 5 * 3600)] }, "m", NOW).status,
    "tight",
  );
  assert.equal(assess({ error: "no answer" }, "m", NOW).status, "unknown");
  assert.equal(assess(undefined, "m", NOW).status, "unknown");
});

test("a limit for one model family only applies to that family", () => {
  const state = {
    windows: [weekly(10, 3), limitWindow("week (Fable)", 99, NOW + 3 * DAY, 7 * DAY, "fable")],
  };
  assert.equal(assess(state, "claude-opus-5-5", NOW).status, "ok");
  assert.equal(assess(state, "claude-fable-5-2", NOW).status, "out");
});

test("Fusion's models map onto the plans that offer them", () => {
  assert.deepEqual(fusionTargets("claude-opus-5.5"), [
    { pool: "claude", model: "claude-opus-5-5" },
    { pool: "agy-claude", model: "claude-opus-5-5" },
  ]);
  assert.deepEqual(fusionTargets("claude-fable-5.2"), [
    { pool: "claude", model: "claude-fable-5-2" },
  ]);
  assert.deepEqual(fusionTargets("gpt-6-astra"), [{ pool: "codex", model: "gpt-6-astra" }]);
  assert.deepEqual(fusionTargets("gpt-7-sol"), [{ pool: "codex", model: "gpt-6.2-sol" }]);
  assert.deepEqual(fusionTargets("gemini-3.5-flash"), [
    { pool: "agy-gemini", model: "gemini-4-carbon" },
  ]);
  assert.deepEqual(fusionTargets("mai-code-2"), []);
});

test("Fusion's effort is at least medium and capped by the rating", () => {
  assert.equal(fusionEffort("max", "hard"), "xhigh");
  assert.equal(fusionEffort("xhigh", "standard"), "high");
  assert.equal(fusionEffort("high", "simple"), "medium");
  assert.equal(fusionEffort("low", "hard"), "medium");
  assert.equal(fusionEffort(undefined, "standard"), "high");
});

test("Fusion's scores rate the task", () => {
  assert.deepEqual(
    [fusionRating(PLANS.offByOne!).tier, fusionRating(PLANS.offByOne!).kind],
    ["standard", "code"],
  );
  assert.deepEqual(
    [fusionRating(PLANS.race!).tier, fusionRating(PLANS.race!).kind],
    ["hard", "debug"],
  );
  assert.equal(fusionRating(PLANS.rebaseMax!).tier, "simple");
  // A checking model on a trivial task doesn't make it hard (Fusion Max, 2026-12-09).
  const trivialCascade = {
    pattern: "cascade",
    primaryModel: "gpt-6-astra",
    primaryReasoningEffort: "xhigh",
    secondaryModel: "gpt-6.2-sol",
    scores: { reasoning: 0.06, codeGen: 0.04, debugging: 0, toolUse: 0.08 },
  };
  assert.equal(fusionRating(trivialCascade).tier, "simple");
  assert.equal(fusionRating(PLANS.summarize!).kind, "general");
});

test("simple tasks take Fusion High's pick, the rest Max's", () => {
  const simple = ratingFromPlans({ max: PLANS.rebaseMax!, high: PLANS.rebaseHigh! });
  assert.equal(simple?.fusionTier, "high");
  assert.equal(simple?.fusion?.primaryModel, "gpt-6.2-sol");
  const standard = ratingFromPlans({ max: PLANS.offByOne!, high: PLANS.rebaseHigh! });
  assert.equal(standard?.fusionTier, "max");
  // Only High answered: its pick and scores stand in.
  assert.equal(ratingFromPlans({ high: PLANS.rebaseHigh! })?.fusionTier, "high");
  assert.equal(ratingFromPlans({}), undefined);
});

test("Fusion's pick goes first, on a plan with room", () => {
  // Codex is used up and Claude Max ahead of pace, so Fusion's fallback, Opus, runs on Antigravity.
  assert.equal(chosen(fusionRating(PLANS.offByOne!)), "Antigravity · Claude Opus 5.5 · high");
  assert.equal(chosen(fusionRating(PLANS.summarize!)), "Antigravity · Claude Sonnet 5.5 · medium");
  const open: Limits = { ...LIMITS, claude: { windows: [weekly(15, 4.9)] } };
  assert.equal(chosen(fusionRating(PLANS.offByOne!), open), "Claude Code · Opus 5.5 · high");
});

test("a hard task takes the same model on a plan with room over one running ahead", () => {
  assert.equal(chosen(fusionRating(PLANS.race!)), "Antigravity · Claude Opus 5.5 · high");
  const antigravityFull: Limits = { ...LIMITS, "agy-claude": { windows: [weekly(99, 2)] } };
  assert.equal(
    chosen(fusionRating(PLANS.race!), antigravityFull),
    "Claude Code · Opus 5.5 · extra high",
  );
});

test("a picked agent still respects each model's plan", () => {
  const rating = fusionRating({
    pattern: "single",
    primaryModel: "gpt-6-astra",
    scores: { reasoning: 0.13 },
  });
  assert.equal(
    chosen(rating, LIMITS, ["agy-claude", "agy-gemini"]),
    "Antigravity · Claude Sonnet 5.5 · medium",
  );
});

test("nothing is chosen when every plan is used up", () => {
  const out = { windows: [weekly(100, 1)] };
  const limits: Limits = { claude: out, codex: out, "agy-claude": out, "agy-gemini": out };
  const { choice, checked } = choose(fusionRating(PLANS.offByOne!), limits, undefined, NOW);
  assert.equal(choice, undefined);
  assert.ok(checked.every((entry) => entry.status === "out"));
});

test("the reply names what was skipped and why", () => {
  const rating = ratingFromPlans({ max: PLANS.offByOne!, high: PLANS.rebaseHigh! })!;
  const { choice, checked } = choose(rating, LIMITS, undefined, NOW);
  const textValue = decisionText(rating, choice, checked, LIMITS);
  assert.match(
    textValue,
    /Copilot Fusion Max picked \*\*GPT-6\.2-Astra · high\*\* \(High picked GPT-6\.2-Sol · medium\)/,
  );
  assert.match(
    textValue,
    /Skipped: Codex · GPT-6\.2-Astra · high is used up \(limit reached\); Claude Code · Opus 5\.5 · high is ahead of pace/,
  );
  assert.match(textValue, /\| Codex \| week \| 100% \|/);
});

test("Claude's /usage output parses, with reset times in their time zone", () => {
  const nowMs = Date.parse("2026-12-09T15:00:00Z"); // 10am in Toronto
  const output = [
    "Current session: 12% used · resets 3pm (America/Toronto)",
    "Current week (all models): 87% used · resets Dec 15 at 1am (America/Toronto)",
    "Current week (Fable): 66% used · resets Dec 15 at 1am (America/Toronto)",
  ].join("\n");
  const windows = parseClaudeUsage(output, nowMs);
  assert.deepEqual(
    windows.map((entry) => [entry.name, entry.used, entry.scope, entry.length]),
    [
      ["session", 12, undefined, 5 * 3600],
      ["week (all models)", 87, undefined, 7 * DAY],
      ["week (Fable)", 66, "fable", 7 * DAY],
    ],
  );
  assert.equal(windows[0]?.resetsAt, Date.parse("2026-12-09T20:00:00Z") / 1000);
  assert.equal(windows[1]?.resetsAt, Date.parse("2026-12-15T06:00:00Z") / 1000);
  // A time already past today means tomorrow; a summer date is on daylight time.
  assert.equal(
    parseClaudeReset("resets 9am (America/Toronto)", nowMs),
    Date.parse("2026-12-10T14:00:00Z") / 1000,
  );
  assert.equal(
    parseClaudeReset("resets Jul 1 at 1am (America/Toronto)", nowMs),
    Date.parse("2027-07-01T05:00:00Z") / 1000,
  );
  assert.equal(parseClaudeReset("resets soon", nowMs), undefined);
  assert.equal(parseClaudeReset("resets 1am (Not/AZone)", nowMs), undefined);
});

test("Codex's and Antigravity's limits parse", () => {
  const codex = parseCodexLimits({
    id: 2,
    result: {
      rateLimits: {
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: NOW + 3600 },
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NOW + 2 * DAY },
        rateLimitReachedType: "secondary",
      },
    },
  });
  assert.deepEqual(
    codex.windows?.map((entry) => [entry.name, entry.used]),
    [
      ["5-hour", 40],
      ["week", 100],
    ],
  );
  assert.equal(codex.reached, true);
  assert.deepEqual(parseCodexLimits(undefined), { error: '"no answer"' });

  const agy = parseAntigravityUsage(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-13T06:24:00Z" },
              ],
            },
            { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 1 }] },
          ],
        },
      },
    }),
  );
  assert.equal(Math.round(agy["agy-gemini"]?.windows?.[0]?.used ?? 0), 60);
  assert.equal(
    agy["agy-gemini"]?.windows?.[0]?.resetsAt,
    Date.parse("2026-12-13T06:24:00Z") / 1000,
  );
  assert.equal(agy["agy-claude"]?.windows?.[0]?.name, "5-hour");
  assert.equal(
    parseAntigravityUsage("not json", "agy: signed out")["agy-claude"]?.error,
    "agy: signed out",
  );
});

test("keyword rules rate a task when nothing else can", () => {
  assert.deepEqual(heuristicRating("why does this crash on startup?"), {
    tier: "standard",
    kind: "debug",
    summary: "",
    by: "keyword rules",
  });
  assert.equal(heuristicRating("refactor the auth module").tier, "hard");
  assert.equal(heuristicRating("what time zone is the server in?").tier, "simple");
});

test("a chat message's blocks become the task", () => {
  assert.deepEqual(
    promptText([
      { type: "text", text: "fix this" },
      { type: "resource", resource: { uri: "file:///a.ts", text: "let a = 1" } },
      { type: "resource_link", uri: "file:///b.ts" },
      { type: "image", data: "..." },
    ]),
    { task: "fix this\nfile:///a.ts:\nlet a = 1\nfile:///b.ts", skipped: 1 },
  );
  assert.deepEqual(promptText(undefined), { task: "", skipped: 0 });
});

test("durations read naturally", () => {
  assert.equal(span(2 * DAY + 5 * 3600 + 59), "2d 5h");
  assert.equal(span(3 * 3600 + 600), "3h 10m");
  assert.equal(span(45 * 60), "45m");
});
