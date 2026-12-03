import { isRecord } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { FeedSettings, NetworkFeed } from "#settings";
import type { FeedStore, Provisioning } from "#state";
import { SlackFailure, type FeedSlack } from "#transport";

const channelId = /^[CG][A-Z0-9]{6,}$/;

interface Conversation {
  id: string;
  archived: boolean;
}

type SearchResult = Conversation | "more" | null;

export class FeedChannel {
  readonly #state: FeedStore;
  readonly #slack: FeedSlack;
  readonly #config: NetworkFeed;

  constructor(state: FeedStore, slack: FeedSlack, config: NetworkFeed) {
    this.#state = state;
    this.#slack = slack;
    this.#config = config;
  }

  async verify(pin: NonNullable<FeedSettings["destination"]>) {
    const [identity, response] = await Promise.all([
      this.#slack.call("auth.test", {}),
      this.#slack.call("conversations.info", { channel: pin.channel }),
    ]);
    const current = response.channel;
    if (
      identity.team_id !== pin.team ||
      !isRecord(current) ||
      current.id !== pin.channel ||
      current.name !== this.#config.destination ||
      current.is_private !== pin.private ||
      current.is_archived !== false ||
      current.is_shared ||
      current.is_ext_shared ||
      current.is_pending_ext_shared ||
      current.is_org_shared ||
      (current.context_team_id !== undefined && current.context_team_id !== pin.team) ||
      typeof identity.bot_id !== "string" ||
      !/^B[A-Z0-9]+$/.test(identity.bot_id)
    ) {
      throw new Error("Slack destination changed or is outside the workspace");
    }
    return identity.bot_id;
  }

  invalidate(): void {
    this.#state.exec("DELETE FROM channel_lookup");
  }

  async #find(): Promise<SearchResult> {
    const state = this.#state;
    const slack = this.#slack;
    const lookup = state.first<{ cursor: string; pages: number }>(
      "SELECT cursor, pages FROM channel_lookup",
    );
    const cursor = lookup?.cursor ?? "";
    const data = await slack.call("conversations.list", {
      types: "public_channel,private_channel",
      exclude_archived: "false",
      limit: "1000",
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(data.channels)) throw new Error("Slack channel list missing");
    const existing = data.channels
      .filter(isRecord)
      .find(
        (channel) =>
          typeof channel.name === "string" &&
          channel.name.toLowerCase() === this.#config.destination,
      );
    if (existing) {
      if (typeof existing.id !== "string" || !channelId.test(existing.id))
        throw new Error("invalid Slack channel");
      return { id: existing.id, archived: existing.is_archived === true };
    }
    const next = isRecord(data.response_metadata) ? data.response_metadata.next_cursor : undefined;
    if (typeof next !== "string") throw new Error("invalid Slack list cursor");
    if (!next) return null;
    if (next === cursor || (lookup?.pages ?? 0) >= 99) {
      this.invalidate();
      throw new Error("Slack channel list did not finish");
    }
    state.exec(
      "INSERT OR REPLACE INTO channel_lookup(id, cursor, pages) VALUES (1,?,?)",
      next,
      (lookup?.pages ?? 0) + 1,
    );
    return "more";
  }

  async get(options: {
    now: () => number;
    invite: string[];
    fresh: () => Promise<boolean>;
    track: <T>(call: () => Promise<T>) => Promise<T>;
  }): Promise<string | false | null> {
    const state = this.#state;
    const slack = this.#slack;
    const { now, invite, fresh, track } = options;
    const cached = state.first<{ channel: string | null }>(
      "SELECT channel FROM channel_lookup WHERE id = 1",
    );
    let id = cached?.channel ?? null;
    const open = state.first<Provisioning>(
      "SELECT * FROM channel_provision WHERE operation = 'open'",
    );
    if (!id) {
      const existing = await this.#find();
      if (existing === "more") return false;
      this.invalidate();
      if (existing && !existing.archived) {
        id = existing.id;
        if (open?.phase === "reserved" || open?.phase === "parked")
          state.exec(
            "UPDATE channel_provision SET phase='sent', channel=? WHERE operation='open'",
            id,
          );
      } else {
        if (open?.phase === "reserved" || open?.phase === "parked") {
          state.exec("UPDATE channel_provision SET phase='parked' WHERE operation='open'");
          return null;
        }
        if (!(await fresh())) return null;
        return track<false>(async () => {
          state.exec(
            "INSERT OR REPLACE INTO channel_provision VALUES ('open','reserved',?,?)",
            existing?.id ?? null,
            now(),
          );
          let channel: string;
          try {
            if (existing) {
              await slack.call("conversations.unarchive", { channel: existing.id });
              channel = existing.id;
            } else {
              const created = await slack.call("conversations.create", {
                name: this.#config.destination,
              });
              if (
                !isRecord(created.channel) ||
                typeof created.channel.id !== "string" ||
                !channelId.test(created.channel.id)
              )
                throw new SlackFailure("no_channel");
              channel = created.channel.id;
            }
          } catch (error) {
            if (error instanceof SlackFailure && error.definite)
              state.exec("DELETE FROM channel_provision WHERE operation = 'open'");
            else
              state.exec("UPDATE channel_provision SET phase = 'parked' WHERE operation = 'open'");
            throw error;
          }
          state.exec(
            "UPDATE channel_provision SET phase='sent', channel=? WHERE operation='open'",
            channel,
          );
          state.exec("INSERT OR REPLACE INTO channel_lookup(id,channel) VALUES (1,?)", channel);
          state.exec("DELETE FROM channel_provision WHERE operation != 'open'");
          return false;
        });
      }
      state.exec("INSERT OR REPLACE INTO channel_lookup(id,channel) VALUES (1,?)", id);
    }

    if (
      open?.channel !== id &&
      !state.first(
        "SELECT 1 FROM channel_provision WHERE operation='open' AND phase='sent' AND channel=?",
        id,
      )
    )
      return id;
    const channel = id;
    const calls: { operation: string; method: string; form: Record<string, string> }[] = [
      {
        operation: "purpose",
        method: "conversations.setPurpose",
        form: { channel, purpose: "Screened messages from Beeper · " + this.#config.network },
      },
      ...(invite.length
        ? [
            {
              operation: "invite",
              method: "conversations.invite",
              form: { channel, users: invite.join(","), force: "true" },
            },
          ]
        : []),
    ];
    for (const { operation, method, form } of calls) {
      const previous = state.first<Provisioning>(
        "SELECT * FROM channel_provision WHERE operation = ? AND channel = ?",
        operation,
        channel,
      );
      if (previous) {
        if (previous.phase === "reserved")
          state.exec("UPDATE channel_provision SET phase='parked' WHERE operation=?", operation);
        continue;
      }
      if (!(await fresh())) return null;
      return track<false>(async () => {
        state.exec(
          "INSERT OR REPLACE INTO channel_provision VALUES (?,'reserved',?,?)",
          operation,
          channel,
          now(),
        );
        try {
          await slack.call(method, form);
          state.exec("UPDATE channel_provision SET phase='sent' WHERE operation=?", operation);
        } catch (error) {
          // These calls are best-effort and never prevent a delivery.
          const phase = error instanceof SlackFailure && error.definite ? "sent" : "parked";
          state.exec("UPDATE channel_provision SET phase=? WHERE operation=?", phase, operation);
        }
        return false;
      });
    }
    return channel;
  }
}
