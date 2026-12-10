// GitHub Copilot itself as the router's subagent, for `@copilot`: the real `copilot --acp`, on
// Copilot Fusion. This one does spend Copilot credits, unlike the Fusion probes.
//
// Copilot's ACP mode ignores the `fusionTier` setting: its Auto model is plain Auto. The slash
// command `/model fusion <tier>` does switch a session to Fusion, so the subagent sends it first,
// out of the chat's sight.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AcpSubagent, type AcpSetup } from "#acp-subagent";
import { log } from "#log";
import { dig, parseJson, realCopilot, text } from "#processes";
import { messageUpdate } from "#subagent";

const FUSION_TIERS = ["standard", "high", "max"] as const;
export type CopilotFusionTier = (typeof FUSION_TIERS)[number];

function isFusionTier(value: unknown): value is CopilotFusionTier {
  return (FUSION_TIERS as readonly unknown[]).includes(value);
}

/**
 * The Fusion tier for `@copilot`: `ORCAROUTER_COPILOT_TIER`, else Copilot's own `fusionTier`
 * setting (`copilot config fusionTier max`), else Copilot's default tier.
 */
export function copilotFusionTier(
  env: NodeJS.ProcessEnv = process.env,
): CopilotFusionTier | undefined {
  const wanted = env.ORCAROUTER_COPILOT_TIER?.trim().toLowerCase();
  if (isFusionTier(wanted)) return wanted;
  const home = env.COPILOT_HOME || join(homedir(), ".copilot");
  let raw: string;
  try {
    raw = readFileSync(join(home, "settings.json"), "utf8");
  } catch {
    return undefined;
  }
  // Copilot's settings file allows whole-line comments.
  const json = raw
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  const tier = text(dig(parseJson(json), "fusionTier"))
    ?.trim()
    .toLowerCase();
  return isFusionTier(tier) ? tier : undefined;
}

export function copilotLabel(tier: CopilotFusionTier | undefined): string {
  const name = tier ? `Fusion ${tier[0]!.toUpperCase()}${tier.slice(1)}` : "Fusion";
  return `GitHub Copilot · ${name}`;
}

export class CopilotAcp extends AcpSubagent {
  readonly label: string;
  protected readonly agentName = "GitHub Copilot";
  readonly #tier: CopilotFusionTier | undefined;

  constructor(options: ConstructorParameters<typeof AcpSubagent>[0], tier = copilotFusionTier()) {
    super(options);
    this.#tier = tier;
    this.label = copilotLabel(tier);
  }

  protected command(): [string, string[]] {
    const copilot = realCopilot();
    if (!copilot) throw new Error("the copilot CLI isn't installed");
    return [copilot, ["--acp"]];
  }

  /** If `copilot` turns out to be this router, it refuses to serve instead of routing again. */
  protected override environment(): Record<string, string> {
    return { ORCAROUTER_PASSTHROUGH: "1" };
  }

  protected async configure({ set, quietPrompt }: AcpSetup): Promise<void> {
    // Copilot's permission setting has the same three values as the chat's.
    await set("allow_all", this.options.allowAll);
    const command = `/model fusion${this.#tier ? ` ${this.#tier}` : ""}`;
    const reply = await quietPrompt(command);
    log(`copilot: ${command} → ${JSON.stringify(reply.slice(0, 200))}`);
    // Copilot answers "Model changed to: Copilot Fusion for this session".
    if (!/fusion/i.test(reply))
      this.options.update(
        messageUpdate(
          `_Copilot didn't switch to Fusion${reply ? ` (it said: ${reply.slice(0, 300)})` : ""}, so it runs on its default model._\n\n`,
        ),
      );
  }
}
