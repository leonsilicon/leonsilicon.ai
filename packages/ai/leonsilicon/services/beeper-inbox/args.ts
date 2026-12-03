import type { JsonValue } from "@-/ai.leonsilicon.services.beeper-contracts";

export class InboxToolError extends Error {
  readonly code: string;
  readonly data?: JsonValue;

  constructor(code: string, message: string, data?: JsonValue) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value !== 0
    ? Math.trunc(value)
    : fallback;
}

export function roomIdOf(value: unknown) {
  const id = str(value).trim();
  if (!id) throw new InboxToolError("bad_argument", "room_id is required");
  if (!/^![^\s/]{3,255}$/.test(id)) {
    throw new InboxToolError(
      "bad_argument",
      '"' +
        Array.from(id).slice(0, 80).join("") +
        '" is not a Matrix room ID (they start with "!", like !abc123:beeper.local). Use list_conversations to find one; the chat IDs in the Slack #feed- posts are room IDs.',
    );
  }
  return id;
}

export function eventIdOf(value: unknown, field = "event_id") {
  const id = str(value).trim();
  if (!id) throw new InboxToolError("bad_argument", field + " is required");
  if (!id.startsWith("$") || id.length > 512) {
    throw new InboxToolError(
      "bad_argument",
      field +
        ' "' +
        Array.from(id).slice(0, 80).join("") +
        '" is not a Matrix event ID (they start with $). A Slack ts like 1793918187.574419 is not one; get event IDs from list_messages.',
    );
  }
  return id;
}

export function isoTime(timestamp: number | null) {
  return timestamp && timestamp <= 8_640_000_000_000_000 ? new Date(timestamp).toISOString() : null;
}
