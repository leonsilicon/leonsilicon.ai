import { readBoundedJson, type SlackThreadWake } from "@-/ai.leonsilicon.services.beeper-contracts";
import worker from "#worker";
import { BeeperSlackEvents } from "#worker";
import type { BeeperFeedReader, GrokInbox } from "#worker";
import { codexObject, type Settings } from "#config";
import { BeeperAccount as Account } from "#worker";
export {
  CodexRelay,
  LinearMetadata,
  BeeperFeedReader,
  GrokInbox,
  GrokSender,
  GrokSendReservations,
  BeeperSlackEvents,
} from "#worker";

export class BeeperAccount extends Account {
  async storageFixture() {
    return {
      alarm: await this.ctx.storage.getAlarm(),
      tables: this.ctx.storage.sql
        .exec(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN
          ('sqlite_sequence','__miniflare_do_name')`)
        .toArray(),
    };
  }

  async snapshotFixture(dataset: string) {
    return this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM migration_snapshot WHERE dataset=?",
        dataset,
      )
      .one().count;
  }

  async retentionFixture(age: boolean, receivedAt?: number) {
    const { sql } = this.ctx.storage;
    if (receivedAt !== undefined) {
      sql.exec("UPDATE journal SET received_at=? WHERE event_id='$shadow-member'", receivedAt);
    } else if (age) {
      const at = Date.now() - 8 * 86_400_000;
      sql.exec("UPDATE journal SET received_at=? WHERE event_id='$shadow-member'", at);
      sql.exec("UPDATE room_key_age SET first_seen_at=?,last_used_at=?", at, at);
    }
    return {
      keys: sql.exec<{ count: number }>("SELECT count(*) AS count FROM room_key_age").one().count,
      journal: sql
        .exec<{ event_id: string }>("SELECT event_id FROM journal ORDER BY seq")
        .toArray()
        .map(({ event_id }) => event_id),
      visible: (await this.changes({ after: 0 })).entries.map(({ eventId }) => eventId),
    };
  }
}

type Env = Omit<Settings, "ACCOUNT"> & {
  ACCOUNT: { getByName(name: string): BeeperAccount };
  FIXTURE_PEERS: { control(input: unknown): Promise<unknown> };
  FIXTURE_GROK: { fetch(request: Request): Promise<Response> };
  FIXTURE_SLACK_WAKE: Pick<BeeperSlackEvents, "slackThreadChanged">;
  FIXTURE_FEED_READ: Pick<BeeperFeedReader, "feedChanges">;
  FIXTURE_GROK_READ: Pick<GrokInbox, "callInbox"> & { requestSync(input: unknown): Promise<void> };
};

export default {
  ...worker,
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/fixture/shadow-storage")
      return Response.json(await env.ACCOUNT.getByName("account").storageFixture());
    if (url.pathname === "/fixture/shadow-snapshot")
      return Response.json(
        await env.ACCOUNT.getByName("account").snapshotFixture(
          url.searchParams.get("dataset") ?? "",
        ),
      );
    if (url.pathname === "/fixture/shadow-storage")
      return Response.json(await env.ACCOUNT.getByName("account").storageFixture());
    if (url.pathname === "/fixture/shadow-retention") {
      const receivedAt = url.searchParams.get("receivedAt");
      return Response.json(
        await env.ACCOUNT.getByName("account").retentionFixture(
          request.method === "POST",
          receivedAt === null ? undefined : Number(receivedAt),
        ),
      );
    }
    if (url.pathname === "/fixture/shadow-capabilities") {
      const attempts = await Promise.allSettled([
        env.FIXTURE_FEED_READ.feedChanges("discord2slack", { after: 0 }),
        env.FIXTURE_GROK_READ.callInbox("list_conversations", {}),
        env.FIXTURE_GROK_READ.requestSync({ reason: "tool" }),
      ]);
      return Response.json(attempts.map(({ status }) => status));
    }
    if (url.pathname === "/fixture/crypto" && request.method === "POST")
      return Response.json(
        await env.FIXTURE_PEERS.control(await readBoundedJson(request, 64 * 1024)),
      );
    if (url.pathname.startsWith("/fixture/grok/")) {
      url.pathname = url.pathname.slice("/fixture/grok".length);
      return env.FIXTURE_GROK.fetch(new Request(url, request));
    }
    if (url.pathname === "/fixture/codex-wake" && request.method === "POST")
      return Response.json(
        await env.FIXTURE_SLACK_WAKE.slackThreadChanged(
          (await readBoundedJson(request, 4_096)) as SlackThreadWake,
        ),
      );
    if (url.pathname === "/fixture/aged-codex" && request.method === "POST") {
      const relay = codexObject(env);
      const at = Math.floor((Date.now() - 8 * 86_400_000) / 1000);
      const thread = {
        team: env.BEEPER_SLACK_TEAM_ID!,
        channel: "C00000001",
        root: at + ".000001",
      };
      const ts = at + ".000002";
      await relay.importLegacy(
        "fixture-aged-codex",
        [{ ...thread, room: "!fixture:example.test", ready: 1 }],
        [{ ...thread, ts, text: "Private expired reply fixture", due: Date.now() }],
      );
      return Response.json({ ...thread, ts });
    }
    if (url.pathname === "/fixture/watchdog" && request.method === "POST") {
      await worker.scheduled({}, env);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
