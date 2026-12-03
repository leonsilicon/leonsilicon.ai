import type { ExportKind, ImportManifest } from "@-/ai.leonsilicon.services.beeper-contracts";
import {
  decodeManifest,
  decodeRecords,
  encodeLine,
  maxChunkBytes,
  maxHeaderBytes,
  migrationKinds,
  overlayJournal,
  sha256,
} from "@-/ai.leonsilicon.services.beeper-migration/wire";

interface FixtureEnv {
  IMPORTS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

interface FixtureState {
  storage: {
    sql: {
      exec<T>(
        query: string,
        ...bindings: (string | number | ArrayBuffer)[]
      ): { one(): T; toArray(): T[] };
    };
  };
}

const denied = () => new Response(null, { status: 409 });

export class ImportFixture {
  readonly #ctx: FixtureState;

  constructor(ctx: FixtureState) {
    this.#ctx = ctx;
    ctx.storage.sql
      .exec(`CREATE TABLE IF NOT EXISTS manifests (kind TEXT PRIMARY KEY, manifest TEXT);
      CREATE TABLE IF NOT EXISTS chunks (kind TEXT, idx INTEGER, body BLOB, PRIMARY KEY(kind, idx));
      CREATE TABLE IF NOT EXISTS promoted (dataset TEXT PRIMARY KEY, head INTEGER, overlay BLOB);
      CREATE TABLE IF NOT EXISTS control (fenced INTEGER);
      INSERT INTO control SELECT 0 WHERE NOT EXISTS (SELECT * FROM control);`);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, admin, action, rawKind, sub, index] = url.pathname.split("/");
    if (admin !== "admin" || request.headers.get("authorization") !== "Bearer fake-fixture") {
      return new Response(null, { status: 401 });
    }
    const { sql } = this.#ctx.storage;
    if (action === "fixture-fence") {
      sql.exec("UPDATE control SET fenced = 1");
      return Response.json({ fenced: true });
    }
    if (action === "import" && !rawKind && request.method === "POST") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > maxHeaderBytes) return denied();
      const manifest = decodeManifest(bytes);
      const payload = JSON.stringify(manifest);
      const saved = sql
        .exec<{ manifest: string }>("SELECT manifest FROM manifests WHERE kind = ?", manifest.kind)
        .toArray()[0];
      if (saved && saved.manifest !== payload) return denied();
      sql.exec("INSERT OR IGNORE INTO manifests VALUES (?, ?)", manifest.kind, payload);
      return this.receipt(manifest);
    }
    const kind = rawKind as ExportKind;
    if (!migrationKinds.includes(kind)) return denied();
    const saved = sql
      .exec<{ manifest: string }>("SELECT manifest FROM manifests WHERE kind = ?", kind)
      .toArray()[0];
    if (!saved) return denied();
    const manifest = JSON.parse(saved.manifest) as ImportManifest;
    if (action === "import" && sub === "chunks" && request.method === "PUT") {
      const expected = manifest.chunks[Number(index)];
      const body = await request.arrayBuffer();
      if (
        !expected ||
        body.byteLength > maxChunkBytes ||
        body.byteLength !== expected.bytes ||
        (await sha256(new Uint8Array(body))) !== expected.sha256
      )
        return denied();
      decodeRecords(new Uint8Array(body), kind);
      sql.exec("INSERT OR IGNORE INTO chunks VALUES (?, ?, ?)", kind, expected.index, body);
      return this.receipt(manifest);
    }
    if (action === "import" && sub === "promote" && kind === "journal") {
      const { expectedGeneration } = (await request.json()) as { expectedGeneration: number };
      if (
        expectedGeneration !== manifest.generation ||
        sql.exec<{ fenced: number }>("SELECT fenced FROM control").one().fenced !== 1
      )
        return denied();
      const rows = sql
        .exec<{ manifest: string; received: number }>(
          "SELECT manifest, (SELECT count(*) FROM chunks WHERE chunks.kind = manifests.kind) AS received FROM manifests",
        )
        .toArray();
      if (
        rows.length !== migrationKinds.length ||
        rows.some((row) => {
          const item = JSON.parse(row.manifest) as ImportManifest;
          return (
            item.datasetId !== manifest.datasetId ||
            item.journalHead !== manifest.journalHead ||
            item.generation !== expectedGeneration ||
            row.received !== item.chunks.length
          );
        })
      )
        return denied();
      const journal = sql
        .exec<{ body: ArrayBuffer }>("SELECT body FROM chunks WHERE kind = 'journal' ORDER BY idx")
        .toArray()
        .flatMap(({ body }) => decodeRecords(new Uint8Array(body), kind))
        .flatMap((record) =>
          record.type === "row" && record.table === "journal" ? [record.row] : [],
        );
      const first = journal.find((row) => row.event_id === "$first");
      if (!first) return denied();
      const shadow = await overlayJournal(
        { head: manifest.journalHead, rows: journal, applied: {} },
        [
          {
            sourceEventId: "$workerd-shadow",
            order: 1,
            kind: "message",
            delivery: "after-fence",
            row: { ...first, event_id: "$workerd-shadow", edited: 0, text: "shadow fixture" },
          },
        ],
      );
      const appended = shadow.rows.find((row) => row.event_id === "$workerd-shadow")!;
      const overlay = encodeLine({ type: "row", table: "journal", row: appended });
      sql.exec(
        "INSERT OR IGNORE INTO promoted VALUES (?, ?, ?)",
        manifest.datasetId,
        shadow.head,
        overlay.buffer,
      );
      return this.receipt(manifest);
    }
    if (action === "export" && request.method === "GET") {
      const dataset = url.searchParams.get("datasetId");
      if (kind !== "journal" && dataset !== manifest.datasetId) return denied();
      const promoted = sql
        .exec<{ head: number; overlay: ArrayBuffer }>(
          "SELECT head, overlay FROM promoted WHERE dataset = ?",
          manifest.datasetId,
        )
        .toArray()[0];
      if (!promoted) return denied();
      let body = sql
        .exec<{ body: ArrayBuffer }>("SELECT body FROM chunks WHERE kind = ? ORDER BY idx", kind)
        .toArray()
        .map(({ body }) => new Uint8Array(body));
      if (kind === "journal") {
        body = body.map((bytes) => {
          const records = decodeRecords(bytes, kind);
          for (const record of records) {
            if (
              record.type === "row" &&
              record.table === "journal_meta" &&
              record.row.key === "head"
            )
              record.row.value = promoted.head;
          }
          return new TextEncoder().encode(
            records.map((record) => JSON.stringify(record) + "\n").join(""),
          );
        });
        body.push(new Uint8Array(promoted.overlay));
      }
      const chunks = await Promise.all(
        body.map(async (bytes, i) => ({
          index: i,
          bytes: bytes.length,
          sha256: await sha256(bytes),
        })),
      );
      const header = encodeLine({
        ...manifest,
        sourceDeviceId: "WORKER",
        journalHead: promoted.head,
        chunks,
      });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(header.subarray(0, 7));
            controller.enqueue(header.subarray(7));
            for (const bytes of body) {
              controller.enqueue(bytes.subarray(0, 15));
              controller.enqueue(bytes.subarray(15));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    }
    return denied();
  }

  private receipt(manifest: ImportManifest) {
    const { sql } = this.#ctx.storage;
    const received = sql
      .exec<{ idx: number }>("SELECT idx FROM chunks WHERE kind = ? ORDER BY idx", manifest.kind)
      .toArray()
      .map(({ idx }) => idx);
    const state = sql
      .exec("SELECT head FROM promoted WHERE dataset = ?", manifest.datasetId)
      .toArray().length
      ? "promoted"
      : received.length === manifest.chunks.length
        ? "validated"
        : "staged";
    return Response.json({ id: manifest.kind, received, state });
  }
}

export default {
  fetch(request: Request, env: FixtureEnv) {
    if (new URL(request.url).pathname === "/healthz") return new Response(null, { status: 204 });
    return env.IMPORTS.get(env.IMPORTS.idFromName("migration")).fetch(request);
  },
};
