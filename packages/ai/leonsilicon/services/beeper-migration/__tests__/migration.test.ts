import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { InboxAdmin } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  auditBundle,
  exportGo,
  prepareRollback,
  stageImport,
} from "@-/ai.leonsilicon.services.beeper-migration";
import {
  migrationKinds,
  overlayJournal,
  sendDisposition,
  type StateRecord,
} from "@-/ai.leonsilicon.services.beeper-migration/wire";
import { inspectBundle } from "#audit";
import { readHeader, writeKind } from "#bundle";
import { row, setupGo, setupMarkers } from "#__tests__/fixtures";

test("Go WAL snapshot, sequence and revision fidelity, all seven feed states, Grok progress and rollback", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "beeper-state-"));
  t.after(async () => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "go");
  const captured = await setupGo(source, { unknown: true, large: true });
  try {
    const output = join(temp, "archive");
    assert.ok((await stat(join(source, "state", "inbox.db-wal"))).size > 0);
    await exportGo({ source, output, generation: 3, codex: [join(source, "state", "inbox.db")] });
    const data = await inspectBundle(output, "WORKER");
    assert.equal(data.summary.journalHead, 63);
    assert.deepEqual(data.journal.get("$first"), { seq: 1, rev: 58 });
    assert.deepEqual(data.journal.get("$pending"), { seq: 2, rev: 2 });
    assert.equal(data.summary.foreignSends, 1);
    assert.equal(data.summary.statusCounts.sent, 1);
    assert.equal(data.summary.statusCounts.failed, 1);
    assert.equal(Object.keys(data.summary.feeds).length, 7);
    assert.deepEqual(data.summary.feeds.whatsapp2slack, {
      cursor: 4,
      expired: 0,
      pending: 3,
      posted: 1,
      roots: 1,
    });
    assert.equal(data.summary.grokRoutes, 1);
    const { file, manifest } = await readHeader(output, "journal");
    await file.close();
    assert.ok(manifest.chunks.length >= 2);
    const journal = await readFile(join(output, "journal.ndjson"), "utf8");
    for (const marker of [
      setupMarkers.token,
      setupMarkers.session,
      "forbidden-cursor",
      "forbidden-pickle-key",
    ]) {
      assert.ok(!journal.includes(marker));
    }
    const feed = await readFile(join(output, "feed.ndjson"), "utf8");
    assert.ok(!feed.includes(setupMarkers.settings));
    assert.ok(feed.includes("BEEPER_ROOM_IDS"));
    assert.equal((await stat(output)).mode & 0o777, 0o700);
    assert.equal((await stat(join(output, "feed.ndjson"))).mode & 0o777, 0o600);
    const report = await auditBundle({
      candidate: output,
      baseline: output,
      targetDeviceId: "WORKER",
    });
    assert.deepEqual(report.differences, {});
    assert.ok(!JSON.stringify(report).includes(setupMarkers.content));
    await assert.rejects(
      prepareRollback({
        candidate: output,
        baseline: output,
        output: join(temp, "unsafe"),
        targetDeviceId: "WORKER",
      }),
      /differs from the Go snapshot/,
    );
    const restore = join(temp, "rollback");
    await prepareRollback({
      candidate: output,
      baseline: output,
      output: restore,
      targetDeviceId: "DAEMON",
    });
    const restored = new DatabaseSync(join(restore, "state", "inbox.db"), { readOnly: true });
    try {
      const pending = restored
        .prepare("SELECT seq, rev, pending, attempts FROM journal WHERE event_id = ?")
        .get("$pending");
      assert.deepEqual({ ...pending }, { seq: 2, rev: 2, pending: 1, attempts: 4 });
      assert.equal(
        restored.prepare("SELECT status FROM sends WHERE key = ?").get("k:!test:uncertain")?.status,
        "unknown",
      );
    } finally {
      restored.close();
    }
    const state = await readFile(join(restore, "whatsapp2slack", "state.json"), "utf8");
    assert.deepEqual(Object.keys((JSON.parse(state) as { pending: object }).pending), [
      "$first",
      "$second",
      "$unknown",
    ]);
    assert.ok(state.includes("1795280000.123456"));
    assert.ok(
      (await readFile(join(restore, "slack22grokbot", "state", "grok-box.json"), "utf8")).includes(
        "1795280301000",
      ),
    );
    await assert.rejects(stat(join(restore, "state", "session.json")), { code: "ENOENT" });
  } finally {
    captured.close();
  }
});

test("corrupt bundle refuses staging before the first admin mutation", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "beeper-corrupt-"));
  t.after(async () => rm(temp, { recursive: true, force: true }));
  const dir = join(temp, "go");
  const db = await setupGo(dir);
  db.close();
  const source = join(temp, "archive");
  await exportGo({ source: dir, output: source, generation: 2 });
  const file = join(source, "journal.ndjson");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(setupMarkers.content, "modified fixture row"),
  );
  let requests = 0;
  const never = () => {
    requests++;
    throw new Error("unexpected remote call");
  };
  const port: Pick<InboxAdmin, "beginImport" | "importChunk" | "promoteImport"> = {
    beginImport: never,
    importChunk: never,
    promoteImport: never,
  };
  await assert.rejects(stageImport(port, source), /checksum mismatch/);
  assert.equal(requests, 0);
});

test("shadow keeps the canonical prefix, applies ordered edits and redactions once, and fences sends by device", async () => {
  const base = { head: 59, rows: [row("$first", { rev: 58, edited: 1 })], applied: {} };
  const changes = [
    {
      sourceEventId: "$edit",
      order: 1,
      kind: "edit",
      row: row("$first", { edited: 1, text: "shadow edit" }),
      delivery: "after-fence",
    },
    {
      sourceEventId: "$missed",
      order: 2,
      kind: "message",
      row: row("$missed"),
      delivery: "reconciled",
    },
    {
      sourceEventId: "$redaction",
      order: 3,
      kind: "redaction",
      row: row("$first", { text: "", edited: 1, redacted: 1 }),
      delivery: "after-fence",
    },
  ] as const;
  const overlay = await overlayJournal(base, changes);
  assert.deepEqual(
    overlay.rows.map(({ seq, rev, event_id: event }) => ({ seq, rev, event })),
    [
      { seq: 1, rev: 62, event: "$first" },
      { seq: 61, rev: 61, event: "$missed" },
    ],
  );
  assert.equal(overlay.head, 62);
  assert.equal(overlay.revised, 2);
  assert.equal(overlay.appended, 1);
  assert.equal((await overlayJournal(overlay, changes)).unchanged, 3);
  await assert.rejects(
    overlayJournal(base, [{ ...changes[1], delivery: "unresolved" }]),
    /requires delivery reconciliation/,
  );
  await assert.rejects(
    overlayJournal(overlay, [
      { ...changes[0], row: row("$first", { edited: 1, text: "unrelated edit" }) },
    ]),
    /Conflicting replay/,
  );
  const reservation = {
    row: { status: "unknown", origin_device_id: "DAEMON", updated_at: 2000 },
    mode: { mode: "live", generation: 8 } as const,
    expectedGeneration: 8,
    currentDeviceId: "WORKER",
    now: 2001,
    hasFrozenIntent: true,
  };
  assert.equal(sendDisposition(reservation), "parked");
  assert.equal(sendDisposition({ ...reservation, currentDeviceId: "DAEMON" }), "retry");
  assert.equal(
    sendDisposition({ ...reservation, currentDeviceId: "DAEMON", hasFrozenIntent: false }),
    "parked",
  );
  assert.equal(
    sendDisposition({ ...reservation, row: null, mode: { mode: "shadow", generation: 8 } }),
    "fenced",
  );
  assert.equal(sendDisposition({ ...reservation, row: null, expectedGeneration: 7 }), "fenced");
  assert.equal(
    sendDisposition({ ...reservation, row: { ...reservation.row, status: "sent" } }),
    "deduplicate",
  );
});

test("rollback accepts exact aged-out cutover evidence and refuses a missing row or a parked metadata scope", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "beeper-aged-cutover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = join(dir, "cutover");
  const baseline: StateRecord[] = [
    {
      type: "row",
      table: "journal",
      row: row("$aged", { seq: 1, rev: 3, received_at: Date.now() - 8 * 86_400_000 }),
    },
    { type: "row", table: "journal", row: row("$kept", { seq: 2, rev: 2 }) },
    { type: "row", table: "journal_meta", row: { key: "head", value: 3 } },
  ];
  const write = async (
    path: string,
    sourceDeviceId: string,
    journal: StateRecord[],
    holds: StateRecord[] = [],
  ) => {
    await mkdir(path);
    for (const kind of migrationKinds)
      await writeKind(
        path,
        kind,
        { datasetId: "test-bundle", sourceDeviceId, generation: 3, journalHead: 3 },
        kind === "journal" ? journal : kind === "sends" ? holds : [],
      );
  };
  const floor: StateRecord = {
    type: "row",
    table: "journal_meta",
    row: { key: "floor", value: 3 },
  };
  const eviction: StateRecord = { type: "journal-eviction", eventId: "$aged", seq: 1, rev: 3 };
  await write(old, "DAEMON", baseline);
  for (const [name, journal, holds, accepted] of [
    ["valid", [...baseline.slice(1), floor, eviction], [], true],
    ["missing", [...baseline.slice(1), floor], [], false],
    [
      "parked",
      [...baseline.slice(1), floor, eviction],
      [
        {
          type: "metadata-hold",
          path: "/_matrix/client/v3/user/%40a%3Atest/rooms/%21r%3Atest/account_data/ai.leonsilicon.linear.project",
          digest: "a".repeat(64),
        },
      ],
      false,
    ],
  ] as [string, StateRecord[], StateRecord[], boolean][]) {
    const candidate = join(dir, name);
    await write(candidate, "WORKER", journal, holds);
    const check = prepareRollback({
      candidate,
      baseline: old,
      cutover: old,
      output: join(dir, "restore"),
      targetDeviceId: "DAEMON",
      dryRun: true,
    });
    if (accepted) assert.equal((await check).journalHead, 3);
    else await assert.rejects(check);
  }
});
