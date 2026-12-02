import type { MatrixEvent } from "@-/ai.leonsilicon.services.beeper-matrix";

export interface RoomPowerLevels {
  users: Record<string, number>;
  usersDefault: number;
  redact: number;
  /** The level required to send m.room.redaction, even for your own events. */
  sendRedaction: number;
}

export function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function integer(value: unknown, allowString = false): number | undefined {
  // Room versions through 9 allowed integer strings in power level events.
  const parsed =
    allowString && typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function powerLevelsFromState(state: readonly MatrixEvent[]): RoomPowerLevels {
  const create = state.find((event) => event.type === "m.room.create" && event.state_key === "");
  const power = state.find(
    (event) => event.type === "m.room.power_levels" && event.state_key === "",
  );
  const version = Number(create?.content.room_version ?? "1");
  const allowString = version < 10;
  const users: Record<string, number> = Object.fromEntries(
    Object.entries(record(power?.content.users)).flatMap(([user, value]) => {
      const level = integer(value, allowString);
      return level === undefined ? [] : [[user, level]];
    }),
  );
  if (create && version >= 12) {
    const additional: unknown = create.content.additional_creators;
    users[create.sender] = Infinity;
    for (const user of Array.isArray(additional) ? additional : []) {
      if (typeof user === "string" && user.startsWith("@")) users[user] = Infinity;
    }
  } else if (create && !power) {
    users[create.sender] = 100;
  }
  return {
    users,
    usersDefault: integer(power?.content.users_default, allowString) ?? 0,
    redact: integer(power?.content.redact, allowString) ?? 50,
    sendRedaction:
      integer(record(power?.content.events)["m.room.redaction"], allowString) ??
      integer(power?.content.events_default, allowString) ??
      0,
  };
}

export function userPowerLevel(levels: RoomPowerLevels, userId: string): number {
  return Object.hasOwn(levels.users, userId) ? levels.users[userId] : levels.usersDefault;
}
