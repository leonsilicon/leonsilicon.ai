// Use the runtime module without adding Cloudflare globals to the workspace Node typecheck.
declare module "cloudflare:workers" {
  export const DurableObject: typeof import("@cloudflare/workers-types/index.ts").CloudflareWorkersModule.DurableObject;
  export abstract class WorkerEntrypoint<Env> {
    protected env: Env;
    protected ctx: import("@cloudflare/workers-types/index.ts").ExecutionContext;
  }
}

// Wrangler's binding-only output references these names without imports.
type Service<_Entrypoint = object> = object;
type Fetcher = import("@cloudflare/workers-types/index.ts").Fetcher;
type R2Bucket = import("@cloudflare/workers-types/index.ts").R2Bucket;
type Queue = import("@cloudflare/workers-types/index.ts").Queue;
type DurableObjectNamespace<
  T extends import("@cloudflare/workers-types/index.ts").Rpc.DurableObjectBranded,
> = import("@cloudflare/workers-types/index.ts").DurableObjectNamespace<T>;
