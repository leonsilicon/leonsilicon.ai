/**
 * Why a Slack turn did not produce a reply, and what the owner reads about it.
 *
 * Three cases need different handling:
 * - Paperclip refused the message before any run existed (its plugin host was unavailable, or it
 *   skipped the wakeup). Nothing has acted, so the gateway sends the same message again.
 * - A run existed and ended without success. Paperclip retries many of those by itself (a usage
 *   limit, a transient provider error, a lost process), so the gateway follows the retry and
 *   never sends the message a second time.
 * - Nothing more will happen. The owner is told why and can resend.
 */
import { cutWhole } from "#slack-client";

export type TurnFailureKind =
  | "host_unavailable"
  | "host_timeout"
  | "host_slow"
  | "wakeup_skipped"
  | "run_ahead"
  | "provider_limit"
  | "outcome_unknown"
  | "run_failed"
  | "run_cancelled"
  | "unknown";

export interface TurnFailure {
  kind: TurnFailureKind;
  /** No run was created, so the gateway may send the same message again. */
  resend: boolean;
  /** A clause that completes "I couldn't complete this: …". */
  detail: string;
  /** What the model provider said about its limit, when it said anything. */
  providerHint?: string;
}

/**
 * Paperclip still has a run going in the conversation. It folds a message sent meanwhile into
 * that run and answers with that run's ID: a run that is already working never reads the newer
 * message, and one that still waits loses its own. So nothing is sent before that run has ended.
 */
export class RunAheadError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`run ${runId} of this conversation is still going`);
    this.name = "RunAheadError";
    this.runId = runId;
  }
}

/**
 * Paperclip folded a message into a run that had begun its work before the message was sent.
 * That run never reads the message, and Paperclip tries a run that fails again with the newest
 * message folded into it: whether this one is ever acted on cannot be told from outside. The
 * message is not sent again, which could have the agent act on it twice.
 */
export class RunMissedError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`run ${runId} of this conversation was at work before the message was sent into it`);
    this.name = "RunMissedError";
    this.runId = runId;
  }
}

/** A run that ended without success, with what Paperclip recorded about it. */
export class TurnRunError extends Error {
  readonly status: string;
  readonly errorCode: string;
  readonly runError: string;

  constructor(status: string, opts: { errorCode?: string; runError?: string } = {}) {
    super(`Run ${status}`);
    this.name = "TurnRunError";
    this.status = status;
    this.errorCode = opts.errorCode ?? "";
    this.runError = opts.runError ?? "";
  }
}

export const HOST_DISPOSED_MESSAGE = "Host services have been disposed";

const PROVIDER_LIMIT_CODES = new Set(["provider_quota", "provider_limit_wait"]);
const PROVIDER_LIMIT_TEXT = /usage limit|rate limit reached|quota (?:exceeded|exhausted)/i;
const OUTCOME_UNKNOWN = /Run event delivery unavailable|turn timed out|^Run interrupted/i;
/** The plugin SDK stopped waiting, after 30 s, for Paperclip to say which run it had started. */
const START_UNANSWERED = /Worker→host call "agents\.sessions\.sendMessage" timed out/;
/** The same for any other request to Paperclip, such as the one that opens a session. */
const HOST_UNANSWERED = /Worker→host call "[^"]+" timed out/;

function oneLine(text: string, max = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${cutWhole(flat, max - 1).trimEnd()}…` : flat;
}

/**
 * The provider's own words about a usage limit, e.g. "You've hit your usage limit. … try again at
 * Dec 12th, 2026 9:08 AM." Paperclip puts its classification on the first line and the provider's
 * message after it. Its own "waits one hour" estimate is not the provider's and is left out.
 */
export function providerLimitHint(errorCode: string, runError: string): string | undefined {
  if (errorCode !== "provider_quota" && !PROVIDER_LIMIT_TEXT.test(runError)) return undefined;
  if (errorCode === "provider_limit_wait") return undefined;
  const lines = runError
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const own = lines.filter((line) => !/^ACP agent reported\b/i.test(line));
  const hint = oneLine((own.length ? own : lines).join(" "));
  return hint || undefined;
}

export function classifyTurnFailure(err: unknown): TurnFailure {
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof TurnRunError) {
    if (PROVIDER_LIMIT_CODES.has(err.errorCode) || PROVIDER_LIMIT_TEXT.test(err.runError)) {
      return {
        kind: "provider_limit",
        resend: false,
        detail: "the model provider's usage limit was reached",
        providerHint: providerLimitHint(err.errorCode, err.runError),
      };
    }
    const reason = err.runError ? `: ${oneLine(err.runError)}` : "";
    if (err.status === "cancelled") {
      return { kind: "run_cancelled", resend: false, detail: `the run was cancelled${reason}` };
    }
    if (err.status === "interrupted") {
      return {
        kind: "outcome_unknown",
        resend: false,
        detail: `the run was interrupted before it finished${reason}`,
      };
    }
    return {
      kind: "run_failed",
      resend: false,
      detail: `the run ${err.status === "timed_out" ? "timed out" : "failed"}${reason}`,
    };
  }

  if (err instanceof RunMissedError) {
    return {
      kind: "outcome_unknown",
      resend: false,
      detail:
        "NanoClaw put this message into a run that was already going, and that run may not read it",
    };
  }

  if (err instanceof RunAheadError) {
    return {
      kind: "run_ahead",
      resend: true,
      detail: "the run before it in this conversation is still going",
    };
  }

  if (message.includes(HOST_DISPOSED_MESSAGE)) {
    return {
      kind: "host_unavailable",
      resend: true,
      detail: "NanoClaw was restarting",
    };
  }
  if (START_UNANSWERED.test(message)) {
    // Paperclip may have started the run all the same, so the gateway looks for it. It does not
    // send the message again by itself: a run that shows up late would do the work twice.
    return {
      kind: "host_timeout",
      resend: false,
      detail: "NanoClaw did not say in time whether it had started the agent",
    };
  }
  if (HOST_UNANSWERED.test(message)) {
    // Not the request that starts a run, which is told apart above: nothing has acted.
    return {
      kind: "host_slow",
      resend: true,
      detail: "NanoClaw did not answer in time",
    };
  }
  if (/wakeup was skipped/i.test(message)) {
    return {
      kind: "wakeup_skipped",
      resend: true,
      detail: "NanoClaw did not start the agent (it may be paused or over its budget)",
    };
  }
  if (OUTCOME_UNKNOWN.test(message)) {
    return {
      kind: "outcome_unknown",
      resend: false,
      detail: "I lost the connection to the agent run before it reported a result",
    };
  }
  // Paperclip's own database refused a statement. Its text is a column list of no use to a reader.
  // Paperclip's database layer names the statement it could not run, in full. The table says
  // enough, and the rest is column lists and placeholders.
  const query =
    /^Failed query: (insert into|update|delete from|select\b[\s\S]*? from) "([\w.]+)"/i.exec(
      message,
    );
  if (query) {
    const wrote = !/^select/i.test(query[1] ?? "");
    return {
      kind: "unknown",
      resend: false,
      detail: `NanoClaw's database refused a ${wrote ? "write to" : "read of"} "${query[2] ?? ""}"`,
    };
  }
  return { kind: "unknown", resend: false, detail: oneLine(message) || "unknown error" };
}

/**
 * How often the gateway sends a message again after an error nobody has classified, when no run
 * came of the request. Such an error often passes (Paperclip's database refusing one write), and
 * nothing has acted yet. After these tries the message is called failed, with the reason.
 */
export const UNCLASSIFIED_RESENDS = 3;

/** Seconds until the gateway sends a queued message again. */
export function resendDelaySeconds(attempt: number): number {
  // A broken plugin host is reloaded within a minute or two.
  return Math.min(300, 15 * 2 ** Math.min(Math.max(attempt, 0), 5));
}

/** How long a queued message is still worth sending, in seconds. */
export const RESEND_WINDOW_SECONDS = 2 * 3_600;

/** How long the gateway keeps following a run and Paperclip's retries of it, in seconds. */
export const FOLLOW_WINDOW_SECONDS = 24 * 3_600;

function clock(at: Date): string {
  const fallback = `${at.toISOString().slice(11, 16)} UTC`;
  return `<!date^${Math.floor(at.getTime() / 1000)}^{time}|${fallback}>`;
}

function quoted(hint: string | undefined): string {
  return hint ? ` The provider said: “${hint}”` : "";
}

/**
 * How every notice below opens, after its emoji. These are about the gateway, not answers, so the
 * relays that hand this bot's Slack replies to a Grok bot or a Codex session must skip them
 * (Leon, 2026-11-25). A new opening here also goes into `GATEWAY_NOTICE` in
 * packages/ai/leonsilicon/services/slack-as-leon/service.ts and `gatewayNotice` in
 * packages/ai/leonsilicon/services/slack22grokbot/policy.ts.
 */
export const NOTICE_OPENINGS = [
  "I couldn't start on this yet",
  "I can't answer yet",
  "I hit a temporary problem",
  "I gave up on this message",
  "I couldn't answer this",
  "I lost track of this run",
  "I couldn't complete this",
  // A reply or a notice Slack would not take where it belongs, sent to the owner's DM instead (in
  // slack-gateway.ts).
  "I couldn't post my reply",
  "I couldn't post this",
  // The list of missed messages, in slack-catch-up.ts.
  "Slack messages I missed",
] as const;

/** What the owner reads when the gateway will send the message again by itself. */
export function queuedNotice(failure: TurnFailure): string {
  if (failure.kind === "run_ahead") {
    return `:hourglass_flowing_sand: I couldn't start on this yet: ${failure.detail}. Your message is queued and I'll run it as soon as that run has ended.`;
  }
  return `:hourglass_flowing_sand: I couldn't start on this yet: ${failure.detail}. Your message is queued and I'll run it as soon as NanoClaw recovers.`;
}

/** What the owner reads when Paperclip is retrying the run and the answer will come later. */
export function waitingNotice(failure: TurnFailure, retryAt: Date | null): string {
  const when = retryAt ? ` around ${clock(retryAt)}` : " shortly";
  if (failure.kind === "provider_limit") {
    return `:hourglass_flowing_sand: I can't answer yet: ${failure.detail}. NanoClaw will try again${when}, and I'll post the answer here.${quoted(failure.providerHint)}`;
  }
  return `:hourglass_flowing_sand: I hit a temporary problem: ${failure.detail}. NanoClaw will try again${when}, and I'll post the answer here.`;
}

/** What the owner reads when Paperclip has not said for a while how a run stands. */
export function unreadRunNotice(): string {
  return ":hourglass_flowing_sand: I hit a temporary problem: NanoClaw isn't telling me how this run is going. I'm still watching, and I'll post the answer or the failure here.";
}

/**
 * What the owner reads when a run has failed and Paperclip does not return its list of runs, so
 * nobody can say whether it is trying the run again.
 */
export function unseenRetryNotice(failure: TurnFailure): string {
  return `:hourglass_flowing_sand: I hit a temporary problem: ${failure.detail}, and NanoClaw isn't telling me whether it is trying again. I'm still watching, and I'll post the answer or the failure here.`;
}

/** What the owner reads when a turn has failed for good. */
export function failedNotice(failure: TurnFailure, opts: { gaveUp?: boolean } = {}): string {
  if (opts.gaveUp) {
    return `:x: I gave up on this message after retrying: ${failure.detail}. Send it again when you want me to try once more.`;
  }
  if (failure.kind === "provider_limit") {
    return `:x: I couldn't answer this: ${failure.detail}, and NanoClaw has stopped retrying.${quoted(failure.providerHint)} Send it again once the limit has reset.`;
  }
  if (failure.kind === "outcome_unknown") {
    return `:warning: I lost track of this run: ${failure.detail}. It may have done some of the work. Reply here and I'll check what was done before continuing.`;
  }
  return `:x: I couldn't complete this: ${failure.detail}. Reply here to have me try again.`;
}
