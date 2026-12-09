import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function logFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORCAROUTER_LOG || join(homedir(), "Library/Logs/orcarouter.log");
}

/** Also log the ACP traffic: ORCAROUTER_DEBUG=1, or a `<log>.debug` file beside the log. */
export function debugging(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORCAROUTER_DEBUG === "1" || existsSync(logFile(env) + ".debug");
}

function localTime(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function log(message: string): void {
  try {
    appendFileSync(logFile(), `${localTime()} ${message}\n`);
  } catch {
    // Logging never stops routing.
  }
}
