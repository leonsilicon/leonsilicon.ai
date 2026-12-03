import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { InboxAdmin, ImportStatus } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  createWorkerdHarness,
  dropReply,
  type WorkerdInstance,
} from "@-/ai.leonsilicon.testing.beeper-integrations";
import {
  auditBundle,
  exportGo,
  exportWorker,
  prepareRollback,
  promoteBundle,
  stageImport,
} from "@-/ai.leonsilicon.services.beeper-migration";
import { inspectBundle } from "#audit";
import { row, setupGo } from "#__tests__/fixtures";

function port(instance: WorkerdInstance, loseFirstChunk = false) {
  let uploads = 0;
  async function request(path: string, method: string, body?: BodyInit) {
    const response = await instance.fetch(new URL(`/admin/${path}`, instance.origin), {
      method,
      body,
      headers: { authorization: "Bearer fake-fixture" },
    });
    if (!response.ok) throw new Error(`Fixture rejected request (${response.status})`);
    return response;
  }
  async function result(path: string, method: string, body: BodyInit) {
    return (await (await request(path, method, body)).json()) as ImportStatus;
  }
  const admin: Pick<InboxAdmin, "beginImport" | "importChunk" | "promoteImport"> & {
    export(
      kind: Parameters<InboxAdmin["export"]>[0],
      datasetId?: string,
    ): ReturnType<InboxAdmin["export"]>;
  } = {
    beginImport: (manifest) => result("import", "POST", JSON.stringify(manifest)),
    async importChunk(id, index, stream) {
      uploads++;
      const bytes = await new Response(stream).arrayBuffer();
      const response = await result(`import/${id}/chunks/${index}`, "PUT", bytes);
      if (loseFirstChunk && uploads === 1) return dropReply();
      return response;
    },
    promoteImport: (id, expectedGeneration) =>
      result(`import/${id}/promote`, "POST", JSON.stringify({ expectedGeneration })),
    async export(kind, datasetId) {
      const query = datasetId === undefined ? "" : `?datasetId=${encodeURIComponent(datasetId)}`;
      return (await request(`export/${kind}${query}`, "GET")).body!;
    },
  };
  return { admin, request, uploads: () => uploads };
}

test(
  "real workerd resumes an acknowledged chunk after eviction and reverse-exports the promoted shadow tail",
  { timeout: 155_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "beeper-cutover-"));
    t.after(async () => rm(temp, { recursive: true, force: true }));
    const harness = await createWorkerdHarness();
    t.after(() => harness.close());
    const go = join(temp, "go");
    const db = await setupGo(go);
    db.close();
    const baseline = join(temp, "baseline");
    await exportGo({ source: go, output: baseline, generation: 3 });
    const config = fileURLToPath(new URL("workerd.jsonc", import.meta.url));
    const options = { configs: [config], readyTimeoutMs: 60_000 };
    const first = await harness.start(options);
    const dropped = port(first, true);
    await assert.rejects(stageImport(dropped.admin, baseline), /injected connection loss/);
    assert.equal(dropped.uploads(), 1);
    await first.stop();

    const second = await harness.start(options);
    const transport = port(second);
    const imports = await stageImport(transport.admin, baseline);
    assert.equal(imports.length, 6);
    assert.equal(transport.uploads(), 4);
    await assert.rejects(promoteBundle(transport.admin, baseline, 3), /409/);
    assert.equal(transport.uploads(), 4);
    await transport.request("fixture-fence", "PUT");
    await assert.rejects(promoteBundle(transport.admin, baseline, 2), /another target generation/);
    assert.deepEqual(await promoteBundle(transport.admin, baseline, 3), {
      id: "journal",
      state: "promoted",
    });
    assert.deepEqual(await promoteBundle(transport.admin, baseline, 3), {
      id: "journal",
      state: "promoted",
    });
    await second.stop();

    const third = await harness.start({ configs: [config] });
    const reverse = join(temp, "reverse");
    const manifest = await exportWorker(port(third).admin, reverse);
    assert.equal(manifest.journalHead, 60);
    const report = await auditBundle({ candidate: reverse, baseline, targetDeviceId: "DAEMON" });
    assert.deepEqual(report.differences, { journal: { added: 1, changed: 1, removed: 0 } });
    const inspection = await inspectBundle(reverse);
    assert.deepEqual(inspection.journal.get("$first"), { seq: 1, rev: 58 });
    assert.deepEqual(inspection.journal.get("$workerd-shadow"), { seq: 60, rev: 60 });
    const old = new DatabaseSync(join(go, "state", "inbox.db"));
    try {
      const insert = old.prepare("INSERT INTO journal VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      insert.run(
        ...(Object.values(row("$old-only", { seq: 60, rev: 60 })) as (number | string | null)[]),
      );
      insert.run(
        ...(Object.values(row("$workerd-shadow", { seq: 61, rev: 61, text: "shadow fixture" })) as (
          | number
          | string
          | null
        )[]),
      );
      old.prepare("UPDATE journal_meta SET value = 61 WHERE key = ?").run("head");
    } finally {
      old.close();
    }
    const finalOld = join(temp, "old-fenced");
    await exportGo({ source: go, output: finalOld, generation: 4 });
    const restore = join(temp, "restore");
    const rollback = {
      candidate: reverse,
      baseline: finalOld,
      cutover: baseline,
      output: restore,
      targetDeviceId: "DAEMON",
    };
    const dryRun = await prepareRollback({ ...rollback, dryRun: true });
    assert.equal(dryRun.journalHead, 61);
    assert.equal(dryRun.appended, 1);
    assert.equal(dryRun.remapped, 1);
    await assert.rejects(stat(restore), { code: "ENOENT" });
    assert.deepEqual(await prepareRollback(rollback), dryRun);
    const restored = new DatabaseSync(join(restore, "state", "inbox.db"), { readOnly: true });
    try {
      assert.deepEqual(
        restored
          .prepare("SELECT event_id, seq, rev FROM journal WHERE seq >= 60 ORDER BY seq")
          .all()
          .map((entry) => ({ ...entry })),
        [
          { event_id: "$workerd-shadow", seq: 60, rev: 60 },
          { event_id: "$old-only", seq: 61, rev: 61 },
        ],
      );
    } finally {
      restored.close();
    }
  },
);
