import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig(({ mode }) => ({
  // The Beeper status pages (vpr -w build:beeper-sites) become the Worker's static assets, except in
  // the bootstrap upload, which has none.
  publicDir: mode === "bootstrap" ? false : "../../dist/beeper-www",
  plugins: [cloudflare()],
  environments: { slack22grokbot: { build: { sourcemap: true } } },
}));
