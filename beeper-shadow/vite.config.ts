import { globSync } from "node:fs";
import { defineConfig } from "vite-plus";
import flatcap from "eslint-plugin-flatcap";

const tests = globSync(["apps/**/__tests__/*.test.ts", "packages/**/__tests__/*.test.ts"]).sort();

export default defineConfig({
  lint: {
    ...flatcap.configs.oxlint,
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ["**/__tests__/**"],
        rules: { "typescript/no-floating-promises": "off" },
      },
    ],
  },
  fmt: { ignorePatterns: ["patches.gen/**", "**/@fixtures/**"] },
  test: {
    include: ["packages/ai/leonsilicon/testing/beeper-integrations/__tests__/workspace.vitest.ts"],
  },
  run: {
    tasks: {
      test: { cache: false, command: ["node --test --test-concurrency=2", ...tests].join(" ") },
      typecheck: { command: "tsc --noEmit" },
    },
  },
});
