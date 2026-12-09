import { defineCommand } from "@-/com.npmjs.citty-universal";
import { VERSION } from "#config";
import { orcarouter, type OrcarouterMode } from "#orcarouter";

export const orcarouterCommand = defineCommand({
  meta: {
    name: "orcarouter",
    version: VERSION,
    description:
      "Orca's GitHub Copilot agent, replaced: runs each chat task with the Claude, Codex or Antigravity plan that has room for it, inside the same chat. Without --acp or --dry it runs the real copilot.",
  },
  args: {
    acp: { type: "boolean", description: "Serve Orca's chat over ACP" },
    check: {
      type: "boolean",
      description:
        "Check the agents, their plans and Copilot Fusion, and show the Command for Orca",
    },
    dry: {
      type: "boolean",
      description: "Show where the task (the other words) would go, without starting it",
    },
    "fusion-hook": {
      type: "boolean",
      description: "Copilot's hook inside a Fusion probe (internal)",
    },
    "permission-hook": {
      type: "boolean",
      description: "Claude Code's permission hook in a router session (internal)",
    },
    yolo: {
      type: "boolean",
      description: "With --acp: chats start with Allow All (Orca passes it)",
    },
    // Declared so citty leaves them alone: they go to the real copilot, as Orca's `--version`
    // check expects.
    version: { type: "boolean", description: "Show the real copilot's version" },
    help: { type: "boolean", description: "Show the real copilot's help" },
  },
  async run({ args, rawArgs }) {
    let mode: OrcarouterMode = "copilot";
    if (args["fusion-hook"]) mode = "fusion-hook";
    else if (args["permission-hook"]) mode = "permission-hook";
    else if (args.acp) mode = "acp";
    else if (args.check) mode = "check";
    else if (args.dry) mode = "dry";
    process.exitCode = await orcarouter({ mode, task: args._.join(" "), rawArgs, yolo: args.yolo });
  },
});
