import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { bindings, type WorkerConfig } from "cf/config";
import { createBuilder, preview, type InlineConfig } from "vite-plus";

/** The variable the harness passes a server's options in, as JSON. */
export const WORKERD_SERVER_OPTIONS = "WORKERD_SERVER_OPTIONS";
/** Printed once the server holds its port: an answer on that port before this line is another server's. */
export const WORKERD_LISTENING = "workerd-server: listening";

export interface WorkerdServerOptions {
  /** The first serves the port; the others run beside it. */
  workers: WorkerConfig[];
  /** Text bindings added to the first Worker. */
  vars: Record<string, string>;
  port: number;
  /** The harness's private directory: the builds, Vite's cache and the Workers' persisted state. */
  state: string;
  inspectorPort?: number;
}

/** A Worker config as the Vite plugin takes it. */
type PluginWorker = Exclude<
  NonNullable<NonNullable<Parameters<typeof cloudflare>[0]>["auxiliaryWorkers"]>[number]["config"],
  (...args: never[]) => unknown
>;

/**
 * `cf/config` accepts `false`, `null` and `undefined` for a binding left out; the plugin takes only
 * the bindings, so drop the others.
 */
function pluginWorker(worker: WorkerConfig, vars: Record<string, string> = {}) {
  const env = Object.fromEntries(Object.entries(worker.env ?? {}).filter(([, binding]) => binding));
  for (const [key, value] of Object.entries(vars)) env[key] = bindings.text(value);
  return { ...worker, env } as PluginWorker;
}

/**
 * Builds the Workers as `cf deploy` would and serves the build locally in workerd through the
 * Cloudflare Vite plugin's preview, as `cf preview` does, with no remote bindings or environment
 * files, until SIGTERM. Tests run the bundle that deploys, not Vite's development module runner,
 * whose own modules and transforms would add tens of megabytes to every heap profile.
 *
 * Each distinct set of Workers and vars is built once per harness; a restart with the same options
 * serves the same build over the same persisted state.
 */
export async function serveWorkers(options: WorkerdServerOptions) {
  const [entry, ...auxiliary] = options.workers;
  if (!entry) throw new Error("no Workers to serve");
  const key = createHash("sha256")
    .update(JSON.stringify([options.workers, options.vars]))
    .digest("hex")
    .slice(0, 16);
  const shared = {
    configFile: false,
    // An empty directory of the harness's: no cloudflare.config.ts, .env or .dev.vars to load.
    root: resolve(options.state, "builds", key),
    cacheDir: resolve(options.state, "vite"),
    envDir: false,
    clearScreen: false,
    logLevel: "warn",
  } satisfies InlineConfig;
  const plugin = {
    persistState: { path: resolve(options.state, "persist") },
    inspectorPort: options.inspectorPort ?? false,
    remoteBindings: false,
    types: { generate: false },
  } as const;
  if (!existsSync(resolve(shared.root, ".cloudflare"))) {
    const builder = await createBuilder({
      ...shared,
      plugins: [
        cloudflare({
          ...plugin,
          config: (loaded) => ({ ...loaded, worker: pluginWorker(entry, options.vars) }),
          auxiliaryWorkers: auxiliary.map((worker) => ({ config: pluginWorker(worker) })),
        }),
      ],
    });
    await builder.buildApp();
  }
  const server = await preview({
    ...shared,
    preview: { host: "127.0.0.1", port: options.port, strictPort: true },
    plugins: [cloudflare(plugin)],
  });
  console.log(WORKERD_LISTENING);
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      void server.close().finally(() => process.exit(0));
    });
}

if (import.meta.main) {
  const options = process.env[WORKERD_SERVER_OPTIONS];
  if (!options) throw new Error(`${WORKERD_SERVER_OPTIONS} is not set`);
  await serveWorkers(JSON.parse(options) as WorkerdServerOptions);
}
