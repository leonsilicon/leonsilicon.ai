import { DEFAULT_TRIGGER_STATE } from "#command";

/** Settings for the Linear ⇄ Slack sync, read from the Worker's vars. */
export interface SyncConfig {
  /** Linear team key whose issues get channels, e.g. `LEON`. */
  teamKey: string;
  /** Channel names start with this, then the issue number: `leon-205-switch-to-rogers`. */
  channelPrefix: string;
  /** Longest channel name to generate (Slack allows 80). */
  channelNameMax: number;
  /** Leon's Slack user ID: invited to every channel and mentioned when an issue needs him. */
  leonUserId: string;
  /** Hermes's Slack bot user ID: invited to every channel and mentioned to wake it. */
  hermesUserId: string;
  /** Sidebar sections in order, top to bottom. */
  sectionOrder: string[];
  /** Statuses that mention Leon when an issue moves into them. */
  mentionLeonStates: string[];
  /** Statuses that mention Hermes when an issue moves into them, so it picks the issue up. */
  pingHermesStates: string[];
  /** Linear state types that close an issue; its channel is archived. */
  closedStateTypes: string[];
  /** The status whose issues wait for a `start` date, and where they go when it arrives. */
  dateState: string;
  dateTarget: string;
  /** The retired issue status, read only to migrate existing waits. */
  triggerState: string;
  /** Where a timed Watcher goes when its stop date passes. */
  watcherExpiredTarget: string;
  /** The status selected by Hermes's gear reaction. */
  executingState: string;
  /** Time zone for bare dates in title metadata, and for Linear's own due dates, which have no time. */
  timeZone: string;
  /** The public channel where issues coming due are announced, created when missing: `feed-linear`. */
  feedChannel: string;
  /** The sidebar section for project channels, below the status sections. */
  projectSection: string;
  /** Linear project status types that close a project; its channel is archived. */
  closedProjectTypes: string[];
  /**
   * The status that asks Hermes to pick an issue up. Issues the sync opens for Hermes start in it:
   * a reminder, a routine run, or a Routine project that needs a look.
   */
  hermesState: string;
  /**
   * The project status of Leon's routines (Leon's rule, 2026-11-25): each project in it is one
   * routine Muse runs on a schedule, linked by a `Muse routine: <id>` line in its body.
   */
  routineProjectStatus: string;
  /**
   * The issue status of Leon's watchers. Their descriptions tell Autotrigger what to watch for.
   */
  watcherState: string;
  /** The issue status of the task that tracks a linked Muse routine. */
  routineState: string;
}

export const WATCHERS_SECTION = "Watchers";
export const ROUTINES_SECTION = "Routines";

const list = (value: string | undefined, fallback: string[]) =>
  value === undefined
    ? fallback
    : value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

export const DEFAULT_SECTION_ORDER = [
  "Awaiting Leon",
  "Awaiting Clarification",
  WATCHERS_SECTION,
  ROUTINES_SECTION,
  "Awaiting Hermes",
  "Awaiting Init",
  "Awaiting Start",
  "Executing",
  "Awaiting Date",
];

/** A setting with no default, such as a Slack user ID, which is private and so comes from the environment. */
function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined>): SyncConfig {
  const teamKey = env.LINEAR_TEAM_KEY ?? "LEON";
  return {
    teamKey,
    channelPrefix: env.CHANNEL_PREFIX ?? teamKey.toLowerCase(),
    channelNameMax: Number(env.CHANNEL_NAME_MAX ?? "60"),
    leonUserId: required(env, "SLACK_LEON_USER_ID"),
    hermesUserId: required(env, "SLACK_HERMES_USER_ID"),
    sectionOrder: list(env.SECTION_ORDER, DEFAULT_SECTION_ORDER),
    mentionLeonStates: list(env.MENTION_LEON_STATES, ["Awaiting Leon", "Awaiting Clarification"]),
    pingHermesStates: list(env.PING_HERMES_STATES, ["Awaiting Hermes", "Awaiting Start"]),
    closedStateTypes: list(env.CLOSED_STATE_TYPES, ["completed", "canceled", "duplicate"]),
    dateState: env.DATE_STATE ?? "Awaiting Date",
    dateTarget: env.DATE_TARGET ?? "Awaiting Start",
    triggerState: env.TRIGGER_STATE ?? DEFAULT_TRIGGER_STATE,
    watcherExpiredTarget:
      env.WATCHER_EXPIRED_TARGET ??
      env.TRIGGER_EXPIRED_TARGET ??
      env.LISTENER_EXPIRED_TARGET ??
      "Awaiting Leon",
    executingState: env.HERMES_ACK_STATE ?? "Executing",
    timeZone: env.TIME_ZONE ?? "America/Toronto",
    feedChannel: (env.LINEAR_FEED_CHANNEL ?? "feed-linear").replace(/^#/, ""),
    projectSection: env.PROJECT_SECTION ?? "Projects",
    closedProjectTypes: list(env.CLOSED_PROJECT_TYPES, ["completed", "canceled"]),
    hermesState: env.HERMES_STATE ?? "Awaiting Hermes",
    routineProjectStatus: env.ROUTINE_PROJECT_STATUS ?? "Routine",
    watcherState: env.WATCHER_STATE ?? "Watcher",
    routineState: env.ROUTINE_STATE ?? "Routine",
  };
}
