import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A deployable Cloudflare Worker: an app with a `deploy:<app>` task and a `cloudflare.config.ts` (cf).
 */
export interface WorkerApp {
  app: string;
  dir: string;
}

export interface Workspace {
  workers: WorkerApp[];
  /** Library package name → its directory, relative to the root. */
  dirs: Map<string, string>;
  /** Library package name → its workspace dependencies. */
  deps: Map<string, string[]>;
  /** App directory → its workspace dependencies. */
  appDeps: Map<string, string[]>;
  /** Workspace dependencies of the sites built into every Worker's assets. */
  siteDeps: string[];
}

/**
 * Shared build inputs for every Worker: the pages, the lockfile and root config, the env schema
 * varlock reads at deploy time, and the deploy workflow itself.
 */
export const ROOT_INPUTS = [
  "www/",
  "bun.lock",
  "package.json",
  "vite.config.ts",
  "tsconfig.json",
  ".env.schema",
  ".github/workflows/deploy.yml",
];

/**
 * The Workers of the Beeper rollout. The three new ones are held until all three exist. slack22linear
 * is never held: its config leaves its bindings to them out until the Slack receiver is released.
 */
export const connectedBeeperApps = new Set([
  "beeper-inbox",
  "beeper-to-slack",
  "slack22grokbot",
  "slack22linear",
]);

/** Files in a package that never reach a build: docs and tests. */
const NOT_BUILT = /(\.md$|\/__tests__\/)/;

function packageDirs(root: string, dir: string): string[] {
  const out: string[] = [];
  const full = join(root, dir);
  if (!existsSync(full)) return out;
  if (existsSync(join(full, "package.json"))) out.push(dir);
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === "node_modules" ||
      entry.name.startsWith(".") ||
      entry.name === "__tests__"
    )
      continue;
    out.push(...packageDirs(root, `${dir}/${entry.name}`));
  }
  return out;
}

/** Reads the library graph and the dependencies of the app and site entrypoints. */
export function readWorkspace(root: string): Workspace {
  const dirs = new Map<string, string>();
  const deps = new Map<string, string[]>();
  const appDeps = new Map<string, string[]>();
  const siteDeps: string[] = [];
  for (const dir of [
    ...packageDirs(root, "packages"),
    ...packageDirs(root, "apps"),
    ...packageDirs(root, "www"),
  ]) {
    const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    if (!manifest.name) continue;
    const dependencies = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })
      .filter(([, range]) => range.startsWith("workspace:"))
      .map(([name]) => name);
    if (dir.startsWith("www/")) {
      siteDeps.push(...dependencies);
    } else if (dir.startsWith("apps/")) {
      appDeps.set(dir, dependencies);
    } else {
      dirs.set(manifest.name, dir);
      deps.set(manifest.name, dependencies);
    }
  }
  const workers = [...appDeps.keys()]
    .filter((dir) => existsSync(join(root, dir, "cloudflare.config.ts")))
    .map((dir) => ({ app: dir.slice("apps/".length), dir }))
    .sort((a, b) => a.app.localeCompare(b.app));
  return { workers, dirs, deps, appDeps, siteDeps };
}

/** The Worker app and the libraries reached by its code or by the sites built into its assets. */
export function workerInputs(workspace: Workspace, worker: WorkerApp): string[] {
  const seen = new Set<string>();
  const stack = [...(workspace.appDeps.get(worker.dir) ?? []), ...workspace.siteDeps];
  while (stack.length) {
    const name = stack.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    stack.push(...(workspace.deps.get(name) ?? []));
  }
  const dirs = [...seen]
    .map((name) => workspace.dirs.get(name))
    .filter((dir): dir is string => Boolean(dir));
  return [...new Set([worker.dir, ...dirs])].sort();
}

/** The Workers that `changed` (paths relative to the root) can affect. */
export function affectedWorkers(workspace: Workspace, changed: readonly string[]): string[] {
  const out: string[] = [];
  for (const worker of workspace.workers) {
    const inputs = workerInputs(workspace, worker).map((dir) => `${dir}/`);
    const hit = changed.some(
      (file) =>
        (file === "beeper-sites.vite.config.mjs" &&
          (worker.app === "beeper-inbox" || worker.app === "slack22grokbot")) ||
        (!NOT_BUILT.test(file) && inputs.some((dir) => file.startsWith(dir))) ||
        ROOT_INPUTS.some((input) =>
          input.endsWith("/") ? file.startsWith(input) : file === input,
        ),
    );
    if (hit) out.push(worker.app);
  }
  return out;
}
