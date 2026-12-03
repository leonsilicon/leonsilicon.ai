import { DurableObject } from "cloudflare:workers";
import { StateMigration } from "#migration";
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
    for (const [dataset, expiresAt, complete] of [
      ["expired", now - 1, 1],
      ["interrupted", now - 1, 0],
      ["fresh", now + 60_000, 1],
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
    const before = await Promise.all(["expired", "interrupted", "fresh"].map(canRead));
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

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/healthz") return new Response("ok");
    return Response.json(await env.MIGRATION.getByName("expired-fixtures").verify());
  },
};
