import { defineCommand } from "@-/com.npmjs.citty-universal";
import { deploy, VarlockLoadError } from "#varlock-cf";

export const varlockCfCommand = defineCommand({
  meta: {
    name: "_varlock-cf",
    description:
      "cf with the Worker's vars and secrets from the root .env.schema, resolved by varlock",
  },
  subCommands: {
    deploy: defineCommand({
      meta: {
        name: "deploy",
        description:
          "Run `cf deploy` in the current Worker directory with the app's vars and secrets",
      },
      args: {
        "dry-run": { type: "boolean", description: "Build and check without uploading" },
        mode: {
          type: "string",
          description: "The mode `cloudflare.config.ts` is evaluated in, such as bootstrap",
        },
      },
      async run({ args }) {
        try {
          const code = await deploy({
            cwd: process.cwd(),
            dryRun: Boolean(args["dry-run"]),
            mode: args.mode,
          });
          if (code !== 0) process.exitCode = code;
        } catch (error) {
          if (!(error instanceof VarlockLoadError)) throw error;
          console.error(error.message);
          console.error(
            "\nvarlock-cf: the Worker's vars and secrets didn't resolve; nothing was deployed.",
          );
          process.exitCode = 1;
        }
      },
    }),
  },
});
