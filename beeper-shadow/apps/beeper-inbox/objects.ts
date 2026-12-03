import { DurableObject } from "cloudflare:workers";
import {
  beeperDataRetention,
  type CodexRouteRequest,
  type JournalWake,
  type SendReceipt,
  type SlackThreadWake,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  CodexRelay as Relay,
  createCodexSlackReader,
  expireCodexReplies,
  type CodexSql,
  type LegacyCodexRoute,
  type LegacyCodexReply,
} from "@-/ai.leonsilicon.services.slack22chatgpt";
import {
  createLinearSnapshotSource,
  LinearMetadata as Publisher,
} from "@-/ai.leonsilicon.services.linear-issue-metadata";
import { accountObject, type Settings } from "#config";

export { BeeperAccount } from "#account";

export class CodexRelay extends DurableObject<Settings> {
  #relay?: Relay;

  #sql(): CodexSql {
    const { storage } = this.ctx;
    return {
      exec: (query, ...values) =>
        storage.sql.exec<Record<string, string | number | null>>(query, ...values).toArray(),
      transaction: (run) => storage.transactionSync(run),
    };
  }

  #controller() {
    const { SLACK_PUPPET, SLACK_PUPPET_CODEX_READ_TOKEN, BEEPER_SLACK_TEAM_ID } = this.env;
    if (!SLACK_PUPPET || !SLACK_PUPPET_CODEX_READ_TOKEN || !BEEPER_SLACK_TEAM_ID)
      throw new Error("Codex relay is unconfigured");
    const storage = this.ctx.storage;
    const slack = createCodexSlackReader(SLACK_PUPPET, SLACK_PUPPET_CODEX_READ_TOKEN);
    const account = accountObject(this.env);
    return (this.#relay ??= new Relay({
      team: BEEPER_SLACK_TEAM_ID,
      enabled: () => storage.kv.get<boolean>("codex-enabled") === true,
      sql: this.#sql(),
      alarm: storage,
      slack: {
        thread: async (thread, after, exactTs) => {
          if ((await account.consumerMode("slack22chatgpt")).mode !== "live")
            throw new Error("Codex relay is fenced");
          return slack.thread(thread, after, exactTs);
        },
      },
      inbox: {
        policy: (roomId) => account.codexPolicy(roomId),
        initialReceipt: (input) => account.initialReceipt(input),
        followUpReceipt: (input) => account.followUpReceipt(input),
        sendFollowUp: (input) => account.sendFollowUp(input),
      },
    }));
  }

  #enabled() {
    return this.ctx.storage.kv.get<boolean>("codex-enabled") === true;
  }
  async setEnabled(enabled: boolean) {
    if (!enabled && !this.#enabled()) return this.#relay?.status();
    this.ctx.storage.kv.put("codex-enabled", enabled);
    const relay = this.#controller();
    await relay.rearm();
    return relay.status();
  }

  async importLegacy(dataset: string, routes: LegacyCodexRoute[], replies: LegacyCodexReply[]) {
    this.#controller().importLegacy(dataset, routes, replies);
    this.ctx.storage.kv.put("codex-history", true);
  }
  async checkLegacy(dataset: string, routes: LegacyCodexRoute[], replies: LegacyCodexReply[]) {
    this.#controller().checkLegacy(dataset, routes, replies);
  }
  async abortLegacy(dataset: string) {
    this.#controller().abortLegacy(dataset);
  }

  async exportLegacy() {
    if (!this.ctx.storage.kv.get("codex-history")) return { routes: [], replies: [] };
    return this.#controller().exportLegacy();
  }

  async reserveRoute(input: CodexRouteRequest) {
    const result = await this.#controller().reserveRoute(input);
    if (result.ok) this.ctx.storage.kv.put("codex-history", true);
    return result;
  }
  async recordInitialReceipt(input: CodexRouteRequest, receipt: SendReceipt) {
    return this.#controller().recordInitialReceipt(input, receipt);
  }
  async authorize(input: Parameters<Relay["authorize"]>[0]) {
    return this.#enabled() ? this.#controller().authorize(input) : null;
  }
  async slackThreadChanged(wake: SlackThreadWake) {
    return this.#enabled() ? this.#controller().slackThreadChanged(wake) : ("disabled" as const);
  }
  async status() {
    return this.#enabled() || this.ctx.storage.kv.get("codex-history")
      ? this.#controller().status()
      : null;
  }
  async rearm() {
    if (this.#enabled()) {
      const relay = this.#controller();
      relay.pruneLocal();
      await relay.rearm();
    } else if (this.ctx.storage.kv.get("codex-history")) {
      expireCodexReplies(this.#sql(), Date.now() - beeperDataRetention.journalMs);
    }
  }
  async resolveExpired(thread: Parameters<Relay["resolveExpired"]>[0], ts: string) {
    return this.#controller().resolveExpired(thread, ts);
  }
  async alarm() {
    if (this.#enabled()) await this.#controller().alarm();
    else await this.rearm();
  }
}

export class LinearMetadata extends DurableObject<Settings> {
  #publisher?: Publisher;

  #controller() {
    const account = accountObject(this.env);
    const binding = this.env.LINEAR_SNAPSHOT;
    const source = binding
      ? createLinearSnapshotSource({
          origin: this.env.SLACK22LINEAR_PUBLIC_ORIGIN ?? "https://linear-slack.leonsilicon.ai",
          token: this.env.LINEAR_ISSUE_METADATA_TOKEN,
          fetch: (input, init) => binding.fetch(new Request(input, init)),
        })
      : undefined;
    return (this.#publisher ??= new Publisher(this.ctx.storage, {
      source,
      directory: {
        mode: () => account.consumerMode("linear-issue-metadata"),
        journalHead: () => account.journalHead(),
        callInbox: (_name, input) => account.listConversations(input),
      },
      account: {
        readMetadata: (input) => account.readMetadata(input),
        abandonUnsentMetadata: (input) => account.abandonUnsentMetadata(input),
        resolveAbsentMetadata: (input) => account.resolveAbsentMetadata(input),
        publishMetadataChecked: (input) => account.publishMetadataChecked(input),
      },
    }));
  }

  #enabled() {
    return this.ctx.storage.kv.get<boolean>("publisher-enabled") === true;
  }
  async setEnabled(enabled: boolean) {
    if (!enabled && !this.#enabled()) return this.#publisher?.status();
    this.ctx.storage.kv.put("publisher-enabled", enabled);
    return this.#controller().setEnabled(enabled);
  }
  async inspectAttempts() {
    return this.#controller().inspectAttempts();
  }
  resolveAbsent(input: Parameters<Publisher["resolveAbsent"]>[0]) {
    return this.#controller().resolveAbsent(input);
  }
  async journalChanged(wake: JournalWake) {
    return this.#enabled() ? this.#controller().journalChanged(wake) : ("disabled" as const);
  }
  async status() {
    return this.#enabled() ? this.#controller().status() : (this.#publisher?.status() ?? null);
  }
  async rearm() {
    if (this.#enabled()) await this.#controller().ensureAlarm();
  }
  async alarm() {
    if (this.#enabled()) await this.#controller().alarm();
  }
}
