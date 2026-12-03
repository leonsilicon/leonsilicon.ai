import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class GrokRelay extends DurableObject {}
export class GrokApprovalStateObject extends DurableObject {}
export class GrokBoxRepair extends DurableObject {}
export class GrokJournalWakes extends WorkerEntrypoint<unknown> {}
export class GrokService extends WorkerEntrypoint<unknown> {}
export class GrokRepairGate extends WorkerEntrypoint<unknown> {}
export class GrokRepairHost extends WorkerEntrypoint<unknown> {}
export class GrokControls extends WorkerEntrypoint<unknown> {}
export class GrokApprovals extends WorkerEntrypoint<unknown> {}

export default {
  fetch(request: Request) {
    if (request.method === "GET" && new URL(request.url).pathname === "/healthz")
      return Response.json({ service: "slack22grokbot", up: true });
    return new Response(null, { status: 404 });
  },
};
