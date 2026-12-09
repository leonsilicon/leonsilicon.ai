/**
 * The images and other files of a Slack conversation, kept where the agent can open them again.
 *
 * A turn gives the agent the local paths of what was attached to its message. The agent's
 * session remembers a path, not the content: a later message of the same conversation ("now write
 * it out in full") is answered by a new run, which has to open the file again. So a conversation's
 * attachments stay on disk after their turn, in the plugin's data directory (which outlives a
 * restart of the container), and each later turn of the conversation is told where they are.
 *
 * They are removed after two weeks, and the oldest go first when all of them together pass a
 * size limit, so the disk the gateway's own record is on cannot fill up with them.
 *
 * Layout: `<data>/slack-images/<conversation>/<message time>/`, holding `image-<n>.<extension>`
 * for an image and `file-<n>-<its name>` for any other file. The directory keeps the name it had
 * when it held images only: what is in it on a server stays where a turn was told it is. Beside
 * them, `kept.json` says which of Slack's files each one is, so a message that is taken up again
 * (it waited behind a run, or the worker was restarted) fetches nothing it already has.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const SLACK_IMAGES_DIR = "slack-images";
export const SLACK_IMAGES_KEPT_MS = 14 * 86_400_000;
export const SLACK_IMAGES_MAX_BYTES = 1024 * 1024 * 1024;
/** How many earlier images and files a turn is told of: the newest. */
export const EARLIER_IMAGES_TOLD = 12;
/** The longest a kept file's own name may be, after `file-<n>-`: in characters, and in bytes. */
const FILE_NAME_LENGTH = 80;
const FILE_NAME_BYTES = 200;

export interface KeptImage {
  path: string;
  /** The Slack time of the message whose turn kept it. */
  ts: string;
  /** An image, which the agent looks at, or any other file, which it reads. */
  kind: "image" | "file";
}

/** A file a message's own turn kept before. */
export interface OwnKept {
  path: string;
  kind: "image" | "file";
  size: number;
}

interface KeptFile {
  path: string;
  modified: number;
  size: number;
}

/** The list, in a message's directory, of which of Slack's files each kept file is. */
const KEPT_LIST = "kept.json";
const SLACK_FILE_ID = /^F[A-Z0-9]+$/;
/**
 * How often a file is tried when a directory it needs is gone: a clean-up that runs beside it
 * takes a directory that is still empty, the message's and then the conversation's.
 */
const WRITE_TRIES = 5;

const IMAGE_NAME = /^image-(\d+)\.[a-z0-9]+$/i;
const FILE_NAME = /^file-(\d+)-[^/\\]+$/;

/**
 * A file's own name as part of a name on this disk: its last path segment, with every character
 * that is not a letter, a digit, a dot, a dash or an underscore replaced, no dot at its start
 * (so it is neither hidden nor a way up), and cut to a length that keeps its extension.
 */
export function safeFileName(name: string): string {
  const whole = name.split(/[/\\]/).at(-1) ?? "";
  // A name of any length is cut first: what is kept of it is far shorter, and the work on it
  // must stay small. Its extension is at its end, which a cut would lose, so the cut is made
  // before that. A character cut in two by this is replaced below like any other.
  const ending = /\.[\p{L}\p{N}]{1,10}$/u.exec(whole.slice(-11))?.[0] ?? "";
  const last =
    whole.length > 4 * FILE_NAME_LENGTH
      ? `${whole.slice(0, 4 * FILE_NAME_LENGTH - ending.length)}${ending}`
      : whole;
  const cleaned = last
    .normalize("NFKC")
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "");
  if (!cleaned) return "attachment";
  const extension = /\.[\p{L}\p{N}]{1,10}$/u.exec(cleaned)?.[0] ?? "";
  // By code point, so no character is cut in two.
  const stem = Array.from(cleaned.slice(0, cleaned.length - extension.length));
  const fits = (): boolean => {
    const whole = `${stem.join("")}${extension}`;
    return (
      stem.length + extension.length <= FILE_NAME_LENGTH &&
      Buffer.byteLength(whole) <= FILE_NAME_BYTES
    );
  };
  while (stem.length > 1 && !fits()) stem.pop();
  return `${stem.join("")}${extension}`.replace(/^[._]+/, "") || "attachment";
}

/**
 * The names in a directory of the store that are what the store itself puts there: directories
 * when `directories`, files otherwise. A link is neither, so nothing is read or removed through
 * one that leads out of the store.
 */
async function names(dir: string, directories: boolean): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => (directories ? entry.isDirectory() : entry.isFile()))
    .map((entry) => entry.name);
}

/** Whether a path is a directory of its own, and not a link to one. */
async function ownDirectory(dir: string): Promise<boolean> {
  return (await lstat(dir).catch(() => null))?.isDirectory() ?? false;
}

/** Writes a file that is not there yet, and refuses anything that stands in its place. */
const WRITE_NEW_FILE =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export class SlackImages {
  private readonly root: string;
  private readonly keptMs: number;
  private readonly maxBytes: number;
  private forgetting: Promise<void> | null = null;

  constructor(dataDir: string, opts: { keptMs?: number; maxBytes?: number } = {}) {
    this.root = path.join(dataDir, SLACK_IMAGES_DIR);
    this.keptMs = opts.keptMs ?? SLACK_IMAGES_KEPT_MS;
    this.maxBytes = opts.maxBytes ?? SLACK_IMAGES_MAX_BYTES;
  }

  /** A conversation's directory. Its name says nothing of the channel. */
  private dirOf(convKey: string): string {
    return path.join(this.root, createHash("sha256").update(convKey).digest("hex").slice(0, 32));
  }

  /** The directory of a turn's images in its conversation's: its message's Slack time. */
  private static turnDir(ts: string): string {
    return ts.replaceAll(/[^\d.]/g, "_").replace(/^\.+/, "_") || "_";
  }

  /**
   * Keep an image of a turn and return its path. A turn that is sent again writes over what it
   * kept before, under the same names. `id` is Slack's ID of the file, when it has one.
   */
  async keep(
    convKey: string,
    ts: string,
    index: number,
    extension: string,
    bytes: Uint8Array,
    id?: string | null,
  ): Promise<string> {
    const safeExtension = /^[a-z0-9]{1,8}$/i.test(extension) ? extension : "bin";
    return this.write(convKey, ts, `image-${index}.${safeExtension}`, bytes, id);
  }

  /**
   * Keep a file of a turn that is not an image, under its own name made safe, and return its
   * path. The number keeps two files of one message apart when their names are the same.
   */
  async keepFile(
    convKey: string,
    ts: string,
    index: number,
    name: string,
    bytes: Uint8Array,
    id?: string | null,
  ): Promise<string> {
    return this.write(convKey, ts, `file-${index}-${safeFileName(name)}`, bytes, id);
  }

  private async write(
    convKey: string,
    ts: string,
    name: string,
    bytes: Uint8Array,
    id?: string | null,
  ): Promise<string> {
    const conversation = this.dirOf(convKey);
    const dir = path.join(conversation, SlackImages.turnDir(ts));
    const file = path.join(dir, name);
    for (let attempt = 0; ; attempt++) {
      try {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        // Each directory is made by itself and looked at before anything goes into it, so
        // nothing is made or written through a link that leads out of the store.
        for (const part of [conversation, dir]) {
          await mkdir(part, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "EEXIST") throw err;
          });
          if (!(await lstat(part)).isDirectory()) {
            throw new Error("the place to keep the file is not a directory of the store");
          }
        }
        const there = await lstat(file).catch(() => null);
        if (there && !there.isFile()) {
          throw new Error("the place to keep the file is taken by something that is not a file");
        }
        await this.put(dir, name, bytes);
        if (id && SLACK_FILE_ID.test(id)) await this.note(dir, id, name);
        return file;
      } catch (err) {
        // A directory was new and still empty, and a clean-up took it in between.
        if (attempt + 1 >= WRITE_TRIES || (err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }
  }

  /**
   * Write a file beside its place and move it there, so that a file with the name is always
   * whole: a worker that ends in the middle leaves no half of it for a later look to hand on.
   */
  private async put(dir: string, name: string, bytes: Uint8Array | string): Promise<void> {
    const part = path.join(dir, `part-${randomBytes(8).toString("hex")}`);
    try {
      await writeFile(part, bytes, { mode: 0o600, flag: WRITE_NEW_FILE });
      await rename(part, path.join(dir, name));
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** Which of Slack's files the kept files of a message's directory are: ID to name. */
  private async listOf(dir: string): Promise<Map<string, string>> {
    const list = new Map<string, string>();
    try {
      const file = path.join(dir, KEPT_LIST);
      if (!(await lstat(file)).isFile()) return list;
      const read: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!read || typeof read !== "object") return list;
      for (const [id, name] of Object.entries(read)) {
        // Only a name the store itself gives a file: one plain segment of the directory.
        if (!SLACK_FILE_ID.test(id) || typeof name !== "string") continue;
        if (IMAGE_NAME.test(name) || FILE_NAME.test(name)) list.set(id, name);
      }
    } catch {
      // No list, or one that cannot be read: nothing is known to be kept.
    }
    return list;
  }

  /** Put on the list that a kept file is this one of Slack's. Never throws. */
  private async note(dir: string, id: string, name: string): Promise<void> {
    try {
      const list = await this.listOf(dir);
      list.set(id, name);
      await this.put(dir, KEPT_LIST, JSON.stringify(Object.fromEntries(list)));
    } catch {
      // The file is kept all the same. A later look fetches it again.
    }
  }

  /**
   * What the turn of a message kept before, by Slack's file ID: on its list, and still there.
   * Never throws: a message that cannot tell fetches its files.
   */
  async own(convKey: string, ts: string): Promise<Map<string, OwnKept>> {
    const kept = new Map<string, OwnKept>();
    try {
      const conversation = this.dirOf(convKey);
      const dir = path.join(conversation, SlackImages.turnDir(ts));
      if (!(await ownDirectory(conversation)) || !(await ownDirectory(dir))) return kept;
      for (const [id, name] of await this.listOf(dir)) {
        const file = path.join(dir, name);
        const size = await this.sizeOf(file);
        if (size === null) continue;
        kept.set(id, { path: file, kind: IMAGE_NAME.test(name) ? "image" : "file", size });
      }
    } catch {
      // Nothing is known to be kept.
    }
    return kept;
  }

  /** The size of a file the store kept, or null when it is no longer there. */
  async sizeOf(file: string): Promise<number | null> {
    const info = await lstat(file).catch(() => null);
    return info?.isFile() ? info.size : null;
  }

  /**
   * What earlier turns of a conversation kept, oldest first: all but what the turn at `ts` has,
   * and at most the newest `EARLIER_IMAGES_TOLD`. One that is past its time is removed. Never
   * throws: a turn is answered without them when they cannot be listed.
   */
  async earlier(convKey: string, ts: string): Promise<KeptImage[]> {
    try {
      const conversation = this.dirOf(convKey);
      // A link in the conversation's place is not read through, like any other in the store.
      if (!(await ownDirectory(conversation))) return [];
      const own = SlackImages.turnDir(ts);
      const before = Date.now() - this.keptMs;
      const kept: (KeptImage & { order: number; index: number })[] = [];
      const kinds = [
        ["image", IMAGE_NAME],
        ["file", FILE_NAME],
      ] as const;
      for (const turn of await names(conversation, true)) {
        if (turn === own) continue;
        const dir = path.join(conversation, turn);
        for (const name of await names(dir, false)) {
          const found = kinds.flatMap(([kind, pattern]) => {
            const index = pattern.exec(name)?.[1];
            return index ? [{ kind, index: Number(index) }] : [];
          })[0];
          if (!found) continue;
          const file = path.join(dir, name);
          const info = await lstat(file).catch(() => null);
          if (!info?.isFile()) continue;
          if (info.mtimeMs < before) {
            await rm(file, { force: true }).catch(() => {});
            continue;
          }
          kept.push({
            path: file,
            ts: turn,
            kind: found.kind,
            order: Number.parseFloat(turn) || 0,
            index: found.index,
          });
        }
      }
      // Within a message, its images before its other files, each in the order they came.
      kept.sort(
        (a, b) =>
          a.order - b.order ||
          Number(a.kind === "file") - Number(b.kind === "file") ||
          a.index - b.index,
      );
      return kept
        .slice(-EARLIER_IMAGES_TOLD)
        .map(({ path: file, ts: turn, kind }) => ({ path: file, ts: turn, kind }));
    } catch {
      return [];
    }
  }

  /**
   * Remove every conversation's images and files that are past their time, then the oldest of
   * the rest while all together are over the size limit. Nothing depends on it: the next turn
   * that keeps one tries again. One runs at a time: a call during one joins it.
   */
  async forgetOld(): Promise<void> {
    this.forgetting ??= this.forget().finally(() => {
      this.forgetting = null;
    });
    return this.forgetting;
  }

  private async forget(): Promise<void> {
    try {
      const before = Date.now() - this.keptMs;
      const files: KeptFile[] = [];
      // One that cannot be removed is left for the next time, and the rest still go.
      const remove = (file: string): Promise<boolean> =>
        rm(file, { force: true }).then(
          () => true,
          () => false,
        );
      for (const conversation of await names(this.root, true)) {
        const conversationDir = path.join(this.root, conversation);
        for (const turn of await names(conversationDir, true)) {
          const dir = path.join(conversationDir, turn);
          for (const name of await names(dir, false)) {
            const file = path.join(dir, name);
            const info = await lstat(file).catch(() => null);
            if (!info?.isFile()) continue;
            if (info.mtimeMs < before && (await remove(file))) continue;
            files.push({ path: file, modified: info.mtimeMs, size: info.size });
          }
        }
      }
      let total = files.reduce((sum, file) => sum + file.size, 0);
      files.sort((a, b) => a.modified - b.modified);
      for (const file of files) {
        if (total <= this.maxBytes) break;
        if (await remove(file.path)) total -= file.size;
      }
      // Directories left empty go. `rmdir` refuses one that got an image meanwhile.
      for (const conversation of await names(this.root, true)) {
        const conversationDir = path.join(this.root, conversation);
        for (const turn of await names(conversationDir, true)) {
          await rmdir(path.join(conversationDir, turn)).catch(() => {});
        }
        await rmdir(conversationDir).catch(() => {});
      }
    } catch {
      // The images of a turn that is running are not what was being removed.
    }
  }
}
