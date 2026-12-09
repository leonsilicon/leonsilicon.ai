import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "beeper-migration-test",
  entrypoint: fileURLToPath(new URL("worker-fixture.ts", import.meta.url)),
  compatibilityDate: "2026-06-01",
  env: {
    IMPORTS: bindings.durableObject({
      worker: "beeper-migration-test",
      exportName: "ImportFixture",
    }),
  },
  exports: {
    ImportFixture: exports.durableObject({ storage: "sqlite" }),
  },
});
