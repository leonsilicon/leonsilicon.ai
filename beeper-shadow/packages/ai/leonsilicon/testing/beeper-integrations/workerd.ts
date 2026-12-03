import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { listenLocal, offlineFetch } from "#fake-http";

const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
const testState = resolve(workspace, ".wrangler", "beeper-tests");

export interface WorkerdOptions {
  configs: readonly string[];
  vars?: Readonly<Record<string, string>>;
  healthPath?: string;
  readyTimeoutMs?: number;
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

export async function createWorkerdHarness(): Promise<WorkerdHarness> {
  await mkdir(testState, { recursive: true });
  const state = await mkdtemp(resolve(testState, "workerd-"));
  let running: WorkerdInstance | null = null;
  let closed = false;
  let starting = false;

  return {
    async start({ configs, vars = {}, healthPath = "/healthz", readyTimeoutMs = 20_000 }) {
      if (closed || running || starting || !configs.length)
        throw new Error("workerd harness is busy or closed");
      starting = true;
      try {
        const probe = await listenLocal(() => new Response(null, { status: 204 }));
        const origin = probe.origin;
        const { port } = new URL(origin);
        await probe.close();
        const profiles = await Promise.all(
          configs.map((config) => readFile(resolve(workspace, config), "utf8")),
        );
        const inspector = profiles.some((config) => /["']inspector_port["']\s*:/.test(config))
          ? []
          : ["--inspector-port", "0"];
        const args = [
          "dev",
          "--local",
          "--ip",
          "127.0.0.1",
          "--port",
          port,
          ...inspector,
          "--persist-to",
          state,
          "--show-interactive-dev-session",
          "false",
          ...configs.flatMap((config) => ["-c", resolve(workspace, config)]),
          ...Object.entries(vars).flatMap(([key, value]) => ["--var", `${key}:${value}`]),
        ];
        const child = spawn(resolve(workspace, "node_modules/.bin/wrangler"), args, {
          cwd: workspace,
          env: {
            PATH: process.env.PATH,
            HOME: state,
            XDG_CONFIG_HOME: state,
            XDG_CACHE_HOME: state,
            WRANGLER_SEND_METRICS: "false",
            CI: "true",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const capture = (chunk: Buffer) => {
          output = (output + chunk.toString()).slice(-4_096);
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        const exited = new Promise<Error>((done) => {
          child.once("error", done);
          child.once("close", (code) =>
            done(new Error(`local Wrangler exited (${code ?? "signal"})`)),
          );
        });
        const guardedFetch = offlineFetch(new Map(), { loopbackOrigins: [origin] });
        const instance: WorkerdInstance = {
          origin,
          fetch: guardedFetch,
          diagnostics: () => output,
          async stop() {
            child.kill("SIGTERM");
            const graceful = await Promise.race([exited, setTimeout(1_000, null, { ref: false })]);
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
              guardedFetch(new URL(healthPath, origin), { signal: AbortSignal.timeout(250) }).catch(
                () => null,
              ),
            ]);
            if (health instanceof Error) throw health;
            if (health) {
              await health.body?.cancel();
              if (health.ok) return instance;
            }
            await setTimeout(50);
          }
          throw new Error("local Wrangler readiness deadline exceeded");
        } catch (error) {
          await instance.stop();
          throw new Error(`workerd failed to start\n${output}`, { cause: error });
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
