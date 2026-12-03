import { readBoundedJson } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { Settings } from "#config";
import worker, { BeeperAccount as Account } from "#worker";
export { CodexRelay, LinearMetadata } from "#worker";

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
};

export default {
  ...worker,
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/fixture/shadow-snapshot")
      return Response.json(
        await env.ACCOUNT.getByName("account").snapshotFixture(
          url.searchParams.get("dataset") ?? "",
        ),
      );
    if (path === "/fixture/shadow-storage")
      return Response.json(await env.ACCOUNT.getByName("account").storageFixture());
    if (path === "/fixture/shadow-retention") {
      const receivedAt = url.searchParams.get("receivedAt");
      return Response.json(
        await env.ACCOUNT.getByName("account").retentionFixture(
          request.method === "POST",
          receivedAt === null ? undefined : Number(receivedAt),
        ),
      );
    }
    if (path === "/fixture/crypto" && request.method === "POST")
      return Response.json(
        await env.FIXTURE_PEERS.control(await readBoundedJson(request, 64 * 1024)),
      );
    if (path === "/fixture/watchdog" && request.method === "POST") {
      await worker.scheduled({}, env);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
