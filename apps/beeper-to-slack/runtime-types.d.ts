type Service = object;

interface DurableObjectState {
  id: { name?: string };
  storage: import("@-/ai.leonsilicon.services.beeper-to-slack").FeedDatabase &
    import("@-/ai.leonsilicon.services.beeper-contracts").Alarm;
}

type DurableObjectStub<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K] extends (
    ...args: infer Args
  ) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

interface DurableObjectNamespace<T> {
  getByName(name: string): DurableObjectStub<T>;
}

declare module "cloudflare:workers" {
  export class DurableObject<Env> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }

  export class WorkerEntrypoint<Env> {
    protected readonly env: Env;
  }
}
