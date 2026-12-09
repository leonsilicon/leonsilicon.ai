import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // The Vite build of www/ (vp build), with the router's one-file build, becomes the Worker's
  // static assets.
  publicDir: "../../dist/www",
  plugins: [cloudflare()],
});
