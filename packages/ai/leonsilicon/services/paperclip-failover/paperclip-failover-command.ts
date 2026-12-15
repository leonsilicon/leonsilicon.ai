import { defineCommand } from "@-/com.npmjs.citty-universal";
import { paperclipFailover } from "#paperclip-failover";

export const paperclipFailoverCommand = defineCommand({
  meta: {
    name: "paperclip-failover",
    description:
      "One check on the Paperclip host: moves the agent from Codex to Claude Code on Leon's Claude subscription while the ChatGPT allowance is used up, and back. Never onto API credits.",
  },
  args: {
    config: {
      type: "string",
      default: "/etc/paperclip-watchdog/config.json",
      description: "The watchdog's config file, which holds this check's settings too",
    },
    status: {
      type: "boolean",
      description: "Print what a check sees and would do; change nothing",
    },
  },
  async run({ args }) {
    try {
      process.exitCode = await paperclipFailover({
        config: args.config,
        status: Boolean(args.status),
      });
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  },
});
