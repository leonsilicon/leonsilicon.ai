import { parseArgs } from "@-/com.npmjs.citty";

/** Leon's explicit status and workflow commands in an issue channel. */
export type AutolinearCommand =
  | { verb: "move"; status: string; keys: Record<string, string> }
  | { verb: "stay" }
  | { verb: "help" };

export type ParsedCommand = { ok: true; command: AutolinearCommand } | { ok: false; error: string };

const moveOptions = {
  start: { type: "string" },
  due: { type: "string" },
} as const;
const moveArgs = { status: { type: "positional" }, ...moveOptions } as const;

/** Workflow details a `move` may set. */
export const COMMAND_KEYS = Object.keys(moveOptions) as readonly (keyof typeof moveOptions)[];
const optionNames = COMMAND_KEYS.map((key) => `\`--${key}\``).join(", ");
export const AWAITING_HERMES = "Awaiting Hermes";
export const DEFAULT_TRIGGER_STATE = "Awaiting Trigger";

function isTriggerStatus(name: string, configured: string): boolean {
  return (
    matchStatus(name, [
      configured,
      DEFAULT_TRIGGER_STATE,
      "Awaiting Others",
      "Awaiting Listener",
    ]) !== null
  );
}

const unescape = (text: string) =>
  text.replace(/[“”]/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * Splits Slack text into argv without shell expansion. Quoted tokens can follow an equals sign.
 * Returns null for an unclosed or misplaced quote.
 */
function tokens(text: string): string[] | null {
  const out: string[] = [];
  for (const [, prefix, quoted, singleQuoted, bare] of text.matchAll(
    /([^\s"'=]+=)?(?:"((?:[^"\\]|\\.)*)"|'([^']*)')(?=\s|$)|(\S+)/g,
  )) {
    if (bare?.includes('"') || (bare && /(?:^|=)'/.test(bare))) return null;
    out.push(bare ?? `${prefix ?? ""}${quoted?.replace(/\\(.)/g, "$1") ?? singleQuoted ?? ""}`);
  }
  return out;
}

const isOption = (arg: string) => arg.startsWith("-") || arg.includes("=");

/** Keep multiword statuses and adapt legacy `key=value` before handing argv to Citty. */
function parseMove(args: string[], triggerState: string): ParsedCommand {
  const firstOption = args.findIndex(isOption);
  const status = (firstOption < 0 ? args : args.slice(0, firstOption)).join(" ").trim();
  if (!status) return { ok: false, error: "`move` needs a status, such as `move done`" };
  if (isTriggerStatus(status, triggerState))
    return { ok: false, error: "Use Watcher for an issue that watches an incoming feed" };
  const options = firstOption < 0 ? [] : args.slice(firstOption);
  const argv = [status];
  for (let index = 0; index < options.length; index++) {
    const arg = options[index]!;
    if (!isOption(arg))
      return { ok: false, error: `unexpected argument \`${arg}\`. Quote values with spaces` };
    const equal = arg.indexOf("=");
    const option = equal < 0 ? arg : arg.slice(0, equal);
    const key = option.replace(/^--/, "").toLowerCase();
    if (!Object.hasOwn(moveOptions, key)) {
      const label = option.startsWith("-") ? option : `--${option}`;
      return {
        ok: false,
        error: `unknown option \`${label}\`. Use ${optionNames}`,
      };
    }
    const value = equal < 0 ? options[index + 1] : arg.slice(equal + 1);
    if (!value?.trim() || (equal < 0 && value.startsWith("-")))
      return { ok: false, error: `\`--${key}\` has no value` };
    argv.push(`--${key}=${value.trim()}`);
    if (equal < 0) index++;
  }
  const parsed = parseArgs<typeof moveArgs>(argv, moveArgs);
  if (parsed._.length !== 1) return { ok: false, error: "couldn't read the move options" };
  const keys: Record<string, string> = {};
  for (const key of COMMAND_KEYS) {
    const value = parsed[key];
    if (value !== undefined) keys[key] = value;
  }
  if (matchStatus(parsed.status, [AWAITING_HERMES]))
    return { ok: false, error: "Awaiting Hermes is only available in Linear" };
  return { ok: true, command: { verb: "move", status: parsed.status, keys } };
}

/** Reads a command's words (after the mention or `/autolinear`). Errors say what's wrong in a sentence. */
export function parseCommand(words: string, triggerState = DEFAULT_TRIGGER_STATE): ParsedCommand {
  // Treat trailing sentence punctuation outside quotes as Slack prose.
  const list = tokens(
    unescape(words)
      .trim()
      .replace(/[.!]+$/, ""),
  );
  if (!list) return { ok: false, error: "a quote isn't closed" };
  const [verb = "", ...args] = list;
  const subcommand = verb.toLowerCase();
  if (
    (subcommand === "move" || subcommand === "stay") &&
    args.length === 1 &&
    (args[0] === "--help" || args[0] === "-h")
  )
    return { ok: true, command: { verb: "help" } };
  switch (subcommand) {
    case "stay":
      return args.length
        ? { ok: false, error: "`stay` takes nothing after it" }
        : { ok: true, command: { verb: "stay" } };
    case "help":
    case "--help":
    case "-h":
      return { ok: true, command: { verb: "help" } };
    case "move":
      return parseMove(args, triggerState);
    case "":
      return { ok: false, error: "enter a command after /autolinear" };
    default:
      return {
        ok: false,
        error: `\`${verb}\` isn't a command; use \`move\`, \`stay\` or \`help\``,
      };
  }
}

/**
 * The status a `move` names: one of `statuses`, matched without regard to case, with or without
 * "Awaiting " in front (`leon` is Awaiting Leon). Null when none matches.
 */
export function matchStatus(name: string, statuses: string[]): string | null {
  const want = name.trim().replace(/\s+/g, " ").toLowerCase();
  return (
    statuses.find((s) => s.toLowerCase() === want) ??
    statuses.find((s) => s.toLowerCase() === `awaiting ${want}`) ??
    null
  );
}

/** The `who` prefix in titles created before workflow details moved to the description. */
export const AWAITING_PREFIX = /^\s*\[AWAITING:\s*([^\]]*)\]\s*/i;
