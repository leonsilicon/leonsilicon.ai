import { DatabaseSync } from "node:sqlite";
import {
  type AccountMode,
  type JournalEntry,
  type JournalPage,
  type JournalWake,
  type RoomInfo,
  type ToolResult,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  FeedEngine,
  FeedSlack,
  type FeedDatabase,
  type FeedInbox,
  type FeedSettings,
  type LegacyFeedState,
  type NetworkFeed,
} from "@-/ai.leonsilicon.services.beeper-to-slack";
import {
  createFakeUpstreams,
  fakeOrigins,
  ManualAlarm,
  ManualClock,
} from "@-/ai.leonsilicon.testing.beeper-integrations";

export const testNow = 1_795_294_800_000;
export const settings: FeedSettings = {
  slackToken: "fake-slack-token",
  openAIKey: "fake-openai-key",
  invite: ["U1", "U2"],
  roomIds: null,
};

export function room(
  network: string,
  name: string | null = network + " contact",
  id = network,
): RoomInfo {
  return {
    roomId: "!" + id + ":example.test",
    network,
    name,
    isDirect: name !== null,
    isMuted: false,
    networkName: null,
    protocolId: null,
    networkId: null,
    channelId: null,
    bridgeBot: null,
    roomType: null,
    lastEventTs: null,
  };
}

interface MessageOptions extends Partial<JournalEntry> {
  room: RoomInfo;
  id: string;
  now: number;
}

export class TestInbox implements FeedInbox {
  readonly directory = new Map<string, RoomInfo>();
  readonly entries = new Map<string, JournalEntry>();
  readonly state: AccountMode = { mode: "live", generation: 1 };
  readonly names: Record<string, string> = Object.assign(Object.create(null), {
    "@alice:example.test": "Alice",
    "@bob:example.test": "Bob",
  });
  readonly pages: number[] = [];
  head = 0;
  floor = 0;
  directoryRevision = 0;
  refreshes = 0;
  roomFailure = false;
  nameFailure = false;
  stuck = false;
  refreshDirectory: () => boolean = () => true;

  addRoom(value: RoomInfo): RoomInfo {
    this.directory.set(value.roomId, value);
    this.directoryRevision++;
    return value;
  }

  record({ room, id, now, ...overrides }: MessageOptions): JournalEntry {
    const rev = ++this.head;
    const row: JournalEntry = {
      rev,
      seq: rev,
      roomId: room.roomId,
      eventId: "$" + id,
      sender: "@alice:example.test",
      isMe: false,
      type: "m.text",
      text: "Hello",
      html: null,
      ts: now,
      receivedAt: now,
      edited: false,
      redacted: false,
      replyTo: null,
      attachments: 0,
      ...overrides,
    };
    this.entries.set(row.eventId, row);
    return row;
  }

  revision(id: string, patch: Partial<JournalEntry>): void {
    const eventId = "$" + id;
    const prior = this.entries.get(eventId);
    if (!prior || (prior.redacted && patch.redacted)) return;
    this.entries.set(eventId, { ...prior, ...patch, rev: ++this.head });
  }

  async journalHead(): Promise<JournalWake> {
    return {
      version: 1,
      generation: this.state.generation,
      head: this.head,
      directoryRevision: this.directoryRevision,
    };
  }

  async changes({
    after,
    roomId,
    limit = 100,
  }: Parameters<FeedInbox["changes"]>[0]): Promise<JournalPage> {
    if (!roomId) this.pages.push(after);
    const matching = this.stuck
      ? []
      : [...this.entries.values()]
          .filter(
            (row) => row.rev > Math.max(this.floor, after) && (!roomId || row.roomId === roomId),
          )
          .sort((a, b) => a.rev - b.rev);
    const entries = matching.slice(0, limit);
    return {
      entries,
      cursor: entries.at(-1)?.rev ?? after,
      head: this.head,
      floor: this.floor,
      coveredSince: 0,
      more: matching.length > entries.length,
    };
  }

  async rooms(ids: string[]): Promise<RoomInfo[]> {
    if (this.roomFailure) throw new Error("test directory unavailable");
    return ids.flatMap((id) => this.directory.get(id) ?? []);
  }

  async senderNames(): Promise<Record<string, string>> {
    if (this.nameFailure) throw new Error("test names unavailable");
    return this.names;
  }

  async mode(): Promise<AccountMode> {
    return { ...this.state };
  }

  async deliverySnapshot(input: { roomId: string; eventId: string; revision: number }) {
    await this.changes({ after: input.revision - 1, roomId: input.roomId, limit: 1 });
    await this.mode();
    const room = this.directory.get(input.roomId);
    const entry = this.entries.get(input.eventId);
    return this.state.mode === "live" &&
      room &&
      entry &&
      entry.rev === input.revision &&
      !entry.redacted &&
      !this.roomFailure &&
      !this.stuck &&
      this.floor < input.revision
      ? { generation: this.state.generation, room: { ...room }, entry: { ...entry } }
      : null;
  }

  async callInbox<N extends Parameters<FeedInbox["callInbox"]>[0]>(): Promise<
    ToolResult<import("@-/ai.leonsilicon.services.beeper-contracts").ToolOutput[N]>
  > {
    this.refreshes++;
    if (!this.refreshDirectory())
      return { ok: false, error: { code: "refresh_failed", message: "fixture" } };
    return {
      ok: true,
      value: {
        conversations: [],
        total: 0,
        offset: 0,
        next_offset: null,
        directory_refreshed_at: null,
        note: "fixture",
      } as unknown as import("@-/ai.leonsilicon.services.beeper-contracts").ToolOutput[N],
    };
  }
}

export function localFeed(
  config: NetworkFeed,
  options: {
    inbox?: TestInbox;
    clock?: ManualClock;
    upstreams?: ReturnType<typeof createFakeUpstreams>;
    transport?: typeof fetch;
    destination?: boolean;
    settings?: FeedSettings | null;
  } = {},
) {
  const {
    inbox = new TestInbox(),
    clock = new ManualClock(testNow),
    upstreams = createFakeUpstreams(),
  } = options;
  const alarm = new ManualAlarm(clock);
  const sql = new DatabaseSync(":memory:");
  const database: FeedDatabase = {
    sql: {
      exec<T extends Record<string, import("@-/ai.leonsilicon.services.beeper-to-slack").SqlValue>>(
        query: string,
        ...params: import("@-/ai.leonsilicon.services.beeper-to-slack").SqlValue[]
      ): T[] {
        if (query.includes("CREATE TABLE feed_schema")) {
          sql.exec(query);
          return [];
        }
        const stmt = sql.prepare(query);
        const values = params.map((value) =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        );
        if (/^SELECT/i.test(query)) return stmt.all(...values) as T[];
        stmt.run(...values);
        return [];
      },
    },
    transactionSync<T>(run: () => T): T {
      sql.exec("BEGIN");
      try {
        const result = run();
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const transport = options.transport ?? upstreams.fetch;
  const destination =
    options.destination === false ? null : upstreams.slack.addChannel(config.destination);
  function open(current = options.settings === undefined ? settings : options.settings) {
    return new FeedEngine({
      config,
      settings: current,
      inbox,
      alarm,
      clock,
      database,
      slack:
        current &&
        new FeedSlack({
          fetch: transport,
          baseURL: fakeOrigins.slack + "/api",
          token: current.slackToken,
        }),
      decisionsURL: fakeOrigins.openai + "/v1",
      fetch: transport,
    });
  }
  let feed = open();
  return {
    sql,
    alarm,
    clock,
    inbox,
    upstreams,
    destination,
    get feed() {
      return feed;
    },
    restart(current?: FeedSettings | null) {
      feed = open(current);
    },
    async advance(ms: number) {
      clock.advance(ms);
      return alarm.fireDue(() => feed.alarm());
    },
    async wake() {
      return feed.journalChanged(await inbox.journalHead());
    },
    async fire() {
      return alarm.fireDue(() => feed.alarm());
    },
    async snapshot(): Promise<LegacyFeedState | null> {
      const enabled = feed.status().enabled;
      if (enabled) await feed.setEnabled(false);
      try {
        return feed.exportLegacy();
      } finally {
        if (enabled) await feed.setEnabled(true);
      }
    },
  };
}
