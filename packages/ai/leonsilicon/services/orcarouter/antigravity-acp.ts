// Antigravity as the router's subagent, through its own ACP server (`agy acp`), with the model and
// thinking level the router chose as its session options.

import { AcpSubagent, type AcpSetup } from "#acp-subagent";
import type { Candidate } from "#candidates";
import { which } from "#processes";
import type { SubagentOptions } from "#subagent";

export class AntigravityAcp extends AcpSubagent {
  readonly choice: Candidate;
  protected readonly agentName = "Antigravity";

  constructor(choice: Candidate, options: SubagentOptions) {
    super(options);
    this.choice = choice;
  }

  get label(): string {
    return this.choice.label;
  }

  protected command(): [string, string[]] {
    const agy = which("agy");
    if (!agy) throw new Error("the agy CLI isn't on PATH");
    const flags = this.options.allowAll === "on" ? ["--dangerously-skip-permissions"] : [];
    return [agy, ["acp", ...flags]];
  }

  protected async configure({ set }: AcpSetup): Promise<void> {
    await set("model", this.choice.model);
    await set("thought_level", this.choice.effort);
    if (this.options.allowAll === "auto") await set("mode", "auto");
  }
}
