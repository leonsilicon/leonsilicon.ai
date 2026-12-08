/**
 * The Waker's questions to watchers (Leon's design, 2026-11-28). A watcher never picks what it
 * watches: the [Waker](../waker/README.md) reads every feed message and decides for itself which
 * watchers it concerns. A watcher's job is to give the Waker as much context as it can up front, in
 * its project. When the Waker can't tell, it asks the watcher in the watcher's `#watcher-…` channel.
 * Paperclip answers there as the watcher and ends with a line for the Waker:
 *
 * ```text
 * @Waker wake            a new case for the watcher
 * @Waker wake LEON-700   a follow-up in that open case of the watcher
 * @Waker skip            not for this watcher
 * ```
 *
 * The sync asks one question at a time per watcher, so an answer always belongs to the open one.
 */

/** The Waker's name in Slack: the sync's bot posts its questions and pings under it. */
export const WAKER_NAME = "Waker";

/** The feed message a question is about, as the Waker read it. */
export interface WakerSource {
  channel: string;
  ts: string;
  threadTs: string | null;
  /** The feed's channel name, such as `feed-gmail`. */
  name: string;
  text: string;
  files: string[];
}

/** A question for a watcher, handed from the Waker to the sync, which asks it in the watcher's channel. */
export interface WakerAsk {
  /** From the watcher and the message, so a retry asks once. */
  id: string;
  watcherId: string;
  watcherName: string;
  /** The Waker's best guess, when it had one: `new` for a new case, or an open case's identifier. */
  guess: string | null;
  source: WakerSource;
  permalink: string;
}

/** What the watcher told the Waker to do. */
export type WakerReply = { verb: "wake"; case: string | null } | { verb: "skip" };

export type ParsedWakerReply = { ok: true; reply: WakerReply } | { ok: false; error: string };

/**
 * The words after `@Waker` on the last line of `text` that starts with it, or null when no line
 * does. A mention inside a line, a quote or a code block isn't an answer. There is no Slack user
 * named Waker, so the line is plain text.
 */
export function wakerLine(text: string): string | null {
  let found: string | null = null;
  let fenced = false;
  for (const raw of text.split("\n")) {
    if (raw.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = /^\s*[*_]*@waker\b[*_]*[\s:,]*(.*)$/i.exec(raw);
    if (match) found = match[1]!.trim();
  }
  return found;
}

const WAKER_LINE = /^\s*[*_]*@waker\b/i;

/** What the watcher said besides its line for the Waker: context for the case it opens. */
export function wakerNote(text: string): string {
  return text
    .split("\n")
    .filter((line) => !WAKER_LINE.test(line))
    .join("\n")
    .trim();
}

const CASE = /^[A-Z][A-Z0-9]*-\d+$/i;

/** Reads the words after `@Waker`. Errors say what's wrong in a sentence. */
export function parseWakerReply(words: string): ParsedWakerReply {
  const [verb = "", ...args] = words
    .replace(/[`*_]/g, "")
    .trim()
    .replace(/[.!]+$/, "")
    .split(/\s+/)
    .filter(Boolean);
  switch (verb.toLowerCase()) {
    case "wake":
      if (!args.length) return { ok: true, reply: { verb: "wake", case: null } };
      if (args.length === 1 && CASE.test(args[0]!))
        return { ok: true, reply: { verb: "wake", case: args[0]!.toUpperCase() } };
      return {
        ok: false,
        error: "`wake` takes nothing, or one open case of this watcher, such as `wake LEON-700`",
      };
    case "skip":
      return args.length
        ? { ok: false, error: "`skip` takes nothing after it" }
        : { ok: true, reply: { verb: "skip" } };
    case "":
      return { ok: false, error: "there's nothing after `@Waker`" };
    default:
      return {
        ok: false,
        error: `\`${verb}\` isn't an answer; use \`wake\`, \`wake <open case>\` or \`skip\``,
      };
  }
}

/** The lines Paperclip can end its answer with, as Slack mrkdwn. */
export function wakerUsage(guess: string | null = null): string {
  const example = guess && guess !== "new" ? guess : "LEON-700";
  return [
    "`@Waker wake`: a new case for this watcher",
    `\`@Waker wake ${example}\`: a follow-up in that open case of this watcher`,
    "`@Waker skip`: it isn't for this watcher",
  ]
    .map((line) => `• ${line}`)
    .join("\n");
}

/** Slack mentions in a quoted feed message would ping people again; keep only their names. */
export function quietMentions(text: string): string {
  return text
    .replace(/<@[UW][A-Z0-9]+(?:\|([^>]*))?>/g, (_, name?: string) => `@${name || "someone"}`)
    .replace(/<!([^>|]+)(?:\|([^>]*))?>/g, (_, kind: string, label?: string) =>
      label ? label : `@${kind.replace(/^subteam\^\w+$/, "group")}`,
    );
}

/** The Waker's question in the watcher's channel. `quote` is the message's start, as an mrkdwn quote. */
export function wakerQuestion(ask: WakerAsk, paperclipUserId: string, quote: string): string {
  const guess =
    ask.guess === "new"
      ? "My best guess is a new case."
      : ask.guess
        ? `My best guess is a follow-up in ${ask.guess}.`
        : "";
  return [
    `<@${paperclipUserId}> Is this message for this watcher? I can't tell from its project's description.`,
    `<${ask.permalink}|The message in #${ask.source.name}>:`,
    quote,
    guess,
    "Answer as the watcher: say whether the message concerns it and why. Add what I was missing to the project's description, so I can tell on my own next time. Then end with one of these lines:",
    wakerUsage(ask.guess),
  ]
    .filter(Boolean)
    .join("\n");
}
