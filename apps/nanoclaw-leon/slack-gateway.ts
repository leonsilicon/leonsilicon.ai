import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSessionEvent, PluginContext } from "#agent-sessions";
import {
  autolinear,
  paperclip22muse,
  slackAlwaysReact,
  slackAsLeonGuard,
  slackAutoJoin,
  slackFlatReplies,
} from "@-/ai.leonsilicon.configs.leon-policies";
import { attributedReply, CodexRelay, extractThreadReply, isCodexPost } from "#agent-threads";
import type { LeonPluginConfig } from "#config";
import { PLUGIN_ID, TOOL_NAMES } from "#constants";
import { PaperclipApi, type RunInfo } from "#paperclip-api";
import type { RunsApi } from "#runs-api";
import {
  CATCH_UP,
  compareTs,
  findMissedMessages,
  lasting,
  type MissedMessage,
  missedMessage,
  missedNotice,
  tsMs,
} from "#slack-catch-up";
import { HISTORY, type HistoryScope, historyBlock, readHistory } from "#slack-history";
import {
  cutWhole,
  markdownToSlack,
  mayHaveTaken,
  passing,
  SlackFileShareUnconfirmedError,
  SlackFileUnavailableError,
  SlackSocketModeClient,
  SlackWebClient,
  splitSlackMrkdwn,
  type SlackApiResponse,
  type SlackFileShare,
  type SocketEnvelope,
} from "#slack-client";
import { SLACK_FILE_ID, SlackImages } from "#slack-images";
import {
  classifyTurnFailure,
  failedNotice,
  FOLLOW_WINDOW_SECONDS,
  HOST_DISPOSED_MESSAGE,
  providerLimitHint,
  queuedNotice,
  RESEND_WINDOW_SECONDS,
  resendDelaySeconds,
  RunAheadError,
  RunMissedError,
  TurnRunError,
  UNCLASSIFIED_RESENDS,
  unreadRunNotice,
  unseenRetryNotice,
  waitingNotice,
  type TurnFailure,
} from "#turn-failures";

export interface SlackTurnContext {
  platform: "slack";
  user_id: string;
  scope_id: string;
  chat_id: string;
  channel_name: string;
  thread_id?: string;
  message_id: string;
  is_dm: boolean;
  is_issue_channel: boolean;
  is_agent_report: boolean;
  task_progress_ts?: string;
  is_top_level_follow_up?: boolean;
  /** The earlier messages this turn also answers, oldest first: ones that waited, or a stopped turn's. */
  earlier_message_ids?: string[];
}

export interface SlackGatewayHooks {
  onMuseThreadReply?: (
    event: Record<string, unknown>,
    team: string,
    channel: string,
    root: string,
    ts: string,
    actor: string,
    text: string,
  ) => boolean;
  onOrcaThreadReply?: (
    event: Record<string, unknown>,
    team: string,
    channel: string,
    root: string,
    ts: string,
    actor: string,
    text: string,
  ) => boolean;
  onOrcaCommand?: (params: {
    team: string;
    channel: string;
    threadTs: string;
    messageTs: string;
    actor: string;
    rawArgs: string;
  }) => Promise<string | null>;
  onPeerReportEdit?: (channel: string, event: Record<string, unknown>) => Promise<void>;
  onStartTaskThread?: (turn: SlackTurnContext) => Promise<{
    progressTs?: string;
    needsPlan?: boolean;
    followUp?: boolean;
    taskThread?: boolean;
    existingHandoff?: {
      id: string;
      channel: string;
      root: string | null;
      actor: string;
      request: string;
    };
  }>;
  /**
   * Show a turn's answer where the task shows it, e.g. on its Task Progress card. `handled` when
   * the answer needs no message of its own. `failed` says why Slack did not take it, and the
   * gateway then calls again later; `unsure` with it, that Slack may have taken a message all the
   * same. `since` (seconds) comes with a try after one that ended that way, or with its worker: a
   * message posted from then on is not posted again.
   */
  onTaskTurnFinished?: (
    turn: SlackTurnContext,
    finalText: string,
    opts: { since?: number },
  ) => Promise<{ handled: boolean; postedTs?: string; failed?: string; unsure?: boolean }>;
  /**
   * Show a notice on the Task Progress card while it has no answer, or clear it with null.
   * Resolves to whether the card is showing the notice.
   */
  onTaskTurnNotice?: (turn: SlackTurnContext, notice: string | null) => Promise<boolean>;
}

/** Timings the gateway runs on. Tests shorten them. */
export interface SlackGatewayTiming {
  /** How often an in-flight run is checked over Paperclip's REST API. */
  runPollMs: number;
  /** How long a stored terminal result waits for the run's own final event. */
  runEventGraceMs: number;
  /** How long a turn holds its conversation before the run is followed in the background. */
  inTurnCapMs: number;
  /** Without the REST API, how long a run may stay silent before its outcome counts as lost. */
  silentRunMs: number;
  /** How often queued and followed turns are checked. */
  followTickMs: number;
  /** How long after a run ends Paperclip may still create its retry. */
  retryAppearsWithinMs: number;
  /** How long a failed run's turn waits for Paperclip's list of runs, to look for a retry. */
  retryListWaitMs: number;
  /** How often the plugin host is probed, after the probes at startup. */
  hostProbeMs: number;
  /** When the plugin host is probed after startup. */
  startupProbesMs: number[];
  /** The least time between two "waiting" messages in one conversation. */
  waitingNoticeGapMs: number;
  /** How often a run being stopped for a redirect is checked until it has stopped. */
  redirectCheckMs: number;
  /**
   * How long after a held message's handling failed it is handled again, the first times. After
   * these it waits for the half-hourly read.
   */
  recallAfterMs: number[];
  /** How long a message waits at most for the one before it in its channel to be taken in. */
  intakeWaitMs: number;
  /** The time by which a held message's age is told. Tests set it. */
  clock: () => number;
}

const DEFAULT_TIMING: SlackGatewayTiming = {
  runPollMs: 10_000,
  runEventGraceMs: 3_000,
  inTurnCapMs: 45 * 60_000,
  silentRunMs: 30 * 60_000,
  followTickMs: 10_000,
  retryAppearsWithinMs: 45_000,
  retryListWaitMs: 600_000,
  // Host services are disposed when a worker is bounced, which the startup probes catch. The
  // later ones are a backstop, and each leaves an error line in Paperclip's log, so they are rare.
  hostProbeMs: 5 * 60_000,
  // Paperclip disposes a bounced worker's host services just after the worker starts.
  startupProbesMs: [3_000, 15_000],
  waitingNoticeGapMs: 30 * 60_000,
  redirectCheckMs: 1_000,
  recallAfterMs: [60_000, 5 * 60_000],
  intakeWaitMs: 60_000,
  clock: () => Date.now(),
};

/** Everything a Slack turn needs to run, and to deliver its reply after a restart. */
export interface SlackTurnRequest {
  convKey: string;
  turnContext: SlackTurnContext;
  fileReplyThread?: SlackReplyThread;
  event: Record<string, unknown>;
  initialFiles: unknown[];
  autolinearPrefix: string;
  replyFlat: boolean;
  reportRoute: string;
  trackReaction: boolean;
  /**
   * The owner's earlier messages in this conversation, oldest first, that waited while a turn
   * ran. This turn answers them together with its own message, in one reply.
   */
  earlier?: EarlierMessage[];
  /**
   * The received messages this turn answers, by their keys in `unsettled_messages`. They are
   * settled once the turn is on record. Not kept in a stored turn.
   */
  unsettled?: string[];
  /**
   * The keys the messages this turn answers were received under (`seen_messages`), which differ
   * from their channel and ts here when AutoLinear moved them. Held again after a redirect.
   */
  received?: string[];
  /** Its run was stopped because the owner sent a newer message, which takes it over. */
  interrupted?: boolean;
}

/** A message that waited for a turn and is answered by the turn of a later one. */
export interface EarlierMessage {
  ts: string;
  text: string;
  trackReaction: boolean;
  /** A turn was answering it when the owner's newer message stopped that turn's run. */
  interrupted?: boolean;
}

/** The run a conversation's turn is waiting on. */
interface RunningTurn {
  runId: string;
  request: SlackTurnRequest;
  /** Stop the run so the owner's newer message takes over. False when Paperclip did not stop it. */
  redirect(): Promise<boolean>;
}

/** How the run a turn started has ended, as far as the turn itself waits for it. */
type RunResult =
  | { kind: "succeeded"; finalText: string }
  | { kind: "ended"; status: string; error: string; errorCode: string }
  // Still running when the turn stopped holding its conversation.
  | { kind: "detached" }
  // Stopped for the owner's newer message, whose turn answers this one's messages as well.
  | { kind: "redirected" };

interface TurnRow {
  turn_id: string;
  conv_key: string;
  channel: string;
  ts: string;
  started_at: number;
  status: string;
  run_id: string | null;
  payload: string | null;
  attempts: number;
  noticed: number;
  failure_kind: string | null;
  last_error: string | null;
  /** Paperclip was asked to stop the turn's run for the owner's newer message. */
  redirect_asked: number;
  /** The reply to post while the turn is `delivering`, or the notice a failed turn still owes. */
  reply: string | null;
  /** How many parts of the reply Slack has taken. */
  delivered: number;
  /**
   * When Paperclip was asked to start the turn's run, while its answer is not on record: a run
   * may come of that request, also after the worker that made it has ended.
   */
  start_asked_at: number | null;
  /**
   * When what the turn posts next, a part of its reply or the notice it owes, was sent to Slack,
   * while it is not on record whether Slack took it. Slack is asked before it is posted again.
   */
  post_began_at: number | null;
  /**
   * When the turn's reply began to move to the owner's DM, after Slack refused it in its channel.
   * A try that finds this asks Slack about each part there before it posts it.
   */
  dm_began_at: number | null;
  /**
   * How many parts of that reply the owner's DM has taken, each put on record as it is posted.
   * A later try goes on from here, so no part is posted twice and none is left out.
   */
  dm_delivered: number;
  /**
   * When Paperclip answered this turn's request to start a run with an error nobody has
   * classified. Such an error can come after Paperclip made the run, so the request stays on
   * record (`start_asked_at`) and the run is looked for before the message is sent again. Null
   * again with the next request.
   */
  start_failed_at: number | null;
  updated_at: number | null;
}

export const NO_ANSWER_NOTICE =
  "I finished without writing an answer. If you expected one, ask me again.";

/** `active_turns.noticed` bits: what the owner has been shown about a turn that isn't done. */
const NOTICED_REACTION = 1;
const NOTICED_MESSAGE = 2;
const NOTICED_CARD = 4;
/**
 * Told that Paperclip is not saying how the turn's run stands. Kept apart from the turn's other
 * notices, which are about something else: a turn that had one of those is told this too, once.
 */
const NOTICED_SILENCE = 8;

/**
 * A file's name as one short line of a prompt: whoever names a file writes it, so it gets no line
 * break or control character of its own, and no room to pass for a block of the prompt.
 */
function nameInLine(name: string): string {
  // Every control and separator character, a line break among them, becomes a space. A name of
  // any length is cut first, so the work stays small.
  const line = cutWhole(name, 2_000)
    .replaceAll(/[\p{C}\p{Z}]+/gu, " ")
    .trim();
  return line.length > 120 ? `${cutWhole(line, 119)}…` : line || "a file";
}

/** Slack's ID of a file attached to a message, when it has one. */
function attachmentId(file: unknown): string | null {
  const id = file && typeof file === "object" ? (file as { id?: unknown }).id : null;
  return typeof id === "string" && SLACK_FILE_ID.test(id) ? id : null;
}

/** What a file attached to a Slack message is called, for a line that says it was not loaded. */
function attachmentName(file: unknown): string {
  const named =
    file && typeof file === "object" ? (file as { name?: unknown; title?: unknown }) : {};
  const name = typeof named.name === "string" ? named.name : named.title;
  return nameInLine(typeof name === "string" ? name : "");
}

/** A session ID no plugin session has. Sending to it tests the plugin host without waking an agent. */
const HOST_PROBE_SESSION_ID = "00000000-0000-4000-8000-000000000000";

const TURN_COLUMNS =
  "turn_id, conv_key, channel, ts, started_at, status, run_id, payload, attempts, noticed, failure_kind, last_error, redirect_asked, reply, delivered, start_asked_at, post_began_at, dm_began_at, dm_delivered, start_failed_at, updated_at";

/** A failure notice as a turn's row keeps it in `reply` until Slack has taken it. */
interface OwedNotice {
  channel: string;
  thread_ts?: string;
  text: string;
  /** The messages the turn answered, which show the failure once the notice is posted. */
  marks?: string[];
  /** The channel of those messages, when the notice goes to the owner's DM instead. */
  marksIn?: string;
}

/** How a message is marked once its turn has ended, as `owed_marks` keeps it until Slack took it. */
interface OwedMark {
  message_key: string;
  /** `cleared` takes the hourglass off a stopped turn's message, which another turn answers. */
  state: "done" | "failed" | "cleared";
  hourglass: number;
  tries: number;
}

/** How long after each failed try a message's marks are tried again (seconds), then no more. */
const MARK_RETRY_SECONDS = [15, 60, 300, 900, 3_600, 3_600];

/**
 * How long the messages of a conversation wait for a run the last worker was stopping for them
 * (seconds since it asked). The run of a turn that is stopped ends within seconds. Past this the
 * run is taken for one that will not stop, and they start without the stopped turn's messages.
 */
const REDIRECT_PENDING_SECONDS = 120;
/** How often a message that waits for a run of its conversation to end looks whether it has. */
const RUN_AHEAD_CHECK_SECONDS = 15;
/** After how long the owner is told what such a message waits for: a run asked to stop is gone by then. */
const RUN_AHEAD_TOLD_SECONDS = 60;
const LONG_PROMPT_DIR = "paperclip-slack-messages";
/** A run is followed for a day, so the files its prompt names are kept for two. */
const TURN_FILES_KEPT_MS = 2 * 86_400_000;

/** How long the posts Slack confirmed stay on record (seconds), to tell a post in doubt from them. */
const OWN_POSTS_KEPT_SECONDS = 2 * 86_400;

/**
 * This build writes down that it is running with every tick of its follower. A turn touched
 * longer than this after the last such note (seconds) was touched by a build that does not keep
 * the `start_asked_at` and `post_began_at` markers: one installed in between, after a rollback.
 */
const MARKERS_KEPT_SLACK_SECONDS = 120;

/** How long a turn that ended with nothing owed stays on record (seconds). */
const ENDED_TURNS_KEPT_SECONDS = 90 * 86_400;

/** A held message as `unsettled_messages` keeps it. */
interface HeldRow {
  message_key: string;
  event: string | null;
  team: string | null;
  request: string | null;
}

/** How long a stopping gateway waits for a reply being posted, or a run being started, to be recorded. */
const STOP_GRACE_MS = 7_000;

/** Slack will not take a post that failed for one of these, however often it is sent. */
const LASTING_POST_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "msg_too_long",
  "no_text",
  "restricted_action",
  "thread_not_found",
  "cannot_reply_to_message",
  "messages_tab_disabled",
]);

/** A reply Slack keeps refusing is given up on after this many tries, about six hours. */
const DELIVERY_TRIES = 80;

/**
 * How often, ten seconds apart, the gateway asks Paperclip again for a turn's run before it sends
 * the message without knowing whether one was started.
 */
const RUN_LOOKS = 3;

/**
 * The waits, in seconds, between the looks for the run of a turn whose start Paperclip did not
 * answer in time: at 10 s, 30 s, 70 s and 150 s after the request ended. Paperclip starts the run
 * whenever it gets to the request, which nothing takes back, so the turn is called failed only
 * after the last look, and its message is never sent again without the owner asking.
 */
const START_LOOK_SECONDS = [10, 20, 40, 80];

/** After this many looks in a row that Paperclip did not answer, the owner is told the message waits. */
const BLIND_LOOKS_TOLD = 8;

/**
 * How long past its own limit a turn or a held message may stay before it counts as outlived.
 * Every wait of the gateway has an end, so nothing should get here: this is the net under them.
 */
const OUTLIVED_GRACE_SECONDS = 15 * 60;

/** For this long, what outlived its limit is something loading the plugin again should take up. */
const OUTLIVED_RELOAD_SECONDS = 3_600;

/** A held message may wait this long for the turns ahead of it in a busy conversation. */
const HELD_IN_HAND_SECONDS = 6 * 3_600;

/**
 * How far this machine's clock may be ahead of Slack's, in seconds, when Slack is asked for what
 * was posted since a time taken here.
 */
const POST_CLOCK_SECONDS = 30;

/** In place of Slack's error for a post, when Slack could not say whether it already has it. */
const POST_UNANSWERED = "no_answer";

/**
 * After this many tries in a row at which Slack could not say whether it has a post, the post is
 * made all the same: one posted twice is better than one never posted. The tries are those of a
 * delivery, 15 seconds apart at first and five minutes at most.
 */
const UNANSWERED_ASKS = 6;

/** Seconds before a reply Slack refused is posted again: 15 s, doubling to five minutes. */
const deliveryDelaySeconds = (tries: number): number => Math.min(300, 15 * 2 ** Math.min(tries, 6));

interface AutoJoinState {
  members: Record<string, string[]>;
  left: Record<string, string[]>;
}

interface SlackReplyThread {
  channel: string;
  threadTs: string;
}

interface ActiveSlackTurn {
  context: SlackTurnContext;
  fileReplyThread?: SlackReplyThread;
  fileShares: Map<string, Promise<SlackFileShare>>;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseTurnRequest(payload: string | null): SlackTurnRequest | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as Partial<SlackTurnRequest>;
    if (!parsed.convKey || !parsed.turnContext?.chat_id || !parsed.turnContext.message_id) {
      return null;
    }
    const earlier = (Array.isArray(parsed.earlier) ? parsed.earlier : [])
      .filter((message) => typeof message?.ts === "string" && typeof message.text === "string")
      .map((message) => ({
        ts: message.ts,
        text: message.text,
        trackReaction: Boolean(message.trackReaction),
        ...(message.interrupted === true && { interrupted: true }),
      }));
    return {
      convKey: parsed.convKey,
      turnContext: parsed.turnContext,
      fileReplyThread: parsed.fileReplyThread,
      event: parsed.event ?? {},
      initialFiles: Array.isArray(parsed.initialFiles) ? parsed.initialFiles : [],
      autolinearPrefix: parsed.autolinearPrefix ?? "",
      replyFlat: Boolean(parsed.replyFlat),
      reportRoute: parsed.reportRoute ?? "existing",
      trackReaction: Boolean(parsed.trackReaction),
      ...(earlier.length > 0 && { earlier }),
      ...(parsed.interrupted === true && { interrupted: true }),
      ...(Array.isArray(parsed.received) && {
        received: parsed.received.filter((key): key is string => typeof key === "string"),
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Why Paperclip is woken for a turn, which it keeps with the run. It names the turn, so a run can
 * be told to be this turn's, and no other's, when the worker ended before learning the run's ID.
 */
function runReason(turn: SlackTurnContext, turnId: string): string {
  return `Slack message in #${turn.channel_name} (turn ${turnId})`;
}

/** The turn a reason made by `runReason` names, if it is one. */
function turnOfReason(reason: string): string | undefined {
  return reason.match(/ \(turn ([^()\s]+)\)$/)?.[1];
}

/** The task key of a conversation's Paperclip session, which Paperclip keeps with each of its runs. */
function sessionTaskKey(convKey: string): string {
  return `plugin:${PLUGIN_ID}:session:slack:${convKey}`;
}

/** The event kept with a held message, when it names the message it is. */
function parseHeldEvent(stored: string | null): Record<string, unknown> | null {
  if (!stored) return null;
  try {
    const event = JSON.parse(stored) as Record<string, unknown> | null;
    if (!event || typeof event !== "object" || Array.isArray(event)) return null;
    return typeof event.channel === "string" && typeof event.ts === "string" ? event : null;
  } catch {
    return null;
  }
}

/**
 * Held events oldest first, by Slack's own time. They are on record in the order they arrived,
 * and Slack can deliver an earlier message after a later one.
 */
function oldestFirst<Held extends { event: Record<string, unknown> }>(held: Held[]): Held[] {
  const at = (one: Held): string => (typeof one.event.ts === "string" ? one.event.ts : "");
  return held.toSorted((a, b) => compareTs(at(a), at(b)));
}

/** A Slack message's own text. */
function messageText(event: Record<string, unknown>): string {
  return typeof event.text === "string" ? event.text.trim() : "";
}

/**
 * One turn for messages that waited in the same conversation, oldest first: the turn of the
 * newest, which also carries the others' text, files and reactions.
 */
export function joinTurns(waited: SlackTurnRequest[]): SlackTurnRequest {
  const ordered = waited.toSorted((a, b) =>
    a.turnContext.message_id.localeCompare(b.turnContext.message_id, "en", { numeric: true }),
  );
  const newest = ordered.at(-1);
  if (!newest) throw new Error("joinTurns needs at least one turn");
  if (ordered.length === 1) return newest;
  // Every message of every request, the newest's own earlier ones too, each once, oldest first.
  const all = new Map<string, EarlierMessage>();
  const add = (message: EarlierMessage): void => {
    const known = all.get(message.ts);
    all.set(message.ts, known?.interrupted || !message.interrupted ? (known ?? message) : message);
  };
  for (const request of ordered) {
    for (const message of request.earlier ?? []) add(message);
    if (request === newest) continue;
    add({
      ts: request.turnContext.message_id,
      text: messageText(request.event),
      trackReaction: request.trackReaction,
      ...(request.interrupted && { interrupted: true }),
    });
  }
  const earlier = [...all.values()].toSorted((a, b) =>
    a.ts.localeCompare(b.ts, "en", { numeric: true }),
  );
  const joined: SlackTurnRequest = {
    ...newest,
    initialFiles: ordered.flatMap((request) => request.initialFiles),
    autolinearPrefix: [...new Set(ordered.map((request) => request.autolinearPrefix))]
      .filter(Boolean)
      .join("\n\n"),
    earlier,
    unsettled: ordered.flatMap((request) => request.unsettled ?? []),
    received: ordered.flatMap((request) => request.received ?? []),
  };
  // What was interrupted is now among `earlier`.
  delete joined.interrupted;
  return joined;
}

/** What a turn says to the agent: its message, or each message it answers, oldest first. */
function turnText(request: SlackTurnRequest): string {
  const own = messageText(request.event);
  const earlier = request.earlier ?? [];
  if (!earlier.length) return own;
  const all = [...earlier, { ts: request.turnContext.message_id, text: own, interrupted: false }];
  return all
    .map(
      (message, i) =>
        `Message ${i + 1} of ${all.length} (ts=${message.ts}${message.interrupted ? "; you were answering it when a newer message stopped you" : ""}):\n${message.text || "(empty message)"}`,
    )
    .join("\n\n");
}

/** What the agent is told about a turn that answers several messages. */
function joinedTurnNote(request: SlackTurnRequest): string | null {
  const earlier = request.earlier ?? [];
  if (!earlier.length) {
    return request.interrupted
      ? "Your earlier run on this message was stopped before it replied. Some of what it did, such as tool calls and changes in other apps, may already have happened: check before repeating anything."
      : null;
  }
  const count = earlier.length + 1;
  const answer =
    "Answer them together in one reply. Where a later message changes or replaces an earlier one, follow the later one.";
  if (!earlier.some((message) => message.interrupted)) {
    return `These ${count} messages arrived while you were still answering an earlier one, and none of them has a reply yet. ${answer}`;
  }
  return `Your run on the messages marked below was stopped because the owner sent a newer message, so none of these ${count} messages has a reply yet. Some of what that run did, such as tool calls and changes in other apps, may already have happened: check before repeating anything. ${answer}`;
}

const UNSEEN_KEEP_MS = 120_000;
const MAX_SLACK_IMAGE_BYTES = 20 * 1024 * 1024;
/** The same for the files of one message that are not images. They are held in memory once. */
const MAX_SLACK_FILE_BYTES = 25 * 1024 * 1024;
/**
 * How long a turn spends fetching what is attached to its message before it starts without the
 * rest: Slack can hold each download for its full time limit, and the message has waited by then.
 */
const ATTACHMENTS_WITHIN_MS = 90_000;
/** How often the kept attachments are looked through for ones past their time, with no turn keeping a new one. */
const ATTACHMENT_SWEEP_MS = 6 * 3_600_000;
const FILE_SHARE_WAIT_MS = 5_000; // Keep the first response inside the Tool Gateway timeout.
const LOST_TURN_NOTE =
  "[Notice: The previous Slack turn in this conversation was interrupted by a gateway restart. " +
  "Some of its tool calls or external side effects may already have happened. Check what was done " +
  "before repeating any action.]";

export class SlackGateway {
  readonly slack: SlackWebClient;
  readonly inviterSlack: SlackWebClient | null;
  readonly codexRelay: CodexRelay | null;
  private readonly ctx: PluginContext;
  private readonly config: LeonPluginConfig;
  private readonly hooks: SlackGatewayHooks;
  private readonly db: DatabaseSync;
  /** The images of each conversation, kept for its later turns. */
  private readonly images: SlackImages;
  private readonly socket: SlackSocketModeClient | null;
  private readonly recentInbound = new Map<string, number>();
  private readonly processedTs = new Set<string>();
  private readonly activeTurnsByRun = new Map<string, ActiveSlackTurn>();
  private readonly activeTurnChats = new Map<string, number>();
  private readonly conversationChains = new Map<string, Promise<void>>();
  /** Messages waiting for their conversation's turn, in the order they arrived. */
  private readonly waitingTurns = new Map<string, SlackTurnRequest[]>();
  /** The run each conversation's turn waits on, while that turn holds the conversation. */
  private readonly runningTurns = new Map<string, RunningTurn>();
  private readonly autoJoinStatePath: string;
  private autoJoinState: AutoJoinState = { members: {}, left: {} };
  private autoJoinTimer: ReturnType<typeof setInterval> | null = null;
  private turnsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private mostRecentTurn: SlackTurnContext | undefined;
  private settledLostTurnsCount = 0;
  private forgottenAtBootCount = 0;
  private readonly api: RunsApi;
  private readonly timing: SlackGatewayTiming;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private followTimer: ReturnType<typeof setInterval> | null = null;
  private hostProbeTimer: ReturnType<typeof setInterval> | null = null;
  private followBusy = false;
  /** No new work is started. What is in flight may still be recorded until the database closes. */
  private stopped = false;
  private dbClosed = false;
  private closing: Promise<void> | null = null;
  /**
   * Ends each wait for a run that is still in flight. A wait whose run Paperclip is still starting
   * ends once Paperclip has answered, so the run is on record, unless it is forced.
   */
  private readonly runWaits = new Set<(reason: Error, force?: boolean) => void>();
  /**
   * Work whose result must be on record before the database closes: a reply being posted, and a
   * run Paperclip is starting. A stopping gateway waits for it, for a few seconds at most.
   */
  private readonly finishing = new Set<Promise<unknown>>();
  /** The turns whose reply this worker is posting now. */
  private readonly deliveringTurns = new Set<string>();
  /** The turns whose notice this worker is posting now. */
  private readonly noticingTurns = new Set<string>();
  /** The conversations with a turn the follower is just now sending again, or looking for. */
  private readonly resending = new Set<string>();
  /**
   * How many turns of each conversation are in line to be sent again: asked of the conversation's
   * queue and not yet run by it. Such a turn is on record as running, with no run.
   */
  private readonly resendsInLine = new Map<string, number>();
  /**
   * Since when Paperclip has not said how a followed turn's run stands (the run cannot be read,
   * or it has failed and the list that would show a retry of it cannot), and whether this worker
   * has logged it.
   */
  private readonly silentSince = new Map<string, { since: number; said: boolean }>();
  /** When a run that carries no time of its end was first seen to have ended. */
  private readonly endSeenAt = new Map<string, number>();
  /** Whether this worker has put back what the last one held. */
  private recalledOnce = false;
  /** The held messages this worker has in hand: with its handler, or waiting for a turn. */
  private readonly inHand = new Set<string>();
  /** How often Paperclip could not say whether it had started a run for a turn. */
  private readonly runLooks = new Map<string, number>();
  /** How often in a row Paperclip could not be asked for the run of a turn whose start is in doubt. */
  private readonly blindLooks = new Map<string, number>();
  /** How often in a row Slack could not say whether it has what a turn posted. */
  private readonly unansweredAsks = new Map<string, number>();
  private recallBusy = false;
  /** How often a held message's handling failed in this worker. */
  private readonly recallTries = new Map<string, number>();
  /** When the last quick try on record for a held message is due, by this worker's clock. */
  private readonly recallDueAt = new Map<string, number>();
  /** The turns whose run this worker asked Paperclip to stop for the owner's newer message. */
  private readonly ownRedirects = new Set<string>();
  /** The followed runs this worker asked Paperclip to stop for a newer message. */
  private readonly followedStops = new Set<string>();
  /** The held messages a handler of this worker failed on, which this worker handles again. */
  private readonly ownFailed = new Set<string>();
  /** The taking in of each channel's messages, which goes one message at a time. */
  private readonly intakes = new Map<string, Promise<void>>();
  /** Whether the marks owed to messages are being set now. */
  private marksBusy = false;
  /** Whether Paperclip accepts messages from this worker. A bounced worker can be left unable to. */
  private hostState: "unknown" | "ok" | "disposed" = "unknown";
  private hostCheckedAt = 0;
  private selfReloadRequestedAt = 0;
  private lastTurn: { at: number; ok: boolean; kind?: string } | null = null;
  private consecutiveFailures = 0;
  private readonly lastWaitingNoticeAt = new Map<string, number>();
  private readonly startedAt = Date.now();
  private catchUpTimer: ReturnType<typeof setInterval> | null = null;
  private catchUpBusy = false;
  private attachmentsSweptAt = 0;
  /** The missed messages being handled, each until its turn ends. */
  private readonly catchUpHandling = new Set<Promise<void>>();
  private lastCatchUp: Record<string, unknown> | null = null;
  /** When a read of Slack's history last ran to its end. */
  private lastCatchUpReadAt = 0;

  constructor(opts: {
    ctx: PluginContext;
    config: LeonPluginConfig;
    hooks: SlackGatewayHooks;
    timing?: Partial<SlackGatewayTiming>;
    /** The run layer to read and stop runs with. Defaults to Paperclip's REST API (the tests). */
    api?: RunsApi;
  }) {
    this.ctx = opts.ctx;
    this.config = opts.config;
    this.hooks = opts.hooks;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.api =
      opts.api ??
      new PaperclipApi({
        baseUrl: opts.config.paperclipApiUrl,
        apiKey: opts.config.paperclipApiKey,
      });
    this.slack = new SlackWebClient(opts.config.slackBotToken);
    this.inviterSlack = opts.config.slackAutoJoinUserToken
      ? new SlackWebClient(opts.config.slackAutoJoinUserToken)
      : null;

    mkdirSync(opts.config.dataDir, { recursive: true, mode: 0o700 });
    const { agentFiles } = opts.config;
    this.images = agentFiles
      ? new SlackImages(agentFiles.dir, { makeRoot: (root) => agentFiles.ensure(root) })
      : new SlackImages(opts.config.dataDir);
    this.db = new DatabaseSync(path.join(opts.config.dataDir, "slack-gateway.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS slack_sessions (
        conv_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS active_turns (
        turn_id TEXT PRIMARY KEY,
        conv_key TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_recovery_notes (
        conv_key TEXT PRIMARY KEY,
        settled_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen_messages (
        message_key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS unsettled_messages (
        message_key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gateway_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owed_marks (
        message_key TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        hourglass INTEGER NOT NULL DEFAULT 0,
        tries INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS own_posts (
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        at INTEGER NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (channel, ts)
      );
    `);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // A turn outlives the worker that started it: its request is kept so it can be sent again, and
    // its run so the reply can still be delivered.
    const turnColumns = new Set(
      (this.db.prepare("PRAGMA table_info(active_turns)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    for (const [name, definition] of [
      ["run_id", "TEXT"],
      ["payload", "TEXT"],
      ["attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["next_check_at", "INTEGER"],
      ["noticed", "INTEGER NOT NULL DEFAULT 0"],
      ["failure_kind", "TEXT"],
      ["last_error", "TEXT"],
      ["updated_at", "INTEGER"],
      ["redirect_asked", "INTEGER NOT NULL DEFAULT 0"],
      ["reply", "TEXT"],
      ["delivered", "INTEGER NOT NULL DEFAULT 0"],
      ["start_asked_at", "INTEGER"],
      ["post_began_at", "INTEGER"],
      ["dm_began_at", "INTEGER"],
      ["dm_delivered", "INTEGER NOT NULL DEFAULT 0"],
      ["start_failed_at", "INTEGER"],
    ] as const) {
      if (!turnColumns.has(name)) {
        this.db.exec(`ALTER TABLE active_turns ADD COLUMN ${name} ${definition}`);
      }
    }
    // The build before these two columns did not record what they say. What it left under way is
    // taken for in doubt, once: a run is looked for, and Slack is asked, before anything is sent.
    if (!turnColumns.has("start_asked_at")) {
      this.db.exec(
        "UPDATE active_turns SET start_asked_at = COALESCE(updated_at, started_at) WHERE status = 'running' AND run_id IS NULL",
      );
    }
    if (!turnColumns.has("post_began_at")) {
      this.db.exec(
        "UPDATE active_turns SET post_began_at = COALESCE(updated_at, started_at) WHERE reply IS NOT NULL AND (status = 'delivering' OR (status IN ('failed', 'interrupted') AND failure_kind IS NOT 'undeliverable' AND next_check_at IS NOT NULL))",
      );
    }
    // The same for what such a build touched after this one last ran: it was installed in
    // between, after a rollback, and left the markers as they were.
    const kept = this.getState("markers_kept");
    if (typeof kept?.at === "number") {
      const since = kept.at + MARKERS_KEPT_SLACK_SECONDS;
      this.db
        .prepare(
          "UPDATE active_turns SET start_asked_at = COALESCE(updated_at, started_at) WHERE status = 'running' AND run_id IS NULL AND start_asked_at IS NULL AND COALESCE(updated_at, started_at) > ?",
        )
        .run(since);
      this.db
        .prepare(
          "UPDATE active_turns SET post_began_at = COALESCE(updated_at, started_at) WHERE reply IS NOT NULL AND post_began_at IS NULL AND COALESCE(updated_at, started_at) > ? AND (status = 'delivering' OR (status IN ('failed', 'interrupted') AND failure_kind IS NOT 'undeliverable' AND next_check_at IS NOT NULL))",
        )
        .run(since);
    }
    this.setState("markers_kept", { at: nowSeconds() });
    // `redirect_asked` says when the run was asked to stop. An earlier build wrote 1 for "asked".
    this.db.exec(
      "UPDATE active_turns SET redirect_asked = COALESCE(updated_at, started_at) WHERE redirect_asked = 1 AND status IN ('running', 'following')",
    );
    // A held message is kept with what is needed to handle it again: the event as Slack sent it,
    // and its turn's request once the handler has made one.
    const heldColumns = new Set(
      (this.db.prepare("PRAGMA table_info(unsettled_messages)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    for (const name of ["event", "team", "request"]) {
      if (!heldColumns.has(name)) {
        this.db.exec(`ALTER TABLE unsettled_messages ADD COLUMN ${name} TEXT`);
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS active_turns_status ON active_turns(status)");
    // The posts Slack confirmed, for as long as a post in doubt could be taken for one of them.
    this.forgetOldPosts();
    this.slack.recordPostsIn({
      add: (channel, ts, owner) => {
        if (this.dbClosed) return;
        this.db
          .prepare("INSERT OR IGNORE INTO own_posts(channel, ts, at, owner) VALUES (?, ?, ?, ?)")
          .run(channel, ts, nowSeconds(), owner);
      },
      ownerOf: (channel, ts) => {
        if (this.dbClosed) return undefined;
        const post = this.db
          .prepare("SELECT owner FROM own_posts WHERE channel = ? AND ts = ?")
          .get(channel, ts) as { owner: string } | undefined;
        return post?.owner;
      },
    });

    const autoJoinDir = path.join(opts.config.dataDir, "slack-auto-join");
    mkdirSync(autoJoinDir, { recursive: true, mode: 0o700 });
    this.autoJoinStatePath = path.join(autoJoinDir, "state.json");
    this.loadAutoJoinState();

    this.codexRelay =
      !opts.config.beeperRemote && !this.isDisabled("agent_threads")
        ? new CodexRelay({
            dataDir: opts.config.dataDir,
            beeperBin: opts.config.beeperBin,
            beeperHome: opts.config.beeperHome,
            notify: async (channel, root, text) => {
              const res = await this.slack.postMessage({ channel, thread_ts: root, text });
              return Boolean(res.ok) || !passing(res);
            },
            log: (level, msg) => this.log(level, msg),
          })
        : null;

    if (
      opts.config.slackSocketModeEnabled &&
      opts.config.slackBotToken &&
      opts.config.slackAppToken
    ) {
      this.socket = new SlackSocketModeClient({
        appToken: opts.config.slackAppToken,
        onEnvelope: (env) => this.handleEnvelope(env),
        // Slack sends again what it sent during a short gap. Reading the history just after that
        // finds the rest.
        onConnected: () => this.later(3_000, () => void this.catchUp({ urgent: true })),
        log: (level, msg) => this.log(level, msg),
      });
    } else {
      this.socket = null;
    }
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    this.ctx.logger[level](msg);
  }

  private forgetOldPosts(): void {
    if (this.dbClosed) return;
    this.db
      .prepare("DELETE FROM own_posts WHERE at < ?")
      .run(nowSeconds() - OWN_POSTS_KEPT_SECONDS);
  }

  isDisabled(feature: string): boolean {
    return this.config.disabledFeatures.has(feature.replaceAll("-", "_"));
  }

  status(): Record<string, unknown> {
    const count = (status: string): number =>
      this.stopped || this.dbClosed
        ? 0
        : (
            this.db
              .prepare("SELECT COUNT(*) AS n FROM active_turns WHERE status = ?")
              .get(status) as { n: number }
          ).n;
    const iso = (at: number): string | null => (at ? new Date(at).toISOString() : null);
    const problems: string[] = [];
    if (this.hostState === "disposed") {
      problems.push("Paperclip no longer accepts messages from this worker; reload the plugin");
    }
    const socketDownMs = this.socket?.disconnectedSince
      ? Date.now() - this.socket.disconnectedSince
      : 0;
    if (socketDownMs > 90_000) {
      problems.push(
        `Slack Socket Mode has been disconnected for ${Math.round(socketDownMs / 1000)}s`,
      );
    }
    const outlived = this.outlived();
    // A worker that starts takes up every turn and held message on record.
    if (outlived.fresh) problems.push(`${outlived.fresh}; reload the plugin`);
    const stuck = [outlived.old, this.historyUnread()].filter(Boolean).join("; ");
    return {
      healthy: problems.length === 0,
      problems,
      slackConfigured: Boolean(this.config.slackBotToken),
      socketModeEnabled: this.config.slackSocketModeEnabled,
      socketConnected: this.socket?.connected ?? false,
      socketConnectedAt: iso(this.socket?.connectedAt ?? 0),
      socketReconnects: this.socket?.reconnects ?? 0,
      lastSlackEventAt: iso(this.socket?.lastEnvelopeAt ?? 0),
      hostState: this.hostState,
      hostCheckedAt: iso(this.hostCheckedAt),
      selfReloadRequestedAt: iso(this.selfReloadRequestedAt),
      paperclipApiConfigured: this.api.available(),
      startedAt: iso(this.startedAt),
      activeTurns: this.activeTurnsByRun.size,
      queuedTurns: count("queued"),
      followedTurns: count("following"),
      // Every turn on record that has not ended, also one between two of those states.
      openTurns: count("running") + count("queued") + count("following") + count("delivering"),
      deliveringTurns: count("delivering"),
      // Not among `problems`: loading the plugin again does not make Slack take a reply.
      repliesNotPosted: this.repliesNotPosted(),
      // Not among `problems` either: what loading the plugin again did not take up, or would not.
      stuck: stuck || null,
      lastTurn: this.lastTurn && { ...this.lastTurn, at: iso(this.lastTurn.at) },
      lastCatchUp: this.lastCatchUp,
      consecutiveFailures: this.consecutiveFailures,
      providerLimit: this.getState("provider_limit"),
      settledLostTurnsAtBoot: this.settledLostTurnsCount,
      unsettledMessagesAtBoot: this.forgottenAtBootCount,
      codexRelayRunning: Boolean(this.codexRelay),
    };
  }

  getActiveSlackTurn(runId?: string, useMostRecent = true): SlackTurnContext | undefined {
    return (
      (runId ? this.activeTurnsByRun.get(runId)?.context : undefined) ??
      (useMostRecent ? this.mostRecentTurn : undefined)
    );
  }

  /** Whether the run is answering a Slack request from Leon, including one AutoLinear moved. */
  ownerRequestActive(runId: string): boolean {
    return Boolean(this.activeTurnsByRun.get(runId)?.fileReplyThread);
  }

  async shareReplyFile(
    runId: string,
    request: {
      key: string;
      read: () => Promise<{ filename: string; bytes: Buffer<ArrayBuffer>; comment?: string }>;
    },
    tool: string = TOOL_NAMES.gmailAttachToSlack,
  ) {
    const turn = this.activeTurnsByRun.get(runId);
    const thread = turn?.fileReplyThread;
    if (!thread) throw new Error("File sharing requires an active Slack request from the owner");

    let share = turn.fileShares.get(request.key);
    if (!share) {
      share = request.read().then((file) => {
        if (this.activeTurnsByRun.get(runId) !== turn)
          throw new Error("The Slack request ended before the file could be shared");
        return this.slack.uploadThreadFile(thread.channel, thread.threadTs, file);
      });
      turn.fileShares.set(request.key, share);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        share,
        new Promise<{ status: "pending"; note: string }>((resolve) => {
          timer = setTimeout(() => {
            resolve({
              status: "pending",
              note: `Call ${tool} again with the same arguments to check delivery.`,
            });
          }, FILE_SHARE_WAIT_MS);
        }),
      ]);
    } catch (err) {
      if (
        !(err instanceof SlackFileShareUnconfirmedError) &&
        turn.fileShares.get(request.key) === share
      )
        turn.fileShares.delete(request.key);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  start(): void {
    this.stopped = false;
    // slack_lost_turns: pick up the turns a previous worker left unfinished
    if (!this.isDisabled("slack_lost_turns")) {
      this.settleTurnsAtBoot();
      // What the last worker received and never gave a turn is handled by `recallHeld`, with the
      // first read of Slack's history.
      this.forgottenAtBootCount = (
        this.db.prepare("SELECT COUNT(*) AS n FROM unsettled_messages").get() as { n: number }
      ).n;
    }
    this.db.prepare("DELETE FROM seen_messages WHERE seen_at < ?").run(nowSeconds() - 14 * 86_400);
    // Turns that ended long ago with nothing owed are of no use to anyone.
    this.db
      .prepare("DELETE FROM active_turns WHERE status IN ('done', 'redirected') AND started_at < ?")
      .run(nowSeconds() - ENDED_TURNS_KEPT_SECONDS);
    // A new worker has a fresh plugin host, so queued messages need not wait out their backoff.
    this.db
      .prepare("UPDATE active_turns SET next_check_at = ? WHERE status IN ('queued', 'delivering')")
      .run(nowSeconds());
    this.codexRelay?.start();

    if (this.socket) {
      this.socket.start();
      this.catchUpTimer = setInterval(() => void this.catchUp(), CATCH_UP.everyMs);
      this.catchUpTimer.unref?.();
    } else {
      this.log(
        "info",
        "slack-gateway: Socket Mode disabled (slackSocketModeEnabled=false); tools & HTTP APIs ready",
      );
    }

    this.followTimer = setInterval(() => void this.followDueTurns(), this.timing.followTickMs);
    this.followTimer.unref?.();
    this.later(1_000, () => void this.followDueTurns());

    if (this.config.companyId) {
      for (const delayMs of this.timing.startupProbesMs) {
        this.later(delayMs, () => void this.probeHost());
      }
      this.hostProbeTimer = setInterval(() => void this.probeHost(), this.timing.hostProbeMs);
      this.hostProbeTimer.unref?.();
    }

    if (
      this.config.slackSocketModeEnabled &&
      this.config.slackBotToken &&
      !this.isDisabled("slack_auto_join")
    ) {
      void this.sweepAutoJoin();
      this.autoJoinTimer = setInterval(
        () => void this.sweepAutoJoin(),
        this.config.slackAutoJoinIntervalSec * 1000,
      );
    }

    if (this.config.autolinearToken && !this.isDisabled("paperclip22muse")) {
      this.turnsHeartbeatTimer = setInterval(() => void this.reportActiveTurns(), 60_000);
    }
  }

  /**
   * Stop taking and starting work. The database closes at once when nothing is in flight.
   * Otherwise it stays open, for `graceMs` at most, until a reply being posted is recorded as
   * posted and a run Paperclip is starting is recorded with its turn: the next worker then neither
   * posts that reply again nor starts that run again. Resolves when the database is closed.
   */
  stop(graceMs = STOP_GRACE_MS): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    const reason = new Error("Slack gateway stopped");
    for (const abort of this.runWaits) abort(reason);
    this.socket?.stop();
    this.codexRelay?.stop();
    if (this.autoJoinTimer) clearInterval(this.autoJoinTimer);
    if (this.turnsHeartbeatTimer) clearInterval(this.turnsHeartbeatTimer);
    if (this.followTimer) clearInterval(this.followTimer);
    if (this.hostProbeTimer) clearInterval(this.hostProbeTimer);
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    const close = () => {
      if (this.dbClosed) return;
      for (const abort of this.runWaits) abort(reason, true);
      this.runWaits.clear();
      // Turns still running stay recorded as such; the next worker picks them up.
      this.dbClosed = true;
      this.db.close();
    };
    if (!this.finishing.size) {
      close();
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.dbClosed) {
          this.log(
            "warn",
            `slack-gateway: stopped with ${this.finishing.size} piece(s) of work still in flight after ${graceMs} ms; the next worker takes them from the record`,
          );
        }
        close();
        resolve();
      }, graceMs);
      timer.unref?.();
      const drain = async () => {
        // Recording a run can lead to nothing more; a reply's last part can.
        while (this.finishing.size && !this.dbClosed) {
          await Promise.allSettled(this.finishing);
        }
      };
      void drain().then(() => {
        clearTimeout(timer);
        close();
        resolve();
      });
    });
    return this.closing;
  }

  /** Keep the database open for this work when the gateway is stopped while it runs. */
  private track<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<unknown> = work.then(
      () => {
        this.finishing.delete(tracked);
      },
      () => {
        this.finishing.delete(tracked);
      },
    );
    this.finishing.add(tracked);
    return work;
  }

  /** Several writes that a worker ending midway must leave either all made or none. */
  private atomically<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction is already gone, e.g. the database closed.
      }
      throw err;
    }
  }

  /** Resolves once the turns started so far have finished. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.catchUpHandling);
    await Promise.allSettled(this.conversationChains.values());
  }

  private later(delayMs: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) run();
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private getTurn(turnId: string): TurnRow | undefined {
    if (this.dbClosed) return undefined;
    return this.db
      .prepare(`SELECT ${TURN_COLUMNS} FROM active_turns WHERE turn_id = ?`)
      .get(turnId) as TurnRow | undefined;
  }

  /**
   * Record a change to a turn. A stopping gateway still records what was in flight when it was
   * stopped, while its database is open; it starts nothing, which each start checks by itself.
   */
  private setTurn(turnId: string, changes: Record<string, string | number | null>): void {
    if (this.dbClosed) return;
    // An answer to a request to start belongs to that request: it goes with it.
    const fields =
      "start_asked_at" in changes && !("start_failed_at" in changes)
        ? { ...changes, start_failed_at: null }
        : changes;
    const names = Object.keys(fields);
    this.db
      .prepare(
        `UPDATE active_turns SET ${names.map((name) => `${name} = ?`).join(", ")}, updated_at = ? WHERE turn_id = ?`,
      )
      .run(...names.map((name) => fields[name] ?? null), nowSeconds(), turnId);
  }

  private getState(key: string): Record<string, unknown> | null {
    if (this.dbClosed) return null;
    const row = this.db.prepare("SELECT value FROM gateway_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private setState(key: string, value: Record<string, unknown> | null): void {
    if (this.dbClosed) return;
    if (value === null) {
      this.db.prepare("DELETE FROM gateway_state WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare("INSERT OR REPLACE INTO gateway_state(key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, JSON.stringify(value), nowSeconds());
  }

  /**
   * A turn recorded as running belonged to a worker that is gone. If its run was started, the run
   * kept going and its reply is delivered when it ends. If no run was started, nothing has acted
   * and the message is sent again. Otherwise the conversation is told a turn was interrupted.
   */
  private settleTurnsAtBoot(): void {
    const stale = this.db
      .prepare(`SELECT ${TURN_COLUMNS} FROM active_turns WHERE status = 'running'`)
      .all() as unknown as TurnRow[];
    if (!stale.length) return;
    const now = nowSeconds();
    for (const row of stale) {
      const request = parseTurnRequest(row.payload);
      const where = `${row.turn_id} (${row.channel}/${row.ts})`;
      if (request && row.run_id && this.api.available()) {
        this.setTurn(row.turn_id, { status: "following", next_check_at: now });
        this.log("info", `slack-lost-turns: following run ${row.run_id} of Slack turn ${where}`);
        continue;
      }
      if (request && !row.run_id) {
        this.setTurn(row.turn_id, {
          status: "queued",
          next_check_at: now,
          // One Paperclip was asked to start, without an answer in time, is still only looked for.
          ...(row.failure_kind !== "host_timeout" && {
            failure_kind: "host_unavailable",
            last_error: "the gateway restarted before the agent was started",
          }),
        });
        this.log(
          "info",
          row.failure_kind === "host_timeout" || row.start_asked_at !== null
            ? `slack-lost-turns: Paperclip was asked to start Slack turn ${where}; looking for its run`
            : `slack-lost-turns: sending Slack turn ${where} again`,
        );
        continue;
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pending_recovery_notes(conv_key, settled_at) VALUES (?, ?)",
        )
        .run(row.conv_key, now);
      if (request) {
        this.later(0, () => {
          void this.failTurn(
            row.turn_id,
            request,
            {
              kind: "outcome_unknown",
              resend: false,
              detail: "the gateway restarted while the agent was working",
            },
            { status: "interrupted" },
          );
        });
      } else {
        this.setTurn(row.turn_id, { status: "interrupted" });
      }
      this.log("info", `slack-lost-turns: lost Slack turn ${where} settled as interrupted`);
    }
    this.settledLostTurnsCount = stale.length;
  }

  private pendingRecoveryNote(convKey: string): string | null {
    const row = this.db
      .prepare("SELECT settled_at FROM pending_recovery_notes WHERE conv_key = ?")
      .get(convKey);
    return row ? LOST_TURN_NOTE : null;
  }

  /** Record a Slack message as received. False when it already was, e.g. redelivered after a restart. */
  private firstSighting(messageKey: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO seen_messages(message_key, seen_at) VALUES (?, ?)")
      .run(messageKey, nowSeconds());
    return Number(result.changes) > 0;
  }

  /**
   * A received message is only in this worker's memory until its turn is on record: while the
   * handler works out what to do with it, and while it waits for a running turn in its
   * conversation. It is written down for that time with the event Slack sent, so a worker that
   * ends then does not lose it. False when another delivery of the same message already holds it.
   */
  private holdUnsettled(
    messageKey: string,
    event?: Record<string, unknown>,
    team?: string,
  ): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO unsettled_messages(message_key, seen_at, event, team) VALUES (?, ?, ?, ?)",
      )
      .run(messageKey, nowSeconds(), event ? JSON.stringify(event) : null, team ?? null);
    const held = Number(result.changes) > 0;
    if (held) this.inHand.add(messageKey);
    return held;
  }

  /**
   * Who this bot is, by Slack, which is asked once per worker. Asked up to three times here, a
   * little apart, so that one request without an answer does not hold a message for a minute.
   * Null when Slack still did not say.
   */
  private async botIdentity(): Promise<Awaited<ReturnType<SlackWebClient["authTest"]>> | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.slack.authTest();
      } catch {
        if (attempt >= 2 || this.stopped) return null;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 400 * (attempt + 1)).unref?.();
        });
      }
    }
  }

  /** The message has a turn on record, or the handler let it go: nothing is left to lose. */
  private settle(messageKeys: string[]): void {
    for (const key of messageKeys) {
      this.db.prepare("DELETE FROM unsettled_messages WHERE message_key = ?").run(key);
      this.inHand.delete(key);
      this.recallTries.delete(key);
      this.recallDueAt.delete(key);
      this.ownFailed.delete(key);
    }
  }

  /**
   * A handler of this worker failed on these held messages: nobody has them in hand now, and they
   * are handled again soon. They are this worker's own to handle again, also with
   * `slack_lost_turns` off, which is about what another worker left.
   */
  private letGo(messageKeys: string[]): void {
    for (const key of messageKeys) {
      this.inHand.delete(key);
      this.ownFailed.add(key);
    }
    this.recallSoon(messageKeys);
  }

  /**
   * Held messages whose handling just failed are handled again soon, and not only by the
   * half-hourly read: what failed it, a request that got no answer for one, has often passed by
   * then. Each message gets a few such tries.
   */
  private recallSoon(messageKeys: string[]): void {
    if (this.stopped || !messageKeys.length) return;
    const tries = Math.max(...messageKeys.map((key) => this.recallTries.get(key) ?? 0));
    const delayMs = this.timing.recallAfterMs[tries];
    if (delayMs === undefined) return;
    for (const key of messageKeys) {
      this.recallTries.set(key, tries + 1);
      this.recallDueAt.set(key, Date.now() + delayMs);
    }
    this.later(delayMs, () => {
      void this.recallHeld(this.timing.clock()).catch((err: unknown) => {
        this.log("warn", `slack-gateway: could not recall the held messages: ${errorText(err)}`);
      });
    });
  }

  /**
   * Keep a waiting turn's request with each message it answers. From here the request is what
   * the message is handled by, in this worker and in the next: what the handler worked out, such
   * as where AutoLinear moved the message, is not worked out again.
   */
  private keepRequest(request: SlackTurnRequest): void {
    const { unsettled = [], ...stored } = request;
    const json = JSON.stringify(stored);
    for (const key of unsettled) {
      this.db
        .prepare(
          "INSERT INTO unsettled_messages(message_key, seen_at, request) VALUES (?, ?, ?) ON CONFLICT(message_key) DO UPDATE SET request = excluded.request",
        )
        .run(key, nowSeconds(), json);
      this.inHand.add(key);
    }
  }

  /**
   * The turn of this conversation whose run a worker before this one was stopping for the owner's
   * newer message, while that can still be expected to end: `redirect_asked` is when it was asked.
   * What waits in the conversation starts when the run has ended, with the stopped turn's own
   * messages first. In the worker that asked, the turn itself holds the conversation meanwhile.
   */
  private redirectPending(convKey: string): TurnRow | undefined {
    if (this.dbClosed) return undefined;
    const asked = this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM active_turns WHERE conv_key = ? AND status = 'following' AND redirect_asked > ?`,
      )
      .all(convKey, nowSeconds() - REDIRECT_PENDING_SECONDS) as unknown as TurnRow[];
    return asked.find((row) => !this.ownRedirects.has(row.turn_id));
  }

  /** The held messages nobody in this worker has in hand, in the order they were received. */
  private heldOutOfHand(): HeldRow[] {
    const waiting = new Set(
      [...this.waitingTurns.values()].flatMap((requests) =>
        requests.flatMap((request) => request.unsettled ?? []),
      ),
    );
    // With `slack_lost_turns` off, what another worker left is left alone. What a handler of this
    // worker failed on is this worker's own.
    const ownOnly = this.isDisabled("slack_lost_turns");
    return (
      this.db
        .prepare("SELECT message_key, event, team, request FROM unsettled_messages ORDER BY rowid")
        .all() as unknown as HeldRow[]
    ).filter(
      (row) =>
        !this.inHand.has(row.message_key) &&
        !waiting.has(row.message_key) &&
        (!ownOnly || this.ownFailed.has(row.message_key)),
    );
  }

  /** Put a turn's request back among those waiting in its conversation, oldest message first. */
  private putBack(request: SlackTurnRequest, keys: string[]): void {
    request.unsettled = keys;
    for (const key of keys) this.inHand.add(key);
    const list = this.waitingTurns.get(request.convKey) ?? [];
    list.push(request);
    list.sort((a, b) =>
      a.turnContext.message_id.localeCompare(b.turnContext.message_id, "en", { numeric: true }),
    );
    this.waitingTurns.set(request.convKey, list);
  }

  /**
   * Start what was put back in a conversation. While the last worker's run is still being stopped
   * for these messages they wait for it, and start, together with the stopped turn's own, when it
   * has ended (`startWaiting` holds them back). Paperclip is asked again, in case it never got
   * the request.
   */
  private startPutBack(convKey: string): void {
    const pending = this.redirectPending(convKey);
    if (pending?.run_id) void this.api.cancelRun(pending.run_id);
    this.startWaiting(convKey);
  }

  /**
   * Take a channel's messages in one at a time, in the order they came. What the handler finds
   * out about a message takes as long as Slack and AutoLinear take to answer, and a later message
   * that needed less would otherwise be in its conversation first. Only the taking in goes in
   * order, up to where a message waits for its turn. A message waits for the one before it for
   * `intakeWaitMs` at most: a handler that hangs does not hold its channel for good.
   */
  private async inOrder<T>(channel: string, run: () => Promise<T>): Promise<T> {
    const before = this.intakes.get(channel);
    let done = (): void => {};
    const mine = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.intakes.set(channel, mine);
    try {
      if (before) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          before,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.timing.intakeWaitMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
      }
      return await run();
    } finally {
      done();
      if (this.intakes.get(channel) === mine) this.intakes.delete(channel);
    }
  }

  /**
   * Before a message is taken in, what is held of its channel and in nobody's hand is: it came
   * first, and its handling failed or its worker ended. A turn's request goes back among those
   * waiting in its conversation. A message kept with its event is taken in again here, before the
   * new one, so it is in its conversation first. What is too old to act on is left to the recall
   * that lists it for the owner.
   */
  private async recallAhead(channel: string, before: string): Promise<void> {
    if (this.stopped || this.dbClosed || !channel) return;
    const now = this.timing.clock();
    const tooOld = (ts: unknown): boolean => now - tsMs(ts) > CATCH_UP.actWithinMs;
    // Only what came before the message that is taken in. Slack can deliver an earlier message
    // after a later one, and the history read finds one that never arrived: a later message that
    // is held then does not go ahead of it, and is taken up by its own recall.
    const later = (ts: unknown): boolean =>
      before !== "" && typeof ts === "string" && compareTs(ts, before) >= 0;
    const requests = new Map<string, { request: SlackTurnRequest; keys: string[] }>();
    const events: { key: string; event: Record<string, unknown>; team: string }[] = [];
    for (const row of this.heldOutOfHand()) {
      const request = parseTurnRequest(row.request);
      if (request && row.request) {
        const here =
          request.turnContext.chat_id === channel || row.message_key.startsWith(`${channel}:`);
        if (!here || tooOld(request.turnContext.message_id)) continue;
        if (later(request.turnContext.message_id)) continue;
        const known = requests.get(row.request);
        if (known) known.keys.push(row.message_key);
        else requests.set(row.request, { request, keys: [row.message_key] });
        continue;
      }
      const event = parseHeldEvent(row.event);
      if (!event || event.channel !== channel || tooOld(event.ts) || later(event.ts)) continue;
      events.push({ key: row.message_key, event, team: row.team ?? "" });
    }
    if (!requests.size && !events.length) return;
    // In hand at once, so the recall that runs on a timer does not take them as well.
    for (const { key } of events) this.inHand.add(key);
    const conversations = new Set<string>();
    for (const { request, keys } of requests.values()) {
      this.putBack(request, keys);
      conversations.add(request.convKey);
    }
    for (const convKey of conversations) this.startPutBack(convKey);
    this.log(
      "info",
      `slack-gateway: taking in ${events.length + requests.size} held message(s) of ${channel} before a newer one`,
    );
    for (const { key, event, team } of oldestFirst(events)) {
      if (this.stopped) return;
      try {
        const convKey = await this.takeIn(event, team, key);
        if (convKey) this.startWaiting(convKey);
      } catch (err) {
        // Held still, and handled again shortly. The newer message does not wait for that.
        this.log("error", `slack-gateway: handling ${key} again failed: ${errorText(err)}`);
      }
    }
  }

  /**
   * Handle the held messages nobody in this worker has in hand: what the last worker received
   * and never gave a turn, and what a handler of this one failed on. Each is handled from what
   * was kept with it, not from a read of Slack's history, which does not return every thread and
   * has a link in place of a message AutoLinear moved. A message kept with its turn's request
   * goes back among the waiting ones of its conversation. One kept with only its event is handled
   * again from the start. One more than two hours old is listed for the owner instead, and one an
   * earlier build held without either is left to the read of the history, as before.
   */
  private async recallHeld(now: number): Promise<void> {
    if (this.stopped || this.recallBusy) return;
    this.recallBusy = true;
    // Everything up to the notice at the end happens at once, before anything else can run.
    this.recalledOnce = true;
    try {
      const rows = this.heldOutOfHand();
      if (!rows.length) return;

      const requests = new Map<string, { request: SlackTurnRequest; keys: string[] }>();
      const events: { key: string; event: Record<string, unknown>; team: string }[] = [];
      const unrecorded: string[] = [];
      for (const row of rows) {
        const request = parseTurnRequest(row.request);
        if (request && row.request) {
          const known = requests.get(row.request);
          if (known) known.keys.push(row.message_key);
          else requests.set(row.request, { request, keys: [row.message_key] });
          continue;
        }
        const event = parseHeldEvent(row.event);
        if (event) events.push({ key: row.message_key, event, team: row.team ?? "" });
        else unrecorded.push(row.message_key);
      }
      const tooOld = (ts: unknown): boolean => now - tsMs(ts) > CATCH_UP.actWithinMs;
      const old: MissedMessage[] = [];
      const oldKeys: string[] = [];
      const dropped: string[] = [];
      let recalled = 0;

      // Turns that were waiting go back to waiting, oldest first.
      const conversations = new Set<string>();
      for (const { request, keys } of requests.values()) {
        const { chat_id: channel, message_id: ts, is_dm: isDm } = request.turnContext;
        if (tooOld(ts)) {
          const type = isDm ? "im" : "channel";
          for (const earlier of request.earlier ?? []) {
            old.push(
              missedMessage(channel, type, { ts: earlier.ts, text: earlier.text, user: "?" }),
            );
          }
          old.push(missedMessage(channel, type, { ...request.event, ts }));
          oldKeys.push(...keys);
          continue;
        }
        this.putBack(request, keys);
        conversations.add(request.convKey);
        recalled += keys.length;
      }
      for (const convKey of conversations) this.startPutBack(convKey);

      // Messages whose handler never finished are handled again, as when they arrived.
      for (const { key, event, team } of oldestFirst(events)) {
        if (tooOld(event.ts)) {
          const type = event.channel_type;
          const missed = missedMessage(
            String(event.channel),
            type === "im" || type === "mpim" || type === "group" ? type : "channel",
            event,
          );
          if (this.wouldListen(missed)) {
            old.push(missed);
            oldKeys.push(key);
          } else {
            dropped.push(key);
          }
          continue;
        }
        this.inHand.add(key);
        recalled++;
        const handling = this.handleSlackMessage(event, team, { recalled: true })
          .catch((err: unknown) => {
            this.log("error", `slack-gateway: handling ${key} again failed: ${errorText(err)}`);
          })
          .finally(() => this.catchUpHandling.delete(handling));
        this.catchUpHandling.add(handling);
      }
      this.settle(dropped);

      // What an earlier build held has nothing kept with it: forgotten, as if it had not arrived,
      // so the read of the history that follows finds it. That read starts where the last one
      // ended, so the end is moved back before the oldest of them.
      if (unrecorded.length) {
        let oldest = Number.POSITIVE_INFINITY;
        for (const key of unrecorded) {
          this.db.prepare("DELETE FROM seen_messages WHERE message_key = ?").run(key);
          const sentAt = tsMs(key.slice(key.lastIndexOf(":") + 1));
          if (sentAt > 0) oldest = Math.min(oldest, sentAt);
        }
        this.settle(unrecorded);
        const through = Number(this.getState("catch_up")?.through ?? 0);
        if (through && oldest < through) this.setState("catch_up", { through: oldest - 1 });
      }

      this.log(
        "info",
        `slack-gateway: of ${rows.length} held message(s) nobody was handling: handling ${recalled} again, listing ${oldKeys.length} as too old, leaving ${unrecorded.length} to the read of Slack's history`,
      );
      // Listed once. Until the notice is posted they stay held, and the next recall lists them.
      // A list Slack has is told at once, also by a gateway stopped since: its database is open
      // for that long, and the next worker would list the same messages again.
      const told = (keys: string[]): void => {
        if (!this.dbClosed) this.settle(keys);
      };
      if (old.length && (await this.reportMissed(old, "held", told)) && !this.dbClosed) {
        this.settle(oldKeys);
      }
    } finally {
      this.recallBusy = false;
    }
  }

  /**
   * Start the turns of what waits in a conversation, after the turns already under way in it.
   * One turn does not always take all of it: someone else's message gets a turn of its own.
   */
  private startWaiting(convKey: string): void {
    if (!this.waitingTurns.get(convKey)?.length || this.turnAhead(convKey)) return;
    const turns: Promise<void> = this.enqueueTurn(convKey, async () => {
      while (!this.stopped && this.waitingTurns.get(convKey)?.length && !this.turnAhead(convKey)) {
        try {
          // A pass that starts nothing ends the loop. What kept it from starting is then behind
          // this loop in the conversation's queue (a turn in line to be sent again), and could
          // never run while the loop went on asking. It starts what waits when it has run.
          if (!(await this.runWaitingTurn(convKey))) break;
        } catch (err) {
          // Its messages are held and out of hand, for the next recall. The others still start.
          this.log("error", `slack-gateway: turn of ${convKey} failed: ${errorText(err)}`);
        }
      }
    }).finally(() => this.catchUpHandling.delete(turns));
    this.catchUpHandling.add(turns);
  }

  /**
   * Whether a turn of this conversation is on record whose messages come before what waits: one
   * that has not been started, which Paperclip refused and is sent again, or whose run is looked
   * for, and one whose run the last worker was stopping for the owner's newer message. What came
   * after waits for it, so the agent is never given the later word first. The follower starts
   * what waits once that turn is sent, found, stopped or given up.
   */
  private turnAhead(convKey: string): boolean {
    if (this.resending.has(convKey)) return true;
    if (this.dbClosed) return false;
    return (
      Boolean(
        this.db
          .prepare("SELECT 1 FROM active_turns WHERE conv_key = ? AND status = 'queued' LIMIT 1")
          .get(convKey),
      ) || Boolean(this.redirectPending(convKey))
    );
  }

  /**
   * Run the next turn of a conversation, if a message still waits for one. False when it started
   * none: its caller must not ask again before something else has happened.
   */
  private async runWaitingTurn(convKey: string): Promise<boolean> {
    // A worker that is stopping starts no turn. What waits stays held with its request, and the
    // next worker puts it back among the waiting.
    if (this.stopped) return false;
    // Still waiting, and in hand: the follower starts it behind the turn that is ahead of it.
    // A turn that is in line to be sent again is ahead as well: it is behind this call in the
    // conversation's queue only because something before both took long.
    if (this.turnAhead(convKey) || this.resendsInLine.has(convKey)) return false;
    const request = this.takeWaitingTurn(convKey);
    if (!request) return false;
    const keys = [...(request.unsettled ?? [])];
    try {
      await this.executePaperclipTurn(request);
      return true;
    } catch (err) {
      // The turn never got on record, so its messages are still held, and nobody has them now:
      // the next recall puts them back.
      this.letGo(keys);
      throw err;
    }
  }

  /**
   * Find the Slack messages this gateway never received and handle them: at the start, after an
   * outage, and every half hour in case a connection lost events without closing. A message less
   * than two hours old is handled as if it had just arrived. An older one is listed for the owner
   * once, because an instruction that old may no longer be wanted.
   */
  async catchUp(
    opts: { urgent?: boolean; now?: number; pause?: (ms: number) => Promise<void> } = {},
  ): Promise<void> {
    if (this.stopped || !this.config.slackBotToken) return;
    const now = opts.now ?? this.timing.clock();
    // First what was received and never given a turn, which needs no read. With
    // `slack_lost_turns` off that is only what a handler of this worker failed on.
    await this.recallHeld(now).catch((err: unknown) => {
      this.log("warn", `slack-gateway: could not recall the held messages: ${errorText(err)}`);
    });
    this.forgetOldPosts();
    void this.sweepAttachments({ now: false, wait: false });
    if (this.stopped || this.catchUpBusy || this.isDisabled("slack_catch_up")) return;
    const through = Number(this.getState("catch_up")?.through ?? 0);
    if (!through) {
      // Nothing is known about the time before the first run, so it starts from now.
      this.setState("catch_up", { through: now });
      this.lastCatchUpReadAt = Date.now();
      return;
    }
    this.catchUpBusy = true;
    const since = Math.max(through - CATCH_UP.overlapMs, now - CATCH_UP.lookBackMs);
    const pause =
      opts.pause ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.()));
    try {
      const identity = await this.slack.authTest();
      const missed = await findMissedMessages({
        call: (method, params) => this.slack.call(method, params),
        since,
        paceMs: opts.urgent ? CATCH_UP.catchingUpPaceMs : CATCH_UP.routinePaceMs,
        pause,
        stopped: () => this.stopped,
      });
      if (this.stopped) return;
      let fromPeople = 0;
      let fromBots = 0;
      let deferred = 0;
      const old: MissedMessage[] = [];
      for (const message of missed.messages) {
        const key = `${message.channel}:${message.ts}`;
        if (this.hasSeen(key) || this.processedTs.has(key)) continue;
        if (message.event.user === identity.userId) continue;
        if (now - tsMs(message.ts) > CATCH_UP.actWithinMs) {
          if (this.wouldListen(message)) old.push(message);
          continue;
        }
        if (
          message.fromPerson
            ? fromPeople >= CATCH_UP.maxActedFromPeople
            : fromBots >= CATCH_UP.maxActedFromBots
        ) {
          deferred++;
          continue;
        }
        if (message.fromPerson) fromPeople++;
        else fromBots++;
        this.log(
          "info",
          `slack-catch-up: handling missed message ${message.channel}/${message.ts}`,
        );
        const handling = this.handleSlackMessage(message.event, identity.teamId)
          .catch((err: unknown) => {
            this.log(
              "error",
              `slack-catch-up: ${message.channel}/${message.ts}: ${errorText(err)}`,
            );
          })
          .finally(() => this.catchUpHandling.delete(handling));
        this.catchUpHandling.add(handling);
        await pause(200);
        if (this.stopped) return;
      }
      let unreported = false;
      if (old.length) {
        const told = (keys: string[]): void => {
          if (this.dbClosed) return;
          for (const key of keys) this.firstSighting(key);
        };
        if (await this.reportMissed(old, "history", told)) {
          // Listed once: a later read finds them recorded and leaves them alone.
          told(old.map((message) => `${message.channel}:${message.ts}`));
        } else {
          unreported = true;
        }
      }
      // What was put off or could not be reported is still unrecorded, and a conversation Slack
      // failed to return may hold more. The time stays uncovered, so the next read finds it again.
      // A failure that keeps coming back does not hold the time forever.
      const failed = missed.incomplete.filter((entry) => !lasting(entry));
      const reread = failed.length > 0 && now - through < CATCH_UP.holdMs;
      if (!deferred && !unreported && !reread) this.setState("catch_up", { through: now });
      this.lastCatchUp = {
        at: new Date().toISOString(),
        since: new Date(since).toISOString(),
        conversations: missed.conversations,
        handled: fromPeople + fromBots,
        listed: old.length,
        deferred,
        incomplete: missed.incomplete.slice(0, 5),
      };
      this.lastCatchUpReadAt = Date.now();
      if (fromPeople + fromBots + old.length + deferred + failed.length) {
        this.log(
          "info",
          `slack-catch-up: since ${new Date(since).toISOString()}: handled ${fromPeople + fromBots}, listed ${old.length}, deferred ${deferred}, not read ${failed.join(", ") || "none"}`,
        );
      }
      if (deferred) this.later(5 * 60_000, () => void this.catchUp({ urgent: true }));
    } catch (err) {
      // The time stays uncovered, so the next read covers it again.
      if (!this.stopped) {
        this.lastCatchUp = { at: new Date().toISOString(), error: errorText(err) };
        this.log("warn", `slack-catch-up: ${errorText(err)}`);
      }
    } finally {
      this.catchUpBusy = false;
    }
  }

  private hasSeen(messageKey: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM seen_messages WHERE message_key = ?").get(messageKey),
    );
  }

  /** Whether a missed message came from someone this gateway answers. */
  private wouldListen(message: MissedMessage): boolean {
    if (!message.fromPerson) return false;
    const sender = typeof message.event.user === "string" ? message.event.user : "";
    if (this.config.slackAllowedUsers.size > 0 && !this.config.slackAllowedUsers.has(sender)) {
      return false;
    }
    if (this.isDisabled("slack_as_leon_guard")) return true;
    return slackAsLeonGuard.prefilter(message.event, message.event).action !== "drop";
  }

  /**
   * Tell the owner which missed messages were too old to act on. False when Slack refused. Each
   * source of such messages (`history` and `held`) keeps its own record of the list it is
   * posting: its text, the messages on it, when the post began and the name it is posted under.
   * The record is written before the post and cleared once Slack has answered, so a worker that
   * ends in between leaves it, and whoever finds it asks Slack before posting. `told` is given
   * the messages of a list that Slack turns out to have, which are not listed again.
   */
  private async reportMissed(
    old: MissedMessage[],
    source: "history" | "held",
    told: (keys: string[]) => void,
  ): Promise<boolean> {
    if (!this.config.slackOwnerUserId) return true;
    const dm = await this.ownerDm();
    if (!dm) return false;
    const stateKey = source === "history" ? "missed_list" : "missed_list_held";
    const asking =
      source === "history" ? "the list of missed messages" : "the list of held messages";
    const keyOf = (message: MissedMessage): string => `${message.channel}:${message.ts}`;
    const noticeOf = (messages: MissedMessage[]): string => {
      const shown = messages.slice(-CATCH_UP.maxListed);
      return missedNotice(shown, messages.length - shown.length);
    };
    let rest = old;
    // A list Slack may have taken at an earlier try, without saying so, is asked about before
    // one is posted again: the owner is not sent the same list every half hour.
    const doubt = this.getState(stateKey);
    if (doubt && typeof doubt.since === "number" && typeof doubt.text === "string") {
      const found = await this.slack.findOwnPost({
        channel: dm,
        since: doubt.since - POST_CLOCK_SECONDS,
        text: doubt.text,
        as: typeof doubt.as === "string" ? doubt.as : `missed:${doubt.since}`,
      });
      if (found === undefined && !this.askedInVain(asking)) return false;
      this.unansweredAsks.delete(asking);
      if (this.stopped || this.dbClosed) return false;
      if (typeof found === "string") {
        if (Array.isArray(doubt.keys)) {
          // The messages on that list are told, and only the others are listed now. They are
          // told before the record goes: a worker that ends in between asks Slack again.
          const listed = new Set(doubt.keys.filter((key) => typeof key === "string"));
          told([...listed]);
          rest = old.filter((message) => !listed.has(keyOf(message)));
        } else if (doubt.text === noticeOf(old)) {
          rest = [];
        }
      }
      this.setState(stateKey, null);
      if (!rest.length) return true;
    }
    const began = nowSeconds();
    const as = `${source === "history" ? "missed" : "held"}:${began}`;
    const text = noticeOf(rest);
    const keys = rest.map(keyOf);
    if (this.dbClosed) return false;
    this.setState(stateKey, { since: began, text, keys, as });
    // A gateway stopped now keeps its database open until Slack has answered and the answer is
    // on record: the messages of a list Slack took are told first, and then the record goes.
    return this.track(
      (async () => {
        const posted = await this.post({ channel: dm, text }, as);
        // Closed all the same, after the grace of a stop: the record stays, and Slack is asked.
        if (this.dbClosed) return false;
        if (!posted.error) told(keys);
        // Kept when the post may have been taken: the next try asks Slack before posting again.
        if (!posted.error || !posted.unsure) this.setState(stateKey, null);
        return !posted.error;
      })(),
    );
  }

  /** Run a turn after the turns already waiting in its conversation. */
  private enqueueTurn(convKey: string, run: () => Promise<void>): Promise<void> {
    const prev = this.conversationChains.get(convKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this.conversationChains.set(convKey, next);
    void next
      .catch(() => {})
      .then(() => {
        if (this.conversationChains.get(convKey) === next) this.conversationChains.delete(convKey);
      });
    return next;
  }

  async reportActiveTurns(): Promise<void> {
    if (!this.config.autolinearToken || this.stopped) return;
    const now = Date.now();
    const runningChats: string[] = [];
    for (const [chat, seenAt] of this.activeTurnChats.entries()) {
      if (now - seenAt > 600_000) {
        this.activeTurnChats.delete(chat);
      } else {
        runningChats.push(chat);
      }
    }
    // A message whose turn is on record is this gateway's to answer, however long its run takes
    // and whether it says anything meanwhile. Reporting it keeps Autolinear from asking for the
    // turn to be picked up again.
    const waiting = this.db
      .prepare(
        "SELECT DISTINCT channel FROM active_turns WHERE status IN ('running', 'queued', 'following', 'delivering')",
      )
      .all() as { channel: string }[];
    for (const { channel } of waiting) {
      if (!runningChats.includes(channel)) runningChats.push(channel);
    }
    const base = this.config.autolinearUrl.replace(/\/intake\/?$/, "");
    try {
      await fetch(`${base}/turns`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.autolinearToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ chats: runningChats }),
      });
    } catch {
      // non-fatal heartbeat
    }
  }

  private loadAutoJoinState(): void {
    try {
      if (existsSync(this.autoJoinStatePath)) {
        const parsed = JSON.parse(
          readFileSync(this.autoJoinStatePath, "utf8"),
        ) as Partial<AutoJoinState>;
        this.autoJoinState = {
          members: parsed.members ?? {},
          left: parsed.left ?? {},
        };
      }
    } catch {
      this.autoJoinState = { members: {}, left: {} };
    }
  }

  private saveAutoJoinState(): void {
    try {
      writeFileSync(this.autoJoinStatePath, JSON.stringify(this.autoJoinState, null, 2), {
        mode: 0o600,
      });
    } catch {
      // ignore persistence failure
    }
  }

  async sweepAutoJoin(): Promise<void> {
    if (this.isDisabled("slack_auto_join") || !this.config.slackBotToken) return;
    try {
      const id = await this.slack.authTest();
      const team = id.teamId;
      const botId = id.userId;
      const members = new Set(this.autoJoinState.members[team] ?? []);
      const left = new Set(this.autoJoinState.left[team] ?? []);
      const before = [...members];

      const botChannels = await this.listChannels(this.slack, "public_channel,private_channel");
      let botIdx = 0;

      let inviterTeamCache: string | undefined;
      let privateChannels: Record<string, unknown>[] = [];
      let privIdx = 0;

      if (this.inviterSlack) {
        try {
          const inv = await this.inviterSlack.authTest();
          inviterTeamCache = inv.teamId;
          privateChannels = await this.listUserPrivateChannels(this.inviterSlack);
        } catch {
          inviterTeamCache = undefined;
        }
      }

      await slackAutoJoin.sweepTeam(
        {
          nextBotChannel: async () => botChannels[botIdx++],
          nextPrivateChannel: async () => privateChannels[privIdx++],
          inviterTeam: async () => inviterTeamCache,
          seenMember: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
          seenNonMember: async (chId) =>
            slackAutoJoin.shouldRejoin(members.has(chId), left.has(chId)),
          join: async (chId, name) => {
            const res = await this.slack.call("conversations.join", { channel: chId });
            const outcome = slackAutoJoin.membershipResult(
              "join",
              res.error ?? "",
              res.warning ?? "",
            );
            if (outcome === "joined" || outcome === "alreadyJoined") {
              this.log("info", `slack-auto-join: joined #${name || chId}`);
              return true;
            }
            return false;
          },
          invite: async (chId, name) => {
            if (!this.inviterSlack) return false;
            const res = await this.inviterSlack.call("conversations.invite", {
              channel: chId,
              users: botId,
            });
            const outcome = slackAutoJoin.membershipResult(
              "invite",
              res.error ?? "",
              res.warning ?? "",
            );
            if (outcome === "joined" || outcome === "alreadyInvited") {
              this.log("info", `slack-auto-join: invited to private #${name || chId}`);
              return true;
            }
            return false;
          },
          noteLeft: async (chId, name) => {
            members.delete(chId);
            left.add(chId);
            this.log("info", `slack-auto-join: staying out of #${name || chId} (removed)`);
          },
          joined: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
          invited: async (chId) => {
            members.add(chId);
            left.delete(chId);
          },
        },
        team,
        botId,
        before,
      );

      this.autoJoinState.members[team] = [...members];
      this.autoJoinState.left[team] = [...left];
      this.saveAutoJoinState();
    } catch (err) {
      this.log(
        "warn",
        `slack-auto-join: sweep failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  private async listChannels(
    client: SlackWebClient,
    types: string,
  ): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const res = await client.call("conversations.list", {
        types,
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      const list = Array.isArray(res.channels) ? (res.channels as Record<string, unknown>[]) : [];
      out.push(...list);
      const next = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next) break;
      cursor = next;
    }
    return out;
  }

  private async listUserPrivateChannels(
    client: SlackWebClient,
  ): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const res = await client.call("users.conversations", {
        types: "private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      const list = Array.isArray(res.channels) ? (res.channels as Record<string, unknown>[]) : [];
      out.push(...list);
      const next = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next) break;
      cursor = next;
    }
    return out;
  }

  async handleEnvelope(envelope: SocketEnvelope): Promise<void> {
    if (envelope.type !== "events_api" || !envelope.payload) return;
    const body = envelope.payload;

    // 1. Instant slack_auto_join on channel_created / channel_unarchive
    if (!this.isDisabled("slack_auto_join")) {
      const chEvt = slackAutoJoin.channelEvent(
        body as Parameters<typeof slackAutoJoin.channelEvent>[0],
      );
      if (chEvt?.id) {
        const res = await this.slack.call("conversations.join", { channel: chEvt.id });
        if (res.ok) {
          this.log("info", `slack-auto-join: joined #${chEvt.name || chEvt.id}`);
        }
        return;
      }
    }

    const event = body.event as Record<string, unknown> | undefined;
    if (!event) return;
    const teamId = String(body.team_id ?? event.team ?? "");

    if (event.type === "message" || event.type === "app_mention") {
      await this.handleSlackMessage(event, teamId);
    }
  }

  /**
   * Handle a message Slack sent. `recalled` is for a held message that is handled again: it is
   * already held and counted as seen, by the worker that received it. Any other is held here,
   * on receipt.
   */
  async handleSlackMessage(
    rawEvent: Record<string, unknown>,
    teamId: string,
    opts: { recalled?: boolean } = {},
  ): Promise<void> {
    const channel = typeof rawEvent.channel === "string" ? rawEvent.channel : "";
    const recalled = opts.recalled === true;
    // Held the moment it is received, before anything is waited for. Slack has its
    // acknowledgement by now, and a worker that ends while this message waits for the one before
    // it in its channel must leave it on record: the history read does not return every thread.
    const received = recalled ? "held" : this.holdOnReceipt(rawEvent, teamId);
    if (received === "duplicate") return;
    const ts = typeof rawEvent.ts === "string" ? rawEvent.ts : "";
    const key = `${channel}:${ts}`;
    const convKey = await this.inOrder(channel, async () => {
      // What is held of this channel and in nobody's hand came before this message.
      if (!recalled) await this.recallAhead(channel, ts);
      if (received === "held" && !this.stopped && this.earlierHeld(channel, ts)) {
        // An earlier message of this channel could not be taken up, just now or shortly before,
        // and is tried again soon. This one does not go ahead of it: it stays held, and the
        // recall that takes the earlier one takes this one after it.
        this.inHand.delete(key);
        this.ownFailed.add(key);
        return undefined;
      }
      return this.takeIn(rawEvent, teamId, received === "held" ? key : null);
    });
    if (convKey) {
      await this.enqueueTurn(convKey, async () => {
        await this.runWaitingTurn(convKey);
      });
    }
  }

  /**
   * Hold a message as it is received, and count it as seen. "duplicate" for a second delivery of
   * one already received, which is dropped, and for what a stopping worker receives, which it
   * records nothing of. "pass" for what is never held: an edit, and an event the handler lets go
   * at once.
   */
  private holdOnReceipt(
    rawEvent: Record<string, unknown>,
    teamId: string,
  ): "held" | "duplicate" | "pass" {
    const subtype = typeof rawEvent.subtype === "string" ? rawEvent.subtype : undefined;
    if (subtype && !["bot_message", "thread_broadcast", "file_share"].includes(subtype)) {
      return "pass";
    }
    const channel = typeof rawEvent.channel === "string" ? rawEvent.channel : "";
    const ts = typeof rawEvent.ts === "string" ? rawEvent.ts : "";
    if (!channel || !ts) return "pass";
    // Dedup app_mention + message duplicate delivery
    const dedupKey = `${channel}:${ts}`;
    const now = Date.now();
    if (this.processedTs.has(dedupKey)) return "duplicate";
    const seenAt = this.recentInbound.get(dedupKey);
    if (seenAt && now - seenAt < UNSEEN_KEEP_MS) return "duplicate";
    this.recentInbound.set(dedupKey, now);
    for (const [k, t] of this.recentInbound) {
      if (now - t > UNSEEN_KEEP_MS) this.recentInbound.delete(k);
    }
    // A worker that has stopped records nothing: the next one finds the message in Slack's
    // history, as one that never arrived.
    if (this.stopped || this.dbClosed) return "duplicate";
    // Slack redelivers an event it saw no acknowledgement for, which a restart can cause.
    // It is held before it counts as seen: a worker that ends between the two leaves a message
    // the next one handles again, not one that is seen and nowhere else.
    const holding = this.holdUnsettled(dedupKey, rawEvent, teamId);
    if (!this.firstSighting(dedupKey)) {
      if (holding) this.settle([dedupKey]);
      return "duplicate";
    }
    return "held";
  }

  /**
   * Whether a message of this channel that came before `ts` is held, in nobody's hand, and
   * still tried again shortly: its handling failed, and a try is on a timer. Once its last quick
   * try is past it holds nothing back any more.
   */
  private earlierHeld(channel: string, ts: string): boolean {
    if (this.dbClosed || !channel || !ts) return false;
    const now = this.timing.clock();
    return this.heldOutOfHand().some((row) => {
      if (!row.message_key.startsWith(`${channel}:`)) return false;
      const theirs = row.message_key.slice(channel.length + 1);
      if (compareTs(theirs, ts) >= 0 || now - tsMs(theirs) > CATCH_UP.actWithinMs) return false;
      return (this.recallDueAt.get(row.message_key) ?? 0) > Date.now();
    });
  }

  /**
   * Take a message in: work out whether it gets a turn, and put it among those waiting in its
   * conversation. `heldKey` is the key it is held under, or null for one that is not held.
   * Resolves to that conversation, or to nothing when the message gets no turn.
   */
  private async takeIn(
    rawEvent: Record<string, unknown>,
    teamId: string,
    heldKey: string | null,
  ): Promise<string | undefined> {
    const held: string[] = heldKey ? [heldKey] : [];
    let convKey: string | undefined;
    try {
      convKey = await this.handleSlackEvent(rawEvent, teamId, held);
    } catch (err) {
      // It stays held, and nobody has it in hand now: the next recall handles it again.
      this.letGo(held);
      throw err;
    }
    // The handler let the message go without a turn. One that waits for a turn is not in `held`
    // any more: its request carries the key, and the record of the turn that takes it settles it.
    // A message a stopping worker was still working out stays held: the next worker handles it
    // again from its event.
    if (!this.stopped) this.settle(held);
    return convKey;
  }

  private async handleSlackEvent(
    rawEvent: Record<string, unknown>,
    teamId: string,
    held: string[],
  ): Promise<string | undefined> {
    const id = await this.botIdentity();
    const team = teamId || id?.teamId || "";
    const subtype = typeof rawEvent.subtype === "string" ? rawEvent.subtype : undefined;

    // Handle message_changed edits: dedup unfurl edits & forward edited agent peer reports
    let event: Record<string, unknown> = { ...rawEvent };
    if (subtype === "message_changed") {
      const inner = rawEvent.message as Record<string, unknown> | undefined;
      if (!inner) return;
      const channel = String(rawEvent.channel ?? "");
      const edited: Record<string, unknown> = {
        ...inner,
        channel,
        channel_type: rawEvent.channel_type,
        _slack_changed_event_ts: String(rawEvent.event_ts ?? rawEvent.ts ?? ""),
      };
      if (!this.isDisabled("slack_as_leon_guard")) {
        const decision = slackAsLeonGuard.prefilter(rawEvent, edited);
        if (decision.action === "label" && this.hooks.onPeerReportEdit) {
          await this.hooks.onPeerReportEdit(channel, edited);
          return;
        }
      }
      // Ignore unfurl / regular edits to messages we already received
      return;
    }

    if (subtype && !["bot_message", "thread_broadcast", "file_share"].includes(subtype)) {
      return;
    }

    const channel = String(event.channel ?? "");
    const ts = String(event.ts ?? "");
    if (!channel || !ts) return;

    // Dedup app_mention + message duplicate delivery
    const dedupKey = `${channel}:${ts}`;
    const now = Date.now();
    // Held and counted as seen already: when it was received, or by the worker before this one.
    // A later delivery of the same event is the duplicate.
    if (this.stopped) return;
    this.recentInbound.set(dedupKey, now);
    this.firstSighting(dedupKey);

    // Who this bot is decides which posts are its own and which messages address it. When Slack
    // did not say, the message stays held and is handled again shortly: judged without it, a
    // message that names the bot would be let go, and the bot's own post taken for a request.
    if (!id) throw new Error("Slack did not say who this bot is");

    // 2. Capture replies in tracked agent threads (Codex, Muse, Orca) before mention/bot filters
    const reply = extractThreadReply(event, team);
    if (reply) {
      // Whoever takes it is told when it is not the owner's own word.
      const text = attributedReply(
        event,
        reply.actor,
        reply.text,
        this.config.slackOwnerUserId,
        reply.actor === id.userId,
      );
      if (this.codexRelay && !isCodexPost(event)) {
        if (this.codexRelay.enqueue(reply.team, reply.channel, reply.root, reply.ts, text)) {
          return;
        }
      }
      if (
        this.hooks.onMuseThreadReply &&
        this.hooks.onMuseThreadReply(
          event,
          reply.team,
          reply.channel,
          reply.root,
          reply.ts,
          reply.actor,
          text,
        )
      ) {
        return;
      }
      if (
        this.hooks.onOrcaThreadReply &&
        this.hooks.onOrcaThreadReply(
          event,
          reply.team,
          reply.channel,
          reply.root,
          reply.ts,
          reply.actor,
          text,
        )
      ) {
        return;
      }
    }

    // 3. Drop our own bot echoes
    if (event.user === id.userId || (id.botId && event.bot_id === id.botId)) {
      return;
    }

    // 4. slack_as_leon_guard: drop Paperclip's and autolinear's posts as Leon; label agent reports
    let isAgentReport = false;
    if (!this.isDisabled("slack_as_leon_guard")) {
      const decision = slackAsLeonGuard.prefilter(event, event);
      if (decision.action === "drop") {
        return;
      }
      if (decision.action === "label") {
        isAgentReport = true;
        if (decision.label?.text) event.text = decision.label.text;
        event._paperclip_force_process = true;
      }
    }

    // 5. Enforce allowed users / bots
    const sender = String(event.user ?? "");
    const isBot = Boolean(event.bot_id || event.app_id);
    const mentionedBot = Boolean(id.userId) && String(event.text ?? "").includes(`<@${id.userId}>`);
    if (!isAgentReport) {
      if (isBot) {
        const isAutolinearBot =
          Boolean(this.config.autolinearBotUserId) && sender === this.config.autolinearBotUserId;
        if (!isAutolinearBot && !mentionedBot) return;
      } else if (
        this.config.slackAllowedUsers.size > 0 &&
        !this.config.slackAllowedUsers.has(sender)
      ) {
        return;
      }
    }

    // 6. !orca direct command
    const rawText = String(event.text ?? "").trim();
    const cleanedCmd = id.userId ? rawText.replaceAll(`<@${id.userId}>`, "").trim() : rawText;
    if (
      !this.isDisabled("slack22orca") &&
      /^!orca(?:\s|$)/i.test(cleanedCmd) &&
      this.hooks.onOrcaCommand
    ) {
      const threadTs = String(event.thread_ts ?? ts);
      const replyText = await this.hooks.onOrcaCommand({
        team,
        channel,
        threadTs,
        messageTs: ts,
        actor: sender,
        rawArgs: cleanedCmd.replace(/^!orca\s*/i, ""),
      });
      if (replyText) {
        await this.slack.postMessage({ channel, thread_ts: threadTs, text: replyText });
      }
      return;
    }

    // A mention can arrive before the message event that includes its files.
    let initialFiles = Array.isArray(event.files) ? event.files : [];
    if (event.type === "app_mention" && !initialFiles.length) {
      const threadTs =
        typeof event.thread_ts === "string" && event.thread_ts !== ts ? event.thread_ts : undefined;
      const lookup = await this.slack.call(
        threadTs ? "conversations.replies" : "conversations.history",
        {
          channel,
          ...(threadTs && { ts: threadTs }),
          oldest: ts,
          latest: ts,
          inclusive: true,
          limit: 1,
        },
      );
      const message = Array.isArray(lookup.messages)
        ? lookup.messages.find((candidate: { ts?: string } | null) => candidate?.ts === ts)
        : undefined;
      if (Array.isArray(message?.files)) {
        initialFiles = message.files;
        event.files = initialFiles;
      }
    }

    // 7. autolinear intake for Leon's DM / #project-* / #watcher-* messages
    // Keep Gmail attachments in the original request thread if AutoLinear moves the task.
    const originalThreadTs =
      typeof event.thread_ts === "string" && event.thread_ts ? event.thread_ts : ts;
    const fileReplyThread =
      sender && !isBot && !isAgentReport && sender === this.config.slackOwnerUserId
        ? { channel, threadTs: originalThreadTs }
        : undefined;
    let targetChannel = channel;
    let targetTs = ts;
    let targetChannelName = await this.slack.resolveChannelName(channel);
    let autolinearPrefix = "";

    if (
      !this.isDisabled("autolinear") &&
      this.config.autolinearToken &&
      !this.config.autolinearSkipChannels.has(channel) &&
      autolinear.canMove(event, sender, this.config.slackOwnerUserId, cleanedCmd.startsWith("!")) &&
      autolinear.intakeChannel(channel, targetChannelName)
    ) {
      const intakeResult = await this.runAutolinearIntake(event, channel, ts, targetChannelName);
      if (intakeResult) {
        this.log(
          "info",
          `autolinear: moved ${channel}/${ts} -> #${intakeResult.channel.name} (${intakeResult.issue.identifier})`,
        );
        targetChannel = intakeResult.channel.id;
        targetTs = intakeResult.ts;
        targetChannelName = intakeResult.channel.name;
        this.slack.cacheChannelName(targetChannel, targetChannelName);
        this.processedTs.add(`${targetChannel}:${targetTs}`);
        // The copy is this same message, so a later read of the history must not take it for new.
        this.firstSighting(`${targetChannel}:${targetTs}`);
        event = autolinear.copiedMessage(event, intakeResult, channel, ts, ["thread_ts", "blocks"]);
        autolinearPrefix = autolinear.issueNote(intakeResult);
      }
    }

    const isDm = targetChannel.startsWith("D") || event.channel_type === "im";
    const inIssue = autolinear.issueChannel(targetChannelName, this.config.autolinearChannelPrefix);

    // 8. slack_always_react: 👀 on every accepted non-agent-report message
    const trackReaction =
      !this.isDisabled("slack_always_react") &&
      slackAlwaysReact.shouldTrack(event, targetTs, true, true);
    if (trackReaction) {
      await this.slack.addReaction(targetChannel, targetTs, "eyes");
    }

    // 9. Determine reply anchoring (slack_flat_replies + slack_as_leon_guard reportRoute)
    const reportRoute = !this.isDisabled("slack_as_leon_guard")
      ? slackAsLeonGuard.reportRoute(event, targetTs, isDm, false)
      : "existing";
    const replyFlat =
      !this.isDisabled("slack_flat_replies") &&
      reportRoute === "existing" &&
      slackFlatReplies.shouldReplyFlat(
        event,
        targetTs,
        isDm,
        () => isBot,
        this.config.autolinearBotUserId,
      );

    const threadId =
      event.thread_ts && event.thread_ts !== targetTs ? String(event.thread_ts) : undefined;
    const convKey = replyFlat ? `${targetChannel}:top` : `${targetChannel}:${threadId ?? targetTs}`;

    const turnContext: SlackTurnContext = {
      platform: "slack",
      user_id: sender,
      scope_id: team,
      chat_id: targetChannel,
      channel_name: targetChannelName,
      thread_id: threadId,
      message_id: targetTs,
      is_dm: isDm,
      is_issue_channel: inIssue,
      is_agent_report: isAgentReport,
    };

    // A conversation runs one turn at a time. The owner's message stops the owner's turn that is
    // running (a redirect), and the next turn answers both. Other messages that arrive while a
    // turn runs wait, and the owner's are answered together by the next turn.
    const request: SlackTurnRequest = {
      convKey,
      turnContext,
      fileReplyThread,
      event,
      initialFiles,
      autolinearPrefix,
      replyFlat,
      reportRoute,
      trackReaction,
      unsettled: [dedupKey],
      received: [dedupKey],
    };
    // A worker that stopped while this was worked out records nothing more: the message stays
    // held with its event, and the next worker handles it from there.
    if (this.stopped) return;
    // Kept with the message, so the next worker has it too if this one ends while it waits.
    this.keepRequest(request);
    const waiting = this.waitingTurns.get(convKey) ?? [];
    waiting.push(request);
    this.waitingTurns.set(convKey, waiting);
    // The request speaks for the message from here, however long it waits and whichever turn
    // takes it, also after a redirect put it back among the waiting.
    held.length = 0;
    this.redirectRunningTurn(convKey, request);
    return convKey;
  }

  /**
   * The next turn of a conversation: the message that has waited longest, joined by the owner's
   * messages that came after it. Anyone else's message, and an agent's report, gets a turn of
   * its own. Null when an earlier turn already took every waiting message.
   */
  private takeWaitingTurn(convKey: string): SlackTurnRequest | null {
    const waiting = this.waitingTurns.get(convKey) ?? [];
    const joinable = (request: SlackTurnRequest) => this.isOwnersOwn(request);
    const [first] = waiting;
    if (!first) return null;
    let count = 1;
    if (joinable(first)) {
      for (const request of waiting.slice(1)) {
        if (!joinable(request)) break;
        count++;
      }
    }
    const taken = waiting.splice(0, count);
    if (!waiting.length) this.waitingTurns.delete(convKey);
    if (taken.length > 1) {
      this.log(
        "info",
        `slack-gateway: answering ${taken.length} waiting messages in ${convKey} in one turn`,
      );
    }
    return joinTurns(taken);
  }

  /** A message the owner wrote, not an agent's report relayed in the owner's name. */
  private isOwnersOwn(request: SlackTurnRequest): boolean {
    return (
      Boolean(this.config.slackOwnerUserId) &&
      request.turnContext.user_id === this.config.slackOwnerUserId &&
      !request.turnContext.is_agent_report &&
      request.reportRoute === "existing"
    );
  }

  /**
   * Stop the owner's running turn in this conversation when the owner sends a newer message, as
   * Hermes did, so the agent turns to it at once instead of finishing first. The stopped turn's
   * messages go first in the next turn, which answers them and every message that waited.
   * Anyone else's message, or the owner's while someone else's turn runs, waits instead.
   */
  private redirectRunningTurn(convKey: string, incoming: SlackTurnRequest): void {
    const running = this.runningTurns.get(convKey);
    if (!running) {
      this.redirectFollowedTurn(convKey, incoming);
      return;
    }
    if (this.isDisabled("slack_redirect") || !this.isOwnersOwn(running.request)) return;
    const waiting = this.waitingTurns.get(convKey) ?? [];
    // The next turn takes the stopped messages and all waiting ones only when all are the owner's.
    if (!waiting.every((request) => this.isOwnersOwn(request))) return;
    // A message older than the turn's own, such as one the history read finds late, waits.
    const newest = running.request.turnContext.message_id;
    if (incoming.turnContext.message_id.localeCompare(newest, "en", { numeric: true }) <= 0) {
      return;
    }
    void running
      .redirect()
      .then((stopped) => {
        this.log(
          stopped ? "info" : "warn",
          stopped
            ? `slack-gateway: redirecting run ${running.runId} in ${convKey} to a newer message`
            : `slack-gateway: run ${running.runId} in ${convKey} was not stopped (it ended first, or Paperclip refused); the newer message waits for it`,
        );
      })
      .catch((err: unknown) => {
        this.log("warn", `slack-gateway: redirect in ${convKey} failed: ${errorText(err)}`);
      });
  }

  /**
   * The same for the owner's turn whose run is followed from the record: a run that outlasted
   * its turn, one Paperclip is trying again (for hours, while a provider's limit lasts), or one
   * the last worker left running. Paperclip would fold the newer message into that run, so the
   * run is asked to stop. The newer message waits for it as it does for a run the last worker
   * was stopping, and the follower hands the stopped turn's messages to its turn. A run that
   * does not stop is waited for all the same (`runAhead`).
   */
  private redirectFollowedTurn(convKey: string, incoming: SlackTurnRequest): void {
    if (this.dbClosed || this.isDisabled("slack_redirect") || !this.api.available()) return;
    const waiting = this.waitingTurns.get(convKey) ?? [];
    if (!waiting.every((request) => this.isOwnersOwn(request))) return;
    const followed = this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM active_turns WHERE conv_key = ? AND status = 'following' AND run_id IS NOT NULL ORDER BY started_at, turn_id`,
      )
      .all(convKey) as unknown as TurnRow[];
    if (!followed.length) return;
    // A message that has a turn of its own behind the run is taken into the next turn with the
    // stopped ones only when it is the owner's and was never sent. Anything else would be sent
    // ahead of the stopped messages, so the run is left to finish.
    const others = this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM active_turns WHERE conv_key = ? AND (status = 'queued' OR (status = 'running' AND run_id IS NULL))`,
      )
      .all(convKey) as unknown as TurnRow[];
    for (const row of others) {
      const request = parseTurnRequest(row.payload);
      if (!request || !this.isOwnersOwn(request)) return;
      if (row.run_id !== null || row.start_asked_at !== null) return;
    }
    const requests = followed.map((row) => parseTurnRequest(row.payload));
    for (const request of requests) {
      if (!request || !this.isOwnersOwn(request)) return;
      // A message older than the turn's own, such as one the history read finds late, waits.
      const newest = request.turnContext.message_id;
      if (incoming.turnContext.message_id.localeCompare(newest, "en", { numeric: true }) <= 0) {
        return;
      }
    }
    for (const row of followed) {
      if (!row.run_id) continue;
      const stop = row.run_id;
      // Asked once by this worker: a second message that follows at once finds the run already
      // being stopped, and a second request would only be refused. What the last worker asked
      // is asked again, in case Paperclip never got it. The time of the request stays as it is,
      // so messages that keep coming do not put off the turn the waiting ones get when the run
      // does not stop.
      if (this.followedStops.has(stop)) {
        // A second turn that follows the same run (a record of a build before 2026-12-09) is on
        // record as being stopped too, with no request of its own that could be refused.
        this.setTurn(row.turn_id, {
          ...(!row.redirect_asked && { redirect_asked: nowSeconds() }),
          next_check_at: nowSeconds(),
        });
        continue;
      }
      // Nor when the request is made again because Paperclip did not say that it took the last.
      this.setTurn(row.turn_id, {
        ...(!row.redirect_asked && { redirect_asked: nowSeconds() }),
        next_check_at: nowSeconds(),
      });
      this.followedStops.add(stop);
      void this.stopFollowedRun(row.turn_id, row.run_id, convKey, row.redirect_asked).catch(
        (err: unknown) => {
          this.followedStops.delete(stop);
          this.log("warn", `slack-gateway: redirect in ${convKey} failed: ${errorText(err)}`);
        },
      );
    }
  }

  /**
   * Ask Paperclip to stop a followed run. `askedBefore` is when the turn's record says the run
   * was asked to stop before this request, by the last worker or while the turn was in hand, or
   * 0. Paperclip may have taken that request, so a refusal of this one does not take it back:
   * the run can still end cancelled for it, and that is no failure to report.
   */
  private async stopFollowedRun(
    turnId: string,
    runId: string,
    convKey: string,
    askedBefore: number,
  ): Promise<void> {
    const answer = await this.api.cancelRun(runId);
    if (this.stopped) return;
    // Refused or not answered: a later message asks again.
    if (!answer) this.followedStops.delete(runId);
    if (answer === null) {
      // A run that has ended is refused too, also one an earlier request stopped: the follower
      // sees how it ended, and the turn keeps the record that it was asked to stop.
      const run = await this.api.getRun(runId);
      if (this.stopped) return;
      if (run?.terminal) {
        void this.followDueTurns();
        return;
      }
      // The run goes on, and the newer message is sent when it has ended.
      const row = this.getTurn(turnId);
      if (row?.status === "following" && row.run_id === runId) {
        this.setTurn(turnId, { redirect_asked: askedBefore });
      }
      this.log(
        "warn",
        `slack-gateway: Paperclip did not stop run ${runId} in ${convKey} for a newer message; the message waits for it`,
      );
      this.startWaiting(convKey);
      return;
    }
    this.log(
      "info",
      `slack-gateway: asked Paperclip to stop the followed run ${runId} in ${convKey} for a newer message`,
    );
    void this.followDueTurns();
  }

  /**
   * A turn's run was stopped for the owner's newer message. In one write, its messages are held
   * again with their request, as when they waited, and its row stops speaking for them: a worker
   * that ends at any point leaves them either with the turn or held, never both and never
   * neither. They go first among those waiting, for the turn that takes over.
   *
   * A newer message may have a turn of its own by now, held behind the run and never sent: it
   * was given one because the run was not stopped at the first request, or took long to stop.
   * Sent as it is, it would reach the agent before the stopped messages. It goes back among the
   * waiting in the same write, and one turn takes them all, oldest first.
   *
   * `stopped: false` is for such a turn that finds this out itself, as it is about to be sent.
   */
  private async redirectTurn(
    turnId: string,
    request: SlackTurnRequest,
    noticed: number,
    how: { stopped: boolean } = { stopped: true },
  ): Promise<void> {
    const back = [{ turnId, request, noticed, stopped: how.stopped }];
    if (how.stopped) {
      for (const row of this.heldBehind(request.convKey, turnId)) {
        const held = parseTurnRequest(row.payload);
        if (!held) continue;
        back.push({ turnId: row.turn_id, request: held, noticed: row.noticed, stopped: false });
      }
    }
    const waiting = back.map((turn) => this.waitingAgain(turn.request, turn.stopped));
    this.atomically(() => {
      for (const [i, turn] of back.entries()) {
        const { chat_id: channel } = turn.request.turnContext;
        this.keepRequest(waiting[i] as SlackTurnRequest);
        this.setTurn(turn.turnId, { status: "redirected", payload: null, next_check_at: null });
        // The hourglass it showed while it waited comes off, also when this worker ends first.
        if (turn.noticed & NOTICED_REACTION) {
          this.oweMarks(channel, this.reactionMessages(turn.request), "cleared", turn.noticed);
        }
      }
    });
    this.ownRedirects.delete(turnId);
    for (const again of waiting) this.waitInOrder(again);
    if (back.length > 1) {
      this.log(
        "info",
        `slack-gateway: ${back.length - 1} turn(s) held behind the stopped run in ${request.convKey} go back among the waiting, behind its messages`,
      );
    }
    for (const turn of back) await this.clearWaitingNotice(turn.request, turn.noticed);
  }

  /** A turn's request as it waits again: held with each message it answers. */
  private waitingAgain(request: SlackTurnRequest, stopped: boolean): SlackTurnRequest {
    const { chat_id: channel, message_id: ts } = request.turnContext;
    const keys = request.received?.length
      ? request.received
      : [
          `${channel}:${ts}`,
          ...(request.earlier ?? []).map((message) => `${channel}:${message.ts}`),
        ];
    return {
      ...request,
      unsettled: [...new Set([...(request.unsettled ?? []), ...keys])],
      ...(stopped && { interrupted: true }),
      ...(stopped &&
        request.earlier && {
          earlier: request.earlier.map((message) => ({ ...message, interrupted: true })),
        }),
    };
  }

  /**
   * The turns of a conversation that were held behind another turn's run and never sent: on
   * record as queued, with no run and no start that Paperclip was asked for.
   */
  private heldBehind(convKey: string, turnId: string): TurnRow[] {
    if (this.dbClosed) return [];
    return this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM active_turns WHERE conv_key = ? AND turn_id != ? AND status = 'queued' AND run_id IS NULL AND start_asked_at IS NULL ORDER BY started_at, turn_id`,
      )
      .all(convKey, turnId) as unknown as TurnRow[];
  }

  /**
   * Put a request among those waiting in its conversation: a stopped turn's messages first, and
   * within each kind by Slack's time, so the agent is given them in the order they were written.
   */
  private waitInOrder(request: SlackTurnRequest): void {
    const waiting = this.waitingTurns.get(request.convKey) ?? [];
    const later = (other: SlackTurnRequest): boolean =>
      compareTs(other.turnContext.message_id, request.turnContext.message_id) > 0;
    const at = waiting.findIndex((other) =>
      request.interrupted ? !other.interrupted || later(other) : !other.interrupted && later(other),
    );
    waiting.splice(at === -1 ? waiting.length : at, 0, request);
    this.waitingTurns.set(request.convKey, waiting);
  }

  /** Take back what a stopped turn showed while it waited: its answer comes from another turn. */
  private async clearWaitingNotice(request: SlackTurnRequest, noticed: number): Promise<void> {
    if (noticed & NOTICED_CARD) {
      await this.hooks.onTaskTurnNotice?.(request.turnContext, null).catch(() => false);
    }
    if (!(noticed & NOTICED_REACTION)) return;
    const channel = request.turnContext.chat_id;
    for (const ts of this.reactionMessages(request)) await this.payMark(`${channel}:${ts}`);
  }

  private async runAutolinearIntake(
    event: Record<string, unknown>,
    channel: string,
    ts: string,
    channelName: string,
  ): Promise<{
    source?: string;
    issue: { identifier: string; url: string };
    channel: { id: string; name: string };
    ts: string;
  } | null> {
    const payload = autolinear.intakePayload(event, channel, ts, channelName);
    const outcome = await autolinear.requestIntake({
      post: async () => {
        try {
          const res = await fetch(this.config.autolinearUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.config.autolinearToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(25_000),
          });
          const body = (await res.json().catch(() => undefined)) as
            | {
                ok?: boolean;
                error?: string;
                skipped?: string;
                source?: string;
                issue: { identifier: string; url: string };
                channel: { id: string; name: string };
                ts: string;
              }
            | undefined;
          return { status: res.status, body };
        } catch {
          return { status: 0 };
        }
      },
      retry: () => new Promise((r) => setTimeout(r, 1500)),
    });
    if (outcome.accepted) return outcome.accepted;
    if (outcome.error) this.log("warn", `autolinear: ${outcome.error}`);
    else if (outcome.skipped)
      this.log("info", `autolinear: skipped ${channel}/${ts} (${outcome.skipped})`);
    return null;
  }

  private async getOrCreatePaperclipSession(
    convKey: string,
    channel: string,
    threadKey: string,
    forceNew = false,
  ): Promise<string> {
    if (!forceNew) {
      const existing = this.db
        .prepare("SELECT session_id FROM slack_sessions WHERE conv_key = ?")
        .get(convKey) as { session_id?: string } | undefined;
      if (existing?.session_id) return existing.session_id;
    }

    let sessionId: string;
    try {
      const session = await this.ctx.agents.sessions.create(
        this.config.agentId,
        this.config.companyId,
        {
          taskKey: sessionTaskKey(convKey),
          reason: `Slack conversation ${channel}/${threadKey}`,
        },
      );
      sessionId = session.sessionId;
    } catch (err) {
      // Paperclip keeps one session for a task key and refuses a second. It has one this gateway
      // has no record of when it replaced the session under a new ID (a run that ended after the
      // run before it was stopped, as a redirect does), or when a worker ended between opening
      // one and writing it down. An ID only stands for the task key, so that session is this
      // conversation's as much as the one on record was.
      sessionId = await this.heldPaperclipSession(convKey).catch(() => "");
      if (!sessionId) throw err;
      this.log(
        "warn",
        `slack-gateway: Paperclip opened no session for ${channel}/${threadKey} (${errorText(err).slice(0, 120)}); taking up the one it holds`,
      );
    }
    // The gateway stopped meanwhile and its database is closed. Nothing was sent to this session,
    // and the next worker takes it up when Paperclip refuses it a second one.
    if (this.dbClosed) return sessionId;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO slack_sessions(conv_key, session_id, channel, thread_key, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(convKey, sessionId, channel, threadKey, Math.floor(Date.now() / 1000));
    return sessionId;
  }

  /**
   * The session Paperclip holds for a conversation's task key, "" when it holds none or its API
   * does not say. The host's own list of sessions carries no task keys, so nothing is taken up
   * from it on a guess: in a session of another conversation this one's messages would be
   * answered from that one's history.
   */
  private async heldPaperclipSession(convKey: string): Promise<string> {
    return (await this.api.findTaskSession(this.config.agentId, sessionTaskKey(convKey))) ?? "";
  }

  private async executePaperclipTurn(
    request: SlackTurnRequest,
    resume?: { turnId: string; attempt: number },
  ): Promise<void> {
    const { convKey, turnContext, fileReplyThread, event, initialFiles, autolinearPrefix } =
      request;
    const { reportRoute } = request;
    const { chat_id: channel, message_id: ts, thread_id: threadTs } = turnContext;
    const attempt = resume?.attempt ?? 0;
    const turnId = resume?.turnId ?? `${convKey}:${ts}:${Date.now()}`;

    // A stopping worker starts nothing. The message stays held with its request, or its turn on
    // record without a run, and the next worker starts it.
    if (this.stopped) return;

    if (!this.config.companyId || !this.config.agentId) {
      this.log("error", "slack-gateway: companyId or agentId not configured");
      if (resume) {
        this.setTurn(turnId, { status: "failed", payload: null, last_error: "not configured" });
      }
      // Nothing answers it, here or after a restart.
      this.settle(request.unsettled ?? []);
      await this.setReaction(request, "failed");
      return;
    }

    if (resume) {
      this.setTurn(turnId, { status: "running", next_check_at: null });
    } else {
      // The keys are for this worker only, not part of the stored turn.
      const unsettled = request.unsettled ?? [];
      delete request.unsettled;
      // One write: a worker that ends here leaves the messages either held or with this turn. With
      // both, the next worker would answer them twice.
      this.atomically(() => {
        this.db
          .prepare(
            "INSERT OR REPLACE INTO active_turns(turn_id, conv_key, channel, ts, started_at, status, payload, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
          )
          .run(turnId, convKey, channel, ts, nowSeconds(), JSON.stringify(request), nowSeconds());
        // From here the turn's row is what a later worker goes by.
        this.settle(unsettled);
      });
    }
    this.activeTurnChats.set(channel, Date.now());
    this.mostRecentTurn = turnContext;

    let runId = "";
    let followed = false;
    try {
      // Optional paperclip22muse Task Progress opening / routing metadata
      let taskProgressInfo:
        | Awaited<ReturnType<NonNullable<SlackGatewayHooks["onStartTaskThread"]>>>
        | undefined;
      // The Task Progress card of an issue is answered by the turn that answers its request, also
      // when that is the turn of a newer message which took the request's turn over.
      if (request.earlier?.length) {
        turnContext.earlier_message_ids = request.earlier.map((message) => message.ts);
      }
      if (this.hooks.onStartTaskThread) {
        // A gateway stopped now waits for the card it opens to be on record: a card Slack took
        // and nobody recorded is opened a second time, and the first says "Thinking…" for good.
        taskProgressInfo = await this.track(this.hooks.onStartTaskThread(turnContext));
        turnContext.task_progress_ts = taskProgressInfo.progressTs;
        turnContext.is_top_level_follow_up = taskProgressInfo.followUp;
        // On record before Paperclip is asked: a run that is found later, because Paperclip did
        // not answer the start in time or this worker ended first, is delivered from the record,
        // and a follow-up's answer must not go over the card's.
        this.setTurn(turnId, { payload: JSON.stringify(request) });
      }

      // Build the complete turn prompt from every context block
      const contextBlocks: string[] = [];
      const recovery = this.pendingRecoveryNote(convKey);
      if (recovery) contextBlocks.push(recovery);
      if (autolinearPrefix) contextBlocks.push(autolinearPrefix);

      if (!this.isDisabled("autolinear")) {
        const applied = autolinear.applyPrompt(
          undefined,
          turnContext.is_issue_channel,
          event,
          this.config.autolinearBotUserId,
        );
        if (applied.prompt) contextBlocks.push(applied.prompt);
      }

      if (reportRoute !== "existing" && threadTs) {
        contextBlocks.push(slackAsLeonGuard.reportPrompt(reportRoute, threadTs));
      }

      if (fileReplyThread && this.config.gmail && !this.isDisabled("gmail")) {
        contextBlocks.push(
          `When Leon explicitly asks you to attach a Gmail file here, call ${TOOL_NAMES.gmailAttachToSlack} with the message ID and attachment number from ${TOOL_NAMES.gmailGetMessage}. It shares the file in the original Slack request thread. Wait for a file_id before confirming delivery.`,
        );
      }

      if (this.config.gmail && !this.isDisabled("gmail")) {
        contextBlocks.push(
          `For an exhaustive Gmail search, use ${TOOL_NAMES.gmailSearch} with query variants that cover the requested scope. Include spam and trash unless the user limits the scope. Follow next_cursor as cursor with identical search options until it is null, including on empty pages. If a cursor was redacted or expired, restart that query without a cursor and deduplicate by message ID. If pagination still fails, retry the search in nonoverlapping date ranges. Read all relevant body pages with ${TOOL_NAMES.gmailGetMessage}, then use ${TOOL_NAMES.gmailDownloadAttachment} and inspect the local files for relevant attachments. Continue through recoverable failures. Report the queries and coverage, including any messages or attachments you could not review.`,
        );
      }

      if (!this.isDisabled("grok_box_browser")) {
        contextBlocks.push(
          `For browser work, use ${TOOL_NAMES.grokBoxAction} to drive Chrome on Grok Bot's cloud computer. Omit task and channel_id to use this Slack task's browser profile. Start with navigate or tabs, then snapshot for page content. When a page needs a sign-in, ask Grok Bot with ${TOOL_NAMES.grokBotSend} to sign in to that site in its own browser; once it says it is signed in, call ${TOOL_NAMES.grokBoxAction} with action logins and the site, then open the page again. Keep the same task: its tabs stay. Show Leon the browser at key moments with action screenshot and a caption (it posts the picture in this thread): after a sign-in, before and after anything that submits or sends, when you are stuck, and when you finish. Not after every step.`,
        );
      }

      if (!this.isDisabled("paperclip22muse") && this.config.slackOwnerUserId) {
        const guide = paperclip22muse.guideForTurn(
          turnContext,
          this.config.slackOwnerUserId,
          taskProgressInfo?.existingHandoff,
          taskProgressInfo?.needsPlan,
          taskProgressInfo?.followUp,
          taskProgressInfo?.taskThread,
        );
        if (guide.context) contextBlocks.push(guide.context);
      }

      const sourceLine = [
        `Source: slack channel=${channel} (#${turnContext.channel_name})`,
        `ts=${ts}`,
        threadTs ? `thread=${threadTs}` : null,
        `user=${turnContext.user_id}`,
      ]
        .filter(Boolean)
        .join(" ");

      const joinedNote = joinedTurnNote(request);
      if (joinedNote) contextBlocks.push(joinedNote);

      const text = turnText(request);
      const images: string[] = [];
      const files: string[] = [];
      /** The files that are not images and could not be handed over, each with why. */
      const unreadableFiles: string[] = [];
      let unreadableImages = 0;
      let imageBytesLeft = MAX_SLACK_IMAGE_BYTES;
      let fileBytesLeft = MAX_SLACK_FILE_BYTES;
      const attachmentsUntil = Date.now() + ATTACHMENTS_WITHIN_MS;
      // What this message's turn kept when it was taken up before, by Slack's file ID. A turn
      // that waits behind a run is taken up again every few seconds, by this worker or the next,
      // and fetches nothing a second time. What it has counts first against what it may load.
      const keptBefore = await this.images.own(convKey, ts);
      const reused = new Map<string, boolean>();
      for (const file of initialFiles) {
        const id = attachmentId(file);
        const had = id ? keptBefore.get(id) : undefined;
        if (!id || !had || reused.has(id)) continue;
        reused.set(id, false);
        if (had.kind === "image") imageBytesLeft -= had.size;
        else fileBytesLeft -= had.size;
      }
      let fetched = false;
      const fetchedNow = new Set<string>();
      for (const [at, file] of initialFiles.entries()) {
        // A file's place in its message is its number, so a turn that is sent again writes
        // over what it kept, whichever of its files it gets this time.
        const number = at + 1;
        const id = attachmentId(file);
        const had = id ? keptBefore.get(id) : undefined;
        // Fetched and listed once, also when Slack names the same file twice in one message.
        if (id && fetchedNow.has(id)) continue;
        if (id && had) {
          if (!reused.get(id)) (had.kind === "image" ? images : files).push(had.path);
          reused.set(id, true);
          continue;
        }
        const late = Date.now() > attachmentsUntil;
        try {
          if (!late) {
            const image = await this.slack.downloadImage(file, Math.max(0, imageBytesLeft));
            if (image) {
              // Kept after the turn, for the later turns of the conversation.
              const kept = await this.images.keep(
                convKey,
                ts,
                number,
                image.extension,
                image.bytes,
                id,
              );
              images.push(kept);
              imageBytesLeft -= image.bytes.length;
              fetched = true;
              if (id) fetchedNow.add(id);
              continue;
            }
          }
        } catch {
          unreadableImages++;
          continue;
        }
        // Not an image, or not looked at in time: any other file Slack holds is handed over the
        // same way, and one that cannot be is named, so the agent can say so.
        try {
          if (late) {
            unreadableFiles.push(`${attachmentName(file)}: not fetched in time`);
            continue;
          }
          const attachment = await this.slack.downloadFile(file, Math.max(0, fileBytesLeft));
          if (!attachment) continue;
          const kept = await this.images.keepFile(
            convKey,
            ts,
            number,
            attachment.name,
            attachment.bytes,
            id,
          );
          files.push(kept);
          fileBytesLeft -= attachment.bytes.length;
          fetched = true;
          if (id) fetchedNow.add(id);
        } catch (err) {
          unreadableFiles.push(
            err instanceof SlackFileUnavailableError
              ? `${nameInLine(err.fileName)}: ${err.message}`
              : `${attachmentName(file)}: it could not be saved`,
          );
        }
      }
      // Room is made first, so no earlier file is named that this very turn makes room of.
      // What the turn hands over as its message's own is not what room is made of.
      await this.sweepAttachments({
        now: fetched,
        wait: true,
        spare: new Set([...images, ...files]),
      });
      // What earlier turns of this conversation kept. The agent's session remembers that it
      // saw an image or read a file, and a new run has to open it again. Not what this turn
      // hands over as its own: a turn that answers two messages has the older one's files too.
      const handed = new Set([
        ...fetchedNow,
        ...[...reused].filter(([, had]) => had).map(([id]) => id),
      ]);
      const earlier = await this.images.earlier(convKey, ts, handed);
      if (images.length) {
        contextBlocks.push(
          [
            "Images attached to the original Slack message are available at these local paths. Inspect them with the image-viewing tool before answering.",
            ...images.map((file) => this.seenByAgent(file)),
          ].join("\n"),
        );
      }
      if (files.length) {
        contextBlocks.push(
          [
            "Files attached to the original Slack message are available at these local paths. Read what you need of them before answering.",
            ...files.map((file) => this.seenByAgent(file)),
          ].join("\n"),
        );
      }
      const earlierImages = earlier.filter((kept) => kept.kind === "image");
      if (earlierImages.length) {
        contextBlocks.push(
          [
            "Images attached to earlier messages of this conversation are still at these local paths, oldest first. Open one again with the image-viewing tool when this message refers to it or you need it to answer. Do not ask for an image to be sent again while it is listed here.",
            ...earlierImages.map(
              (image) => `${this.seenByAgent(image.path)} (Slack message ts=${image.ts})`,
            ),
          ].join("\n"),
        );
      }
      const earlierFiles = earlier.filter((kept) => kept.kind === "file");
      if (earlierFiles.length) {
        contextBlocks.push(
          [
            "Files attached to earlier messages of this conversation are still at these local paths, oldest first. Read one again when this message refers to it or you need it to answer. Do not ask for a file to be sent again while it is listed here.",
            ...earlierFiles.map(
              (file) => `${this.seenByAgent(file.path)} (Slack message ts=${file.ts})`,
            ),
          ].join("\n"),
        );
      }
      if (unreadableImages) {
        this.log(
          "warn",
          `slack-gateway: ${unreadableImages} image attachment(s) unavailable in ${channel}/${ts}`,
        );
        contextBlocks.push(
          `${unreadableImages} Slack image attachment(s) could not be loaded. If needed to answer, ask the user to reattach the image.`,
        );
      }
      if (unreadableFiles.length) {
        this.log(
          "warn",
          `slack-gateway: ${unreadableFiles.length} file attachment(s) unavailable in ${channel}/${ts}`,
        );
        contextBlocks.push(
          [
            "These files attached to the original Slack message could not be loaded. If one is needed to answer, say which and why, and ask for it another way (as text, or as a smaller file).",
            ...unreadableFiles.map((line) => cutWhole(line, 300)),
          ].join("\n"),
        );
      }
      const message = text || "(empty message)";
      const budget = this.config.promptBudgetChars;
      const plain = [sourceLine, ...contextBlocks, "---", message].join("\n\n");
      let whole = plain;
      // Paperclip starts each run in a fresh session, so the conversation so far comes with the
      // prompt. It takes only the room left in the budget, so it never sends a prompt into a
      // file; a prompt that goes into one anyway carries the block whole.
      const history = await this.conversationHistory(request);
      if (history.length) {
        const over = plain.length > budget;
        const block = historyBlock(history, over ? HISTORY.maxChars : budget - plain.length - 2);
        if (block) whole = [sourceLine, ...contextBlocks, block, "---", message].join("\n\n");
      }
      // Half of a character (an emoji cut in two somewhere on the way) is no text Codex can read,
      // and it answers nothing at all to a request with one in it.
      const prompt = (
        whole.length > budget
          ? await this.longPrompt(turnId, sourceLine, whole, message, plain)
          : whole
      ).toWellFormed();

      // Stopped while the prompt was put together: nothing was sent, and the next worker sends it.
      if (this.stopped) throw new Error("Slack gateway stopped");

      // Set below, when Paperclip has been asked which runs it has going.
      let unlisted = false;
      const run = (forceNewSession: boolean): Promise<RunResult> =>
        this.sendAndAwaitRun({
          turnId,
          request,
          prompt,
          forceNewSession,
          unlisted,
          // On record before Paperclip is asked, so a worker that ends while the run is being
          // stopped leaves the next one knowing why the run ended cancelled.
          onRedirectAsked: (asked) => {
            // When it was asked, so a later worker knows for how long the run may yet stop.
            if (asked) this.ownRedirects.add(turnId);
            else this.ownRedirects.delete(turnId);
            this.setTurn(turnId, { redirect_asked: asked ? nowSeconds() : 0 });
          },
          onRunStarted: (startedRunId) => {
            runId = startedRunId;
            this.activeTurnsByRun.set(startedRunId, {
              context: turnContext,
              fileReplyThread,
              fileShares: new Map(),
            });
            // Kept with the turn's final context, so the reply can be delivered after a restart.
            this.setTurn(turnId, {
              run_id: startedRunId,
              payload: JSON.stringify(request),
              start_asked_at: null,
            });
            if (recovery && !this.stopped) {
              this.db.prepare("DELETE FROM pending_recovery_notes WHERE conv_key = ?").run(convKey);
            }
          },
        });

      // Paperclip folds a message into a run of the same conversation that is still going, and
      // answers with that run: nothing is sent while it has one.
      const ahead = await this.runAhead(convKey, turnId);
      if (this.stopped) throw new Error("Slack gateway stopped");
      // Its list of runs could not be read, so the message is sent without it: what Paperclip
      // answers with is looked at instead (`standing`).
      unlisted = ahead === undefined;
      const askedBefore = (this.getTurn(turnId)?.start_asked_at ?? null) !== null;
      if (unlisted && askedBefore) {
        // Unless a request of this turn's own is still on record: a run may have come of it
        // since the last look. Sent now, the message would be folded into that run, which could
        // not be told from a run that had missed it. The turn waits for the list.
        this.setTurn(turnId, { status: "queued", next_check_at: nowSeconds() + 15 });
        return;
      }
      if (ahead) {
        // A request of this turn's own stays on record behind a run: that run may be the one
        // that came of it, which the next look finds when it can read the list, and until it
        // can the message is not sent.
        if (ahead.run && this.leftWaiting(ahead.run, convKey, turnId)) {
          // Nobody here waits for this run, and it is not working: its turn was given up while
          // Paperclip went on trying. Its reply would reach no one, and it would hold this
          // conversation for as long as Paperclip tries. It is asked to stop.
          this.log(
            "warn",
            `slack-gateway: run ${ahead.id} in ${channel} is ${ahead.run.status} and no turn follows it; asking Paperclip to stop it`,
          );
          void this.api.cancelRun(ahead.id);
        }
        throw new RunAheadError(ahead.id);
      }
      // A run of this conversation was stopped for a newer message since this turn was begun, or
      // while it was held behind that run, and the stopped messages wait again. They go to the
      // agent first, so this turn's go back behind them, and the next turn takes them together.
      if (this.waitingTurns.get(convKey)?.some((waiting) => waiting.interrupted)) {
        this.log(
          "info",
          `slack-gateway: turn in ${channel}/${ts} goes back among the waiting, behind the messages of a run that was stopped`,
        );
        await this.redirectTurn(turnId, request, this.getTurn(turnId)?.noticed ?? 0, {
          stopped: false,
        });
        this.startWaiting(convKey);
        return;
      }

      let result: RunResult;
      try {
        result = await run(false);
      } catch (err) {
        if (!errorText(err).includes("Session not found")) throw err;
        this.db.prepare("DELETE FROM slack_sessions WHERE conv_key = ?").run(convKey);
        result = await run(true);
      }

      if (result.kind === "succeeded") {
        if (await this.startedForAnother(turnId, runId)) throw new RunMissedError(runId);
        await this.deliverTurn(turnId, request, runId, result.finalText);
      } else if (result.kind === "redirected") {
        // Nothing to tell: the owner's newer message takes this turn's messages into its own.
        await this.redirectTurn(turnId, request, this.getTurn(turnId)?.noticed ?? 0);
      } else if (result.kind === "detached" || this.api.available()) {
        // Still running, or ended without success, which Paperclip often retries by itself. The
        // follower takes the run from here, and this conversation is free for the next message.
        this.setTurn(turnId, { status: "following", next_check_at: nowSeconds() });
        followed = true;
      } else {
        throw new TurnRunError(result.status, {
          errorCode: result.errorCode,
          runError: result.error,
        });
      }
    } catch (err) {
      // A stopped gateway leaves the turn recorded as running, for the next worker to pick up.
      if (!this.stopped) {
        const failure = classifyTurnFailure(err);
        this.log(
          failure.kind === "run_ahead" ? "info" : "error",
          failure.kind === "run_ahead"
            ? `slack-gateway: turn in ${channel}/${ts} waits: ${errorText(err)}`
            : `slack-gateway: turn failed in ${channel}/${ts}: ${errorText(err)}`,
        );
        if (failure.kind === "host_unavailable") this.noteHostDisposed();
        try {
          if (failure.kind === "run_ahead" && !runId) {
            await this.holdBehindRun(turnId, request, failure);
          } else if (failure.kind === "host_timeout" && !runId && this.api.available()) {
            await this.lookForRun(turnId, request, failure);
          } else if (failure.resend && !runId) {
            await this.queueTurn(turnId, request, failure, attempt);
          } else if (
            failure.kind === "unknown" &&
            !runId &&
            (attempt < UNCLASSIFIED_RESENDS ||
              (this.getTurn(turnId)?.start_failed_at ?? null) !== null)
          ) {
            // An error nobody has classified, and no run came of the request. It is sent again
            // a few times, each after a look for a run that came of it all the same. The last
            // send's request is looked for as well, when Paperclip answered it with the error:
            // it is given up after the look (`findOrResend`), not before.
            await this.queueTurn(turnId, request, failure, attempt);
          } else {
            await this.failTurn(turnId, request, failure, {
              gaveUp: failure.kind === "unknown" && !runId && attempt > 0,
            });
          }
        } catch (settleErr) {
          this.log(
            "error",
            `slack-gateway: could not settle turn ${turnId}: ${errorText(settleErr)}`,
          );
        }
      }
    } finally {
      if (runId && !followed) this.activeTurnsByRun.delete(runId);
      this.activeTurnChats.delete(channel);
    }
    if (followed) void this.followDueTurns();
  }

  /**
   * Send the prompt and wait for the run it starts. The run's own events are the fast path. Its
   * stored status is read as well, so a lost event stream cannot lose the reply.
   */
  private async sendAndAwaitRun(opts: {
    turnId: string;
    request: SlackTurnRequest;
    prompt: string;
    forceNewSession: boolean;
    /** Paperclip's list of runs could not be read before this message was sent. */
    unlisted: boolean;
    onRunStarted: (runId: string) => void;
    onRedirectAsked: (asked: boolean) => void;
  }): Promise<RunResult> {
    const { convKey, turnContext, replyFlat } = opts.request;
    const { chat_id: channel, message_id: ts, thread_id: threadTs } = turnContext;
    const sessionId = await this.getOrCreatePaperclipSession(
      convKey,
      channel,
      threadTs ?? (replyFlat ? "top" : ts),
      opts.forceNewSession,
    );
    // Stopped while the session was opened: nothing is asked of Paperclip any more.
    if (this.stopped) throw new Error("Slack gateway stopped");

    return new Promise<RunResult>((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      let runId = "";
      let lastSignalAt = startedAt;
      let polling = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let redirecting: Promise<boolean> | undefined;
      let redirectAsked = false;
      // A request to stop the run got no answer: Paperclip may have taken it.
      let stopInDoubt = false;
      // Events can arrive before sendMessage returns the run they belong to.
      const early: AgentSessionEvent[] = [];

      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(graceTimer);
        this.runWaits.delete(abort);
        if (this.runningTurns.get(convKey)?.runId === runId) this.runningTurns.delete(convKey);
        settle();
      };
      /** A run that ended cancelled after a redirect was asked for was stopped by it. */
      const redirected = (status: string) => redirectAsked && status === "cancelled";
      let stopping: Error | undefined;
      const abort = (reason: Error, force = false) => {
        // Paperclip may have started the run already, with its answer on the way. The wait ends
        // when that answer has come and the run is on record, so the next worker follows the run
        // instead of starting a second one.
        if (!runId && !force) {
          stopping = reason;
          return;
        }
        finish(() => reject(reason));
      };
      this.runWaits.add(abort);

      const onRunEvent = (ev: AgentSessionEvent) => {
        // A session has one listener, and an earlier run of it can still be reporting.
        if (settled || ev.runId !== runId) return;
        lastSignalAt = Date.now();
        this.activeTurnChats.set(channel, lastSignalAt);
        if (ev.eventType === "done") {
          finish(() => resolve({ kind: "succeeded", finalText: (ev.message ?? "").trim() }));
          return;
        }
        if (ev.eventType !== "error") return;
        const payload = ev.payload ?? {};
        if (payload.reason === "delivery_unavailable" || typeof payload.status !== "string") {
          // Paperclip stopped forwarding events; the run itself may be fine.
          if (!this.api.available()) {
            finish(() => reject(new Error(ev.message ?? "Run event delivery unavailable")));
          }
          return;
        }
        const status = payload.status;
        if (redirected(status)) {
          finish(() => resolve({ kind: "redirected" }));
          return;
        }
        finish(() =>
          resolve({
            kind: "ended",
            status,
            error: typeof payload.error === "string" ? payload.error : "",
            errorCode: typeof payload.errorCode === "string" ? payload.errorCode : "",
          }),
        );
      };

      const poll = async () => {
        if (settled || polling || !runId) return;
        polling = true;
        try {
          const stored = this.api.available() ? await this.api.getRun(runId) : null;
          if (settled) return;
          if (!stored) {
            if (Date.now() - lastSignalAt >= this.timing.silentRunMs) {
              finish(() =>
                reject(new Error("Paperclip agent turn timed out: the run went silent")),
              );
            }
            return;
          }
          lastSignalAt = Date.now();
          if (stored.terminal) {
            // The run's final event normally arrives first with the same result.
            graceTimer ??= setTimeout(() => {
              finish(() =>
                resolve(
                  stored.succeeded
                    ? { kind: "succeeded", finalText: stored.finalText }
                    : redirected(stored.status)
                      ? { kind: "redirected" }
                      : {
                          kind: "ended",
                          status: stored.status,
                          error: stored.error,
                          errorCode: stored.errorCode,
                        },
                ),
              );
            }, this.timing.runEventGraceMs);
          } else if (Date.now() - startedAt >= this.timing.inTurnCapMs) {
            finish(() => resolve({ kind: "detached" }));
          }
        } finally {
          polling = false;
        }
      };
      const pollTimer = setInterval(() => void poll(), this.timing.runPollMs);

      // On record before Paperclip is asked. A worker that ends before the answer, or is told
      // too late that none came, leaves the next one knowing that a run may come of this request:
      // it is looked for before the message is sent again.
      this.setTurn(opts.turnId, { start_asked_at: nowSeconds() });
      const askedAt = Date.now();
      const sending = this.ctx.agents.sessions.sendMessage(sessionId, this.config.companyId, {
        prompt: opts.prompt,
        // Tells this turn's run from every other run, also of the same message in a later turn.
        reason: runReason(turnContext, opts.turnId),
        onEvent: (ev: AgentSessionEvent) => {
          if (runId) onRunEvent(ev);
          else early.push(ev);
        },
      });
      // A stopping gateway keeps its database open until Paperclip has said which run it started.
      void this.track(sending)
        .then(async (sent) => {
          if (settled) return;
          // Paperclip had folded the message into a run by now, if it did.
          const answeredAt = Date.now();
          // Paperclip folds a message into a run of its conversation that is already going, and
          // answers with that one. How that run stood when the message was sent is asked where it
          // decides something: for a run on the record of a turn that has ended, and for a
          // message that was sent without Paperclip's list of runs.
          const anothers = this.runOfAnotherTurn(sent.runId, opts.turnId);
          const followed =
            anothers && this.runOfAnotherTurn(sent.runId, opts.turnId, { open: true });
          const stands =
            !followed && (anothers || opts.unlisted)
              ? await this.track(this.standing(sent.runId, askedAt, answeredAt))
              : undefined;
          if (settled) return;
          // It is another turn's run: this turn has no run, and its message is sent again when
          // that run has ended. Unless that turn has ended, so nobody follows the run: then it
          // is judged as a run no turn has. One that reads this message (a retry of a turn
          // that was given up while its limit lasted, taken up only after Paperclip had this
          // message) is this turn's run from here on, and one that was at work, or may have
          // been, is given up below. Only when Paperclip cannot say how the run stood is it
          // held to be ahead: with no word from Paperclip nothing else is known of it either.
          if (followed || (anothers && (stands === "unknown" || stands === "made"))) {
            this.setTurn(opts.turnId, { start_asked_at: null });
            finish(() => reject(new RunAheadError(sent.runId)));
            return;
          }
          // A run nobody follows that was at work before this message was sent never reads it,
          // but keeps it: Paperclip tries a run that fails again with the newest message folded
          // into it. And of one Paperclip took up while the message was on its way, nothing says
          // whether it reads the message. Whether the message is ever acted on cannot be told,
          // so it is neither taken for answered by that run nor sent again. The owner is told,
          // as for any run lost track of.
          if (stands === "missed" || stands === "unsure") {
            this.setTurn(opts.turnId, { start_asked_at: null });
            this.log(
              "warn",
              `slack-gateway: Paperclip took a message in ${convKey} into run ${sent.runId}, which no turn follows and which ${stands === "missed" ? "was at work before the message was sent" : "it took up while the message was on its way"}; the message's turn is given up`,
            );
            finish(() => reject(new RunMissedError(sent.runId)));
            return;
          }
          runId = sent.runId;
          opts.onRunStarted(runId);
          if (stopping) {
            const reason = stopping;
            finish(() => reject(reason));
            return;
          }
          // A run that was there before this message and has yet to read it: a retry Paperclip
          // will make at its own time, or a run that waits its turn. The hourglass shows that
          // the message waits. When Paperclip takes the run up is not said: a retry's time moves.
          if (stands === "reads") {
            void this.noticeTurn(opts.turnId, opts.request, "", false, {
              reactionOnly: true,
            }).catch(() => {});
          }
          this.runningTurns.set(convKey, {
            runId,
            request: opts.request,
            redirect: () =>
              (redirecting ??= this.stopForRedirect(
                runId,
                poll,
                (asked) => {
                  // A refusal takes back that the run was asked to stop, unless an earlier
                  // request may have been taken: the run can still end cancelled for that one.
                  if (asked || !stopInDoubt) {
                    redirectAsked = asked;
                    opts.onRedirectAsked(asked);
                  }
                  // Refused: the run goes on, and a later message may ask again.
                  if (!asked) redirecting = undefined;
                },
                () => {
                  stopInDoubt = true;
                  redirecting = undefined;
                },
              )),
          });
          for (const ev of early.splice(0)) onRunEvent(ev);
          // One that came while the run was being started had nothing to stop yet.
          const newest = this.waitingTurns.get(convKey)?.at(-1);
          if (!settled && newest && this.isOwnersOwn(newest)) {
            this.redirectRunningTurn(convKey, newest);
          }
        })
        .catch((err: unknown) => {
          if (!runId) {
            const kind = classifyTurnFailure(err).kind;
            // An error nobody has classified can come after Paperclip made the run: the request
            // stays on record, with that it was answered so. Any other answer but a timeout is
            // a refusal, and no run comes of the request.
            if (kind === "unknown") this.setTurn(opts.turnId, { start_failed_at: nowSeconds() });
            else if (kind !== "host_timeout") this.setTurn(opts.turnId, { start_asked_at: null });
          }
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        });
    });
  }

  /**
   * Ask Paperclip to stop a run for a redirect, then check it until it has stopped, so the next
   * turn's message is not taken into a run that is still ending. A run that finished first keeps
   * its reply. True when the run ended cancelled; false when Paperclip refused, the run finished
   * first, or it had not stopped after a minute (its turn then ends however the run does).
   * `askAgain` lets a later message ask once more, while the run still counts as asked to stop.
   */
  private async stopForRedirect(
    runId: string,
    check: () => Promise<void>,
    asked: (asked: boolean) => void,
    askAgain: () => void,
  ): Promise<boolean> {
    // Marked first: the run's final event can arrive before Paperclip answers the request.
    asked(true);
    const answer = await this.api.cancelRun(runId);
    if (answer === null) {
      asked(false);
      return false;
    }
    // No answer is not a refusal: Paperclip may have taken the request, so the run is watched
    // as if it had.
    let run: RunInfo | null = answer ?? null;
    for (let step = 0; step < 60 && !run?.terminal && !this.stopped; step++) {
      await new Promise((resolve) => setTimeout(resolve, this.timing.redirectCheckMs));
      run = await this.api.getRun(runId);
    }
    const stopped = run?.status === "cancelled";
    // A request that got no answer and has stopped nothing yet may not have arrived: a later
    // message asks again. The run stays marked, so that ending cancelled after all still hands
    // its messages to the newer one's turn and is not reported as a failure.
    if (answer === undefined && !run?.terminal) askAgain();
    // The turn ends through its own check, which also waits for the run's final event.
    await check();
    return stopped;
  }

  /**
   * Post in Slack, trying again for a short while. `error` is null when Slack has the text, else
   * what Slack said. `unsure` says that a request got no answer and Slack has not said since that
   * the text is not there: it may have taken it, so whoever posts the text again asks first.
   */
  private async post(
    params: {
      channel: string;
      text: string;
      thread_ts?: string;
    },
    as: string = `post:${randomUUID()}`,
  ): Promise<{ error: string | null; unsure: boolean }> {
    // A stopped gateway whose database is closed posts nothing more. It could not put the post
    // on record, and the next worker posts from the record: both would be in Slack.
    if (this.dbClosed) return { error: "gateway_stopped", unsure: false };
    const since = nowSeconds() - POST_CLOCK_SECONDS;
    const posted = { error: null, unsure: false };
    let unsure = false;
    // Whether Slack was asked since the last request to it.
    let asked = false;
    /** Whether Slack has the text, from a request that got no answer. */
    const taken = async (): Promise<boolean> => {
      asked = true;
      const found = await this.slack.findOwnPost({
        channel: params.channel,
        ...(params.thread_ts && { thread: params.thread_ts }),
        since,
        text: params.text,
        as,
      });
      if (found === null) unsure = false;
      return typeof found === "string";
    };
    let res = await this.slack.postMessage(params, { as });
    for (let retry = 0; !res.ok; retry++) {
      if (mayHaveTaken(res)) unsure = true;
      // Tried again here only when Slack did not answer, or said to wait.
      if (retry >= 3 || this.stopped || (!res.requestFailed && res.error !== "ratelimited")) break;
      const waitMs = Math.min(30_000, (Number(res.retryAfter) || 2 ** retry) * 1000);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      // Stopped during the wait, with the database closed since: the next worker has this post.
      if (this.dbClosed) break;
      // A request that got no answer may have been taken all the same. Slack is asked before the
      // text is posted again, and while it cannot say, nothing is posted on top.
      if (unsure) {
        if (await taken()) return posted;
        if (unsure) continue;
      }
      res = await this.slack.postMessage(params, { as });
      asked = false;
    }
    if (res.ok) return posted;
    // Asked once more before the post is called failed, unless that was the last thing done.
    if (unsure && !asked && (await taken())) return posted;
    const error = res.error ?? (res.requestFailed ? "request_failed" : "unknown_error");
    this.log("warn", `slack-gateway: could not post in ${params.channel} (${error})`);
    return { error, unsure };
  }

  /**
   * Count a try at which Slack could not say whether it has a post of this turn that is in doubt.
   * True when that has gone on for `UNANSWERED_ASKS` tries in a row, after which the post is made
   * all the same.
   */
  private askedInVain(turnId: string): boolean {
    const asks = (this.unansweredAsks.get(turnId) ?? 0) + 1;
    if (asks < UNANSWERED_ASKS) {
      this.unansweredAsks.set(turnId, asks);
      return false;
    }
    this.unansweredAsks.delete(turnId);
    this.log(
      "warn",
      `slack-gateway: Slack could not say ${UNANSWERED_ASKS} times whether it has a post of ${turnId}; posting it`,
    );
    return true;
  }

  /** Where a turn's reply goes: the request's thread, or the channel for flat replies. */
  private replyThread(request: SlackTurnRequest): string | undefined {
    const { message_id: ts, thread_id: threadTs } = request.turnContext;
    return request.replyFlat ? undefined : (threadTs ?? ts);
  }

  /**
   * Remove the kept attachments that are past their time, and the oldest while the store is
   * over its size: at once after a turn kept one (`now`), and every six hours otherwise, so a
   * store nobody adds to keeps its two weeks as well. A turn waits for it (`wait`), 5 seconds
   * at most, before it lists the earlier files, so it names none that this removes; a store
   * so large that it takes longer can still lose one that was just named. So can a turn of
   * another conversation that makes room meanwhile, and any turn while the agent works: the
   * oldest files of a full store go, whoever was told of them.
   */
  private async sweepAttachments(opts: {
    now: boolean;
    wait: boolean;
    spare?: ReadonlySet<string>;
  }): Promise<void> {
    const at = Date.now();
    if (!opts.now && at - this.attachmentsSweptAt < ATTACHMENT_SWEEP_MS) return;
    this.attachmentsSweptAt = at;
    const swept = this.images.forgetOld(opts.spare).catch(() => {});
    if (!opts.wait) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      swept,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Whether Paperclip's own record says a run was started with another turn's message. The run
   * then never read this turn's message, whatever was told of it when the message was sent (the
   * rules in `standing` judge by times, and by a list that is not always readable): its reply
   * answers the other message, and is not posted as the answer to this one. The owner is told
   * that this message was put into a run that was already going. False when the record names
   * this turn, names no turn (a retry, a run started by something else), or cannot be read: the
   * reply is then posted as it was before this was looked at.
   */
  private async startedForAnother(turnId: string, runId: string): Promise<boolean> {
    if (this.isDisabled("slack_reply_check") || !this.api.available()) return false;
    const reasons = await this.api.startReasons(runId);
    if (!reasons) return false;
    const named = reasons.map(turnOfReason).filter((turn) => turn !== undefined);
    if (named.length === 0 || named.includes(turnId)) return false;
    this.log(
      "warn",
      `slack-gateway: run ${runId} was started with another turn's message, not ${turnId}'s: its reply is not posted for this turn`,
    );
    return true;
  }

  /**
   * Record a turn's reply, then post it. Once recorded, the reply is the turn's own: when Slack
   * does not take it, or this worker ends first, it is posted from the record, each part once.
   */
  private async deliverTurn(
    turnId: string,
    request: SlackTurnRequest,
    runId: string,
    finalText: string,
  ): Promise<void> {
    // Without a record, the next worker reads the reply from the run and posts it.
    if (this.dbClosed) return;
    this.setTurn(turnId, {
      status: "delivering",
      reply: finalText,
      delivered: 0,
      attempts: 0,
      next_check_at: null,
      post_began_at: null,
      dm_began_at: null,
      dm_delivered: 0,
    });
    await this.postRecordedReply(turnId, request, runId, finalText, { from: 0, tries: 0 });
  }

  /** Post the parts of a recorded reply Slack has not taken yet, then settle the turn. */
  private async postRecordedReply(
    turnId: string,
    request: SlackTurnRequest,
    runId: string,
    reply: string,
    at: { from: number; tries: number },
  ): Promise<void> {
    if (this.deliveringTurns.has(turnId)) return;
    this.deliveringTurns.add(turnId);
    const posting = (async () => {
      try {
        const outcome = await this.deliverReply(turnId, request, reply, at);
        if (outcome === "posted") await this.completeTurn(turnId, request, runId);
        else if (outcome !== "stopped") {
          await this.replyRefused(turnId, request, runId, reply, outcome.error, at.tries);
        }
      } finally {
        this.deliveringTurns.delete(turnId);
      }
    })();
    // A gateway stopped now keeps its database open until this is recorded.
    await this.track(posting);
  }

  /**
   * Post a reply from part `from` on, recording each part Slack takes. "stopped" when the gateway
   * stopped between two parts, which leaves the rest to the next worker.
   *
   * Each part is on record as sent (`post_began_at`) from before its post until it is known
   * whether Slack took it. A try that finds that record, left by a worker that ended or by a
   * request that got no answer, asks Slack before it posts: a part Slack has is not posted again,
   * and while Slack cannot say, nothing is posted, for `UNANSWERED_ASKS` tries. Without the
   * record nothing is asked, so a reply that reads the same as another one is not taken for it.
   */
  private async deliverReply(
    turnId: string,
    request: SlackTurnRequest,
    finalText: string,
    at: { from: number },
  ): Promise<"posted" | "stopped" | { error: string }> {
    // A run that said nothing anywhere: the owner, who asked, is told so and not shown a bare
    // check mark. NO_REPLY is an agent's choice, or one that answered in another place.
    const trimmed = finalText.trim() || (this.isOwnersOwn(request) ? NO_ANSWER_NOTICE : "");
    if (!trimmed || trimmed === "NO_REPLY") return "posted";
    if (this.stopped) return "stopped";
    let begun = this.getTurn(turnId)?.post_began_at ?? null;
    if (this.hooks.onTaskTurnFinished && at.from === 0) {
      try {
        if (begun === null) this.setTurn(turnId, { post_began_at: nowSeconds() });
        let outcome = await this.hooks.onTaskTurnFinished(request.turnContext, trimmed, {
          ...(begun !== null && { since: begun - POST_CLOCK_SECONDS }),
        });
        if (begun !== null && outcome.failed !== POST_UNANSWERED) {
          this.unansweredAsks.delete(turnId);
        }
        if (outcome.failed === POST_UNANSWERED && begun !== null && this.askedInVain(turnId)) {
          // Slack has not been able to say for too long: shown without asking.
          begun = null;
          this.setTurn(turnId, { post_began_at: nowSeconds() });
          outcome = await this.hooks.onTaskTurnFinished(request.turnContext, trimmed, {});
        }
        if (outcome.failed) {
          if (!outcome.unsure) this.setTurn(turnId, { post_began_at: null });
          return { error: outcome.failed };
        }
        if (outcome.handled) return "posted";
        // The hook posted nothing, so nothing of this try is on record as sent.
        if (begun === null) this.setTurn(turnId, { post_began_at: null });
      } catch (err) {
        return { error: errorText(err) };
      }
    }
    const parts = splitSlackMrkdwn(markdownToSlack(trimmed));
    const channel = request.turnContext.chat_id;
    const thread = this.replyThread(request);
    for (let part = at.from; part < parts.length; part++) {
      if (this.stopped) return "stopped";
      const text = parts[part] ?? "";
      // Whose post this part is: Slack's record of it is found again under the same name.
      const as = `reply:${turnId}:${part}`;
      let landed = false;
      if (begun !== null) {
        const found = await this.slack.findOwnPost({
          channel,
          ...(thread && { thread }),
          since: begun - POST_CLOCK_SECONDS,
          text,
          as,
        });
        // Slack cannot say whether it has this part. Asked again at the next try.
        if (found === undefined && !this.askedInVain(turnId)) return { error: POST_UNANSWERED };
        if (found !== undefined) this.unansweredAsks.delete(turnId);
        landed = typeof found === "string";
        begun = null;
      }
      if (!landed) {
        this.setTurn(turnId, { post_began_at: nowSeconds() });
        const { error, unsure } = await this.post({ channel, thread_ts: thread, text }, as);
        if (error) {
          if (!unsure) this.setTurn(turnId, { post_began_at: null });
          return { error };
        }
      }
      this.setTurn(turnId, { delivered: part + 1, post_began_at: null });
    }
    return "posted";
  }

  /**
   * Slack did not take a reply. It stays recorded and is posted again later. One Slack will never
   * take there, or has refused for hours, goes to the owner's DM instead.
   */
  private async replyRefused(
    turnId: string,
    request: SlackTurnRequest,
    runId: string,
    reply: string,
    error: string,
    tries: number,
  ): Promise<void> {
    if (!LASTING_POST_ERRORS.has(error) && tries + 1 < DELIVERY_TRIES) {
      this.setTurn(turnId, {
        attempts: tries + 1,
        next_check_at: nowSeconds() + deliveryDelaySeconds(tries),
        last_error: `Slack did not take the reply (${error})`,
      });
      return;
    }
    const turn = request.turnContext;
    const where = turn.is_dm ? "our DM" : `<#${turn.chat_id}>`;
    if (this.dbClosed) return;
    // On record before the first post to the DM: a worker that ends in between leaves it, and
    // the next one asks Slack about what that worker may have posted before it posts it.
    const began = this.getTurn(turnId)?.dm_began_at ?? null;
    if (began === null) this.setTurn(turnId, { dm_began_at: nowSeconds() });
    const outcome = await this.tellOwner(
      turnId,
      [
        `:x: I couldn't post my reply in ${where}: Slack said \`${error}\`. Here it is:`,
        ...splitSlackMrkdwn(markdownToSlack(reply.trim())),
      ],
      began,
    );
    if (outcome === "asking") {
      // Slack could not say whether it has a part there: nothing is posted on top, and the next
      // try asks again.
      if (!this.dbClosed) {
        this.setTurn(turnId, { next_check_at: nowSeconds() + deliveryDelaySeconds(tries) });
      }
      return;
    }
    const told = outcome === "told";
    const noticed = this.getTurn(turnId)?.noticed ?? 0;
    this.unansweredAsks.delete(turnId);
    if (runId) this.activeTurnsByRun.delete(runId);
    // A reply nobody could be given stays on record, and the gateway's status says so.
    if (!this.dbClosed) {
      this.atomically(() => {
        this.setTurn(turnId, {
          status: "failed",
          payload: null,
          next_check_at: null,
          failure_kind: "undeliverable",
          last_error: `Slack did not take the reply (${error})`,
          ...(told && { reply: null }),
        });
        this.oweTurnMarks(request, "failed", noticed);
      });
    }
    this.recordTurn(false, "undeliverable");
    this.log(
      "error",
      `slack-gateway: reply of ${turnId} could not be posted (${error}); ${told ? "sent to the owner's DM" : "the owner's DM did not take it either"}`,
    );
    await this.setReaction(request, "failed", noticed);
  }

  /** The owner's DM with this bot. Null without an owner, or when Slack did not open it. */
  private async ownerDm(): Promise<string | null> {
    const owner = this.config.slackOwnerUserId;
    if (!owner) return null;
    const opened = await this.slack.call("conversations.open", { users: owner });
    const dm = (opened.channel as { id?: string } | undefined)?.id;
    if (!opened.ok || !dm) {
      this.log("warn", `slack-gateway: could not open the owner's DM (${opened.error ?? "no id"})`);
      return null;
    }
    return dm;
  }

  /**
   * Post a turn's reply in the owner's DM with this bot, part by part, each under a name of its
   * own that the turn's next try finds again, and each put on record once Slack has it. "failed"
   * when a part was not posted.
   *
   * A try goes on after the parts on record. When `began` says an earlier try may have posted,
   * the next part is in doubt: that try can have ended with it posted and not recorded. Slack is
   * asked about it first, and "asking" means it could not say, so nothing was posted. Parts go up
   * in order, so the first one Slack does not have ends the doubt for those after it. (A build
   * before parts were recorded can have left several: each is found, and recorded, in turn.)
   * Once Slack has not been able to say for long enough the part is posted all the same, and
   * recorded, so the parts after it follow and it is not posted again.
   */
  private async tellOwner(
    turnId: string,
    texts: string[],
    began: number | null,
  ): Promise<"told" | "failed" | "asking"> {
    const dm = await this.ownerDm();
    if (!dm) return "failed";
    const taken = this.getTurn(turnId)?.dm_delivered ?? 0;
    let inDoubt = began !== null;
    for (const [part, text] of texts.entries()) {
      if (part < taken) continue;
      // A part that could not be put on record is not posted: the next try could not know of it.
      if (this.dbClosed) return "asking";
      const as = `dm:${turnId}:${part}`;
      if (began !== null && inDoubt) {
        const found = await this.slack.findOwnPost({
          channel: dm,
          since: began - POST_CLOCK_SECONDS,
          text,
          as,
        });
        if (found === undefined && !this.askedInVain(turnId)) return "asking";
        if (found !== undefined) this.unansweredAsks.delete(turnId);
        if (typeof found === "string") {
          this.setTurn(turnId, { dm_delivered: part + 1 });
          continue;
        }
        inDoubt = false;
      }
      if ((await this.post({ channel: dm, text }, as)).error) return "failed";
      this.setTurn(turnId, { dm_delivered: part + 1 });
    }
    return "told";
  }

  /**
   * The turns and held messages that have outlived every limit the gateway sets for them, in
   * words: `fresh` for those past their limit for less than an hour, which a worker that starts
   * takes up, and `old` for the rest, which it evidently did not.
   */
  private outlived(): { fresh: string | null; old: string | null } {
    const none = { fresh: null, old: null };
    if (this.stopped || this.dbClosed) return none;
    try {
      const now = nowSeconds();
      // How long past its limit each one is.
      const turns: number[] = [];
      const held: number[] = [];
      const open = this.db
        .prepare(
          "SELECT status, started_at, updated_at, next_check_at FROM active_turns WHERE status IN ('running', 'queued', 'following', 'delivering') OR (status IN ('failed', 'interrupted') AND reply IS NOT NULL AND failure_kind IS NOT 'undeliverable' AND next_check_at IS NOT NULL)",
        )
        .all() as {
        status: string;
        started_at: number;
        updated_at: number | null;
        next_check_at: number | null;
      }[];
      // What a worker that ended left running, or held, is taken up by the next one only with
      // `slack_lost_turns` on. With it off nothing does, by choice: loading the plugin again
      // would change nothing, so it is not named here.
      const takenUp = !this.isDisabled("slack_lost_turns");
      // A turn holds its conversation for `inTurnCapMs`, and once more for as long as Paperclip
      // cannot be asked about its run. Without Paperclip's API a run has no such limit.
      const runningSeconds = Math.ceil((this.timing.inTurnCapMs + this.timing.silentRunMs) / 1000);
      for (const row of open) {
        const touched = row.updated_at ?? row.started_at;
        if (row.status === "running") {
          if (this.api.available() && takenUp) turns.push(now - (touched + runningSeconds));
        } else {
          // Every other one is looked at when its time comes, by a timer that runs every 10 s.
          turns.push(now - (row.next_check_at ?? touched));
        }
      }
      const waiting = new Set(
        [...this.waitingTurns.values()].flatMap((requests) =>
          requests.flatMap((request) => request.unsettled ?? []),
        ),
      );
      // A held message nobody has in hand is handled again by each read of the history, and
      // listed for the owner once it is two hours old.
      const recalledWithin = Math.ceil((CATCH_UP.actWithinMs + CATCH_UP.everyMs) / 1000);
      const rows = this.db.prepare("SELECT message_key, seen_at FROM unsettled_messages").all() as {
        message_key: string;
        seen_at: number;
      }[];
      for (const row of rows) {
        const inHand = this.inHand.has(row.message_key) || waiting.has(row.message_key);
        // What a handler of this worker failed on is this worker's to handle again either way.
        if (!inHand && !takenUp && !this.ownFailed.has(row.message_key)) continue;
        held.push(now - (row.seen_at + (inHand ? HELD_IN_HAND_SECONDS : recalledWithin)));
      }
      const say = (from: number, to: number): string | null => {
        const within = (past: number) => past > from && past <= to;
        const t = turns.filter(within).length;
        const h = held.filter(within).length;
        if (!t && !h) return null;
        const parts = [
          ...(t ? [`${t} turn${t === 1 ? "" : "s"}`] : []),
          ...(h ? [`${h} held message${h === 1 ? "" : "s"}`] : []),
        ];
        return `${parts.join(" and ")} ${t + h === 1 ? "has" : "have"} outlived the gateway's own time limits`;
      };
      const reloadUntil = OUTLIVED_GRACE_SECONDS + OUTLIVED_RELOAD_SECONDS;
      const old = say(reloadUntil, Number.POSITIVE_INFINITY);
      return {
        fresh: say(OUTLIVED_GRACE_SECONDS, reloadUntil),
        old: old && `${old} for more than an hour`,
      };
    } catch (err) {
      this.log("warn", `slack-gateway: could not check for outlived turns: ${errorText(err)}`);
      return none;
    }
  }

  /**
   * What the status says when Slack's history has not been read to its end for more than two of
   * its half hours. While the socket is down that is said by the socket's own problem.
   */
  private historyUnread(): string | null {
    if (this.stopped || !this.catchUpTimer || !this.socket?.connected) return null;
    if (this.isDisabled("slack_catch_up") || !this.config.slackBotToken) return null;
    const since = this.lastCatchUpReadAt || this.startedAt;
    if (Date.now() - since <= 2 * CATCH_UP.everyMs + OUTLIVED_GRACE_SECONDS * 1000) return null;
    const error = this.lastCatchUp?.error;
    return `Slack's history has not been read for missed messages since ${new Date(since).toISOString()}${typeof error === "string" ? ` (${error})` : ""}`;
  }

  /** What the gateway's status says while replies wait on Slack or could be given to nobody. */
  private repliesNotPosted(): string | null {
    if (this.dbClosed) return null;
    const count = (where: string, ...values: number[]): { n: number; why: string | null } =>
      this.db
        .prepare(`SELECT COUNT(*) AS n, MAX(last_error) AS why FROM active_turns WHERE ${where}`)
        .get(...values) as { n: number; why: string | null };
    // Four refusals are about two minutes of Slack not taking it.
    const waiting = count("status = 'delivering' AND attempts >= 4");
    const lost = count(
      "status IN ('failed', 'interrupted') AND failure_kind = 'undeliverable' AND reply IS NOT NULL AND updated_at > ?",
      nowSeconds() - 86_400,
    );
    const replies = (n: number): string =>
      n === 1 ? "1 reply or failure notice" : `${n} replies or failure notices`;
    const said: string[] = [];
    if (waiting.n) {
      said.push(
        waiting.n === 1
          ? "1 reply is waiting for Slack to take it"
          : `${waiting.n} replies are waiting for Slack to take them`,
      );
    }
    if (lost.n) said.push(`${replies(lost.n)} could be posted nowhere in the last day`);
    if (!said.length) return null;
    return `${said.join(", and ")} (${waiting.why ?? lost.why ?? "no reason recorded"})`;
  }

  /** The messages a turn answers that show how it went. */
  private reactionMessages(request: SlackTurnRequest): string[] {
    return [
      ...(request.earlier ?? []).filter((message) => message.trackReaction).map(({ ts }) => ts),
      ...(request.trackReaction ? [request.turnContext.message_id] : []),
    ];
  }

  private async setReaction(
    request: SlackTurnRequest,
    state: "waiting" | "done" | "failed",
    noticed = 0,
  ): Promise<void> {
    await this.markMessages(
      request.turnContext.chat_id,
      this.reactionMessages(request),
      state,
      noticed,
    );
  }

  /**
   * Show on each message how its turn went. How an ended turn's messages are to be marked is on
   * record (`owed_marks`) from before Slack is asked until it has taken every part of it, so a
   * request Slack refuses, or a worker that ends in between, does not leave the hourglass on an
   * answered message: the follower asks again, a few times over some hours.
   */
  private async markMessages(
    channel: string,
    messages: string[],
    state: "waiting" | "done" | "failed",
    noticed: number,
  ): Promise<void> {
    if (state === "waiting") {
      for (const ts of messages) {
        await this.slack.addReaction(channel, ts, "hourglass_flowing_sand");
      }
      return;
    }
    this.oweMarks(channel, messages, state, noticed);
    for (const ts of messages) await this.payMark(`${channel}:${ts}`);
  }

  /** Put on record how these messages are to be marked. One write with the caller's, when it has one. */
  private oweMarks(
    channel: string,
    messages: string[],
    state: OwedMark["state"],
    noticed: number,
  ): void {
    if (this.dbClosed) return;
    const hourglass = noticed & NOTICED_REACTION ? 1 : 0;
    for (const ts of messages) {
      this.db
        .prepare(
          "INSERT INTO owed_marks(message_key, state, hourglass, tries, next_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(message_key) DO UPDATE SET state = excluded.state, hourglass = MAX(hourglass, excluded.hourglass)",
        )
        .run(`${channel}:${ts}`, state, hourglass, nowSeconds() + (MARK_RETRY_SECONDS[0] ?? 15));
    }
  }

  private oweTurnMarks(request: SlackTurnRequest, state: "done" | "failed", noticed: number): void {
    this.oweMarks(request.turnContext.chat_id, this.reactionMessages(request), state, noticed);
  }

  /** Set the marks a message is owed. They stay owed until Slack has taken each of them. */
  private async payMark(messageKey: string): Promise<void> {
    if (this.dbClosed) return;
    const mark = this.db
      .prepare("SELECT message_key, state, hourglass, tries FROM owed_marks WHERE message_key = ?")
      .get(messageKey) as OwedMark | undefined;
    if (!mark) return;
    const at = messageKey.lastIndexOf(":");
    const channel = messageKey.slice(0, at);
    const ts = messageKey.slice(at + 1);
    const ended = mark.state !== "cleared";
    const asked: SlackApiResponse[] = [];
    if (ended) asked.push(await this.slack.removeReaction(channel, ts, "eyes"));
    if (mark.hourglass) {
      asked.push(await this.slack.removeReaction(channel, ts, "hourglass_flowing_sand"));
    }
    if (ended) {
      asked.push(
        await this.slack.addReaction(channel, ts, mark.state === "done" ? "white_check_mark" : "x"),
      );
    }
    if (this.dbClosed) return;
    // Slack took it, or will never take it there: a message that is gone, or a channel left.
    const settled = asked.every((res) => res.ok || !passing(res));
    const wait = MARK_RETRY_SECONDS[mark.tries];
    if (settled || wait === undefined) {
      if (!settled) {
        this.log("warn", `slack-gateway: could not mark ${messageKey} as ${mark.state}; given up`);
      }
      // Unless it was owed anew meanwhile, by a turn that ended otherwise.
      this.db
        .prepare("DELETE FROM owed_marks WHERE message_key = ? AND state = ? AND tries = ?")
        .run(messageKey, mark.state, mark.tries);
      return;
    }
    this.db
      .prepare("UPDATE owed_marks SET tries = tries + 1, next_at = ? WHERE message_key = ?")
      .run(nowSeconds() + wait, messageKey);
  }

  /** Set the marks still owed whose time has come: what Slack refused, or a worker left unset. */
  private async payDueMarks(all: boolean): Promise<void> {
    if (this.marksBusy || this.dbClosed) return;
    this.marksBusy = true;
    try {
      const due = this.db
        .prepare("SELECT message_key FROM owed_marks WHERE ? = 1 OR next_at <= ? ORDER BY next_at")
        .all(all ? 1 : 0, nowSeconds()) as { message_key: string }[];
      for (const { message_key: key } of due) {
        if (this.stopped) return;
        await this.payMark(key);
      }
    } finally {
      this.marksBusy = false;
    }
  }

  /**
   * The failure notice the owner is owed for a turn, as its row keeps it until Slack has taken
   * it, with the messages that then show the failure. Null for anyone else's turn, which gets
   * the reaction only.
   */
  private owedNotice(request: SlackTurnRequest, text: string): OwedNotice | null {
    const turn = request.turnContext;
    const owner = this.config.slackOwnerUserId;
    if (!owner || turn.user_id !== owner || turn.is_agent_report) return null;
    const thread = this.replyThread(request);
    return {
      channel: turn.chat_id,
      ...(thread && { thread_ts: thread }),
      text,
      marks: this.reactionMessages(request),
    };
  }

  /**
   * Tell the owner that a turn is waiting or has failed. A waiting notice goes on the Task
   * Progress card when it can, and at most once per conversation in a while. A final failure is
   * always a message, so Slack notifies. Turns from anyone else get the reaction only.
   *
   * A gateway stopped meanwhile keeps its database open until what was shown is on record, and
   * each thing is on record before it is shown: the next worker then takes the hourglass off
   * again, and posts a failure notice Slack did not take, once.
   */
  private async noticeTurn(
    turnId: string,
    request: SlackTurnRequest,
    text: string,
    final: boolean,
    opts: { reactionOnly?: boolean; always?: boolean; mark?: number } = {},
  ): Promise<void> {
    this.noticingTurns.add(turnId);
    try {
      await this.track(this.showNotice(turnId, request, text, final, opts));
    } finally {
      this.noticingTurns.delete(turnId);
    }
  }

  private async showNotice(
    turnId: string,
    request: SlackTurnRequest,
    text: string,
    final: boolean,
    opts: { reactionOnly?: boolean; always?: boolean; mark?: number },
  ): Promise<void> {
    let noticed = this.getTurn(turnId)?.noticed ?? 0;
    try {
      if (!final && !(noticed & NOTICED_REACTION)) {
        noticed |= NOTICED_REACTION;
        this.setTurn(turnId, { noticed });
        await this.setReaction(request, "waiting");
      }
      const turn = request.turnContext;
      const owner = this.config.slackOwnerUserId;
      if (opts.reactionOnly || !owner || turn.user_id !== owner || turn.is_agent_report) return;
      // A worker being stopped says no more about a wait: the next one takes the turn up at once.
      if (!final && this.stopped) return;

      let onCard = false;
      if (this.hooks.onTaskTurnNotice) {
        onCard = await this.hooks.onTaskTurnNotice(turn, text).catch(() => false);
        if (onCard) noticed |= NOTICED_CARD;
      }
      const lastWaiting = this.lastWaitingNoticeAt.get(request.convKey) ?? 0;
      const recentlyTold = Date.now() - lastWaiting < this.timing.waitingNoticeGapMs;
      // `always`: the notice says something no earlier one of the conversation did.
      let shown = onCard;
      if (final || (!onCard && (!recentlyTold || opts.always))) {
        const post = { channel: turn.chat_id, thread_ts: this.replyThread(request), text };
        if (final) {
          // The owner must learn that a turn failed. The notice is owed from the moment the turn
          // is called failed (`failTurn`) until Slack has taken it, and on record as sent from
          // here until it is known whether Slack did.
          this.setTurn(turnId, {
            noticed,
            reply: JSON.stringify(this.owedNotice(request, text) ?? post),
            attempts: 0,
            next_check_at: nowSeconds() + 15,
            post_began_at: nowSeconds(),
          });
        }
        const { error, unsure } = await this.post(post, final ? `notice:${turnId}` : undefined);
        if (!error) {
          noticed |= NOTICED_MESSAGE;
          shown = true;
          if (final) {
            this.setTurn(turnId, {
              noticed,
              reply: null,
              next_check_at: null,
              post_began_at: null,
            });
          }
        } else if (final && !unsure) {
          this.setTurn(turnId, { post_began_at: null });
        }
      }
      // Only what was shown counts: a notice put off does not put off the next one.
      if (!final && shown) this.lastWaitingNoticeAt.set(request.convKey, Date.now());
      // `mark`: a bit of the notice's own, on record only when the owner has been shown it.
      if (shown && opts.mark) noticed |= opts.mark;
    } catch (err) {
      this.log("warn", `slack-gateway: could not post a notice for ${turnId}: ${errorText(err)}`);
    } finally {
      this.setTurn(turnId, { noticed });
    }
  }

  /** Post the failure notice a turn still owes, which Slack did not take when the turn failed. */
  private async postOwedNotice(row: TurnRow): Promise<void> {
    // Its post is under way in this worker.
    if (this.noticingTurns.has(row.turn_id)) return;
    this.noticingTurns.add(row.turn_id);
    try {
      await this.track(this.postOwed(row));
    } finally {
      this.noticingTurns.delete(row.turn_id);
    }
  }

  private async postOwed(row: TurnRow): Promise<void> {
    const post = ((): OwedNotice | null => {
      try {
        return JSON.parse(row.reply ?? "") as OwedNotice;
      } catch {
        return null;
      }
    })();
    if (!post?.channel || !post.text) {
      this.setTurn(row.turn_id, { reply: null, next_check_at: null, post_began_at: null });
      return;
    }
    const { channel, thread_ts: thread, text } = post;
    // On record as sent, by a worker that ended or by a request that got no answer: Slack is
    // asked first, and while it cannot say, nothing is posted.
    let found: string | null | undefined = null;
    if (row.post_began_at !== null) {
      found = await this.slack.findOwnPost({
        channel,
        ...(thread && { thread }),
        since: row.post_began_at - POST_CLOCK_SECONDS,
        text,
        as: `notice:${row.turn_id}`,
      });
      if (found !== undefined) this.unansweredAsks.delete(row.turn_id);
      else if (this.askedInVain(row.turn_id)) found = null;
    }
    let error: string | null = null;
    if (found === undefined) error = POST_UNANSWERED;
    else if (found === null) {
      this.setTurn(row.turn_id, { post_began_at: nowSeconds() });
      const posted = await this.post(
        { channel, ...(thread && { thread_ts: thread }), text },
        `notice:${row.turn_id}`,
      );
      error = posted.error;
      if (error && !posted.unsure) this.setTurn(row.turn_id, { post_began_at: null });
    }
    if (!error) {
      this.unansweredAsks.delete(row.turn_id);
      this.setTurn(row.turn_id, {
        reply: null,
        next_check_at: null,
        post_began_at: null,
        noticed: row.noticed | NOTICED_MESSAGE,
      });
      // The worker that called the turn failed may have ended before it showed so.
      await this.markMessages(post.marksIn ?? channel, post.marks ?? [], "failed", row.noticed);
      return;
    }
    const again = (): void =>
      this.setTurn(row.turn_id, {
        attempts: row.attempts + 1,
        next_check_at: nowSeconds() + deliveryDelaySeconds(row.attempts),
      });
    const triesLeft = row.attempts + 1 < DELIVERY_TRIES;
    if (!LASTING_POST_ERRORS.has(error) && triesLeft) {
      again();
      return;
    }
    // Slack will never take it there, or has refused it for hours. It goes to the owner's DM
    // instead, where it is owed like any other notice: tried again, and asked about when in doubt.
    if (post.marksIn === undefined) {
      const dm = await this.ownerDm();
      if (dm && dm !== channel) {
        const where = channel.startsWith("D") ? "our DM" : `<#${channel}>`;
        const moved: OwedNotice = {
          channel: dm,
          text: `:warning: I couldn't post this in ${where}: Slack said \`${error}\`.\n\n${text}`,
          ...(post.marks && { marks: post.marks }),
          marksIn: channel,
        };
        this.unansweredAsks.delete(row.turn_id);
        this.setTurn(row.turn_id, {
          reply: JSON.stringify(moved),
          attempts: 0,
          next_check_at: nowSeconds(),
          post_began_at: null,
        });
        const owed = this.getTurn(row.turn_id);
        if (owed && !this.stopped) await this.postOwed(owed);
        return;
      }
      // Slack did not open the DM. Asked again later.
      if (!dm && this.config.slackOwnerUserId && triesLeft) {
        again();
        return;
      }
    }
    // Nowhere to say it. It stays on record, and the gateway's status says so.
    this.unansweredAsks.delete(row.turn_id);
    this.setTurn(row.turn_id, {
      next_check_at: null,
      post_began_at: null,
      failure_kind: "undeliverable",
      last_error: `Slack did not take the notice that the turn failed (${error})`,
    });
    this.log(
      "error",
      `slack-gateway: the failure notice of ${row.turn_id} could be posted nowhere (${error})`,
    );
    await this.markMessages(post.marksIn ?? channel, post.marks ?? [], "failed", row.noticed);
  }

  private recordTurn(ok: boolean, kind?: string): void {
    this.lastTurn = { at: Date.now(), ok, ...(kind ? { kind } : {}) };
    this.consecutiveFailures = ok ? 0 : this.consecutiveFailures + 1;
  }

  private noteProviderLimit(hint?: string): void {
    const now = new Date().toISOString();
    const known = this.getState("provider_limit");
    this.setState("provider_limit", {
      since: typeof known?.since === "string" ? known.since : now,
      lastSeenAt: now,
      hint: hint ?? (typeof known?.hint === "string" ? known.hint : null),
    });
  }

  private async completeTurn(
    turnId: string,
    request: SlackTurnRequest,
    runId: string,
  ): Promise<void> {
    const noticed = this.getTurn(turnId)?.noticed ?? 0;
    this.unansweredAsks.delete(turnId);
    this.ownRedirects.delete(turnId);
    if (!this.dbClosed) {
      // How its messages are to be marked is owed in the write that ends the turn.
      this.atomically(() => {
        this.setTurn(turnId, {
          status: "done",
          payload: null,
          reply: null,
          next_check_at: null,
          post_began_at: null,
        });
        this.oweTurnMarks(request, "done", noticed);
      });
    }
    if (runId) this.activeTurnsByRun.delete(runId);
    this.recordTurn(true);
    // A run that succeeds shows the provider is serving the agent again.
    if (this.getState("provider_limit")) this.setState("provider_limit", null);
    if (noticed & NOTICED_CARD) {
      await this.hooks.onTaskTurnNotice?.(request.turnContext, null).catch(() => false);
    }
    await this.setReaction(request, "done", noticed);
  }

  private async failTurn(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
    opts: { gaveUp?: boolean; status?: "failed" | "interrupted" } = {},
  ): Promise<void> {
    if (this.stopped) return;
    const notice = failedNotice(failure, { gaveUp: opts.gaveUp });
    // Owed in the same write that calls the turn failed: a worker that ends before the notice is
    // posted leaves it to the next one, and the owner is told either way.
    const owed = this.owedNotice(request, notice);
    this.ownRedirects.delete(turnId);
    if (!this.dbClosed) {
      const noticed = this.getTurn(turnId)?.noticed ?? 0;
      this.atomically(() => {
        this.setTurn(turnId, {
          status: opts.status ?? "failed",
          payload: null,
          next_check_at: owed ? nowSeconds() + 15 : null,
          failure_kind: failure.kind,
          last_error: failure.detail,
          start_asked_at: null,
          ...(owed && { reply: JSON.stringify(owed), attempts: 0, post_began_at: null }),
        });
        this.oweTurnMarks(request, "failed", noticed);
      });
    }
    this.recordTurn(false, failure.kind);
    if (failure.kind === "provider_limit") this.noteProviderLimit(failure.providerHint);
    if (failure.kind === "outcome_unknown") {
      // The next message in this conversation is told that some work may already be done.
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pending_recovery_notes(conv_key, settled_at) VALUES (?, ?)",
        )
        .run(request.convKey, nowSeconds());
    }
    await this.noticeTurn(turnId, request, notice, true);
    await this.setReaction(request, "failed", this.getTurn(turnId)?.noticed ?? 0);
  }

  /**
   * Paperclip did not say in time whether it had started the agent. It may have, or may yet: the
   * turn waits, shown by the hourglass alone, while its run is looked for among Paperclip's.
   * Nothing is called failed, and nothing is sent again, before that.
   */
  private async lookForRun(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
  ): Promise<void> {
    this.runLooks.delete(turnId);
    this.setTurn(turnId, {
      status: "queued",
      next_check_at: nowSeconds() + (START_LOOK_SECONDS[0] ?? 10),
      failure_kind: failure.kind,
      last_error: failure.detail,
    });
    this.log(
      "warn",
      `slack-gateway: Paperclip did not answer the start of Slack turn ${turnId} in time; looking for its run`,
    );
    await this.noticeTurn(turnId, request, "", false, { reactionOnly: true });
  }

  /** Keep a message Paperclip refused before any run existed, to send it again shortly. */
  private async queueTurn(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
    attempt: number,
  ): Promise<void> {
    const row = this.getTurn(turnId);
    if (!row) return;
    if (nowSeconds() - row.started_at > RESEND_WINDOW_SECONDS) {
      await this.failTurn(turnId, request, failure, { gaveUp: true });
      return;
    }
    this.setTurn(turnId, {
      status: "queued",
      attempts: attempt + 1,
      next_check_at: nowSeconds() + resendDelaySeconds(attempt),
      failure_kind: failure.kind,
      last_error: failure.detail,
    });
    this.recordTurn(false, failure.kind);
    if (!(row.noticed & (NOTICED_MESSAGE | NOTICED_CARD))) {
      await this.noticeTurn(turnId, request, queuedNotice(failure), false);
    }
  }

  /**
   * The turns the follower has something to do for: a queued message to send, a run to check, a
   * reply or a failure notice Slack has not taken yet. `all` leaves out the wait each one set.
   * With `turnId`, that turn alone, when it still is one of them.
   */
  private dueTurns(all: boolean, turnId?: string): TurnRow[] {
    const now = nowSeconds();
    return this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM active_turns WHERE ((status IN ('queued', 'following', 'delivering') AND (? = 1 OR next_check_at IS NULL OR next_check_at <= ?)) OR (status IN ('failed', 'interrupted') AND reply IS NOT NULL AND failure_kind IS NOT 'undeliverable' AND next_check_at IS NOT NULL AND (? = 1 OR next_check_at <= ?))) AND (? IS NULL OR turn_id = ?) ORDER BY started_at, turn_id`,
      )
      .all(
        all ? 1 : 0,
        now,
        all ? 1 : 0,
        now,
        turnId ?? null,
        turnId ?? null,
      ) as unknown as TurnRow[];
  }

  /**
   * Send the queued messages that are due, and check the runs being followed. `all` treats
   * every one of them as due.
   */
  async followDueTurns(opts: { all?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    // This build is running, and keeps the turns' markers.
    this.setState("markers_kept", { at: nowSeconds() });
    if (!this.followBusy) await this.followTurnsDue(opts);
    // The marks Slack did not take when their turn ended, or a worker left unset. Not part of
    // the pass over the turns: a Slack that answers slowly does not hold that up.
    if (this.stopped) return;
    await this.payDueMarks(opts.all === true).catch((err: unknown) => {
      this.log("warn", `slack-gateway: could not set the marks still owed: ${errorText(err)}`);
    });
  }

  private async followTurnsDue(opts: { all?: boolean }): Promise<void> {
    this.followBusy = true;
    try {
      // What the last worker held goes back among the waiting before its turns are looked at. A
      // run it was stopping for a newer message is then found with that message waiting, and one
      // turn takes both: found first, the stopped message would be run again alone.
      if (!this.recalledOnce && this.config.slackBotToken && !this.isDisabled("slack_lost_turns")) {
        void this.recallHeld(this.timing.clock()).catch((err: unknown) => {
          this.log("warn", `slack-gateway: could not recall the held messages: ${errorText(err)}`);
        });
      }
      for (const read of this.dueTurns(opts.all === true)) {
        if (this.stopped) return;
        // Read again: a turn takes as long as Slack and Paperclip take to answer, and the turns
        // after it are meanwhile finished by their own handlers. One that is done is left alone.
        const [row] = this.dueTurns(opts.all === true, read.turn_id);
        if (!row) continue;
        try {
          if (row.status === "queued") {
            await this.resendQueuedTurn(row);
            // What came after this turn's message starts behind it, or now that it is given up.
            if (!this.stopped) this.startWaiting(row.conv_key);
          } else if (row.status === "delivering") await this.resumeDelivery(row);
          else if (row.status === "following") {
            await this.followTurn(row);
            // What waited for this turn's run to stop starts now that it has, or now that it has
            // not stopped for too long. Nothing starts while it still may.
            if (!this.stopped) this.startWaiting(row.conv_key);
          } else await this.postOwedNotice(row);
        } catch (err) {
          if (this.stopped) return;
          this.log("warn", `slack-gateway: could not check turn ${row.turn_id}: ${errorText(err)}`);
          this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 30 });
        }
      }
    } finally {
      this.followBusy = false;
    }
  }

  /**
   * The run Paperclip started for a turn that has none on record, if any: a worker can end, or a
   * request to Paperclip time out, after Paperclip started the run and before its ID arrived.
   * Sending the message again would have the agent do the work twice. `undefined` when Paperclip
   * could not be asked, which is not the same as none.
   */
  private async findStartedRun(
    row: TurnRow,
    request: SlackTurnRequest,
  ): Promise<RunInfo | null | undefined> {
    if (!this.api.available()) return null;
    const recent = await this.api.listRuns(this.config.companyId, this.config.agentId);
    if (!recent) return undefined;
    const reason = runReason(request.turnContext, row.turn_id);
    const taskKey = sessionTaskKey(request.convKey);
    // Newest first: the one still running, or the one whose result counts. A turn's ID names its
    // conversation, so the session's key only guards against a change to that. A run that was
    // going before this turn began, or that another turn has, carries this turn's reason only
    // because Paperclip folded its message into it: that is no run of this turn's. Nor is a
    // retry the run a message starts. A retry of this turn's own run is found from that run,
    // when it is followed.
    const since = row.started_at * 1000 - 5_000;
    return (
      recent.find(
        (run) =>
          run.wakeReason === reason &&
          run.taskKey === taskKey &&
          !run.retryOfRunId &&
          (run.createdAt?.getTime() ?? since) >= since &&
          !this.runOfAnotherTurn(run.id, row.turn_id),
      ) ?? null
    );
  }

  /**
   * Whether a run is on record as the run of a turn other than this one. With `open`, only of a
   * turn that has not ended: such a turn follows the run and posts its reply.
   */
  private runOfAnotherTurn(runId: string, turnId: string, opts: { open?: boolean } = {}): boolean {
    if (this.dbClosed) return false;
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM active_turns WHERE run_id = ? AND turn_id != ?${opts.open ? " AND status IN ('running', 'queued', 'following', 'delivering')" : ""} LIMIT 1`,
        )
        .get(runId, turnId),
    );
  }

  /**
   * A run Paperclip still has going in this conversation, other than this turn's own. Null when
   * it has none, and when no API key is set. `undefined` when its list of runs could not be read,
   * which is not the same as none.
   */
  private async runAhead(
    convKey: string,
    turnId: string,
  ): Promise<{ id: string; run: RunInfo | null } | null | undefined> {
    if (this.dbClosed) return null;
    // By the gateway's own record first, which needs no answer from Paperclip: another turn of
    // this conversation follows a run. Its run may be going, or have just failed with
    // Paperclip's retry of it yet to appear, or have ended with nobody having looked yet. That
    // turn is looked at now, so what waits behind it does not wait for its next check.
    const followed = this.db
      .prepare(
        "SELECT turn_id, run_id FROM active_turns WHERE conv_key = ? AND turn_id != ? AND status = 'following' AND run_id IS NOT NULL ORDER BY started_at LIMIT 1",
      )
      .get(convKey, turnId) as { turn_id: string; run_id: string } | undefined;
    if (followed) {
      this.setTurn(followed.turn_id, { next_check_at: nowSeconds() });
      return { id: followed.run_id, run: null };
    }
    if (!this.api.available()) return null;
    const recent = await this.api.listRuns(this.config.companyId, this.config.agentId);
    if (this.dbClosed) return null;
    if (!recent) return undefined;
    const taskKey = sessionTaskKey(convKey);
    const own = this.getTurn(turnId)?.run_id ?? "";
    const run = recent.find(
      (other) => !other.terminal && other.taskKey === taskKey && other.id !== own,
    );
    return run ? { id: run.id, run } : null;
  }

  /**
   * Whether a run that is ahead in a conversation waits at Paperclip (to start, or to be tried
   * again) with no turn on record that it can belong to: no other turn of the conversation is
   * open with a run, however many of Paperclip's retries on, or with a start that got no answer
   * and whose run is still looked for. A run a minute old or less is left alone: the turn that
   * started it may not have it on record yet.
   */
  private leftWaiting(run: RunInfo, convKey: string, turnId: string): boolean {
    if (run.status === "running" || this.dbClosed) return false;
    if (!run.createdAt || Date.now() - run.createdAt.getTime() < 60_000) return false;
    return !this.claimsRun(convKey, turnId);
  }

  /**
   * Whether a turn of the conversation other than this one is open with a run, or with a start
   * that got no answer and whose run is still looked for: a run of the conversation that is going
   * can be that turn's.
   */
  private claimsRun(convKey: string, turnId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM active_turns WHERE conv_key = ? AND turn_id != ? AND status IN ('running', 'queued', 'following', 'delivering') AND (run_id IS NOT NULL OR start_asked_at IS NOT NULL) LIMIT 1",
        )
        .get(convKey, turnId),
    );
  }

  /**
   * How the run Paperclip answered a message with stood when the message was sent. Paperclip
   * folds a message into a run of its conversation that is going: one that still waits reads the
   * message when it starts, and one at work never does.
   *
   * `made` for the run made for this message. `reads` for a run that was there before and had
   * not begun its work when Paperclip answered: it waits, or Paperclip took it up after that.
   * `missed` for one that was at work or over before the message was sent. `unsure` for one
   * Paperclip took up between the request and its answer: the message was folded in at some
   * moment of that time, before or after the run began. `unknown` when Paperclip cannot say.
   */
  private async standing(
    runId: string,
    askedAt: number,
    answeredAt: number,
  ): Promise<"made" | "reads" | "unsure" | "missed" | "unknown"> {
    try {
      const run = await this.api.getRun(runId);
      if (!run || this.dbClosed) return "unknown";
      // Made for this message. A retry never is: Paperclip makes it of a run that failed.
      const made = run.createdAt?.getTime();
      if (!run.retryOfRunId && made !== undefined && made >= askedAt - 1_000) return "made";
      if (!run.terminal && run.status !== "running") return "reads";
      // Paperclip notes the start when it takes a run up, before the run reads what it is to do.
      // A run at work or over with no start on record is taken to have begun before.
      const began = run.startedAt?.getTime();
      if (began === undefined || began < askedAt) return "missed";
      return began >= answeredAt ? "reads" : "unsure";
    } catch {
      return "unknown";
    }
  }

  /**
   * Keep a message whose conversation still has a run going at Paperclip, and look again
   * shortly. Nothing has failed, so nothing is counted as a failure. The owner sees the
   * hourglass at once and, when the run has not ended within the minute, what the message waits
   * for. After two hours it is given up like any queued message, where it is sent again.
   */
  private async holdBehindRun(
    turnId: string,
    request: SlackTurnRequest,
    failure: TurnFailure,
  ): Promise<void> {
    const row = this.getTurn(turnId);
    if (!row) return;
    const waited = nowSeconds() - row.started_at;
    this.setTurn(turnId, {
      status: "queued",
      next_check_at: nowSeconds() + RUN_AHEAD_CHECK_SECONDS,
      failure_kind: failure.kind,
      last_error: failure.detail,
    });
    if (row.noticed & (NOTICED_MESSAGE | NOTICED_CARD)) return;
    if (waited >= RUN_AHEAD_TOLD_SECONDS) {
      // Said also when the run ahead had a notice of its own a moment ago: that one was about
      // another message, and this is the only word this message gets while it waits.
      await this.noticeTurn(turnId, request, queuedNotice(failure), false, { always: true });
    } else if (!(row.noticed & NOTICED_REACTION)) {
      await this.noticeTurn(turnId, request, "", false, { reactionOnly: true });
    }
  }

  /**
   * The Slack messages of a turn's conversation that came before the oldest message the turn
   * answers, oldest first (`slack_history`). Nothing when the feature is off or Slack cannot be
   * read in time: the turn goes on without them.
   */
  private async conversationHistory(request: SlackTurnRequest) {
    if (this.isDisabled("slack_history")) return [];
    const { chat_id: channel, thread_id: thread, message_id: ts, is_dm } = request.turnContext;
    const scope: HistoryScope | null = thread
      ? "thread"
      : request.replyFlat
        ? "channel"
        : is_dm
          ? "dm"
          : null;
    if (!scope) return [];
    const before = [ts, ...(request.earlier ?? []).map((message) => message.ts)].reduce(
      (oldest, one) => (compareTs(one, oldest) < 0 ? one : oldest),
    );
    try {
      const self = await this.slack.authTest().catch(() => undefined);
      return await readHistory((method, params, opts) => this.slack.call(method, params, opts), {
        scope,
        channel,
        ...(thread && { thread }),
        before,
        ownerUserId: this.config.slackOwnerUserId || undefined,
        selfUserId: self?.userId || undefined,
        selfBotId: self?.botId || undefined,
      });
    } catch (err) {
      this.log(
        "warn",
        `slack-gateway: no history for the turn of ${channel}/${ts} (${errorText(err).slice(0, 120)})`,
      );
      return [];
    }
  }

  /**
   * A prompt over the budget. All of it goes into a file the agent can read, and what is sent says
   * so, with the beginning of what precedes the message and then the message itself: the request is
   * there even if the file is never opened. A message that alone takes more than half the room is
   * cut. The file is written again whenever the message is sent again, and removed after two days.
   * When it cannot be written the prompt goes as it is.
   */
  private async longPrompt(
    turnId: string,
    sourceLine: string,
    whole: string,
    message: string,
    /** What goes when the file cannot be written: the prompt without the conversation's history. */
    fallback = whole,
  ): Promise<string> {
    const dir = path.join(this.config.agentFiles?.dir ?? tmpdir(), LONG_PROMPT_DIR);
    const file = path.join(dir, `${turnId.replaceAll(/[^\w.-]/g, "_")}.txt`);
    try {
      if (this.config.agentFiles) await this.config.agentFiles.ensure(dir);
      else await mkdir(dir, { recursive: true, mode: 0o700 });
      // In place of what is there, never through it: the agent can write here too.
      await rm(file, { force: true });
      await writeFile(file, whole, { mode: 0o600, flag: "wx" });
    } catch (err) {
      this.log(
        "warn",
        `slack-gateway: could not keep the ${whole.length} characters of turn ${turnId}'s prompt in a file (${errorText(err)}); it is sent whole`,
      );
      return fallback;
    }
    void this.forgetOldFiles(dir, "");
    const note = `This turn's instructions and message are ${whole.length} characters long, more than reaches you here in one piece. All of it is in the file ${this.seenByAgent(file)}. Read that whole file before anything else, and act on it as if it had been sent here. What follows is only its beginning, cut off, and then the message, also cut off if it is long.`;
    const rule = "---";
    const before = whole.slice(sourceLine.length, whole.length - message.length).trim();
    const context = before.endsWith(rule) ? before.slice(0, -rule.length).trimEnd() : before;
    const room = Math.max(
      0,
      this.config.promptBudgetChars - sourceLine.length - note.length - rule.length - 8,
    );
    const shown = cutWhole(
      message,
      Math.max(Math.floor(room / 2), room - Math.min(room, context.length)),
    );
    return [sourceLine, note, cutWhole(context, room - shown.length), rule, shown].join("\n\n");
  }

  /** The path the agent has for a file it is handed. */
  private seenByAgent(file: string): string {
    return this.config.agentFiles?.toAgent(file) ?? file;
  }

  /**
   * Remove what turns left in a directory for their runs to read, once no run is followed any
   * more: the files of long prompts. A conversation's images are kept apart, and for longer
   * (`SlackImages`).
   */
  private async forgetOldFiles(dir: string, prefix: string): Promise<void> {
    try {
      const before = Date.now() - TURN_FILES_KEPT_MS;
      for (const name of await readdir(dir)) {
        if (!name.startsWith(prefix)) continue;
        const entry = path.join(dir, name);
        const info = await stat(entry).catch(() => null);
        if (info && info.mtimeMs < before) await rm(entry, { recursive: true, force: true });
      }
    } catch {
      // Nothing depends on it: the next turn that leaves files tries again.
    }
  }

  /**
   * Take up a turn that is on record without a run: find the run Paperclip started for it after
   * all, or send its message again. Meanwhile, and while the turn stays queued, what came after
   * its message in the conversation waits.
   */
  private async resendQueuedTurn(row: TurnRow): Promise<void> {
    const request = parseTurnRequest(row.payload);
    if (!request) {
      this.setTurn(row.turn_id, { status: "failed", payload: null, last_error: "request lost" });
      return;
    }
    this.resending.add(row.conv_key);
    try {
      await this.findOrResend(row, request);
    } catch (err) {
      // Neither found nor sent: still queued, for the next check.
      if (!this.stopped && this.getTurn(row.turn_id)?.status === "running") {
        this.setTurn(row.turn_id, { status: "queued", next_check_at: nowSeconds() + 30 });
      }
      throw err;
    } finally {
      this.resending.delete(row.conv_key);
    }
  }

  private async findOrResend(row: TurnRow, request: SlackTurnRequest): Promise<void> {
    // Marked running at once, so the next check does not send it twice.
    this.setTurn(row.turn_id, { status: "running", next_check_at: null });
    const started = await this.findStartedRun(row, request);
    // Still on record as running without a run: the next worker looks again.
    if (this.stopped) return;
    const wait = (seconds: number): void =>
      this.setTurn(row.turn_id, { status: "queued", next_check_at: nowSeconds() + seconds });
    // Paperclip did not answer the start in time, in a worker that went on.
    const unanswered = row.failure_kind === "host_timeout";
    const canAsk = this.api.available();
    // Paperclip could not be asked for its runs, which says nothing about a run that may have
    // come of this turn's request: not one of the looks, and no reason to send the message
    // again. A Paperclip too busy to answer the start is the one most likely not to answer this
    // either. After two minutes of it the owner is told the message is waiting.
    const blind =
      canAsk && started === undefined && nowSeconds() - row.started_at <= RESEND_WINDOW_SECONDS;
    // No look has been had at the list, and a request of this turn's own is on record: a run
    // may have come of it that nothing here has seen.
    const inDoubt = started === undefined && row.start_asked_at !== null;
    const lookBlind = async (): Promise<void> => {
      wait(15);
      const looks = (this.blindLooks.get(row.turn_id) ?? 0) + 1;
      this.blindLooks.set(row.turn_id, looks);
      if (looks === BLIND_LOOKS_TOLD && !(row.noticed & (NOTICED_MESSAGE | NOTICED_CARD))) {
        await this.noticeTurn(
          row.turn_id,
          request,
          queuedNotice({ kind: "host_slow", resend: true, detail: "NanoClaw is not answering" }),
          false,
        );
      }
    };
    if ((unanswered || row.start_asked_at !== null) && !started) {
      // Paperclip was asked to start this one, and no answer is on record, or one that does not
      // say whether a run came of it. With no answer it may start the run yet, so the message
      // is not sent again before the run has been looked for several times: a second run would
      // do the work twice. And it is not sent again without a look: Paperclip would fold it
      // into its own run, which could then not be told from a run that had missed it.
      if (blind) {
        await lookBlind();
        return;
      }
      this.blindLooks.delete(row.turn_id);
      // Paperclip answered the request, with an error nobody has classified. A run it made
      // before that is on its list by now, or shows there a moment later: one look that finds
      // none is enough when the message is then sent again, because that send looks at the
      // list once more before anything is sent. The last send has no send after it, so its
      // run is looked for as often as that of a start that got no answer.
      const answered = row.start_failed_at !== null && !unanswered;
      const last = answered && row.attempts > UNCLASSIFIED_RESENDS;
      const looks = (this.runLooks.get(row.turn_id) ?? 0) + 1;
      const waitSeconds = START_LOOK_SECONDS[looks];
      if ((!answered || last) && canAsk && started === null && waitSeconds !== undefined) {
        this.runLooks.set(row.turn_id, looks);
        wait(waitSeconds);
        return;
      }
      this.runLooks.delete(row.turn_id);
      if (unanswered) {
        await this.failTurn(row.turn_id, request, {
          kind: "host_timeout",
          resend: false,
          detail: row.last_error || "NanoClaw did not say in time whether it had started the agent",
        });
        return;
      }
      // The worker that asked ended before any answer, or Paperclip answered with an error
      // nobody has classified, and no run has come of the request: the message is sent again.
      // A request Paperclip answered is over once a look has found no run of it: none comes
      // later, and the turn has no request in doubt any more.
      if (answered && started === null) {
        this.setTurn(row.turn_id, { start_asked_at: null });
        if (row.attempts > UNCLASSIFIED_RESENDS) {
          // It had been sent as often as a message is, and these were the looks for a run of
          // the last send. There is none: it is given up.
          await this.failTurn(
            row.turn_id,
            request,
            { kind: "unknown", resend: false, detail: row.last_error ?? "" },
            { gaveUp: true },
          );
          return;
        }
      }
    } else if (started === undefined) {
      const looks = (this.runLooks.get(row.turn_id) ?? 0) + 1;
      if (looks <= RUN_LOOKS) {
        this.runLooks.set(row.turn_id, looks);
        wait(10);
        return;
      }
      this.log(
        "warn",
        `slack-gateway: Paperclip could not say whether it had started a run for Slack turn ${row.turn_id}; sending the message`,
      );
    }
    this.runLooks.delete(row.turn_id);
    this.blindLooks.delete(row.turn_id);
    if (started) {
      this.setTurn(row.turn_id, {
        status: "following",
        run_id: started.id,
        next_check_at: nowSeconds(),
        start_asked_at: null,
      });
      this.log(
        "info",
        `slack-gateway: Paperclip had already started run ${started.id} for Slack turn ${row.turn_id}; following it instead of sending the message again`,
      );
      return;
    }
    const inLine = (by: number): void => {
      const count = (this.resendsInLine.get(request.convKey) ?? 0) + by;
      if (count > 0) this.resendsInLine.set(request.convKey, count);
      else this.resendsInLine.delete(request.convKey);
    };
    inLine(1);
    void this.enqueueTurn(request.convKey, async () => {
      // From here it is the conversation's running turn, or queued again.
      inLine(-1);
      try {
        if (nowSeconds() - row.started_at > RESEND_WINDOW_SECONDS) {
          if (inDoubt) {
            // A request to start it is on record, and Paperclip's list, which would show what
            // came of it, cannot be read: a run may have done the work. Not a message to send
            // again as it is.
            await this.failTurn(row.turn_id, request, {
              kind: "outcome_unknown",
              resend: false,
              detail: "NanoClaw did not say within two hours whether it had started the agent",
            });
            return;
          }
          await this.failTurn(
            row.turn_id,
            request,
            {
              // What it waited for: Paperclip to take it, or a run of its conversation to end.
              kind: row.failure_kind === "run_ahead" ? "run_ahead" : "host_unavailable",
              resend: false,
              detail: row.last_error || "NanoClaw did not accept it",
            },
            { gaveUp: true },
          );
          return;
        }
        await this.executePaperclipTurn(request, { turnId: row.turn_id, attempt: row.attempts });
      } finally {
        // What waited behind this turn while it was in line starts now, whoever asked before.
        if (!this.stopped) this.startWaiting(request.convKey);
      }
    }).catch((err: unknown) => {
      this.log("error", `slack-gateway: resending ${row.turn_id} failed: ${errorText(err)}`);
    });
  }

  /** Post what is left of a recorded reply: after Slack refused it, or after a restart. */
  private async resumeDelivery(row: TurnRow): Promise<void> {
    if (this.deliveringTurns.has(row.turn_id)) return;
    const request = parseTurnRequest(row.payload);
    if (!request || row.reply === null) {
      this.setTurn(row.turn_id, {
        status: "failed",
        payload: null,
        next_check_at: null,
        last_error: "nothing to deliver",
      });
      return;
    }
    await this.postRecordedReply(row.turn_id, request, row.run_id ?? "", row.reply, {
      from: row.delivered,
      tries: row.attempts,
    });
  }

  private trackFollowedRun(runId: string, request: SlackTurnRequest): void {
    // The run's tool calls find their Slack request through this.
    if (this.activeTurnsByRun.has(runId)) return;
    this.activeTurnsByRun.set(runId, {
      context: request.turnContext,
      fileReplyThread: request.fileReplyThread,
      fileShares: new Map(),
    });
  }

  /**
   * Check the run a turn is waiting on. When it has succeeded, deliver its reply. When it ended
   * otherwise, move to the run Paperclip started to retry it, or report the failure if there is
   * none.
   */
  private async followTurn(row: TurnRow): Promise<void> {
    const request = parseTurnRequest(row.payload);
    const runId = row.run_id ?? "";
    if (!request || !runId) {
      this.setTurn(row.turn_id, {
        status: "failed",
        payload: null,
        last_error: "nothing to follow",
      });
      return;
    }
    const ageSeconds = nowSeconds() - row.started_at;
    const lose = async (detail: string) => {
      this.activeTurnsByRun.delete(runId);
      await this.failTurn(row.turn_id, request, { kind: "outcome_unknown", resend: false, detail });
    };

    const run = await this.api.getRun(runId);
    if (this.stopped) return;
    if (!run) {
      if (!this.api.available() || ageSeconds > FOLLOW_WINDOW_SECONDS) {
        this.silentSince.delete(row.turn_id);
        await lose("I could not read the run's result from NanoClaw");
      } else {
        this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 30 });
        await this.tellOfSilence(
          row,
          request,
          unreadRunNotice(),
          (minutes) =>
            `slack-gateway: run ${runId} could not be read from Paperclip for ${minutes} min; its turn waits for it`,
        );
      }
      return;
    }
    this.trackFollowedRun(runId, request);
    const now = Date.now();
    // Paperclip says how the run stands. A run that failed waits for the list of runs as well.
    if (!run.terminal || run.succeeded) this.silentSince.delete(row.turn_id);

    if (!run.terminal) {
      if (ageSeconds > FOLLOW_WINDOW_SECONDS) {
        await lose("the run had not finished after a day");
        return;
      }
      const retryAt = run.scheduledRetryAt?.getTime() ?? 0;
      const waitMs =
        run.status === "scheduled_retry" && retryAt > now
          ? Math.min(retryAt - now + 2_000, 5 * 60_000)
          : this.timing.followTickMs;
      if (run.status === "running") this.activeTurnChats.set(request.turnContext.chat_id, now);
      // A run the last worker was stopping is looked at often: messages wait for it to end.
      const stopping = this.redirectPending(row.conv_key)?.turn_id === row.turn_id;
      this.setTurn(row.turn_id, {
        next_check_at: nowSeconds() + (stopping ? 3 : Math.ceil(waitMs / 1000)),
      });
      return;
    }

    if (run.succeeded) {
      try {
        const anothers = await this.startedForAnother(row.turn_id, runId);
        if (this.stopped) return;
        if (anothers) throw new RunMissedError(runId);
        await this.deliverTurn(row.turn_id, request, runId, run.finalText);
      } catch (err) {
        this.activeTurnsByRun.delete(runId);
        await this.failTurn(row.turn_id, request, classifyTurnFailure(err));
      }
      return;
    }

    if (run.status === "cancelled" && row.redirect_asked) {
      // Paperclip was asked to stop this run for the owner's newer message, by a worker that
      // ended before the run did or while the run was followed from the record. The turn ends
      // as a redirected one does: no failure to report, and its messages go first in the turn
      // of the newer one, which starts when this returns.
      this.activeTurnsByRun.delete(runId);
      this.silentSince.delete(row.turn_id);
      await this.redirectTurn(row.turn_id, request, row.noticed);
      this.log(
        "info",
        `slack-gateway: run ${runId} of Slack turn ${row.turn_id} was stopped for a newer message while it was followed; its messages go into that message's turn`,
      );
      return;
    }

    const failure = classifyTurnFailure(
      new TurnRunError(run.status, { errorCode: run.errorCode, runError: run.error }),
    );
    const recent = await this.api.listRuns(this.config.companyId, this.config.agentId);
    if (this.stopped) return;
    // How long the list has not been had counts from the first read that failed since it last
    // answered, for this run or an earlier one of the turn.
    if (recent) this.silentSince.delete(row.turn_id);
    if (failure.kind === "provider_limit") {
      // A run refused while the limit is known carries no provider message; the run that hit
      // the limit does.
      const hit = recent?.find((other) => other.errorCode === "provider_quota" && other.error);
      failure.providerHint ??= hit ? providerLimitHint(hit.errorCode, hit.error) : undefined;
      this.noteProviderLimit(failure.providerHint);
    }

    const retry = recent?.find((other) => other.retryOfRunId === run.id);
    if (retry) {
      // The run was to stop for the owner's newer message and ended by itself first. What is
      // going now is Paperclip's retry of it, and that is the run to stop.
      const stopping = this.stoppingFor(row);
      if (stopping) void this.api.cancelRun(retry.id);
      this.activeTurnsByRun.delete(runId);
      this.endSeenAt.delete(runId);
      this.trackFollowedRun(retry.id, request);
      this.setTurn(row.turn_id, {
        run_id: retry.id,
        next_check_at: nowSeconds(),
        failure_kind: failure.kind,
        last_error: failure.detail,
      });
      this.log(
        "info",
        `slack-gateway: run ${run.id} ended ${run.status}; following Paperclip's retry ${retry.id}`,
      );
      // A retry seconds away needs no announcement. One that waits does.
      const retryAt = retry.scheduledRetryAt;
      const waits =
        retry.status === "scheduled_retry" && retryAt && retryAt.getTime() - now > 90_000;
      if (waits && !stopping && !(row.noticed & (NOTICED_MESSAGE | NOTICED_CARD))) {
        await this.noticeTurn(row.turn_id, request, waitingNotice(failure, retryAt), false);
      }
      return;
    }

    // Paperclip creates a retry within seconds of the run ending. Until then, none may yet exist.
    // A run with no time of its end on record counts from when it was first seen to have ended.
    const endedAt = run.finishedAt?.getTime() ?? this.endSeenAt.get(runId) ?? now;
    if (!run.finishedAt) this.endSeenAt.set(runId, endedAt);
    if (recent === null) {
      // Its runs could not be listed, so a retry cannot be looked for, and the failure cannot be
      // taken as final: Paperclip may be trying the run again, and the next message of the
      // conversation would be taken into that retry with its reply posted as the answer to the
      // wrong message. The turn stays followed, which keeps what comes after it waiting, for as
      // long as a run is followed, like a turn whose run cannot be read.
      if (ageSeconds > FOLLOW_WINDOW_SECONDS) {
        this.silentSince.delete(row.turn_id);
        this.endSeenAt.delete(runId);
        this.log(
          "warn",
          `slack-gateway: Paperclip's runs could not be listed for a day after run ${run.id} ended ${run.status}; giving its turn up`,
        );
        await lose("the run failed, and NanoClaw could not say whether it tried again");
        return;
      }
      this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 30 });
      await this.tellOfSilence(
        row,
        request,
        unseenRetryNotice(failure),
        (minutes) =>
          `slack-gateway: Paperclip's runs could not be listed for ${minutes} min after run ${run.id} ended ${run.status}; its turn waits for the list`,
      );
      return;
    }
    if (now - endedAt < this.timing.retryAppearsWithinMs) {
      this.setTurn(row.turn_id, { next_check_at: nowSeconds() + 5 });
      return;
    }
    this.activeTurnsByRun.delete(runId);
    this.endSeenAt.delete(runId);
    await this.failTurn(row.turn_id, request, failure);
  }

  /**
   * Paperclip is not saying how a followed turn's run stands: the run cannot be read, or it has
   * failed and the list that would show a retry of it cannot. How long counts from the first
   * read that failed since Paperclip last said. When that has been a while the owner is told,
   * once: the hourglass alone says nothing of it. The notice is posted also when the
   * conversation had another a moment ago, which was about something else, and is tried again
   * while Slack does not take it. That it was shown is on the turn's record by a bit of its own,
   * so a turn that was told something else before (when a retry is due, or that a run was ahead
   * of it) is told this too, and a later worker does not say it again.
   */
  private async tellOfSilence(
    row: TurnRow,
    request: SlackTurnRequest,
    text: string,
    logLine: (minutes: number) => string,
  ): Promise<void> {
    const now = Date.now();
    const silent = this.silentSince.get(row.turn_id) ?? { since: now, said: false };
    this.silentSince.set(row.turn_id, silent);
    if (now - silent.since < this.timing.retryListWaitMs) return;
    if (!silent.said) {
      silent.said = true;
      this.log("warn", logLine(Math.round((now - silent.since) / 60_000)));
    }
    if (row.noticed & NOTICED_SILENCE) return;
    await this.noticeTurn(row.turn_id, request, text, false, {
      always: true,
      mark: NOTICED_SILENCE,
    });
  }

  /**
   * Whether a followed turn's run is to stop for the owner's newer message: it was asked to, and
   * the request can still be taken (`redirectPending`), or the owner's messages still wait
   * behind the turn. A run that ended by itself first leaves Paperclip's retry of it to be
   * stopped, however long ago the request was made: the list that shows the retry may not have
   * been readable for longer than a request stays pending. As where a run is asked to stop
   * (`redirectFollowedTurn`), all that waits must be the owner's own: anything else could not be
   * taken into the next turn with the stopped messages.
   *
   * What waits is on the waiting list, or held behind the turn, or in a turn that is just being
   * begun: taken off the waiting list when this turn's run ended, and not yet sent.
   */
  private stoppingFor(row: TurnRow): boolean {
    if (!row.redirect_asked) return false;
    if (this.redirectPending(row.conv_key)?.turn_id === row.turn_id) return true;
    const begun = this.dbClosed
      ? []
      : (this.db
          .prepare(
            `SELECT ${TURN_COLUMNS} FROM active_turns WHERE conv_key = ? AND turn_id != ? AND status = 'running' AND run_id IS NULL AND start_asked_at IS NULL ORDER BY started_at, turn_id`,
          )
          .all(row.conv_key, row.turn_id) as unknown as TurnRow[]);
    const waiting = [
      ...(this.waitingTurns.get(row.conv_key) ?? []),
      ...[...this.heldBehind(row.conv_key, row.turn_id), ...begun].map((held) =>
        parseTurnRequest(held.payload),
      ),
    ];
    return waiting.length > 0 && waiting.every((request) => request && this.isOwnersOwn(request));
  }

  /**
   * Ask Paperclip whether it still accepts messages from this worker. After Paperclip bounces a
   * worker (a crash, or a changed plugin file) it disposes the host services the worker keeps
   * using, and every message is refused until the plugin is reloaded. Sending to a session that
   * cannot exist tells the two states apart without waking an agent.
   */
  async probeHost(): Promise<"ok" | "disposed" | "unknown"> {
    if (this.stopped || !this.config.companyId) return this.hostState;
    let state: "ok" | "disposed" | "unknown" = "unknown";
    try {
      await this.ctx.agents.sessions.sendMessage(HOST_PROBE_SESSION_ID, this.config.companyId, {
        prompt: "plugin host probe",
        reason: "plugin host probe",
      });
    } catch (err) {
      const message = errorText(err);
      if (message.includes("Session not found")) state = "ok";
      else if (message.includes(HOST_DISPOSED_MESSAGE)) state = "disposed";
    }
    if (this.stopped) return state;
    if (state === "disposed") {
      this.noteHostDisposed();
    } else {
      this.hostCheckedAt = Date.now();
      if (state === "ok") this.hostState = "ok";
    }
    return state;
  }

  private noteHostDisposed(): void {
    if (this.hostState !== "disposed") {
      this.log(
        "error",
        "slack-gateway: Paperclip disposed this worker's host services; no agent can start until the plugin is reloaded",
      );
    }
    this.hostState = "disposed";
    this.hostCheckedAt = Date.now();
    const asked = this.api.requestSelfReload({
      pluginKey: PLUGIN_ID,
      dataDir: this.config.dataDir,
      reason: "host services disposed",
    });
    if (asked) {
      this.selfReloadRequestedAt = Date.now();
      this.log("warn", "slack-gateway: asked Paperclip to reload the plugin");
    }
  }
}
