import path from "node:path";

// Paperclip starts plugin workers with no PATH, so a child that runs other programs by name finds
// none of them (the Orca CLI is a #!/bin/sh wrapper that execs Orca's own Node).
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** The environment for a child process: the worker's own, with a PATH, plus `extra`. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH || `${path.dirname(process.execPath)}:${SYSTEM_PATH}`,
    ...extra,
  };
}
