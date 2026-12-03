import { DurableObject } from "cloudflare:workers";
import { StateMigration } from "#migration";
import { BeeperAccount } from "#account";
import { encodeLine, migrationKinds } from "@-/ai.leonsilicon.services.beeper-migration/wire";

export class MigrationFixture extends DurableObject {
  async verify() {
    const { sql, kv } = this.ctx.storage;
    const status = async () => ({
      mode: "off",
      generation: 1,
      device: { state: "pending", identity: { deviceId: "OFFLINE" } },
    });
    let journalChecks = 0;
    const storage = {
      kv,
      sql: {
        exec(query, ...values) {
          if (query.includes("SELECT 1 FROM sends")) journalChecks++;
          return sql.exec(query, ...values);
        },
      },
      transactionSync: (run) => this.ctx.storage.transactionSync(run),
    };
    const migration = new StateMigration(storage, {}, status);
    const now = Date.now();
    const manifest = (datasetId, kind) => ({
      version: 1,
      datasetId,
      sourceDeviceId: "OFFLINE",
      kind,
      generation: 1,
      journalHead: 0,
      chunks: [],
    });
    await migration.begin(manifest("staged", "journal"));
    await migration.begin(manifest("valid", "journal"));
    await migration.begin(manifest("promoted", "journal"));
    sql.exec("UPDATE migration_manifest SET promoted=1 WHERE dataset='promoted'");
    sql.exec(
      "UPDATE migration_deadline SET expires_at=? WHERE dataset IN ('staged','promoted')",
      now - 1,
    );
    sql.exec(`INSERT INTO migration_record VALUES
      ('staged.journal',0,0,'test plaintext'),
      ('promoted.journal',0,0,'test plaintext'),
      ('valid.journal',0,0,'test plaintext');`);
    sql.exec("INSERT INTO migration_chunk VALUES ('promoted.journal',0,5)");
    sql.exec("INSERT INTO migration_frozen VALUES ('journal','test plaintext')");
    // Completion state 2 records a deadline bounded by the snapshot's source rows.
    for (const [dataset, expiresAt, complete] of [
      ["expired", now - 1, 2],
      ["interrupted", now - 1, 0],
      ["legacy", now + 60_000, 1],
      ["fresh", now + 60_000, 2],
    ]) {
      sql.exec(
        "INSERT INTO migration_deadline VALUES ('export',?,?,?)",
        dataset,
        expiresAt,
        complete,
      );
      sql.exec(
        "INSERT INTO migration_snapshot VALUES (?,'journal',0,?)",
        dataset,
        encodeLine("test").buffer,
      );
      sql.exec(
        "INSERT INTO migration_export VALUES (?,'journal',?)",
        dataset,
        JSON.stringify(manifest(dataset, "journal")),
      );
    }
    const canRead = async (dataset) => {
      try {
        await (await migration.export("journal", dataset)).body.cancel();
        return true;
      } catch {
        return false;
      }
    };
    const before = await Promise.all(["expired", "interrupted", "legacy", "fresh"].map(canRead));
    migration.pruneRetention(now);
    const receipts = await migration.begin(manifest("promoted", "journal"));

    // A deterministic consumer validation failure must leave journal and marker intact.
    sql.exec("CREATE TABLE sends (status TEXT)");
    sql.exec("CREATE TABLE sync_round (id INTEGER)");
    sql.exec("CREATE TABLE journal (sentinel TEXT); INSERT INTO journal VALUES ('keep')");
    for (const kind of migrationKinds) await migration.begin(manifest("oversized", kind));
    for (let ordinal = 0; ordinal < 5; ordinal++)
      sql.exec(
        "INSERT INTO migration_record VALUES ('oversized.codex',0,?,?)",
        ordinal,
        JSON.stringify({ type: "row", table: "routes", row: { text: "x".repeat(900_000) } }),
      );
    let rejected = false;
    try {
      await migration.promote("oversized.journal", 1);
    } catch {
      rejected = true;
    }
    return {
      before,
      snapshots: sql.exec("SELECT dataset FROM migration_snapshot").toArray(),
      frozen: sql.exec("SELECT count(*) AS total FROM migration_frozen").one().total,
      records: sql.exec("SELECT id FROM migration_record WHERE id<>'oversized.codex'").toArray(),
      receipts,
      rejected,
      journalChecks,
      active: kv.get("migration-active") ?? null,
      journal: sql.exec("SELECT sentinel FROM journal").one().sentinel,
    };
  }
}

export class AccountRetentionFixture extends BeeperAccount {
  async seed() {
    const { kv, sql } = this.ctx.storage;
    kv.put("worker-session-v1", {
      identity: { userId: "@fixture:matrix.test", deviceId: "OFFLINE" },
      verifiedAt: 1,
    });
    await this.status();
    const now = Date.now();
    sql.exec(
      `INSERT INTO journal(seq,rev,room_id,event_id,sender,is_me,type,text,ts,received_at)
      VALUES (1,1,'!fixture:matrix.test','$expired','@fixture:matrix.test',0,'m.text','aged body',?,?)`,
      now,
      now,
    );
    sql.exec(
      `INSERT INTO sends(key,derived,room_id,kind,payload_hash,txn_id,status,created_at,updated_at)
      VALUES ('key',0,'!fixture:matrix.test','message','stable-digest','stable-txn','unknown',?,?)`,
      now,
      now,
    );
    sql.exec(
      `INSERT INTO send_attempt(key,device_id,phase,wire_payload,first_put_at)
      VALUES ('key','OFFLINE','put','aged wire body',?)`,
      now,
    );
    kv.put("migration-active", { dataset: "partial" });
    await this.env.BEEPER_ATTACHMENTS.put("inbox/verified/fixture", "aged verified bytes");
    kv.put("fixture-future-clock", now + 8 * 86_400_000);
  }

  async expire() {
    const { kv, sql } = this.ctx.storage;
    const clock = Date.now;
    Date.now = () => kv.get("fixture-future-clock");
    try {
      await this.maintainMigrationRetention();
    } finally {
      Date.now = clock;
    }
    return {
      mode: await this.mode(),
      active: kv.get("migration-active"),
      journal: sql.exec("SELECT COUNT(*) AS count FROM journal").one().count,
      receipt: sql
        .exec(
          "SELECT payload_hash, txn_id, status, wire_payload FROM sends JOIN send_attempt USING (key)",
        )
        .one(),
      attachment: Boolean(await this.env.BEEPER_ATTACHMENTS.head("inbox/verified/fixture")),
    };
  }

  testReservations(first) {
    const { kv, sql } = this.ctx.storage;
    kv.put("consumer-gates", { slack22grokbot: true });
    kv.put("writer-transfer", { generation: 1, dataset: "fixture" });
    sql.exec("UPDATE account SET mode='live', generation=1 WHERE id=1");
    const reserve = (roomId, idempotencyKey, text) => {
      try {
        this.reserveGrok({ roomId, idempotencyKey, text, expectedGeneration: 1 });
        return "allowed";
      } catch {
        return "refused";
      }
    };
    const approved = "!approved:matrix.test";
    const same = reserve(approved, "stable", "approved text");
    const results = first
      ? [same, reserve("!other:matrix.test", "other-room", "unapproved")]
      : [same, reserve(approved, "stable", "changed"), reserve(approved, "new", "over budget")];
    sql.exec("UPDATE account SET mode='off', generation=0 WHERE id=1");
    kv.delete("consumer-gates");
    kv.delete("writer-transfer");
    return results;
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return new Response("ok");
    if (path === "/seed") {
      await env.RETENTION.getByName("retention").seed();
      return Response.json(await env.RETENTION.getByName("retention").testReservations(true));
    }
    if (path === "/reservations")
      return Response.json(await env.RETENTION.getByName("retention").testReservations(false));
    if (path === "/expire")
      return Response.json(await env.RETENTION.getByName("retention").expire());
    return Response.json(await env.MIGRATION.getByName("expired-fixtures").verify());
  },
};
