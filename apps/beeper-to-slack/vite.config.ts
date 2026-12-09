import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [cloudflare()],
  environments: { beeper_to_slack: { build: { sourcemap: true } } },
});
