/**
 * The images of a Slack conversation, kept where the agent can open them again.
 *
 * A turn gives the agent the local paths of the images attached to its message. The agent's
 * session remembers a path, not the picture: a later message of the same conversation ("now write
 * it out in full") is answered by a new run, which has to open the file again. So a conversation's
 * images stay on disk after their turn, in the plugin's data directory (which outlives a restart
 * of the container), and each later turn of the conversation is told where they are.
 *
 * They are removed after two weeks, and the oldest go first when all of them together pass a
 * size limit, so the disk the gateway's own record is on cannot fill up with them.
 *
 * Layout: `<data>/slack-images/<conversation>/<message time>/image-<n>.<extension>`.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const SLACK_IMAGES_DIR = "slack-images";
export const SLACK_IMAGES_KEPT_MS = 14 * 86_400_000;
export const SLACK_IMAGES_MAX_BYTES = 1024 * 1024 * 1024;
/** How many earlier images a turn is told of: the newest. */
export const EARLIER_IMAGES_TOLD = 12;

export interface KeptImage {
  path: string;
  /** The Slack time of the message whose turn kept it. */
  ts: string;
}

interface KeptFile {
  path: string;
  modified: number;
  size: number;
}

const IMAGE_NAME = /^image-(\d+)\.[a-z0-9]+$/i;

async function names(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

export class SlackImages {
  private readonly root: string;
  private readonly keptMs: number;
  private readonly maxBytes: number;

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
   * kept before, under the same names.
   */
  async keep(
    convKey: string,
    ts: string,
    index: number,
    extension: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const dir = path.join(this.dirOf(convKey), SlackImages.turnDir(ts));
    const safeExtension = /^[a-z0-9]{1,8}$/i.test(extension) ? extension : "bin";
    const file = path.join(dir, `image-${index}.${safeExtension}`);
    for (let attempt = 0; ; attempt++) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await writeFile(file, bytes, { mode: 0o600 });
        return file;
      } catch (err) {
        // The directory was new and still empty, and a clean-up took it in between.
        if (attempt || (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  }

  /**
   * The images earlier turns of a conversation kept, oldest first: all but those of the turn at
   * `ts`, and at most the newest `EARLIER_IMAGES_TOLD`. One that is past its time is removed.
   * Never throws: a turn is answered without them when they cannot be listed.
   */
  async earlier(convKey: string, ts: string): Promise<KeptImage[]> {
    try {
      const conversation = this.dirOf(convKey);
      const own = SlackImages.turnDir(ts);
      const before = Date.now() - this.keptMs;
      const kept: (KeptImage & { order: number; index: number })[] = [];
      for (const turn of await names(conversation)) {
        if (turn === own) continue;
        const dir = path.join(conversation, turn);
        for (const name of await names(dir)) {
          const index = IMAGE_NAME.exec(name)?.[1];
          if (!index) continue;
          const file = path.join(dir, name);
          const info = await stat(file).catch(() => null);
          if (!info?.isFile()) continue;
          if (info.mtimeMs < before) {
            await rm(file, { force: true }).catch(() => {});
            continue;
          }
          kept.push({
            path: file,
            ts: turn,
            order: Number.parseFloat(turn) || 0,
            index: Number(index),
          });
        }
      }
      kept.sort((a, b) => a.order - b.order || a.index - b.index);
      return kept.slice(-EARLIER_IMAGES_TOLD).map((image) => ({ path: image.path, ts: image.ts }));
    } catch {
      return [];
    }
  }

  /**
   * Remove every conversation's images that are past their time, then the oldest of the rest
   * while all together are over the size limit. Nothing depends on it: the next turn that keeps
   * an image tries again.
   */
  async forgetOld(): Promise<void> {
    try {
      const before = Date.now() - this.keptMs;
      const files: KeptFile[] = [];
      for (const conversation of await names(this.root)) {
        const conversationDir = path.join(this.root, conversation);
        for (const turn of await names(conversationDir)) {
          const dir = path.join(conversationDir, turn);
          for (const name of await names(dir)) {
            const file = path.join(dir, name);
            const info = await stat(file).catch(() => null);
            if (!info?.isFile()) continue;
            if (info.mtimeMs < before) await rm(file, { force: true });
            else files.push({ path: file, modified: info.mtimeMs, size: info.size });
          }
        }
      }
      let total = files.reduce((sum, file) => sum + file.size, 0);
      files.sort((a, b) => a.modified - b.modified);
      for (const file of files) {
        if (total <= this.maxBytes) break;
        await rm(file.path, { force: true });
        total -= file.size;
      }
      // Directories left empty go. `rmdir` refuses one that got an image meanwhile.
      for (const conversation of await names(this.root)) {
        const conversationDir = path.join(this.root, conversation);
        for (const turn of await names(conversationDir)) {
          await rmdir(path.join(conversationDir, turn)).catch(() => {});
        }
        await rmdir(conversationDir).catch(() => {});
      }
    } catch {
      // The images of a turn that is running are not what was being removed.
    }
  }
}
