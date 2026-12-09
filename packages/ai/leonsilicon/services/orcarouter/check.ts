// `orcarouter --check`: what this machine gives the router, and the Command to put in Orca.

import { realpathSync } from "node:fs";
import { CLI_AGENTS, type Pool, POOL_CLIS, POOLS, VERSION } from "#config";
import { fusionPick, limitsTable } from "#explain";
import { fusionPlans } from "#fusion";
import { readLimits } from "#limits";
import { availablePools, configFile, readConfig } from "#pools";
import { realCopilot, which } from "#processes";

/** The oldest Node the router is tested on. */
export const MIN_NODE = 24;

/** Where to get each agent CLI. */
const INSTALL: Record<string, string> = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli",
  agy: "https://antigravity.google",
};

/** A small task, so the probe shows which model Fusion would pick. */
const PROBE_TASK = "Rename a local variable in one TypeScript function.";

export interface CheckReport {
  text: string;
  /** Whether a chat task has somewhere to go. */
  ok: boolean;
}

/** Checks the agents, their plans, Copilot Fusion and Node, and says what to give Orca. */
export async function check(env: NodeJS.ProcessEnv = process.env): Promise<CheckReport> {
  const lines = [`Orca Router ${VERSION}, on Node ${process.versions.node}`];
  const node = Number(process.versions.node.split(".")[0]);
  if (node < MIN_NODE) lines.push(`  ✗ Node ${MIN_NODE} or newer is needed.`);

  const wanted = readConfig(env).pools;
  lines.push("", "Agents");
  for (const [cli, name] of Object.entries(CLI_AGENTS)) {
    const path = which(cli, env);
    const pools = POOLS.filter((pool) => POOL_CLIS[pool] === cli);
    const skipped = wanted && !pools.some((pool: Pool) => wanted.includes(pool));
    if (!path) lines.push(`  ✗ ${name}: \`${cli}\` isn't installed (${INSTALL[cli]})`);
    else if (skipped) lines.push(`  - ${name}: ${path}, left out by ${configFile(env)}`);
    else lines.push(`  ✓ ${name}: ${path}`);
  }

  const pools = availablePools(env);
  const [limits, fusion] = await Promise.all([
    pools.length ? readLimits(pools) : undefined,
    fusionPlans(PROBE_TASK),
  ]);
  if (limits) {
    lines.push("", "Plans (a plan it can't read is still used, after those with room)");
    lines.push(limitsTable(limits));
  } else {
    lines.push("", "  ✗ No agent to route to: install and sign in to at least one of them.");
  }

  lines.push(
    "",
    "Copilot Fusion (picks the model; free, Copilot is stopped before its model runs)",
  );
  const copilot = realCopilot(env);
  if (!copilot) {
    lines.push("  - `copilot` isn't installed: tasks are rated by Claude Haiku or by keywords.");
  } else {
    let working = 0;
    for (const [tier, result] of Object.entries(fusion)) {
      if (result?.plan) {
        working++;
        lines.push(`  ✓ Fusion ${tier}: picked ${fusionPick(result.plan)} for a small task`);
      } else {
        lines.push(`  ✗ Fusion ${tier}: ${result?.error ?? "no answer"}`);
      }
    }
    if (!working) lines.push("    Tasks are rated by Claude Haiku or by keywords instead.");
  }

  let self = process.argv[1] ?? "";
  try {
    self = realpathSync(self);
  } catch {
    // Shown as given.
  }
  lines.push("", "Orca: Settings → Agents → GitHub Copilot → Command:", `  ${self}`);
  return { text: lines.join("\n"), ok: pools.length > 0 && node >= MIN_NODE };
}
