import { feedNames, isRecord, type FeedName } from "@-/ai.leonsilicon.services.beeper-contracts";

export interface NetworkFeed {
  name: FeedName;
  network: string;
  destination: string;
}

export interface FeedVariables {
  SLACK_BOT_TOKEN?: string;
  OPENAI_API_KEY?: string;
  FEED_INVITE?: string;
  BEEPER_FEED_ROOM_IDS_JSON?: string;
  BEEPER_FEED_OVERRIDES_JSON?: string;
  BEEPER_FEED_SLACK_TEAM?: string;
  BEEPER_FEED_SLACK_DESTINATIONS_JSON?: string;
}

export interface FeedSettings {
  slackToken: string;
  openAIKey: string;
  invite: string[];
  roomIds: string[] | null;
  destination?: { team: string; channel: string; private: boolean };
}

const roomId = /^![^\s,]+$/;

export function validRoomId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && roomId.test(value);
}

export function readSettings(
  name: FeedName,
  values: FeedVariables & { BEEPER_ROOM_IDS?: string },
): FeedSettings {
  const roomIds = values.BEEPER_ROOM_IDS?.split(",").map((id) => id.trim());
  if (roomIds?.some((id) => !validRoomId(id))) throw new Error("invalid room allowlist");
  const slackToken = values.SLACK_BOT_TOKEN?.trim();
  const openAIKey = values.OPENAI_API_KEY?.trim();
  if (!slackToken || !openAIKey) throw new Error("missing feed credentials");
  return {
    slackToken,
    openAIKey,
    invite: [
      ...new Set(
        (values.FEED_INVITE ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ],
    roomIds: roomIds ? [...new Set(roomIds)] : null,
  };
}

function feedMap(value: string | undefined): Record<string, unknown> {
  if (value === undefined) return {};
  if (value.length > 262_144) throw new Error("feed config too large");
  const parsed: unknown = JSON.parse(value);
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).some((name) => !feedNames.some((feed) => feed === name))
  )
    throw new Error("invalid feed config");
  return parsed;
}

const overrideKeys = ["SLACK_BOT_TOKEN", "OPENAI_API_KEY", "FEED_INVITE"] as const;

export function settingsFor(name: FeedName, bindings: FeedVariables): FeedSettings | null {
  try {
    const allowlist = feedMap(bindings.BEEPER_FEED_ROOM_IDS_JSON)[name];
    const override = feedMap(bindings.BEEPER_FEED_OVERRIDES_JSON)[name];
    const values = { ...bindings };
    if (override !== undefined) {
      if (!isRecord(override)) throw new Error("invalid feed override");
      for (const [key, value] of Object.entries(override)) {
        const field = overrideKeys.find((allowed) => allowed === key);
        if (!field || typeof value !== "string") throw new Error("invalid feed override");
        values[field] = value;
      }
    }
    const settings = readSettings(name, values);
    const team = bindings.BEEPER_FEED_SLACK_TEAM;
    const pins = bindings.BEEPER_FEED_SLACK_DESTINATIONS_JSON;
    if (team !== undefined || pins !== undefined) {
      const pin = feedMap(pins)[name];
      if (
        !team ||
        !/^T[A-Z0-9]+$/.test(team) ||
        !isRecord(pin) ||
        typeof pin.channel !== "string" ||
        !/^[CG][A-Z0-9]{6,}$/.test(pin.channel) ||
        typeof pin.private !== "boolean"
      )
        throw new Error("missing verified feed destination");
      settings.destination = { team, channel: pin.channel, private: pin.private };
    }
    if (allowlist !== undefined) {
      if (!Array.isArray(allowlist) || !allowlist.every(validRoomId))
        throw new Error("invalid room allowlist");
      settings.roomIds = [...new Set(allowlist)];
    }
    return settings;
  } catch {
    return null;
  }
}
