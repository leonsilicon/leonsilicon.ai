/**
 * Files that pass between this host and the agent.
 *
 * The agent works in a container that has one folder of the host: its group's (`groups/<folder>`),
 * as `/workspace/agent`. On Paperclip the plugin and the agent shared a disk, so a path of one was
 * a path of the other. Here every file the agent is handed (a Slack attachment, a long prompt, a
 * download) goes under `<group folder>/leon-files` and is named by the path the agent has for it,
 * and a path the agent names is looked up the other way, in its own folder only: nothing else of
 * the host can be read or sent through a tool.
 */
import { randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";

export const AGENT_HOME = "/workspace/agent";
export const FILES_DIR = "leon-files";
/** Downloads are the agent's to use for its task, and are not kept after this. */
const KEPT_MS = 14 * 86_400_000;
const MAX_BYTES = 1024 * 1024 * 1024;

export class AgentFiles {
  /** The group's folder on the host. */
  readonly home: string;
  /** Where files for the agent go. */
  readonly dir: string;
  private readonly seenAt: string;

  constructor(groupDir: string, seenAt = AGENT_HOME) {
    this.home = path.resolve(groupDir);
    this.dir = path.join(this.home, FILES_DIR);
    this.seenAt = seenAt;
  }

  /** The agent's path of a file in its folder. Any other path is left as it is. */
  toAgent(file: string): string {
    const inside = path.relative(this.home, path.resolve(file));
    if (inside.startsWith("..") || path.isAbsolute(inside)) return file;
    return path.posix.join(this.seenAt, ...inside.split(path.sep));
  }

  /** The host's path of a file the agent names. Throws unless it is a file in the agent's folder. */
  async toHost(file: string): Promise<string> {
    const named = path.posix.normalize(
      path.posix.isAbsolute(file) ? file : path.posix.join(this.seenAt, file),
    );
    const refuse = () =>
      new Error(
        `Only a file under ${this.seenAt} can be sent: copy ${file} there first, for example to ${this.seenAt}/${path.posix.basename(named)}`,
      );
    if (!named.startsWith(`${this.seenAt}/`)) throw refuse();
    const there = path.join(this.home, named.slice(this.seenAt.length + 1));
    let real: string;
    try {
      real = await realpath(there);
    } catch {
      throw new Error(`There is no file ${file}`);
    }
    // A link in the folder can lead out of it.
    if (!real.startsWith(`${await realpath(this.home)}${path.sep}`)) throw refuse();
    if (!(await lstat(real)).isFile()) throw new Error(`${file} is not a file`);
    return real;
  }

  /** A new folder of its own for one download, under `kind`. */
  folder(kind: string): Promise<string> {
    return this.ensure(path.join(this.dir, kind, randomBytes(8).toString("hex")));
  }

  /**
   * Make a folder below the agent's, part by part. None is taken that is a link: the agent can
   * write there, and one it made would lead this process's files anywhere on the host.
   */
  async ensure(dir: string): Promise<string> {
    let at = this.home;
    for (const part of path.relative(this.home, dir).split(path.sep)) {
      at = path.join(at, part);
      await mkdir(at, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
      if (!(await lstat(at)).isDirectory()) throw new Error(`${at} is not a folder`);
    }
    return dir;
  }

  /** Give the agent a copy of a file of the host. Returns the agent's path of it. */
  async give(file: string, kind: string): Promise<string> {
    const copy = path.join(await this.folder(kind), path.basename(file));
    await copyFile(file, copy);
    return this.toAgent(copy);
  }

  /** Remove the downloads of `kinds` that are old, then the oldest while all are over the limit. */
  async prune(kinds: string[], now = Date.now()): Promise<void> {
    const files: { file: string; at: number; size: number }[] = [];
    if (!(await isFolder(this.dir))) return;
    for (const kind of kinds) {
      const root = path.join(this.dir, kind);
      if (!(await isFolder(root))) continue;
      for (const folder of await readdir(root, { withFileTypes: true })) {
        if (!folder.isDirectory()) continue;
        const dir = path.join(root, folder.name);
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const file = path.join(dir, entry.name);
          const info = await lstat(file).catch(() => null);
          if (info) files.push({ file, at: info.mtimeMs, size: info.size });
        }
      }
    }
    files.sort((a, b) => a.at - b.at);
    let total = files.reduce((sum, { size }) => sum + size, 0);
    for (const { file, at, size } of files) {
      if (at >= now - KEPT_MS && total <= MAX_BYTES) break;
      await rm(file, { force: true }).catch(() => {});
      await rmdir(path.dirname(file)).catch(() => {});
      total -= size;
    }
  }
}

async function isFolder(dir: string): Promise<boolean> {
  return (await lstat(dir).catch(() => null))?.isDirectory() ?? false;
}

/** The kinds of download that are pruned here. Slack's attachments have a store of their own. */
export const DOWNLOAD_KINDS = ["gmail", "beeper", "muse"];
