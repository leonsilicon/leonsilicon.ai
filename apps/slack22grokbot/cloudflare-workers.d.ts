// Use the runtime module without adding Cloudflare globals to the workspace Node typecheck.
declare module "cloudflare:workers" {
  export const DurableObject: typeof import("@cloudflare/workers-types/index.ts").CloudflareWorkersModule.DurableObject;
  export abstract class WorkerEntrypoint<Env> {
    protected env: Env;
    protected ctx: import("@cloudflare/workers-types/index.ts").ExecutionContext;
  }
}
