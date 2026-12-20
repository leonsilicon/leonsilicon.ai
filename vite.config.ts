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
    ignorePatterns: ["apps/paperclip-plugin-leon/dist/**", "apps/nanoclaw-leon/dist/**"],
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
      "apps/paperclip-plugin-leon/dist/**",
      "apps/nanoclaw-leon/dist/**",
      "**/@fixtures/**",
      // beeperd's tool contracts and test data were recorded from the TypeScript it replaced, and
      // its tests compare against them byte for byte.
      "apps/beeperd/**/testdata/**",
      "apps/beeperd/**/tools.json",
    ],
  },
  test: {
    root: workspace,
    include: [`${ai}/testing/beeper-integrations/__tests__/workspace.vitest.ts`],
  },
  run: {
    tasks: {
      "build:beeper-sites": { command: "vp build --config beeper-sites.vite.config.mjs" },
      // Like deploy:slack-as-leon: _varlock-cf uploads each app's items. The first upload of each
      // Worker is `_varlock-cf deploy --mode bootstrap` from its directory, by hand: the script and
      // its SQLite classes without the services the three Workers bind to each other.
      "deploy:beeper-inbox": {
        cache: false,
        command:
          "tsc --noEmit && vp run -w build:beeper-sites && cd apps/beeper-inbox && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:beeper-to-slack": {
        cache: false,
        command: "tsc --noEmit && cd apps/beeper-to-slack && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:slack22grokbot": {
        cache: false,
        command:
          "tsc --noEmit && vp run -w build:beeper-sites && cd apps/slack22grokbot && node_modules/.bin/_varlock-cf deploy",
      },
      test: {
        cache: false,
        command: [
          // The largest workerd fixtures each open real WASM, SQLite and R2 state.
          "node --test --test-concurrency=2",
          `${ai}/configs/cloudflare/__tests__/*.test.ts`,
          `${ai}/configs/deploy-targets/__tests__/*.test.ts`,
          `${ai}/configs/env-file/__tests__/*.test.ts`,
          `${ai}/configs/patching/codemods/unsnooze/__tests__/*.test.ts`,
          `${ai}/configs/patching/generator/__tests__/*.test.ts`,
          `${ai}/configs/silicon-dot/agents-vault/__tests__/*.test.ts`,
          `${ai}/configs/silicon-dot/paperclip-thread/__tests__/*.test.ts`,
          `${ai}/configs/todoist-automations/__tests__/*.test.ts`,
          `${ai}/configs/varlock-cf/__tests__/*.test.ts`,
          "apps/paperclip-plugin-leon/__tests__/*.test.ts",
          "apps/nanoclaw-leon/__tests__/*.test.ts",
          "apps/paperclip-watchdog/__tests__/*.test.ts",
          "apps/autolinear/__tests__/*.test.ts",
          "apps/feedwaker/__tests__/*.test.ts",
          "apps/gmail2slack/__tests__/*.test.ts",
          "apps/cronometer/__tests__/*.test.ts",
          "apps/kvm-pilot/__tests__/*.test.ts",
          "apps/orcarouter/__tests__/*.test.ts",
          "apps/grok-box-browser/__tests__/*.test.mjs",
          "apps/beeper-inbox/__tests__/review-safety.mjs",
          ...serviceTests,
        ].join(" "),
      },
      typecheck: { command: "tsc --noEmit" },
      "build:paperclip-plugin": {
        cache: false,
        command: "vp -C apps/paperclip-plugin-leon pack",
      },
      // NanoClaw's host module, loaded by the fork's src/modules/leon/index.ts on the exe.dev VM.
      "build:nanoclaw-leon": {
        cache: false,
        command: "vp -C apps/nanoclaw-leon pack",
      },
      // The watchdog is Python, as the Paperclip host had no Node or Bun: standard library only. Its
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
      // dist/beeperd.tgz for the Paperclip host: one static linux/amd64 binary.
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
        // Like deploy:slack-as-leon: _varlock-cf uploads the #autolinear items.
        command:
          "tsc --noEmit && vp build && cd apps/autolinear && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:cronometer": {
        cache: false,
        // The Worker only: Cronometer's MCP server itself runs on the Paperclip host and is deployed with
        // apps/cronometer/_deploy-cronometer-host.sh. _varlock-cf uploads the #cronometer items.
        command:
          "tsc --noEmit && vp build && cd apps/cronometer && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:kvm-pilot": {
        cache: false,
        // The Worker only: kvm-pilot's MCP server runs on the Paperclip host and is deployed with
        // apps/kvm-pilot/_deploy-kvm-pilot-host.sh. _varlock-cf uploads the #kvm-pilot items.
        command:
          "tsc --noEmit && vp build && cd apps/kvm-pilot && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:paperclip-watchdog": {
        cache: false,
        // The Worker only, the outside monitor: the watchdog itself runs on the Paperclip host and is
        // deployed with apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh. _varlock-cf
        // uploads the #paperclip-watchdog items.
        command:
          "tsc --noEmit && vp build && cd apps/paperclip-watchdog && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:dailylinear": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #dailylinear items.
        command:
          "tsc --noEmit && vp build && cd apps/dailylinear && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:tailscale22dns": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #tailscale22dns items.
        command:
          "tsc --noEmit && vp build && cd apps/tailscale22dns && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:feedwaker": {
        cache: false,
        command:
          "tsc --noEmit && vp build && cd apps/feedwaker && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:gmail2slack": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #gmail2slack items.
        command:
          "tsc --noEmit && vp build && cd apps/gmail2slack && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:grok-bot-roster": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #grok-bot-roster items.
        command:
          "tsc --noEmit && vp build && cd apps/grok-bot-roster && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:grokbot22zami": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #grokbot22zami items.
        command:
          "tsc --noEmit && vp build && cd apps/grokbot22zami && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:orcarouter": {
        cache: false,
        // The setup page, and beside it the router as one file to download
        // (apps/orcarouter/bundle.vite.config.ts), built after the site because that empties
        // dist/www. No vars.
        command:
          "tsc --noEmit && vp build && vp build --config apps/orcarouter/bundle.vite.config.ts && cd apps/orcarouter && node_modules/.bin/cf deploy",
      },
      "deploy:landing": {
        cache: false,
        // A redirect only: no assets and no vars.
        command: "cd apps/landing && node_modules/.bin/cf deploy",
      },
      "deploy:slack-as-leon": {
        cache: false,
        // _varlock-cf (@-/ai.leonsilicon.configs.varlock-cf) resolves the #slack-as-leon items of
        // .env.schema (values from Infisical) and deploys them with cf as the Worker's vars and
        // secrets. It loads env from its working directory, whose package.json sets that filter.
        command:
          "tsc --noEmit && vp build && cd apps/slack-as-leon && node_modules/.bin/_varlock-cf deploy",
      },
      "deploy:slack22linear": {
        cache: false,
        // Like deploy:slack-as-leon: _varlock-cf uploads the #slack22linear items.
        command:
          "tsc --noEmit && vp build && cd apps/slack22linear && node_modules/.bin/_varlock-cf deploy",
      },
    },
  },
});
