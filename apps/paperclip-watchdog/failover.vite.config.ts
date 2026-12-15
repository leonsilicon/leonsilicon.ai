// The host's provider switch as one file for Bun: `vp build --config
// apps/paperclip-watchdog/failover.vite.config.ts`. _deploy-paperclip-watchdog.sh builds it and
// copies dist/paperclip-failover/paperclip-failover.mjs to the host, where systemd runs it with Bun.

import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

export default defineConfig({
  configFile: false,
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: false,
  logLevel: "warn",
  build: {
    ssr: fileURLToPath(new URL("_paperclip-failover.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("../../dist/paperclip-failover", import.meta.url)),
    emptyOutDir: true,
    target: "node24",
    minify: false,
    rolldownOptions: {
      output: {
        format: "es",
        entryFileNames: "paperclip-failover.mjs",
        codeSplitting: false,
      },
    },
  },
  // Every dependency inside, so the host needs only Bun.
  ssr: { noExternal: true, target: "node" },
});
