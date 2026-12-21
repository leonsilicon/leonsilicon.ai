/**
 * What the Paperclip watchdog did for the outside monitor (apps/paperclip-watchdog), done from
 * NanoClaw's host:
 *
 * - every two minutes a report to `<monitor>/beat`: the problems it sees, by key, and whether it is
 *   paused. The monitor tells Leon when the reports stop, which is how he learns the VM is down;
 * - once a day, at 09:20 UTC, a backup set to `<monitor>/backups` (backup-store.ts), sent in parts
 *   with their SHA-256, then declared complete.
 *
 * The monitor watches one host. Both stay off until `LEON_MONITOR_TOKEN` is set, which is done when
 * Paperclip stops.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, writeFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

type Log = (level: "info" | "warn" | "error", message: string) => void;

export const BEAT_MS = 2 * 60_000;
const BACKUP_HOUR_UTC = 9;
const BACKUP_MINUTE_UTC = 20;
const PART_BYTES = 16 * 1024 * 1024;
/** A set larger than this is not sent: something large and new is in what it holds. */
const MAX_SET_BYTES = 600 * 1024 * 1024;
/** How long a database's read lock is waited for before it is copied as it lies. */
const LOCK_WAIT_MS = 5_000;
/** The longest one step (an archive, the snapshots, a dump) may take. All of them take seconds. */
const STEP_MS = 15 * 60_000;
/** A backup that failed is made again this much later, this many times, before the next day's. */
const RETRY_BACKUP_MS = 60 * 60_000;
const BACKUP_RETRIES = 3;

/**
 * Everything that opens a live database, run as a process of its own. NanoClaw holds its databases
 * open in this one, and when a process closes any descriptor of a file, POSIX drops all the locks
 * it has on it: opening `v2.db` here to look at it, or to copy it, would let another process write
 * under NanoClaw's transaction.
 *
 * It reads a job from stdin and answers with a list of paths: of `find`, the files that are SQLite
 * databases; of `copy`, the databases SQLite did not copy. A copy is made in one step, under one
 * read lock: in steps, SQLite starts over whenever another process writes, and beeperd writes while
 * it syncs, so the copy never ended. A database its owner holds locked would keep it waiting for
 * ever, so a read that cannot get its lock in time throws first.
 */
const SQLITE_CHILD = `
const fs = require("node:fs"), path = require("node:path");
const job = JSON.parse(fs.readFileSync(0, "utf8"));
const answer = [];
const find = () => {
  const magic = Buffer.from("SQLite format 3\\0", "latin1"), head = Buffer.alloc(magic.length);
  for (const file of job.files) {
    let fd;
    try {
      fd = fs.openSync(path.join(job.home, file), "r");
      if (fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(magic)) answer.push(file);
    } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  }
};
const copy = async () => {
  const { DatabaseSync, backup } = require("node:sqlite");
  for (const file of job.files) {
    const target = path.join(job.root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let source;
    try {
      source = new DatabaseSync(path.join(job.home, file), { readOnly: true, timeout: job.lockWaitMs });
      source.prepare("SELECT count(*) FROM sqlite_master").get();
      await backup(source, target, { rate: 1000000000 });
    } catch { answer.push(file); fs.rmSync(target, { force: true }); } finally { source?.close(); }
  }
};
Promise.resolve(job.root ? copy() : find()).then(() => fs.writeFileSync(job.answer, JSON.stringify(answer)));
`;

async function sqliteChild(
  workDir: string,
  job: { home: string; files: string[]; root?: string },
): Promise<string[]> {
  if (!job.files.length) return [];
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const answer = path.join(workDir, `sqlite-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    const { code, stderr } = await run(process.execPath, ["--no-warnings", "-e", SQLITE_CHILD], {
      input: JSON.stringify({ ...job, answer, lockWaitMs: LOCK_WAIT_MS }),
    });
    if (code !== 0) throw new Error(`the databases could not be read: ${stderr.slice(0, 300)}`);
    return JSON.parse(await readFile(answer, "utf8")) as string[];
  } finally {
    await rm(answer, { force: true });
  }
}

/** What goes in a set, and from where. Paths are relative to `home`. */
export interface BackupPlan {
  home: string;
  /** Archived as files.tar.gz, without SQLite databases (in databases.tar.gz) or `exclude`. */
  trees: string[];
  /** Matched against each entry's path below `home`; `*` stays within one part. */
  exclude: string[];
  /** Archived as host.tar.gz: what the host adds around NanoClaw. Missing ones are skipped. */
  hostPaths: string[];
  /** OneCLI's vault: a Postgres container to dump and a Docker volume to archive. */
  onecli?: { postgresContainer: string; user: string; database: string; dataVolume: string };
}

export function defaultBackupPlan(home = os.homedir()): BackupPlan {
  return {
    home,
    // ~/leon holds Leon's data and the daemons moved from Paperclip (beeperd, muse-gadget,
    // orca-device, orca-server, kvm-pilot, cronometer), each with its state; /paperclip is a link to it.
    trees: ["nanoclaw/data", "nanoclaw/groups", "nanoclaw/templates", "nanoclaw/.env", "leon"],
    exclude: [
      "**/node_modules",
      "**/.venv",
      "**/__pycache__",
      "**/.cache",
      // Codex's own downloads and caches, which it fetches again.
      "**/.codex-shared/tmp",
      "**/.codex-shared/.tmp",
      "**/.codex-shared/plugins",
      "**/.codex-shared/cache",
      "**/.codex-shared/models_cache.json",
      "**/.codex/tmp",
      "**/.codex/.tmp",
      "**/.codex/plugins",
      "**/.codex/cache",
      "**/.codex/models_cache.json",
      // Lock files, which hold no state; some are SQLite databases their owner keeps locked.
      "**/*.lock",
      // The scratch files of a backup being made.
      "leon/data/backup-work",
      // What tools and Slack handed the agent, which its source still has.
      "nanoclaw/groups/*/leon-files",
      "leon/data/slack-images",
      "leon/data/gmail-downloads",
      "leon/data/paperclip22muse/files",
      // Programs, downloads and logs the daemons' installs put back, as backup.py left them out.
      "leon/.local",
      "leon/beeperd/bin",
      "leon/beeperd/releases",
      "leon/beeperd/logs",
      "leon/beeperd/downloads",
      "leon/muse-gadget/sdk",
      "leon/muse-gadget/muse-mcp",
      "leon/muse-gadget/bin",
      "leon/orca-device/runtimes",
      "leon/orca-device/releases",
      "leon/orca-device/bundle",
      "leon/orca-device/bundle.prev",
      "leon/orca-device/app",
      "leon/orca-device/app.prev",
      "leon/orca-device/logs",
      "leon/orca-device/tailscale/bin",
      "leon/orca-server/releases",
      "leon/orca-server/current",
      "leon/orca-server/bin",
      "leon/orca-server/logs",
    ],
    // .config/orca is the agent's Orca CLI's pairings (Mac mini, MacBook, Paperclip).
    hostPaths: [
      ".config/systemd/user",
      ".config/orca",
      ".onecli",
      ".ssh/authorized_keys",
      ".gitconfig",
    ],
    onecli: {
      postgresContainer: "onecli-postgres-1",
      user: "onecli",
      database: "onecli",
      dataVolume: "onecli_app-data",
    },
  };
}

export interface MonitorOptions {
  /** The monitor's origin, e.g. https://paperclip-watchdog.leonsilicon.ai */
  url: string;
  token: string;
  /** Where backup.json (how the last backup went) and the scratch files go. */
  dataDir: string;
  log: Log;
  /** The problems to report now, by key. */
  problems: () => Promise<string[]> | string[];
  plan?: BackupPlan;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface BackupResult {
  at: number;
  ok: boolean;
  set?: string;
  bytes?: number;
  parts?: number;
  error?: string;
  seconds?: number;
}

/** The backup set's name: the minute it was made, in UTC (backup-store.ts reads it back). */
export function setName(now: number): string {
  const iso = new Date(now).toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

/** When the next daily backup is due, after `now`. */
export function nextBackupAt(now: number): number {
  const due = new Date(now);
  due.setUTCHours(BACKUP_HOUR_UTC, BACKUP_MINUTE_UTC, 0, 0);
  if (due.getTime() <= now) due.setUTCDate(due.getUTCDate() + 1);
  return due.getTime();
}

function globToRegExp(pattern: string): RegExp {
  const deep = pattern.startsWith("**/");
  const body = (deep ? pattern.slice(3) : pattern)
    .split("/")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*"))
    .join("/");
  return new RegExp(`^${deep ? "(?:.*/)?" : ""}${body}$`);
}

/** Whether a path below `home` is left out, by itself or by a folder it is in. */
export function excluded(relative: string, patterns: string[]): boolean {
  const tests = patterns.map(globToRegExp);
  const parts = relative.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    if (tests.some((test) => test.test(prefix))) return true;
  }
  return false;
}

const SQLITE_SIDE = /-(?:wal|shm|journal)$/;

/** Every file below the trees, as paths relative to `home`, split into databases and the rest. */
export async function collect(
  plan: BackupPlan,
  workDir = os.tmpdir(),
): Promise<{ files: string[]; databases: string[]; sideFiles: string[] }> {
  const plain: string[] = [];
  const links = new Set<string>();
  const sideFiles: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    if (excluded(relative, plan.exclude)) return;
    const full = path.join(plan.home, relative);
    const info = await lstat(full).catch(() => null);
    if (!info) return;
    if (info.isDirectory()) {
      const names = await readdir(full).catch(() => [] as string[]);
      for (const name of names.sort()) await visit(`${relative}/${name}`);
      return;
    }
    if (!info.isFile() && !info.isSymbolicLink()) return;
    if (info.isFile() && SQLITE_SIDE.test(relative)) sideFiles.push(relative);
    else {
      plain.push(relative);
      if (info.isSymbolicLink()) links.add(relative);
    }
  };
  for (const tree of plan.trees) await visit(tree);
  const databases = await sqliteChild(workDir, {
    home: plan.home,
    files: plain.filter((file) => !links.has(file)),
  });
  const found = new Set(databases);
  const files = plain.filter((file) => !found.has(file));
  // A -wal or -journal beside a database is in its snapshot; one with no database beside it is kept.
  const dbs = new Set(databases);
  for (const side of sideFiles) if (!dbs.has(side.replace(SQLITE_SIDE, ""))) files.push(side);
  return { files, databases, sideFiles };
}

function run(
  command: string,
  args: string[],
  options: { stdout?: NodeJS.WritableStream; input?: string } = {},
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [
        options.input === undefined ? "ignore" : "pipe",
        options.stdout ? "pipe" : "ignore",
        "pipe",
      ],
      timeout: STEP_MS,
      killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    const piped =
      options.stdout && child.stdout ? pipeline(child.stdout, options.stdout) : Promise.resolve();
    // Heard below, once the process has ended; until then it is no unhandled rejection.
    piped.catch(() => {});
    child.on("error", reject);
    // A process that ended before it read its input is told of by its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
    child.on("close", (code, signal) => {
      piped.then(
        () =>
          resolve({
            // Never taken for GNU tar's 1, "a file changed": what was killed is not whole.
            code: code ?? 128,
            stderr: `${signal ? `ended by ${signal}. ` : ""}${stderr.trim()}`,
          }),
        (err: unknown) => reject(err),
      );
    });
  });
}

/** tar of the paths listed, relative to `cwd`, gzipped into `target`. */
async function tarList(cwd: string, list: string[], target: string): Promise<void> {
  const listFile = `${target}.list`;
  await writeFile(listFile, list.map((entry) => `${entry}\n`).join(""));
  try {
    const { code, stderr } = await run("tar", [
      "-czf",
      target,
      "-C",
      cwd,
      "--no-recursion",
      // GNU tar's: a file removed since it was listed is skipped. BSD tar has no such option.
      ...(process.platform === "linux" ? ["--ignore-failed-read"] : []),
      "-T",
      listFile,
    ]);
    // GNU tar exits 1 when a file changed while it was read; the archive is still whole.
    if (code > 1) throw new Error(`tar exited ${code}: ${stderr.slice(0, 300)}`);
  } finally {
    await rm(listFile, { force: true });
  }
}

/** A consistent copy of each SQLite database, through SQLite, archived as databases.tar.gz. */
async function snapshotDatabases(
  plan: BackupPlan,
  databases: string[],
  work: string,
  target: string,
): Promise<string[]> {
  const root = path.join(work, "databases");
  await mkdir(root, { recursive: true });
  const refused = await sqliteChild(work, { home: plan.home, files: databases, root });
  const without = new Set(refused);
  const taken = databases.filter((file) => !without.has(file));
  // One SQLite would not copy goes in as it lies, and is named in the manifest.
  await tarList(root, taken, target);
  return refused;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

export class BackupError extends Error {}

interface Sent {
  name: string;
  bytes: number;
  sha256: string;
}

async function call(
  fetcher: typeof fetch,
  token: string,
  method: string,
  url: string,
  body: Buffer | string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
    try {
      const response = await fetcher(url, {
        method,
        body: typeof body === "string" ? body : new Uint8Array(body),
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": "nanoclaw-leon/1.0",
          ...headers,
        },
        signal: AbortSignal.timeout(300_000),
      });
      const text = await response.text();
      if (response.ok) {
        try {
          const parsed = JSON.parse(text) as unknown;
          return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        } catch {
          return {};
        }
      }
      last = `HTTP ${response.status} ${text.slice(0, 300)}`.trim();
      // The store's own refusals do not change on a second try.
      if ([400, 401, 404, 409, 411, 413, 507].includes(response.status)) break;
    } catch (err) {
      last = `unreachable: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  throw new BackupError(
    `The offsite store refused ${method} ${new URL(url).pathname}: ${last.slice(0, 200)}`,
  );
}

/**
 * Makes the set's files in a scratch folder and, given a store, sends them. Returns the manifest.
 * Without one it only makes them, for a dry run.
 */
export async function backUp(options: {
  plan: BackupPlan;
  workDir: string;
  now: number;
  store?: { url: string; token: string; fetch?: typeof fetch };
  partBytes?: number;
  maxBytes?: number;
}): Promise<Record<string, unknown> & { set: string; bytes: number; files: Sent[] }> {
  const { plan, workDir, now } = options;
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  try {
    const made: [string, string][] = [];
    const facts: Record<string, Record<string, unknown>> = {};

    const { files, databases, sideFiles } = await collect(plan, workDir);
    const filesTar = path.join(workDir, "files.tar.gz");
    await tarList(plan.home, files, filesTar);
    made.push(["files.tar.gz", filesTar]);
    facts["files.tar.gz"] = { trees: plan.trees, excluded: plan.exclude, entries: files.length };

    const dbTar = path.join(workDir, "databases.tar.gz");
    const refused = await snapshotDatabases(plan, databases, workDir, dbTar);
    made.push(["databases.tar.gz", dbTar]);
    facts["databases.tar.gz"] = { databases: databases.length, sqliteRefused: refused };
    if (refused.length) {
      const rawTar = path.join(workDir, "databases-raw.tar.gz");
      // With what SQLite keeps beside each: its latest writes may be there only.
      const beside = sideFiles.filter((side) => refused.includes(side.replace(SQLITE_SIDE, "")));
      await tarList(plan.home, [...refused, ...beside], rawTar);
      made.push(["databases-raw.tar.gz", rawTar]);
    }

    const hostList = plan.hostPaths.filter((entry) => existsSync(path.join(plan.home, entry)));
    const hostTar = path.join(workDir, "host.tar.gz");
    const hostFiles: string[] = [];
    for (const entry of hostList) {
      const found = await collect({ ...plan, trees: [entry], exclude: [] }, workDir);
      hostFiles.push(...found.files, ...found.databases, ...found.sideFiles);
    }
    await tarList(plan.home, hostFiles, hostTar);
    made.push(["host.tar.gz", hostTar]);
    facts["host.tar.gz"] = { paths: hostList };

    if (plan.onecli) {
      const { postgresContainer, user, database, dataVolume } = plan.onecli;
      const dump = path.join(workDir, "onecli.sql.gz");
      const gzip = createGzip();
      const sink = createWriteStream(dump, { mode: 0o600 });
      const written = pipeline(gzip, sink);
      written.catch(() => {});
      const dumped = await run(
        "docker",
        ["exec", postgresContainer, "pg_dump", "-U", user, "--no-owner", database],
        { stdout: gzip },
      );
      await written;
      if (dumped.code !== 0)
        throw new BackupError(`OneCLI's database did not dump: ${dumped.stderr.slice(0, 200)}`);
      made.push(["onecli.sql.gz", dump]);
      const volumeTar = path.join(workDir, "onecli-data.tar.gz");
      const sinkVolume = createWriteStream(volumeTar, { mode: 0o600 });
      const archived = await run(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${dataVolume}:/data:ro`,
          "alpine",
          "tar",
          "-czf",
          "-",
          "-C",
          "/data",
          ".",
        ],
        { stdout: sinkVolume },
      );
      if (archived.code !== 0)
        throw new BackupError(
          `OneCLI's data volume did not archive: ${archived.stderr.slice(0, 200)}`,
        );
      made.push(["onecli-data.tar.gz", volumeTar]);
      facts["onecli.sql.gz"] = { container: postgresContainer, database };
      facts["onecli-data.tar.gz"] = { volume: dataVolume };
    }

    let total = 0;
    const whole: Record<string, Record<string, unknown>> = {};
    for (const [name, file] of made) {
      const bytes = (await stat(file)).size;
      total += bytes;
      whole[name] = { bytes, sha256: await sha256File(file), ...facts[name] };
    }
    const maxBytes = options.maxBytes ?? MAX_SET_BYTES;
    if (total > maxBytes) {
      const sizes = made
        .map(([name]) => `${name} (${Math.round(Number(whole[name]!.bytes) / 1024 / 1024)} MB)`)
        .join(", ");
      throw new BackupError(
        `The backup set is ${Math.round(total / 1024 / 1024)} MB, over the limit of ` +
          `${Math.round(maxBytes / 1024 / 1024)} MB: ${sizes}.`,
      );
    }

    const set = setName(now);
    const manifest: Record<string, unknown> & { set: string; bytes: number; files: Sent[] } = {
      set,
      made: new Date(now).toISOString(),
      host: os.hostname(),
      restore: "apps/nanoclaw-leon/README.md, Offsite backup",
      whole,
      files: [],
      bytes: total,
    };
    const store = options.store;
    if (!store) return manifest;
    const fetcher = store.fetch ?? fetch;
    const base = store.url.replace(/\/+$/, "");
    const partBytes = options.partBytes ?? PART_BYTES;
    for (const [name, file] of made) {
      const handle = await open(file, "r");
      try {
        for (let index = 0; ; index++) {
          const buffer = Buffer.alloc(partBytes);
          const { bytesRead } = await handle.read(buffer, 0, partBytes, index * partBytes);
          if (bytesRead === 0 && index > 0) break;
          const data = buffer.subarray(0, bytesRead);
          const part = `${name}.${String(index).padStart(3, "0")}`;
          const sha256 = createHash("sha256").update(data).digest("hex");
          await call(fetcher, store.token, "PUT", `${base}/${set}/${part}`, data, {
            "Content-Type": "application/octet-stream",
            "X-Sha256": sha256,
          });
          manifest.files.push({ name: part, bytes: data.length, sha256 });
          if (bytesRead < partBytes) break;
        }
      } finally {
        await handle.close();
      }
    }
    manifest.store = await call(
      fetcher,
      store.token,
      "POST",
      `${base}/${set}/complete`,
      JSON.stringify(manifest),
      { "Content-Type": "application/json" },
    );
    return manifest;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** The heartbeat and the daily backup, as one service of the host module. */
export class OutsideMonitor {
  private readonly opts: MonitorOptions;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private beatTimer: NodeJS.Timeout | null = null;
  private backupTimer: NodeJS.Timeout | null = null;
  private backingUp: Promise<BackupResult> | null = null;
  private lastBeat: { at: number; ok: boolean; detail: string } | null = null;
  private stopped = false;

  constructor(opts: MonitorOptions) {
    this.opts = opts;
    this.fetcher = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private get resultFile(): string {
    return path.join(this.opts.dataDir, "backup.json");
  }

  async lastBackup(): Promise<BackupResult | null> {
    try {
      return JSON.parse(await readFile(this.resultFile, "utf8")) as BackupResult;
    } catch {
      return null;
    }
  }

  /** The keys of what is wrong here, for the report: the caller's, and a backup that failed. */
  async problems(): Promise<string[]> {
    const own = [...(await this.opts.problems())];
    const last = await this.lastBackup();
    if (last && !last.ok) own.push("backup");
    return own;
  }

  async report(): Promise<boolean> {
    let body: string;
    try {
      body = JSON.stringify({
        problems: await this.problems(),
        paused: existsSync(path.join(this.opts.dataDir, "paused")),
        unsent: null,
        failed: "",
      });
    } catch (err) {
      body = JSON.stringify({ failed: err instanceof Error ? err.message : String(err) });
    }
    try {
      const response = await this.fetcher(`${this.opts.url.replace(/\/+$/, "")}/beat`, {
        method: "POST",
        body,
        headers: { Authorization: `Bearer ${this.opts.token}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      this.lastBeat = { at: this.now(), ok: response.ok, detail: `HTTP ${response.status}` };
      if (!response.ok)
        this.opts.log("warn", `outside monitor: the report got HTTP ${response.status}`);
      return response.ok;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.lastBeat = { at: this.now(), ok: false, detail };
      this.opts.log("warn", `outside monitor: the report did not go: ${detail}`);
      return false;
    }
  }

  /** Makes and sends a set now, unless one is being sent. Records how it went in backup.json. */
  backup(): Promise<BackupResult> {
    this.backingUp ??= this.runBackup().finally(() => {
      this.backingUp = null;
    });
    return this.backingUp;
  }

  private async runBackup(): Promise<BackupResult> {
    const started = this.now();
    const result: BackupResult = { at: started, ok: false };
    try {
      const manifest = await backUp({
        plan: this.opts.plan ?? defaultBackupPlan(),
        workDir: path.join(this.opts.dataDir, "backup-work"),
        now: started,
        store: {
          url: `${this.opts.url.replace(/\/+$/, "")}/backups`,
          token: this.opts.token,
          fetch: this.fetcher,
        },
      });
      const { sqliteRefused } = (manifest.whole as Record<string, { sqliteRefused?: string[] }>)[
        "databases.tar.gz"
      ]!;
      if (sqliteRefused?.length) {
        this.opts.log(
          "warn",
          `outside monitor: SQLite did not copy ${sqliteRefused.join(", ")}; sent as they lay`,
        );
      }
      Object.assign(result, {
        ok: true,
        set: manifest.set,
        bytes: manifest.bytes,
        parts: manifest.files.length,
      });
      this.opts.log(
        "info",
        `outside monitor: sent backup ${manifest.set}, ${Math.round(manifest.bytes / 1024 / 1024)} MB in ${manifest.files.length} parts`,
      );
    } catch (err) {
      result.error =
        err instanceof BackupError
          ? err.message
          : `The backup stopped on an error: ${err instanceof Error ? err.message : String(err)}`.slice(
              0,
              400,
            );
      this.opts.log("error", `outside monitor: no backup sent: ${result.error}`);
    }
    result.seconds = Math.round((this.now() - started) / 1000);
    await writeFile(this.resultFile, JSON.stringify(result, null, 1), { mode: 0o600 }).catch(
      () => {},
    );
    return result;
  }

  status(): Record<string, unknown> {
    return { url: this.opts.url, lastBeat: this.lastBeat };
  }

  start(): void {
    void this.report();
    this.beatTimer = setInterval(() => void this.report(), BEAT_MS);
    this.beatTimer.unref();
    this.scheduleBackup();
  }

  private scheduleBackup(failed = 0): void {
    if (this.stopped) return;
    const daily = nextBackupAt(this.now()) - this.now();
    const wait = Math.max(
      1_000,
      failed > 0 && failed <= BACKUP_RETRIES ? Math.min(RETRY_BACKUP_MS, daily) : daily,
    );
    this.backupTimer = setTimeout(() => {
      void this.backup().then(
        ({ ok }) => this.scheduleBackup(ok ? 0 : failed + 1),
        () => this.scheduleBackup(failed + 1),
      );
    }, wait);
    this.backupTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.backupTimer) clearTimeout(this.backupTimer);
  }
}
