/** Settings for autolinear, read from the Worker's vars. */
export interface AutolinearConfig {
  /** The Linear team whose issues it creates, e.g. `LEON`. */
  teamKey: string;
  /** The team's ID, and the ID of `intakeState`. Set, they spare a lookup on a cold start. */
  teamId: string | null;
  intakeStateId: string | null;
  /** The status new issues start in: Linear's default, Awaiting Init. */
  intakeState: string;
  /** Channel names start with this, then the issue number: `leon-401-check-rogers` (slack22linear's). */
  channelPrefix: string;
  /** Longest channel name to generate (Slack allows 80). */
  channelNameMax: number;
  /** Whose messages become issues: Leon. */
  leonUserId: string;
  /** Paperclip's Slack bot, whose mention is left out of titles. */
  paperclipUserId: string;
  /** `https://<workspace>.slack.com`, for permalinks without asking Slack. Looked up when unset. */
  workspaceUrl: string | null;
  /** Leon's DM with Paperclip, the one DM Slack's events start intakes on. Looked up when unset. */
  paperclipDmId: string | null;
  /** Channels whose messages Paperclip answers where they are (`AUTOLINEAR_SKIP_CHANNELS`). */
  skipChannels: string[];
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const optional = (value: string | undefined) => value?.trim() || null;

/**
 * A health check's answers about where new issues go: `linear` for the team, `statuses` for the
 * intake status, each "ok" or what is wrong. An ID that is set is checked, because intake then
 * uses it without asking Linear; the name is checked unless both IDs stand in for it.
 */
export function intakeChecks(
  config: Pick<AutolinearConfig, "teamKey" | "teamId" | "intakeStateId" | "intakeState">,
  team: { id: string; states: { id: string; name: string }[] } | null,
): { linear: string; statuses?: string } {
  if (!team) return { linear: "no such team" };
  if (config.teamId && config.teamId !== team.id)
    return { linear: `LINEAR_TEAM_ID is not the team ${config.teamKey}` };
  if (config.intakeStateId && !team.states.some((state) => state.id === config.intakeStateId))
    return { linear: "ok", statuses: "not in Linear: the status LINEAR_INTAKE_STATE_ID names" };
  const named = team.states.some((state) => state.name === config.intakeState);
  const byIds = Boolean(config.teamId && config.intakeStateId);
  return { linear: "ok", statuses: named || byIds ? "ok" : `not in Linear: ${config.intakeState}` };
}

export function loadConfig(env: Record<string, string | undefined>): AutolinearConfig {
  const teamKey = env.LINEAR_TEAM_KEY ?? "LEON";
  return {
    teamKey,
    teamId: optional(env.LINEAR_TEAM_ID),
    intakeStateId: optional(env.LINEAR_INTAKE_STATE_ID),
    intakeState: env.INTAKE_STATE ?? "Awaiting Init",
    channelPrefix: env.CHANNEL_PREFIX ?? teamKey.toLowerCase(),
    channelNameMax: Number(env.CHANNEL_NAME_MAX ?? "60"),
    leonUserId: required(env, "SLACK_LEON_USER_ID"),
    paperclipUserId: required(env, "SLACK_PAPERCLIP_USER_ID"),
    workspaceUrl: optional(env.SLACK_WORKSPACE_URL)?.replace(/\/+$/, "") ?? null,
    paperclipDmId: optional(env.SLACK_PAPERCLIP_DM_ID),
    skipChannels: (env.AUTOLINEAR_SKIP_CHANNELS ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean),
  };
}
