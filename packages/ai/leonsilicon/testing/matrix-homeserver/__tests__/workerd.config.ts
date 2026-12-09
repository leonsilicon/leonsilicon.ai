import { fileURLToPath } from "node:url";
import { defineWorker } from "cf/config";

export default defineWorker({
  name: "beeper-matrix-transport-test",
  entrypoint: fileURLToPath(new URL("workerd-matrix.ts", import.meta.url)),
  // Latest date supported by the workspace's pinned workerd binary.
  compatibilityDate: "2026-11-11",
});
