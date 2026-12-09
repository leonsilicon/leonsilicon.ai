// Claude Code runs in a terminal no one sees, so it can't ask for permission there. Its
// `PermissionRequest` hook runs the router with `--permission-hook`, which leaves the request in
// the session's folder (`ORCAROUTER_HOOK_DIR`) and waits for the answer the router's chat gets
// from Orca.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PERMISSION_TIMEOUT_SECONDS } from "#config";
import { parseJson, sleep } from "#processes";

export interface PermissionDecision {
  behavior: "allow" | "deny";
  message?: string;
}

export interface PermissionRequestFile {
  id: string;
  /** The hook's input: `tool_name`, `tool_input` and the rest. */
  input: unknown;
}

const REQUEST = /^permission-([0-9a-f-]+)\.json$/;

function writeAtomically(path: string, content: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(content));
  renameSync(`${path}.tmp`, path);
}

/** Requests in `dir` not yet in `seen`. */
export function pendingPermissions(
  dir: string,
  seen: ReadonlySet<string>,
): PermissionRequestFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const requests: PermissionRequestFile[] = [];
  for (const name of names) {
    const id = REQUEST.exec(name)?.[1];
    if (!id || seen.has(id)) continue;
    try {
      requests.push({ id, input: parseJson(readFileSync(join(dir, name), "utf8")) });
    } catch {
      // answered and removed meanwhile
    }
  }
  return requests;
}

export function answerPermission(dir: string, id: string, decision: PermissionDecision): void {
  try {
    writeAtomically(join(dir, `permission-${id}.answer`), decision);
  } catch {
    // the session is gone
  }
}

export interface PermissionHookOptions {
  env: NodeJS.ProcessEnv;
  /** The hook's input from Claude Code. */
  input: string;
  timeoutMs?: number;
}

/** The hook's side: returns what to print, the decision as Claude Code reads it. */
export async function permissionHook(options: PermissionHookOptions): Promise<string> {
  const dir = options.env.ORCAROUTER_HOOK_DIR;
  // Not a session the router started: no decision, so Claude Code asks as usual.
  if (!dir) return "";
  const id = randomUUID();
  const request = join(dir, `permission-${id}.json`);
  const answer = join(dir, `permission-${id}.answer`);
  writeAtomically(request, parseJson(options.input) ?? {});
  const deadline = Date.now() + (options.timeoutMs ?? PERMISSION_TIMEOUT_SECONDS * 1000);
  let decision: PermissionDecision = {
    behavior: "deny",
    message: "Nobody answered in Orca in time.",
  };
  try {
    while (Date.now() < deadline) {
      let raw: string | undefined;
      try {
        raw = readFileSync(answer, "utf8");
      } catch {
        await sleep(200);
        continue;
      }
      const given = parseJson(raw) as Partial<PermissionDecision> | undefined;
      decision =
        given?.behavior === "allow"
          ? { behavior: "allow" }
          : { behavior: "deny", message: given?.message ?? "Declined in Orca." };
      break;
    }
  } finally {
    rmSync(request, { force: true });
    rmSync(answer, { force: true });
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}
