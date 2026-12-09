import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { GUARD } from "#processes";

const ROWS = 50;
const COLUMNS = 160;
/** How much of the terminal's output is kept, to show what a stuck program shows. */
const KEPT = 64 * 1024;

/** What a terminal shows, without its escape codes; cursor moves to the right become spaces. */
/* eslint-disable no-control-regex -- escape codes are control characters */
export function screenText(output: string): string {
  return output
    .replace(/\x1b\[(\d*)C/g, (_, count: string) => " ".repeat(Number(count) || 1))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
/* eslint-enable no-control-regex */

/**
 * A program in a terminal no one sees: a pseudo-terminal from macOS's `script`, so the program
 * runs exactly as it does in a terminal window. `script` needs a real pipe as its input, not the
 * socket Node gives a child, so bash's process substitution feeds it through `cat`.
 */
export class HiddenTerminal {
  readonly exited: Promise<number | null>;
  readonly #child: ChildProcessWithoutNullStreams;
  #output = "";
  #lastOutput = Date.now();
  #exitCode: number | null | undefined;

  constructor(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) {
    const inner = `stty rows ${ROWS} cols ${COLUMNS} 2>/dev/null; ${GUARD} exec "$0" "$@"`;
    this.#child = spawn(
      "/bin/bash",
      [
        "-c",
        'exec /usr/bin/script -q /dev/null /bin/sh -c "$0" "$@" < <(exec cat)',
        inner,
        command,
        ...args,
      ],
      {
        cwd: options.cwd,
        env: { ...options.env, ORCAROUTER_PARENT: String(process.pid) },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      },
    );
    const keep = (chunk: Buffer) => {
      this.#output = (this.#output + chunk.toString("utf8")).slice(-KEPT);
      this.#lastOutput = Date.now();
    };
    this.#child.stdout.on("data", keep);
    this.#child.stderr.on("data", keep);
    this.#child.stdin.on("error", () => {});
    this.exited = new Promise((resolve) => {
      const done = (code: number | null) => {
        if (this.#exitCode !== undefined) return;
        this.#exitCode = code;
        this.#child.stdin.end();
        resolve(code);
      };
      this.#child.on("exit", (code) => done(code));
      this.#child.on("error", () => done(127));
    });
  }

  /** Whether the program has ended. */
  get running(): boolean {
    return this.#exitCode === undefined;
  }

  /** Milliseconds since the program last drew anything. */
  quietFor(): number {
    return Date.now() - this.#lastOutput;
  }

  /** Types into the terminal. */
  write(data: string): void {
    if (this.running) this.#child.stdin.write(data);
  }

  /** Pastes text the way a terminal does, so its newlines don't submit it early. */
  paste(value: string): void {
    this.write(`\x1b[200~${value}\x1b[201~`);
  }

  /** The end of what the terminal shows, as text. */
  screen(characters = 4000): string {
    return screenText(this.#output).slice(-characters);
  }

  kill(): void {
    if (!this.running || this.#child.pid === undefined) return;
    try {
      // `script` and `cat`; closing the terminal hangs up the program in it
      process.kill(-this.#child.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}
