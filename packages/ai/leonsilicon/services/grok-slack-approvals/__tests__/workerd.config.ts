import { fileURLToPath } from "node:url";
import { bindings, defineWorker, exports } from "cf/config";

export default defineWorker({
  name: "grok-slack-approvals-workerd",
  entrypoint: fileURLToPath(new URL("workerd-fixture.ts", import.meta.url)),
  compatibilityDate: "2026-11-04",
  compatibilityFlags: ["nodejs_compat"],
  env: {
    STATE: bindings.durableObject({
      worker: "grok-slack-approvals-workerd",
      exportName: "ApprovalFixtureState",
    }),
    SWEEP: bindings.durableObject({ worker: "grok-slack-approvals-workerd", exportName: "Sweep" }),
    APPROVALS: bindings.worker({ worker: "grok-slack-approvals-workerd", exportName: "Approvals" }),
  },
  exports: {
    ApprovalFixtureState: exports.durableObject({ storage: "sqlite" }),
    Sweep: exports.durableObject({ storage: "sqlite" }),
  },
});
