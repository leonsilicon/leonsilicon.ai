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
  /** Paperclip's Slack bot user ID: invited to every channel and mentioned to wake it. */
  paperclipUserId: string;
  /** Sidebar sections in order, top to bottom. Each is named exactly after a Linear status. */
  sectionOrder: string[];
  /** Statuses that mention Leon when an issue moves into them. */
  mentionLeonStates: string[];
  /** Statuses that mention Paperclip when an issue moves into them, so it picks the issue up. */
  pingPaperclipStates: string[];
  /** Linear state types that close an issue; its channel is archived. */
  closedStateTypes: string[];
  /** The status whose issues wait for a `start` date, and where they go when it arrives. */
  dateState: string;
  dateTarget: string;
  /**
   * The status for an issue waiting on an external response or event (Watching, Leon's name since
   * 2026-11-28; Awaiting Trigger before): the Waker wakes it when a matching message arrives in a
   * `#feed-*` channel. Also where a timed wait goes when `stop` passes.
   */
  triggerState: string;
  triggerExpiredTarget: string;
  /**
   * Paperclip's reaction (Slack's name, no colons) to Leon's message when it takes it up (👀). The
   * issue moves to `paperclipAckState` at once, so the sidebar shows Paperclip has it (`Sync.onPaperclipAck`).
   */
  paperclipAckReaction: string;
  paperclipAckState: string;
  /**
   * Where an issue in `paperclipAckState` goes when its lease ends with nothing working on it
   * (`Sync.onLeaseEnded`): to someone who will see it.
   */
  leaseEndedTarget: string;
  /** The status autolinear opens new issues in. `stay` never puts an issue back in it. */
  intakeState: string;
  /**
   * Paperclip's reactions (Slack's names, no colons) to the message it took up once its turn is over
   * (✅), or once its turn failed (❌).
   */
  paperclipAnsweredReaction: string;
  paperclipFailedReaction: string;
  /**
   * Autolinear's bot user, whose mention starts a command (`#command`). When null, only a
   * plain-text `@Autolinear` line is read as a command and bot reminders are unavailable.
   */
  autolinearUserId: string | null;
  /** Time zone for bare dates in title metadata, and for Linear's own due dates, which have no time. */
  timeZone: string;
  /** The public channel where issues coming due are announced, created when missing: `feed-linear`. */
  feedChannel: string;
  /** The sidebar section for project channels, below the status sections. */
  projectSection: string;
  /**
   * The sidebar section for Watcher projects' channels, below projects (Leon's rule, 2026-11-28): a
   * Watcher is a project in Linear, but its channel is `watcher-…` and sits here, not in Projects.
   */
  watcherSection: string;
  /** What a Watcher project's channel name starts with, instead of Linear's `project-`. */
  watcherChannelPrefix: string;
  /** Linear project status types that close a project; its channel is archived. */
  closedProjectTypes: string[];
  /**
   * The status that asks Paperclip to pick an issue up. Issues the sync opens for Paperclip start in it:
   * a Watcher's new case, a Routine project that needs a look.
   */
  paperclipState: string;
  /**
   * The project status of Leon's routines (Leon's rule, 2026-11-25): each project in it is one
   * routine Muse runs on a schedule, linked by a `Muse routine: <id>` line in its body.
   */
  routineProjectStatus: string;
  /**
   * The project status of Leon's watchers: each project in it gives the Waker context about a matter
   * (never where to look), and gets a new issue for each case the Waker finds in the `#feed-*`
   * channels.
   */
  watcherProjectStatus: string;
}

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
  "Watching",
  "Awaiting Paperclip",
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

/**
 * The statuses the sync moves an issue into or waits in. Each must exist in Linear: a move into a
 * status that is not there fails for good (2026-12-07: the team had no Awaiting Start, and six
 * issues never started). `sectionOrder`, `mentionLeonStates` and `pingPaperclipStates` are left out,
 * because they only react to the status an issue already has.
 */
export function statusesInUse(config: SyncConfig): string[] {
  return [
    ...new Set([
      config.dateState,
      config.dateTarget,
      config.triggerState,
      config.triggerExpiredTarget,
      config.paperclipAckState,
      config.leaseEndedTarget,
      config.intakeState,
      config.paperclipState,
    ]),
  ];
}

/** A health check's answer about statuses: "ok", or which of these names Linear has none for. */
export function statusCheck(names: string[], statuses: { name: string }[]): string {
  const missing = names.filter((name) => !statuses.some((status) => status.name === name));
  return missing.length ? `not in Linear: ${missing.join(", ")}` : "ok";
}

/** Where Linear sends its changes on the sync's Worker. */
export const LINEAR_WEBHOOK_PATH = "/linear/webhook";

/**
 * A health check's answer about Linear's webhook to the sync: "ok", or that Linear has none or has
 * turned it off. Linear turns a webhook off when its deliveries keep failing, and nothing turns it
 * on again: the sync then hears of no change in Linear while everything else looks well.
 */
export function webhookCheck(hooks: { url: string; enabled: boolean }[]): string {
  const ours = hooks.filter((hook) => {
    try {
      return new URL(hook.url).pathname === LINEAR_WEBHOOK_PATH;
    } catch {
      return false;
    }
  });
  if (!ours.length) return "Linear has no webhook to the sync";
  return ours.some((hook) => hook.enabled)
    ? "ok"
    : "turned off in Linear: turn it on again under Settings, API, Webhooks";
}

export function loadConfig(env: Record<string, string | undefined>): SyncConfig {
  const teamKey = env.LINEAR_TEAM_KEY ?? "LEON";
  return {
    teamKey,
    channelPrefix: env.CHANNEL_PREFIX ?? teamKey.toLowerCase(),
    channelNameMax: Number(env.CHANNEL_NAME_MAX ?? "60"),
    leonUserId: required(env, "SLACK_LEON_USER_ID"),
    paperclipUserId: required(env, "SLACK_PAPERCLIP_USER_ID"),
    sectionOrder: list(env.SECTION_ORDER, DEFAULT_SECTION_ORDER),
    mentionLeonStates: list(env.MENTION_LEON_STATES, ["Awaiting Leon", "Awaiting Clarification"]),
    pingPaperclipStates: list(env.PING_PAPERCLIP_STATES, ["Awaiting Paperclip", "Awaiting Start"]),
    closedStateTypes: list(env.CLOSED_STATE_TYPES, ["completed", "canceled", "duplicate"]),
    dateState: env.DATE_STATE ?? "Awaiting Date",
    dateTarget: env.DATE_TARGET ?? "Awaiting Start",
    triggerState: env.TRIGGER_STATE ?? "Watching",
    triggerExpiredTarget:
      env.TRIGGER_EXPIRED_TARGET ?? env.LISTENER_EXPIRED_TARGET ?? "Awaiting Leon",
    paperclipAckReaction: env.PAPERCLIP_ACK_REACTION ?? "eyes",
    paperclipAckState: env.PAPERCLIP_ACK_STATE ?? "Executing",
    leaseEndedTarget: env.LEASE_ENDED_TARGET ?? "Awaiting Leon",
    intakeState: env.INTAKE_STATE ?? "Awaiting Init",
    paperclipAnsweredReaction: env.PAPERCLIP_ANSWERED_REACTION ?? "white_check_mark",
    paperclipFailedReaction: env.PAPERCLIP_FAILED_REACTION ?? "x",
    autolinearUserId: env.AUTOLINEAR_BOT_USER_ID?.trim() || null,
    timeZone: env.TIME_ZONE ?? "America/Toronto",
    feedChannel: (env.LINEAR_FEED_CHANNEL ?? "feed-linear").replace(/^#/, ""),
    projectSection: env.PROJECT_SECTION ?? "Projects",
    watcherSection: env.WATCHER_SECTION ?? "Watchers",
    watcherChannelPrefix: env.WATCHER_CHANNEL_PREFIX ?? "watcher-",
    closedProjectTypes: list(env.CLOSED_PROJECT_TYPES, ["completed", "canceled"]),
    paperclipState: env.PAPERCLIP_STATE ?? "Awaiting Paperclip",
    routineProjectStatus: env.ROUTINE_PROJECT_STATUS ?? "Routine",
    watcherProjectStatus: env.WATCHER_PROJECT_STATUS ?? "Watcher",
  };
}
