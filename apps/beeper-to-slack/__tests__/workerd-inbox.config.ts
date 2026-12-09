import { fileURLToPath } from "node:url";
import { defineWorker } from "cf/config";

export default defineWorker({
  name: "beeper-feeds-test-inbox",
  entrypoint: fileURLToPath(new URL("workerd-inbox.ts", import.meta.url)),
  compatibilityDate: "2026-11-11",
});
