import {
  isJsonObject,
  type Conversation,
  type JsonObject,
  type JsonValue,
  type AccountMode,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { MetadataAccount, MetadataDirectory, MetadataTarget } from "#ports";

// Inputs and expectations from linearmeta.TestPublishesIssuesProjectsAndVisibilityToTheMatchingRooms.
export function goSnapshot() {
  return {
    teamId: "TWORK",
    closedProjectChannelIds: ["CCLOSED"],
    records: [
      { channelId: "CISSUE", identifier: "LEON-12", title: "Fix the feed", state: "Executing" },
      { channelId: "CNOROOM", identifier: "LEON-13" },
    ] as JsonObject[],
    projectAppearances: [
      { channelId: "CPROJECT", color: "#eb5757", icon: "IconBook" },
      { channelId: "CNOPROJECT", color: null, icon: null },
    ],
  };
}

export function room(
  room_id: string,
  name: string,
  channel_id: string,
  network_id: string | null = null,
  room_type: string | null = null,
  is_direct = false,
): Conversation {
  return {
    room_id,
    name,
    network: "slack",
    network_display_name: "Slack",
    bridge: {
      channel_id,
      network_id,
      room_type,
      protocol_id: "slack",
      bridge_bot: null,
      channel_name: null,
      account: null,
    },
    is_direct,
    member_count: null,
    encrypted: false,
    last_activity: null,
  };
}

export function goRooms() {
  return [
    room("!project:x", "#proj-zami", "TWORK-CPROJECT", null, "default"),
    room("!issue:x", "#leon-12-fix-the-feed", "CISSUE", "TWORK"),
    room("!other-team:x", "#leon-12", "TOTHER-CISSUE"),
    room("!dm:x", "Sam", "TWORK-CDM", null, "dm", true),
  ];
}

export class FakeDirectory implements MetadataDirectory {
  rooms = goRooms();
  policy: AccountMode = { mode: "live", generation: 1 };
  revision = 1;
  pageSize = 100;
  calls: { offset: number; refresh: boolean }[] = [];

  async mode() {
    return this.policy;
  }

  async journalHead() {
    return {
      version: 1 as const,
      generation: this.policy.generation,
      head: 0,
      directoryRevision: this.revision,
    };
  }

  async callInbox(
    _name: "list_conversations",
    input: { limit?: number; offset?: number; refresh?: boolean },
  ) {
    const { offset = 0, refresh = false } = input;
    this.calls.push({ offset, refresh });
    const end = offset + Math.min(input.limit ?? this.pageSize, this.pageSize);
    return {
      ok: true as const,
      value: {
        conversations: this.rooms.slice(offset, end),
        total: this.rooms.length,
        offset,
        next_offset: end < this.rooms.length ? end : null,
        directory_refreshed_at: null,
        note: "",
      },
    };
  }
}

export function dataPath(target: MetadataTarget): string {
  const roomPath = target.roomId ? `/rooms/${encodeURIComponent(target.roomId)}` : "";
  return `/_matrix/client/v3/user/%40synthetic%3Ax${roomPath}/account_data/${target.type}`;
}

/** The synthetic account writer issues exactly one PUT and verifies it with GET. */
export function fixtureAccount(
  origin: string,
  transport: typeof fetch,
  directory: FakeDirectory,
): MetadataAccount {
  async function request(target: MetadataTarget, record?: JsonObject) {
    const write = record !== undefined;
    return transport(new URL(dataPath(target), origin), {
      method: write ? "PUT" : "GET",
      body: write ? JSON.stringify(record) : undefined,
      headers: { "content-type": "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
  }
  return {
    async readMetadata(target) {
      if (target.expectedGeneration !== directory.policy.generation)
        return { state: "unavailable" };
      const response = await request(target);
      if (!response.ok) {
        await response.body?.cancel();
        return { state: response.status === 404 ? "missing" : "unavailable" };
      }
      const record = (await response.json()) as JsonValue;
      return isJsonObject(record) ? { state: "found", record } : { state: "unavailable" };
    },
    async publishMetadataChecked(input) {
      if (
        directory.policy.mode !== "live" ||
        input.expectedGeneration !== directory.policy.generation ||
        input.expectedDirectoryRevision !== directory.revision
      )
        return "not_attempted";
      const response = await request(input, input.record);
      await response.body?.cancel();
      if (!response.ok) return "unknown";
      const verified = await this.readMetadata(input);
      return verified.state === "found" &&
        JSON.stringify(verified.record) === JSON.stringify(input.record)
        ? "verified"
        : "unknown";
    },
  };
}
