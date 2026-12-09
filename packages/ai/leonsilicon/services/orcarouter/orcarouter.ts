import { spawn } from "node:child_process";
import { type AllowAll, type PromptContext, serveAcp, type StopReason } from "#acp";
import { AntigravityAcp } from "#antigravity-acp";
import type { Candidate, Rating } from "#candidates";
import { type Checked, choose } from "#choosing";
import { ClaudeTerminal } from "#claude-terminal";
import { CodexExec } from "#codex-exec";
import { FORCE_PREFIXES, type Pool } from "#config";
import { decisionText, limitsTable } from "#explain";
import { fusionHook } from "#fusion";
import { readLimits } from "#limits";
import { log } from "#log";
import { permissionHook } from "#permission-hook";
import { realCopilot, text } from "#processes";
import { rate } from "#rating";
import type { Subagent, SubagentOptions } from "#subagent";

export type OrcarouterMode = "acp" | "dry" | "fusion-hook" | "permission-hook" | "copilot";

export interface OrcarouterOptions {
  mode: OrcarouterMode;
  /** The task, for `dry`. */
  task: string;
  /** Every argument as given, for `copilot`. */
  rawArgs: readonly string[];
  /** Orca's `--yolo`: chats start with Allow All. */
  yolo?: boolean;
}

/** ACP content blocks as one task text, and how many blocks (images, audio) it had to drop. */
export function promptText(blocks: unknown): { task: string; skipped: number } {
  const parts: string[] = [];
  let skipped = 0;
  for (const block of Array.isArray(blocks) ? (blocks as unknown[]) : []) {
    if (block === null || typeof block !== "object") continue;
    const entry = block as Record<string, unknown>;
    if (entry.type === "text") {
      parts.push(text(entry.text) ?? "");
    } else if (entry.type === "resource_link") {
      parts.push(text(entry.uri) ?? "");
    } else if (entry.type === "resource") {
      const resource = (entry.resource ?? {}) as Record<string, unknown>;
      const uri = text(resource.uri) ?? "";
      parts.push(typeof resource.text === "string" ? `${uri}:\n${resource.text}` : uri);
    } else {
      skipped++;
    }
  }
  return { task: parts.filter(Boolean).join("\n").trim(), skipped };
}

function logDecision(
  task: string,
  rating: Rating,
  choice: Checked["candidate"] | undefined,
  checked: Checked[],
) {
  const fusion = Object.fromEntries(
    Object.entries(rating.fusionPlans ?? {}).map(([tier, plan]) => [
      tier,
      {
        model: plan.primaryModel,
        effort: plan.primaryReasoningEffort,
        pattern: plan.pattern,
        rule: plan.ruleId,
        scores: plan.scores,
      },
    ]),
  );
  const brief = {
    tier: rating.tier,
    kind: rating.kind,
    by: rating.by,
    fusionTier: rating.fusionTier,
  };
  log(
    `task ${JSON.stringify(task.slice(0, 120))} rating=${JSON.stringify(brief)} fusion=${JSON.stringify(fusion)} ` +
      `choice=${choice?.label ?? "none"} checked=${JSON.stringify(checked.map((entry) => [entry.candidate.label, entry.status, entry.reason]))}`,
  );
}

export interface Decision {
  choice: Candidate | undefined;
  explanation: string;
}

/** Decides where a task goes: the choice, and why. */
export async function decide(task: string, forced?: readonly Pool[]): Promise<Decision> {
  const [limits, rating] = await Promise.all([readLimits(), rate(task)]);
  const { choice, checked } = choose(rating, limits, forced);
  logDecision(task, rating, choice, checked);
  return { choice, explanation: decisionText(rating, choice, checked, limits) };
}

/** Starts the chosen agent as a subagent of the router's chat. */
export function startSubagent(choice: Candidate, options: SubagentOptions): Subagent {
  switch (choice.pool) {
    case "claude":
      return new ClaudeTerminal(choice, options);
    case "codex":
      return new CodexExec(choice, options);
    case "agy-claude":
    case "agy-gemini":
      return new AntigravityAcp(choice, options);
  }
}

export interface RouterParts {
  decide: (task: string, forced?: readonly Pool[]) => Promise<Decision>;
  start: (choice: Candidate, options: SubagentOptions) => Subagent;
  limits: () => Promise<string>;
}

/**
 * The router's chat: the first task is routed and its agent runs inside this chat as a subagent;
 * later messages go to the same agent. `/new <task>` or an `@agent` prefix routes afresh.
 */
export function createRouter(parts: Partial<RouterParts> = {}) {
  const decideTask = parts.decide ?? decide;
  const start = parts.start ?? startSubagent;
  const limits = parts.limits ?? (async () => limitsTable(await readLimits()));
  const subagents = new Map<string, Subagent>();

  async function respond(prompt: unknown, context: PromptContext): Promise<StopReason> {
    let { task, skipped } = promptText(prompt);
    const current = subagents.get(context.sessionId);
    if (!task) {
      context.say(
        current
          ? `Send ${current.choice.label} a message, or \`/new <task>\` to route a new task.`
          : "Send a task and I'll run it here with the agent whose plan has room for it.",
      );
      return "end_turn";
    }
    const command = task.startsWith("/") ? (task.split(/\s+/, 1)[0] ?? "").toLowerCase() : "";
    if (command === "/limits") {
      context.say("Reading your plans…\n\n");
      context.say(await limits());
      return "end_turn";
    }
    const dry = command === "/dry";
    const fresh = command === "/new";
    if (dry || fresh) {
      task = task.slice(command.length).trim();
      if (!task) {
        context.say(`Usage: \`${command} <task>\``);
        return "end_turn";
      }
    }
    const first = (task.split(/\s+/, 1)[0] ?? "").toLowerCase();
    const forced = FORCE_PREFIXES[first];
    if (forced) task = task.slice(first.length).trim();
    const note = skipped
      ? `\n\n_The message had ${skipped} attachment(s) the router can't pass on._`
      : "";

    if (current && !dry && !fresh && !forced) {
      if (note) context.say(`${note.trim()}\n\n`);
      return current.run(task, context.signal);
    }

    context.say("Reading your plans and asking Copilot Fusion which model fits…\n\n");
    const { choice, explanation } = await decideTask(task, forced);
    if (context.cancelled()) return "cancelled";
    if (!choice) {
      const what = forced ? "The agent you picked is" : "Every plan that fits this task is";
      context.say(`**${what} used up.** Nothing was started.\n\n${explanation}`);
      return "end_turn";
    }
    if (dry) {
      context.say(`**Would run: ${choice.label}**\n\n${explanation}`);
      return "end_turn";
    }
    current?.close();
    const subagent = start(choice, {
      cwd: context.cwd,
      allowAll: context.allowAll,
      update: context.update,
      requestPermission: context.requestPermission,
    });
    subagents.set(context.sessionId, subagent);
    context.say(`**→ ${choice.label}**, working here.${note}\n\n${explanation}\n\n---\n\n`);
    return subagent.run(task, context.signal);
  }

  function closeSession(sessionId: string): void {
    subagents.get(sessionId)?.close();
    subagents.delete(sessionId);
  }

  return { respond, closeSession };
}

/** Runs the real Copilot with the same arguments: Orca's `--version` check, terminal mode, login. */
function runCopilot(rawArgs: readonly string[]): Promise<number> {
  const copilot = realCopilot();
  if (!copilot) {
    process.stderr.write("orcarouter: no real copilot found\n");
    return Promise.resolve(127);
  }
  return new Promise((resolve) => {
    const child = spawn(copilot, rawArgs, { stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
    child.on("error", (error) => {
      process.stderr.write(`orcarouter: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

async function readStdin(): Promise<string> {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += String(chunk);
  return input;
}

async function serveOrca(options: OrcarouterOptions): Promise<number> {
  log(`started (${options.rawArgs.join(" ")})`);
  const router = createRouter();
  const allowAll: AllowAll = options.yolo ? "on" : "off";
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    process.stdin.destroy();
  };
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(signal, stop);
  await serveAcp({
    input: process.stdin,
    write: (line) => process.stdout.write(line),
    respond: router.respond,
    closeSession: router.closeSession,
    allowAll,
  });
  log("stopped");
  // The subagents were told to stop; don't wait on one that won't.
  setTimeout(() => process.exit(0), 5000).unref();
  return 0;
}

export async function orcarouter(options: OrcarouterOptions): Promise<number> {
  switch (options.mode) {
    case "fusion-hook":
      return fusionHook({ env: process.env, input: await readStdin() });
    case "permission-hook": {
      const output = await permissionHook({ env: process.env, input: await readStdin() });
      if (output) process.stdout.write(output + "\n");
      return 0;
    }
    case "acp":
      return serveOrca(options);
    case "dry": {
      const { choice, explanation } = await decide(options.task);
      process.stdout.write(
        `Would run: ${choice?.label ?? "nothing (all used up)"}\n${explanation}\n`,
      );
      return 0;
    }
    case "copilot":
      return runCopilot(options.rawArgs);
  }
}
