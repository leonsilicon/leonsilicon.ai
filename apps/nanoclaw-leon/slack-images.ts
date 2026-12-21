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
 * Layout: `<data>/slack-images/<conversation>/<message time>/`, holding
 * `image-<n>.<Slack's file ID>.<extension>` for an image and `file-<n>.<Slack's file ID>-<its name>`
 * for any other file. The directory keeps the name it had when it held images only, and a file
 * kept without an ID has the name it had then (`image-<n>.<extension>`, `file-<n>-<its name>`):
 * what is in it on a server stays where a turn was told it is. The ID in a name says which of
 * Slack's files the kept file is, so a message that is taken up again (it waited behind a run,
 * the worker was restarted, or a later message's turn answers it too) fetches nothing it already
 * has, and two turns that number a message's files differently never write over each other's.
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

/** Slack's ID of a file. Of a length that leaves a kept file's name within what a disk takes. */
export const SLACK_FILE_ID = /^F[A-Z0-9]{1,30}$/;
/**
 * How often a file is tried when a directory it needs is gone: a clean-up that runs beside it
 * takes a directory that is still empty, the message's and then the conversation's.
 */
const WRITE_TRIES = 5;

/**
 * The names the store gives: the file's number in its turn, then Slack's ID of it when it has
 * one. After the number a name with an ID goes on with a dot and one without with what it always
 * had (an image's extension has no second dot, another file's name begins with a dash), so the
 * ID is never mistaken for part of a file's own name.
 */
const IMAGE_NAME = /^image-(\d+)(?:\.(F[A-Z0-9]{1,30}))?\.[a-zA-Z0-9]+$/;
const FILE_NAME = /^file-(\d+)(?:\.(F[A-Z0-9]{1,30}))?-[^/\\]+$/;
const KINDS = [
  ["image", IMAGE_NAME],
  ["file", FILE_NAME],
] as const;

/** What a name in a message's directory says of the file, when it is one the store gave. */
function kept(name: string): { kind: "image" | "file"; index: number; id?: string } | null {
  for (const [kind, pattern] of KINDS) {
    const found = pattern.exec(name);
    if (found?.[1]) return { kind, index: Number(found[1]), ...(found[2] && { id: found[2] }) };
  }
  return null;
}

/** The part of a kept file's name that says which of Slack's files it is. */
function idPart(id?: string | null): string {
  return id && SLACK_FILE_ID.test(id) ? `.${id}` : "";
}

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
  const replaced = last.normalize("NFKC").replaceAll(/[^\p{L}\p{N}._-]+/gu, "_");
  // A name of which only the extension is left once the rest is replaced (an emoji, a dash)
  // keeps the extension, which says what the file is.
  const onlyExtension = /^_+(\.[\p{L}\p{N}]{1,10})$/u.exec(replaced)?.[1];
  const cleaned = onlyExtension
    ? `attachment${onlyExtension}`
    : replaced.replace(/^[._]+/, "").replace(/[._]+$/, "");
  if (!cleaned) return "attachment";
  const extension = /\.[\p{L}\p{N}]{1,10}$/u.exec(cleaned)?.[0] ?? "";
  // By code point, so no character is cut in two, and one of them at least.
  let stem = "";
  let length = extension.length;
  let bytes = Buffer.byteLength(extension);
  for (const character of cleaned.slice(0, cleaned.length - extension.length)) {
    length += 1;
    bytes += Buffer.byteLength(character);
    if (stem && (length > FILE_NAME_LENGTH || bytes > FILE_NAME_BYTES)) break;
    stem += character;
  }
  return `${stem}${extension}`.replace(/^[._]+/, "") || "attachment";
}

/** Whether a file of the store holds the very bytes of one of the others. Never throws. */
async function sameBytes(file: string, others: string[]): Promise<boolean> {
  if (others.length === 0) return false;
  try {
    const info = await lstat(file);
    if (!info.isFile()) return false;
    let bytes: Buffer | undefined;
    for (const other of others) {
      const its = await lstat(other).catch(() => null);
      if (!its?.isFile() || its.size !== info.size) continue;
      bytes ??= await readFile(file);
      if (bytes.equals(await readFile(other))) return true;
    }
  } catch {
    // Not known to be the same: it is listed.
  }
  return false;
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
  private readonly makeRoot: (root: string) => Promise<unknown>;

  constructor(
    dataDir: string,
    opts: {
      keptMs?: number;
      maxBytes?: number;
      /** Makes the store's own directory, where others can write beside it. */
      makeRoot?: (root: string) => Promise<unknown>;
    } = {},
  ) {
    this.root = path.join(dataDir, SLACK_IMAGES_DIR);
    this.keptMs = opts.keptMs ?? SLACK_IMAGES_KEPT_MS;
    this.maxBytes = opts.maxBytes ?? SLACK_IMAGES_MAX_BYTES;
    this.makeRoot = opts.makeRoot ?? ((root) => mkdir(root, { recursive: true, mode: 0o700 }));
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
   * Keep an image of a turn and return its path. `id` is Slack's ID of the file, when it has
   * one: it goes into the name. Without one, a turn that is sent again writes over what it kept
   * before, under the same names.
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
    return this.write(convKey, ts, `image-${index}${idPart(id)}.${safeExtension}`, bytes);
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
    return this.write(convKey, ts, `file-${index}${idPart(id)}-${safeFileName(name)}`, bytes);
  }

  private async write(
    convKey: string,
    ts: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const conversation = this.dirOf(convKey);
    const dir = path.join(conversation, SlackImages.turnDir(ts));
    const file = path.join(dir, name);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.makeRoot(this.root);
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
  private async put(dir: string, name: string, bytes: Uint8Array): Promise<void> {
    const part = path.join(dir, `part-${randomBytes(8).toString("hex")}`);
    try {
      await writeFile(part, bytes, { mode: 0o600, flag: WRITE_NEW_FILE });
      await rename(part, path.join(dir, name));
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * What the turns of a message kept before, by Slack's file ID: the files of its directory
   * whose names carry one. A file is moved to its name whole, so one that is there is all of it.
   * Never throws: a message that cannot tell fetches its files.
   */
  async own(convKey: string, ts: string): Promise<Map<string, OwnKept>> {
    const own = new Map<string, OwnKept>();
    try {
      const conversation = this.dirOf(convKey);
      const dir = path.join(conversation, SlackImages.turnDir(ts));
      if (!(await ownDirectory(conversation)) || !(await ownDirectory(dir))) return own;
      for (const name of (await names(dir, false)).sort()) {
        const found = kept(name);
        if (!found?.id || own.has(found.id)) continue;
        const file = path.join(dir, name);
        const size = await this.sizeOf(file);
        if (size !== null) own.set(found.id, { path: file, kind: found.kind, size });
      }
    } catch {
      // Nothing is known to be kept.
    }
    return own;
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
   *
   * Left out as well: a file whose Slack ID is among `handed` (the turn hands that one over as
   * its own: a turn that answers two messages has the older one's files among its own), and a
   * file the build before this one kept without an ID when the very same file (kind, number
   * and bytes) is there with its ID (the message was answered again since). What a message NEWER than `ts` kept is listed: a
   * turn is put together again after a failure, and Slack can deliver an older message after a
   * newer one, and the agent's session has by then seen that file. Leaving it out could hide a
   * file the conversation refers to; listing it costs a line that calls it "earlier".
   */
  async earlier(
    convKey: string,
    ts: string,
    handed: ReadonlySet<string> = new Set(),
  ): Promise<KeptImage[]> {
    try {
      const conversation = this.dirOf(convKey);
      // A link in the conversation's place is not read through, like any other in the store.
      if (!(await ownDirectory(conversation))) return [];
      const own = SlackImages.turnDir(ts);
      const before = Date.now() - this.keptMs;
      const earlier: (KeptImage & { order: number; index: number })[] = [];
      for (const turn of await names(conversation, true)) {
        if (turn === own) continue;
        const order = Number.parseFloat(turn) || 0;
        const dir = path.join(conversation, turn);
        const here: { name: string; found: NonNullable<ReturnType<typeof kept>> }[] = [];
        for (const name of await names(dir, false)) {
          const found = kept(name);
          if (found) here.push({ name, found });
        }
        for (const { name, found } of here) {
          const file = path.join(dir, name);
          if (found.id) {
            if (handed.has(found.id)) continue;
          } else {
            // Kept by the build before this one. The same number does not make it the same
            // file (a turn that answers two messages numbers the files of both): the bytes do.
            const twins = here
              .filter((other) => other.found.id && other.found.kind === found.kind)
              .filter((other) => other.found.index === found.index)
              .map((other) => path.join(dir, other.name));
            if (await sameBytes(file, twins)) continue;
          }
          const info = await lstat(file).catch(() => null);
          if (!info?.isFile()) continue;
          if (info.mtimeMs < before) {
            await rm(file, { force: true }).catch(() => {});
            continue;
          }
          earlier.push({
            path: file,
            ts: turn,
            kind: found.kind,
            order,
            index: found.index,
          });
        }
      }
      // Within a message, its images before its other files, each in the order they came.
      earlier.sort(
        (a, b) =>
          a.order - b.order ||
          Number(a.kind === "file") - Number(b.kind === "file") ||
          a.index - b.index,
      );
      return earlier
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
   *
   * `spare` names files the size limit does not take in this run: what a turn has just handed
   * over as its message's own. The one under way knows nothing of them, so a call with some
   * waits for it and runs its own. A file past its time goes all the same.
   */
  async forgetOld(spare?: ReadonlySet<string>): Promise<void> {
    if (!spare?.size) {
      this.forgetting ??= this.forget(new Set()).finally(() => {
        this.forgetting = null;
      });
      return this.forgetting;
    }
    while (this.forgetting) await this.forgetting;
    this.forgetting = this.forget(spare).finally(() => {
      this.forgetting = null;
    });
    return this.forgetting;
  }

  private async forget(spare: ReadonlySet<string>): Promise<void> {
    try {
      const before = Date.now() - this.keptMs;
      const files: KeptFile[] = [];
      if (!(await ownDirectory(path.dirname(this.root)))) return;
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
        if (spare.has(file.path)) continue;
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
