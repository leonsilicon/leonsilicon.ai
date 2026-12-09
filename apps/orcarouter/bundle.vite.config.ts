// The router as one file anyone can download: `vp build --config apps/orcarouter/bundle.vite.config.ts`,
// after the site build (`vp build`), which empties dist/www. It goes beside the site's page, with
// orcarouter.json (version, size, SHA-256), for the Worker to serve.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { VERSION } from "@-/ai.leonsilicon.services.orcarouter";

const BUNDLE = "orcarouter.mjs";

export default defineConfig({
  configFile: false,
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: false,
  logLevel: "warn",
  build: {
    ssr: fileURLToPath(new URL("_orcarouter.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("../../dist/www/ai/leonsilicon/orcarouter", import.meta.url)),
    emptyOutDir: false,
    target: "node24",
    minify: false,
    rolldownOptions: {
      output: { format: "es", entryFileNames: BUNDLE, codeSplitting: false },
    },
  },
  // Every dependency inside, so the file needs only Node.
  ssr: { noExternal: true, target: "node" },
  plugins: [
    {
      name: "orcarouter-manifest",
      generateBundle(_options, bundle) {
        const chunk = bundle[BUNDLE];
        if (chunk?.type !== "chunk") throw new Error(`${BUNDLE} wasn't built`);
        const manifest = {
          version: VERSION,
          file: BUNDLE,
          bytes: Buffer.byteLength(chunk.code),
          sha256: createHash("sha256").update(chunk.code).digest("hex"),
          builtAt: new Date().toISOString(),
        };
        this.emitFile({
          type: "asset",
          fileName: "orcarouter.json",
          source: `${JSON.stringify(manifest, null, 2)}\n`,
        });
      },
    },
  ],
});
