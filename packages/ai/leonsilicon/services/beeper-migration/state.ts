import type {
  AccountMode,
  JsonObject,
  JsonValue,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { isJsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  encodeLine,
  maxChunkBytes,
  position,
  requireMigration,
  type RowTable,
  type StateRecord,
} from "#format";
import { columns, ordering } from "#schema";

export function rowKey(table: RowTable, row: JsonObject) {
  const fields = table === "journal" ? ["event_id"] : ordering[table].split(", ");
  return JSON.stringify(fields.map((field) => row[field]));
}

export function checkRow(table: RowTable, input: JsonObject): JsonObject {
  const row: JsonObject = {};
  const spec = columns[table];
  requireMigration(
    Object.keys(input).length === spec.length + Number(table === "sends"),
    "Unexpected migration row fields.",
  );
  for (const [name, type, nullable] of spec) {
    const value = input[name];
    requireMigration(
      (nullable && value === null) ||
        (type === "TEXT"
          ? typeof value === "string"
          : type === "INTEGER"
            ? position(value)
            : typeof value === "number" && Number.isFinite(value) && value >= 0),
      "Invalid migration row value.",
    );
    row[name] = value;
  }
  if (table === "journal") {
    requireMigration(
      typeof row.seq === "number" &&
        typeof row.rev === "number" &&
        row.seq > 0 &&
        row.seq <= row.rev &&
        typeof row.room_id === "string" &&
        row.room_id.startsWith("!") &&
        typeof row.event_id === "string" &&
        row.event_id.startsWith("$") &&
        [row.pending, row.redacted, row.edited, row.is_me].every(
          (flag) => flag === 0 || flag === 1,
        ) &&
        (row.pending === 0 || row.redacted === 0) &&
        ((row.redacted === 0 && row.pending === 0) || (row.text === "" && row.html === null)),
      "Invalid journal row.",
    );
  }
  if (table === "sends") {
    const device = input.origin_device_id;
    requireMigration(
      typeof device === "string" &&
        /^[!-~]{1,255}$/.test(device) &&
        (row.derived === 0 || row.derived === 1) &&
        typeof row.kind === "string" &&
        ["text", "file", "reaction"].includes(row.kind) &&
        typeof row.status === "string" &&
        ["pending", "unknown", "sent", "failed"].includes(row.status) &&
        (row.status !== "sent" ||
          (typeof row.event_id === "string" && row.event_id.startsWith("$"))),
      "Invalid send ledger row.",
    );
    row.origin_device_id = device;
  }
  return row;
}

export function* splitFile(
  name: string,
  value: JsonValue,
  path: (string | number)[] = [],
): Generator<StateRecord> {
  const record = { type: "file", name, path, value } as const;
  if (encodeLine(record).length <= maxChunkBytes) {
    yield record;
    return;
  }
  requireMigration(
    path.length < 64 && value !== null && typeof value === "object",
    "Migration state record is oversized.",
  );
  if (Array.isArray(value)) {
    yield { ...record, value: [] };
    for (const [index, child] of value.entries()) yield* splitFile(name, child, [...path, index]);
  } else {
    yield { ...record, value: {} };
    for (const [key, child] of Object.entries(value)) yield* splitFile(name, child, [...path, key]);
  }
}

export function applyFileRecord(
  files: Map<string, JsonValue>,
  record: Extract<StateRecord, { type: "file" }>,
) {
  const { name, path, value } = record;
  if (path.length === 0) {
    requireMigration(!files.has(name), "Duplicate migration file root.");
    files.set(name, value);
    return;
  }
  let current = files.get(name);
  for (const key of path.slice(0, -1)) {
    requireMigration(
      Array.isArray(current)
        ? typeof key === "number" && key < current.length
        : isJsonObject(current) && typeof key === "string" && Object.hasOwn(current, key),
      "Missing migration file parent.",
    );
    current = (current as JsonObject)[key];
  }
  const key = path.at(-1);
  if (Array.isArray(current)) {
    requireMigration(key === current.length, "Migration array is not contiguous.");
    current.push(value);
    return;
  }
  requireMigration(
    isJsonObject(current) && typeof key === "string" && !Object.hasOwn(current, key),
    "Duplicate or invalid migration file field.",
  );
  Object.defineProperty(current, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function ambiguousSend(row: JsonObject) {
  return row.status === "pending" || row.status === "unknown";
}

/** Use on a fresh generation immediately before reserving or retrying a Matrix PUT. */
export function sendDisposition(input: {
  row: JsonObject | null;
  mode: AccountMode;
  expectedGeneration: number;
  currentDeviceId: string;
  now: number;
  hasFrozenIntent: boolean;
}): "fenced" | "deduplicate" | "parked" | "retry" | "reserve" {
  const { row, mode, expectedGeneration, currentDeviceId, now, hasFrozenIntent } = input;
  if (row?.status === "sent") return "deduplicate";
  if (mode.mode !== "live" || mode.generation !== expectedGeneration) return "fenced";
  if (!row || !ambiguousSend(row)) return "reserve";
  return row.origin_device_id === currentDeviceId &&
    hasFrozenIntent &&
    typeof row.updated_at === "number" &&
    now >= row.updated_at &&
    now - row.updated_at <= 30 * 60_000
    ? "retry"
    : "parked";
}
