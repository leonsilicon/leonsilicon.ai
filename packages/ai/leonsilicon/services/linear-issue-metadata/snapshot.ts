import { createHash } from "node:crypto";
import {
  isRecord,
  readBoundedJson,
  type JsonObject,
  type JsonValue,
  type MetadataWrite,
} from "@-/ai.leonsilicon.services.beeper-contracts";

export const issueType = "ai.leonsilicon.linear.issue";
export const projectType = "ai.leonsilicon.linear.project";
export const visibilityType = "ai.leonsilicon.linear.project_visibility";
const teamPattern = /^T[A-Z0-9]+$/;
const channelPattern = /^[CG][A-Z0-9]+$/;
const compositePattern = /^(T[A-Z0-9]+)-([CG][A-Z0-9]+)$/;
const maxSnapshotBytes = 4 * 1024 * 1024;
const maxSnapshotRows = 10_000;
const maxRecordBytes = 64 * 1024;
const maxTargets = 20_000;

export class CycleFailure extends Error {
  readonly retryAfter: string | null;

  constructor(reason: string, retryAfter: string | null = null) {
    super(reason);
    this.retryAfter = retryAfter;
  }
}

export type LinearSnapshotSource = () => Promise<unknown>;

export interface LinearSnapshotSourceOptions {
  origin: string;
  token?: string;
  /** Task 14 supplies the slack22linear service binding's fetch. */
  fetch: typeof fetch;
}

export function createLinearSnapshotSource(
  options: LinearSnapshotSourceOptions,
): LinearSnapshotSource | undefined {
  const token = options.token?.trim();
  if (!token) return undefined;
  const url = new URL("/matrix/issue-metadata", options.origin);
  return async () => {
    const response = await options.fetch(url, {
      headers: { authorization: `Bearer ${token}`, "cache-control": "no-cache" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CycleFailure(
        `snapshot request: HTTP ${response.status}`,
        response.headers.get("retry-after"),
      );
    }
    const init = { method: "POST", body: response.body, headers: response.headers, duplex: "half" };
    try {
      return await readBoundedJson(new Request(url, init), maxSnapshotBytes);
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new CycleFailure("invalid Linear issue snapshot");
    }
  };
}

export type BridgeRoom = {
  roomId: string;
  name: string | null;
  team: string;
  channel: string;
};

export function slackAddress(
  channelId: string | null,
  networkId: string | null,
): { team: string; channel: string } | null {
  if (!channelId || channelId.length > 256) return null;
  const composite = compositePattern.exec(channelId);
  if (composite) return { team: composite[1], channel: composite[2] };
  if (
    networkId &&
    networkId.length <= 256 &&
    teamPattern.test(networkId) &&
    channelPattern.test(channelId)
  ) {
    return { team: networkId, channel: channelId };
  }
  return null;
}

function canonical(value: unknown, depth = 0): JsonValue {
  if (depth > 32) throw new CycleFailure("invalid Linear issue snapshot");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key], depth + 1)]),
    );
  }
  throw new CycleFailure("invalid Linear issue snapshot");
}

export function encodeRecord(record: JsonObject): { payload: string; signature: string } {
  const payload = JSON.stringify(canonical(record));
  if (Buffer.byteLength(payload) > maxRecordBytes)
    throw new CycleFailure("Linear metadata record too large");
  const signature = createHash("sha256").update(payload).digest("hex");
  return { payload, signature };
}

interface Snapshot {
  teamId: string;
  records: JsonObject[];
  projectAppearances: { channelId: string; color: string | null; icon: string | null }[];
  closedProjectChannelIds: unknown;
}

function parseAppearance(input: unknown): Snapshot["projectAppearances"][number] {
  if (input === null) return { channelId: "", color: null, icon: null };
  if (!isRecord(input)) throw new CycleFailure("invalid Linear issue snapshot");
  const { channelId, color, icon } = input;
  if (
    (channelId != null && typeof channelId !== "string") ||
    (color != null && typeof color !== "string") ||
    (icon != null && typeof icon !== "string")
  ) {
    throw new CycleFailure("invalid Linear issue snapshot");
  }
  return { channelId: channelId ?? "", color: color ?? null, icon: icon ?? null };
}

function parseSnapshot(input: unknown): Snapshot {
  if (!isRecord(input)) throw new CycleFailure("invalid Linear issue snapshot");
  const { teamId, records, projectAppearances, closedProjectChannelIds } = input;
  const appearances = projectAppearances ?? [];
  if (
    typeof teamId !== "string" ||
    !teamPattern.test(teamId) ||
    !Array.isArray(records) ||
    !Array.isArray(appearances) ||
    records.length + appearances.length > maxSnapshotRows
  ) {
    throw new CycleFailure("invalid Linear issue snapshot");
  }
  const issues = records.map((entry: unknown) => {
    const record = canonical(entry ?? {});
    if (!isRecord(record)) throw new CycleFailure("invalid Linear issue snapshot");
    return record;
  });
  return {
    teamId,
    records: issues,
    projectAppearances: appearances.map(parseAppearance),
    closedProjectChannelIds,
  };
}

export type DesiredRecord = {
  type: MetadataWrite["type"];
  room_id: string;
  payload: string;
  signature: string;
};

export interface PublicationPlan {
  records: DesiredRecord[];
  unmatched: number;
  unmatchedProjects: number;
  failure: string | null;
  signature: string;
}

export function publicationPlan(input: unknown, directory: BridgeRoom[]): PublicationPlan {
  const { teamId, records, projectAppearances, closedProjectChannelIds } = parseSnapshot(input);
  const channels = new Map<string, BridgeRoom[]>();
  for (const room of directory) {
    if (room.team !== teamId) continue;
    const rooms = channels.get(room.channel) ?? [];
    rooms.push(room);
    channels.set(room.channel, rooms);
  }

  const targets = new Map<string, DesiredRecord | null>();
  let plannedBytes = 0;
  let failure = null;
  function add(type: DesiredRecord["type"], roomId: string, record: JsonObject) {
    const key = `${type}/${roomId}`;
    const next = { type, room_id: roomId, ...encodeRecord(record) };
    const previous = targets.get(key);
    if (previous !== undefined && previous?.signature !== next.signature) {
      targets.set(key, null);
      failure = "conflicting metadata records";
      return;
    }
    if (previous === undefined) plannedBytes += Buffer.byteLength(next.payload);
    targets.set(key, next);
    if (targets.size > maxTargets || plannedBytes > 8 * 1024 * 1024) {
      throw new CycleFailure("Linear metadata plan exceeds budget");
    }
  }

  let unmatched = 0;
  let unmatchedProjects = 0;
  for (const record of records) {
    const id = typeof record.identifier === "string" ? record.identifier.toLowerCase() : "";
    const rooms = typeof record.channelId === "string" ? channels.get(record.channelId) : undefined;
    const matching = rooms?.filter((room) => {
      const name = (room.name ?? "").toLowerCase().replace(/^#/, "");
      return name === id || name.startsWith(`${id}-`);
    });
    if (!matching?.length) unmatched++;
    for (const room of matching ?? []) add(issueType, room.roomId, record);
  }
  for (const { channelId, color, icon } of projectAppearances) {
    const rooms = channels.get(channelId);
    if (!rooms?.length) unmatchedProjects++;
    for (const room of rooms ?? [])
      add(projectType, room.roomId, { version: 1, teamId, channelId, color, icon });
  }
  if (closedProjectChannelIds != null) {
    if (
      Array.isArray(closedProjectChannelIds) &&
      closedProjectChannelIds.every(
        (id): id is string => typeof id === "string" && channelPattern.test(id),
      )
    ) {
      add(visibilityType, "", { version: 1, teamId, closedChannelIds: closedProjectChannelIds });
    } else {
      failure = "invalid project visibility snapshot";
    }
  }
  const planned = [...targets.values()].filter((record) => record !== null);
  const signature = createHash("sha256")
    .update(
      JSON.stringify([
        unmatched,
        unmatchedProjects,
        planned.map(({ type, room_id, signature }) => [type, room_id, signature]),
      ]),
    )
    .digest("hex");
  return {
    records: planned,
    unmatched,
    unmatchedProjects,
    failure,
    signature,
  };
}
