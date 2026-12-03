import { constants } from "node:fs";
import { mkdir, lstat, open, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CliError } from "#cli-error";

const ownerOnly = 0o077;
const localConfigHelp =
  "Set owner-only permissions (0700 for the directory and 0600 for the file).";

export function configDirectory(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "beeper-inbox");
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isPrivate(stat: { mode: number; uid: number }): boolean {
  return (
    (stat.mode & ownerOnly) === 0 && (process.getuid === undefined || process.getuid() === stat.uid)
  );
}

export async function readPrivateJson(path: string): Promise<unknown> {
  let file;
  try {
    // Check the open descriptor so a changed path cannot bypass the permission check.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (stat.size > 64 * 1024) throw new CliError("Local state is too large.");
    if (!stat.isFile() || !isPrivate(stat)) throw new CliError(localConfigHelp);
    return JSON.parse(await file.readFile("utf8")) as unknown;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    if (error instanceof CliError) throw error;
    throw new CliError(
      `Could not read local Beeper Inbox state. Check the file format and permissions. ${localConfigHelp}`,
    );
  } finally {
    await file?.close();
  }
}

export async function readAdminConfig(directory: string, env: Record<string, string | undefined>) {
  let url = env.BEEPER_INBOX_URL;
  let token = env.BEEPER_INBOX_ADMIN_TOKEN;
  if (!url || !token) {
    const file = (await readPrivateJson(join(directory, "config.json"))) as
      | { url?: unknown; adminToken?: unknown }
      | undefined;
    if (!url && typeof file?.url === "string") url = file.url;
    if (!token && typeof file?.adminToken === "string") token = file.adminToken;
  }
  if (!url || !token || !/^[\x21-\x7e]+$/.test(token)) {
    throw new CliError(
      "Set BEEPER_INBOX_URL and BEEPER_INBOX_ADMIN_TOKEN, or set url and adminToken in the owner-only config.json.",
    );
  }
  const parsed = URL.parse(url);
  const isLocal = parsed && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (
    !parsed ||
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    throw new CliError(
      "Set BEEPER_INBOX_URL to the Worker's HTTPS origin, or use a loopback URL for local testing.",
    );
  }
  return { url: parsed.origin, token };
}

export async function withLoginLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const lock = join(directory, "login.lock");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || !isPrivate(stat)) throw new CliError(localConfigHelp);
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (hasCode(error, "EEXIST")) {
      throw new CliError(
        "A login is already in progress. If it was interrupted, remove login.lock in the Beeper Inbox config directory and retry.",
      );
    }
    if (error instanceof CliError) throw error;
    throw new CliError(
      "Could not open the Beeper Inbox config directory. Check its owner and permissions and retry.",
    );
  }
  try {
    return await run();
  } finally {
    await rmdir(lock);
  }
}
