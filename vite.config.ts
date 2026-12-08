import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import flatcap from "eslint-plugin-flatcap";

const www = fileURLToPath(new URL("www", import.meta.url));
const workspace = fileURLToPath(new URL(".", import.meta.url));
const ai = "packages/ai/leonsilicon";
const serviceTests = globSync(
  [
    `${ai}/{services,testing}/**/__tests__/*.test.ts`,
    "apps/{beeper-inbox,beeper-to-slack,slack22grokbot}/__tests__/*.test.ts",
  ],
  { cwd: workspace },
).sort();

// Build each site's HTML entrypoint at its reverse-hostname path in dist/www.
const pages = globSync("**/*.html", {
  cwd: www,
  exclude: [
    "**/node_modules/**",
    "ai/leonsilicon/beeper-inbox/**",
    "ai/leonsilicon/slack22grokbot/**",
  ],
}).map((page) => `${www}/${page}`);

export default defineConfig({
  root: www,
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("dist/www", import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: { input: pages },
  },
  lint: {
    ...flatcap.configs.oxlint,
    ignorePatterns: [
      "apps/hermes-plugin-*/policy.cjs",
      "apps/hermes-plugin-*/*/policy.cjs",
      "apps/paperclip-plugin-leon/dist/**",
      "**/bridge.cjs",
    ],
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        // node:test registers top-level tests through promises managed by its runner.
        files: ["**/__tests__/**"],
        rules: { "typescript/no-floating-promises": "off" },
      },
    ],
  },
  fmt: {
    ignorePatterns: [
      "patches.gen/**",
      "apps/hermes-plugin-*/policy.cjs",
      "apps/hermes-plugin-*/*/policy.cjs",
      "apps/paperclip-plugin-leon/dist/**",
      "**/bridge.cjs",
      "**/@fixtures/**",
      // beeperd's tool contracts and test data were recorded from the TypeScript it replaced, and
      // its tests compare against them byte for byte.
      "apps/beeperd/**/testdata/**",
      "apps/beeperd/**/tools.json",
      // What pywrangler puts beside a Python Worker: its packages, its environment and its lock.
      "**/python_modules/**",
      "**/.venv-workers/**",
      "**/pylock.toml",
    ],
  },
  test: {
    root: workspace,
    include: [`${ai}/testing/beeper-integrations/__tests__/workspace.vitest.ts`],
  },
  run: {
    tasks: {
      "build:beeper-sites": { command: "vp build --config beeper-sites.vite.config.mjs" },
      "deploy:beeper-inbox": {
        cache: false,
        command:
          "tsc --noEmit && vp run -w build:beeper-sites && cd apps/beeper-inbox && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:beeper-to-slack": {
        cache: false,
        command:
          "tsc --noEmit && cd apps/beeper-to-slack && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:slack22grokbot": {
        cache: false,
        command:
          "tsc --noEmit && vp run -w build:beeper-sites && cd apps/slack22grokbot && varlock-wrangler deploy -c wrangler.jsonc",
      },
      test: {
        cache: false,
        command: [
          // The largest workerd fixtures each open real WASM, SQLite and R2 state.
          "node --test --test-concurrency=2",
          `${ai}/configs/cloudflare/__tests__/*.test.ts`,
          `${ai}/configs/deploy-targets/__tests__/*.test.ts`,
          `${ai}/configs/env-file/__tests__/*.test.ts`,
          `${ai}/configs/hermes-mirrors/__tests__/*.test.ts`,
          `${ai}/configs/patching/codemods/unsnooze/__tests__/*.test.ts`,
          `${ai}/configs/patching/generator/__tests__/*.test.ts`,
          `${ai}/configs/silicon-dot/agents-vault/__tests__/*.test.ts`,
          `${ai}/configs/silicon-dot/hermes-thread/__tests__/*.test.ts`,
          `${ai}/configs/todoist-automations/__tests__/*.test.ts`,
          "apps/hermes-plugin-leon/__tests__/*.test.mjs",
          "apps/paperclip-plugin-leon/__tests__/*.test.ts",
          "apps/paperclip-watchdog/__tests__/*.test.ts",
          "apps/autolinear/__tests__/*.test.ts",
          "apps/feedwaker/__tests__/*.test.ts",
          "apps/gmail2slack/__tests__/*.test.ts",
          "apps/cronometer/__tests__/*.test.ts",
          "apps/kvm-pilot/__tests__/*.test.ts",
          "apps/beeper-inbox/__tests__/review-safety.mjs",
          ...serviceTests,
        ].join(" "),
      },
      typecheck: { command: "tsc --noEmit" },
      "build:hermes-plugins": {
        cache: false,
        command: `node ${ai}/configs/hermes-mirrors/_build-hermes-plugins.ts`,
      },
      "build:paperclip-plugin": {
        cache: false,
        command: "vp -C apps/paperclip-plugin-leon pack",
      },
      // The watchdog is Python, as the Paperclip host has no Node: standard library only. Its
      // Worker's tests are TypeScript and run with the rest.
      "test:paperclip-watchdog": {
        cache: false,
        command: "python3 -m unittest discover -s apps/paperclip-watchdog/__tests__ -p 'test_*.py'",
      },
      // beeperd is Go: its tests need a C compiler (SQLite), and goolm keeps Olm in pure Go.
      "test:beeperd": {
        cache: false,
        command: "go -C apps/beeperd test -tags=goolm ./...",
      },
      "vet:beeperd": {
        cache: false,
        command: "go -C apps/beeperd vet -tags=goolm ./...",
      },
      // dist/beeperd.tgz for Hermes Cloud: one static linux/amd64 binary.
      "build:beeperd": {
        cache: false,
        command: "node apps/beeperd/_build-beeperd.ts",
      },
      // Reapplies the Unsnooze connection-loss fix to the global install (or the path after --).
      "patch:unsnooze": {
        cache: false,
        command: `node ${ai}/configs/patching/generator/_apply-patches.ts unsnooze`,
      },
      "patches:generate": {
        cache: false,
        command: `node ${ai}/configs/patching/generator/_generate-patches.ts`,
      },
      "test:unsnooze-patch": {
        cache: false,
        command: `node --test ${ai}/configs/patching/codemods/unsnooze/__tests__/connection-loss.integration.mjs`,
      },
      "deploy:autolinear": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #autolinear items.
        command:
          "tsc --noEmit && vp build && cd apps/autolinear && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:cronometer": {
        cache: false,
        // The Worker only: Cronometer's MCP server itself runs on the Paperclip host and is deployed with
        // apps/cronometer/_deploy-cronometer-host.sh. varlock-wrangler uploads the #cronometer items.
        command:
          "tsc --noEmit && vp build && cd apps/cronometer && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:kvm-pilot": {
        cache: false,
        // The Worker only: kvm-pilot's MCP server runs on the Paperclip host and is deployed with
        // apps/kvm-pilot/_deploy-kvm-pilot-host.sh. varlock-wrangler uploads the #kvm-pilot items.
        command:
          "tsc --noEmit && vp build && cd apps/kvm-pilot && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:paperclip-watchdog": {
        cache: false,
        // The Worker only, the outside monitor: the watchdog itself runs on the Paperclip host and is
        // deployed with apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh. varlock-wrangler
        // uploads the #paperclip-watchdog items.
        command:
          "tsc --noEmit && vp build && cd apps/paperclip-watchdog && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:dailylinear": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #dailylinear items.
        command:
          "tsc --noEmit && vp build && cd apps/dailylinear && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:feedwaker": {
        cache: false,
        command:
          "tsc --noEmit && vp build && cd apps/feedwaker && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:gmail2slack": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #gmail2slack items.
        command:
          "tsc --noEmit && vp build && cd apps/gmail2slack && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:grok-bot-roster": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #grok-bot-roster items.
        command:
          "tsc --noEmit && vp build && cd apps/grok-bot-roster && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:grokbot22zami": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #grokbot22zami items.
        command:
          "tsc --noEmit && vp build && cd apps/grokbot22zami && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:landing": {
        cache: false,
        command: [
          "vp build www/ai/leonsilicon --outDir ../../../dist/landing --emptyOutDir",
          "cp www/ai/leonsilicon/@assets/space-grotesk-OFL.txt dist/landing/assets/",
          "cd apps/landing",
          "wrangler deploy -c wrangler.jsonc",
        ].join(" && "),
      },
      "deploy:orcahermes-reference": {
        cache: false,
        command: "vp build && wrangler deploy -c apps/orcahermes-reference/wrangler.jsonc",
      },
      "deploy:slack-as-leon": {
        cache: false,
        // varlock-wrangler uploads the #slack-as-leon items of .env.schema (values from Infisical) as
        // the Worker's vars and secrets, replacing any others. It loads env from its working
        // directory, whose package.json sets that filter.
        command:
          "tsc --noEmit && vp build && cd apps/slack-as-leon && varlock-wrangler deploy -c wrangler.jsonc",
      },
      "deploy:slack22linear": {
        cache: false,
        // Like deploy:slack-as-leon: varlock-wrangler uploads the #slack22linear items.
        command:
          "tsc --noEmit && vp build && cd apps/slack22linear && varlock-wrangler deploy -c wrangler.jsonc",
      },
    },
  },
});
