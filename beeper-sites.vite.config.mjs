import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

export default defineConfig({
  root: fileURLToPath(new URL("www", import.meta.url)),
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("dist/beeper-www", import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      input: ["beeper-inbox", "slack22grokbot"].map((app) =>
        fileURLToPath(new URL(`www/ai/leonsilicon/${app}/index.html`, import.meta.url)),
      ),
    },
  },
});
