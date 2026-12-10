import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import type { CloudflareConfig, ConfigContext, WorkerConfig } from "cf/config";
import { listenLocal, offlineFetch } from "#fake-http";
import {
  WORKERD_LISTENING,
  WORKERD_SERVER_OPTIONS,
  type WorkerdServerOptions,
} from "#workerd-server";

const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
const testState = resolve(workspace, ".cloudflare", "beeper-tests");
const serverScript = fileURLToPath(new URL("workerd-server.ts", import.meta.url));

export interface WorkerdOptions {
  /**
   * cf Worker configs (`defineWorker` from `cf/config`) with absolute entrypoints. The first serves
   * `origin`; the others run beside it, reachable through service and Durable Object bindings by name.
   */
  workers: readonly WorkerConfig[];
  /** Text bindings added to the first Worker, over any of its own. */
  vars?: Readonly<Record<string, string>>;
  healthPath?: string;
  readyTimeoutMs?: number;
  /** A fixed DevTools inspector port, for heap sampling. None by default. */
  inspectorPort?: number;
}

export interface WorkerdInstance {
  origin: string;
  fetch: typeof fetch;
  stop(): Promise<void>;
  diagnostics(): string;
}

export interface WorkerdHarness {
  /** Start again after stop to exercise reopening the same durable state in a new runtime. */
  start(options: WorkerdOptions): Promise<WorkerdInstance>;
  close(): Promise<void>;
}

/**
 * The Worker an app's `cloudflare.config.ts` declares in `mode`, as `cf build --mode` would see it,
 * with its entrypoint made absolute for the harness. `config` is relative to the workspace.
 */
export async function loadWorker(config: string, mode: string): Promise<WorkerConfig> {
  const path = resolve(workspace, config);
  const module = (await import(pathToFileURL(path).href)) as {
    default:
      | CloudflareConfig
      | Promise<CloudflareConfig>
      | ((context: ConfigContext) => CloudflareConfig | Promise<CloudflareConfig>);
  };
  const context: ConfigContext = { mode, isPreview: false };
  const loaded = module.default;
  const project = await (typeof loaded === "function" ? loaded(context) : loaded);
  // `worker` may itself be a function of the context, or a promise.
  const input = project.worker as
    | WorkerConfig
    | Promise<WorkerConfig>
    | ((context: ConfigContext) => WorkerConfig | Promise<WorkerConfig>)
    | undefined;
  const worker = await (typeof input === "function" ? input(context) : input);
  if (!worker) throw new Error(`${config} declares no Worker`);
  if (typeof worker.entrypoint !== "string") throw new Error(`${config} has no entrypoint file`);
  return { ...worker, entrypoint: resolve(dirname(path), worker.entrypoint) };
}

/**
 * A free loopback port for `inspectorPort`, and the DevTools address of `worker`'s isolate on it,
 * for heap sampling over the Chrome DevTools Protocol.
 */
export async function reserveInspector(worker: Pick<WorkerConfig, "name">) {
  const probe = await listenLocal(() => new Response(null, { status: 204 }));
  const { port } = new URL(probe.origin);
  await probe.close();
  return { port: Number(port), url: new URL(`/${worker.name}`, probe.origin) };
}

/** A loopback origin whose port was free a moment ago. Nothing holds it afterwards. */
async function freeLocalOrigin(): Promise<string> {
  const probe = await listenLocal(() => new Response(null, { status: 204 }));
  await probe.close();
  return probe.origin;
}

const portTaken = /Port \d+ is already in use|EADDRINUSE/;
const startAttempts = 4;

/**
 * Runs Workers locally in workerd through the Cloudflare Vite plugin, as `cf dev` does, with no live
 * credentials. Each start is a process of its own (`workerd-server.ts`) with a private home and dev
 * registry, so two harnesses running Workers of the same name never reach each other.
 */
export async function createWorkerdHarness(
  harnessOptions: {
    /** A loopback origin whose port is free. Tests of the harness itself pass one that is not. */
    freeOrigin?: () => Promise<string>;
  } = {},
): Promise<WorkerdHarness> {
  const freeOrigin = harnessOptions.freeOrigin ?? freeLocalOrigin;
  await mkdir(testState, { recursive: true });
  const state = await mkdtemp(resolve(testState, "workerd-"));
  let running: WorkerdInstance | null = null;
  let closed = false;
  let starting = false;

  return {
    async start({
      workers,
      vars = {},
      healthPath = "/healthz",
      readyTimeoutMs = 20_000,
      inspectorPort,
    }) {
      if (closed || running || starting || !workers.length)
        throw new Error("workerd harness is busy or closed");
      starting = true;
      const launch = async (): Promise<WorkerdInstance> => {
        const origin = await freeOrigin();
        const { port } = new URL(origin);
        const options: WorkerdServerOptions = {
          workers: [...workers],
          vars: { ...vars },
          port: Number(port),
          state,
          inspectorPort,
        };
        const child = spawn(process.execPath, [serverScript], {
          cwd: state,
          env: {
            PATH: process.env.PATH,
            HOME: state,
            XDG_CONFIG_HOME: state,
            XDG_CACHE_HOME: state,
            CLOUDFLARE_DEV_REGISTRY_PATH: resolve(state, "registry"),
            CF_SEND_TELEMETRY: "false",
            CI: "true",
            [WORKERD_SERVER_OPTIONS]: JSON.stringify(options),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        let listening = false;
        const capture = (chunk: Buffer) => {
          output += chunk.toString();
          listening ||= output.includes(WORKERD_LISTENING);
          output = output.slice(-4_096);
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        const exited = new Promise<Error>((done) => {
          child.once("error", done);
          child.once("close", (code) =>
            done(new Error(`local workerd server exited (${code ?? "signal"})`)),
          );
        });
        const guardedFetch = offlineFetch(new Map(), { loopbackOrigins: [origin] });
        const instance: WorkerdInstance = {
          origin,
          fetch: guardedFetch,
          diagnostics: () => output,
          async stop() {
            // The server closes Vite and workerd on SIGTERM; SIGKILL only if that hangs.
            child.kill("SIGTERM");
            const graceful = await Promise.race([exited, setTimeout(5_000, null, { ref: false })]);
            if (graceful === null) child.kill("SIGKILL");
            await exited;
            running = null;
          },
        };
        running = instance;
        try {
          const deadline = Date.now() + readyTimeoutMs;
          while (Date.now() < deadline) {
            const health = await Promise.race([
              exited,
              guardedFetch(new URL(healthPath, origin), {
                signal: AbortSignal.timeout(1_000),
              }).catch(() => null),
            ]);
            if (health instanceof Error) throw health;
            if (health) {
              await health.body?.cancel();
              // Until the child holds the port, whatever answers on it is some other server.
              if (health.ok && listening) return instance;
            }
            await setTimeout(50);
          }
          throw new Error("local workerd readiness deadline exceeded");
        } catch (error) {
          await instance.stop();
          throw new Error(`workerd failed to start\n${output}`, { cause: error });
        }
      };
      try {
        // The port was free when it was asked for, and the child takes it only after its build,
        // seconds later. A test running beside this one can be given it in between. That start is
        // made again on another port.
        for (let attempt = 1; ; attempt++) {
          try {
            return await launch();
          } catch (error) {
            if (
              attempt >= startAttempts ||
              !(error instanceof Error) ||
              !portTaken.test(error.message)
            )
              throw error;
          }
        }
      } finally {
        starting = false;
      }
    },
    async close() {
      if (starting) throw new Error("await workerd start before closing the harness");
      closed = true;
      await running?.stop();
      await rm(state, { recursive: true, force: true });
    },
  };
}
