import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { BackupStore, FILE_LIMIT_BYTES, STORE_LIMIT_BYTES, type SqlStorage } from "#backup-store";
import { bytes, memorySql, sha256 } from "#fixtures";

const ORIGIN = "https://store";
const SET = "2026-12-07T0920Z";

function setup(sql: SqlStorage = memorySql()) {
  const store = new BackupStore({ storage: { sql } });
  const call = (method: string, path: string, init: RequestInit = {}) =>
    store.fetch(new Request(`${ORIGIN}${path}`, { method, ...init }));
  const put = (set: string, name: string, data: Uint8Array<ArrayBuffer>, hash = sha256(data)) =>
    call("PUT", `/backups/${set}/${name}`, {
      body: data,
      headers: { "Content-Length": String(data.length), "X-Sha256": hash },
    });
  const complete = (
    set: string,
    files: { name: string; data: Uint8Array<ArrayBuffer> }[],
    extra = {},
  ) =>
    call("POST", `/backups/${set}/complete`, {
      body: JSON.stringify({
        ...extra,
        files: files.map(({ name, data }) => ({ name, bytes: data.length, sha256: sha256(data) })),
      }),
    });
  const list = async () =>
    (
      (await (await call("GET", "/backups")).json()) as {
        sets: { id: string; bytes: number; files: number; complete: boolean }[];
      }
    ).sets;
  return { sql, store, call, put, complete, list };
}

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 7, 9, 30) });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("a file comes back as it was sent, whatever its size against the pieces", async () => {
  const { put, call } = setup();
  for (const [name, length] of [
    ["one-byte", 1],
    ["under-a-piece", 1024 * 1024 - 1],
    ["a-piece", 1024 * 1024],
    ["several", 3 * 1024 * 1024 + 4321],
  ] as const) {
    const data = bytes(length, length);
    const kept = await put(SET, name, data);
    assert.deepEqual(await kept.json(), { ok: true, bytes: length });
    const back = await call("GET", `/backups/${SET}/${name}`);
    assert.equal(back.status, 200);
    assert.equal(back.headers.get("X-Sha256"), sha256(data));
    assert.equal(back.headers.get("X-Bytes"), String(length));
    assert.equal(sha256(new Uint8Array(await back.arrayBuffer())), sha256(data));
  }
});

test("a file whose hash is wrong is refused and nothing of it is kept", async () => {
  const { put, call, list, sql } = setup();
  const data = bytes(2 * 1024 * 1024 + 5);
  const refused = await put(SET, "db.sql.gz.000", data, sha256("something else"));
  assert.equal(refused.status, 422);
  assert.equal((await call("GET", `/backups/${SET}/db.sql.gz.000`)).status, 404);
  assert.deepEqual(sql.exec("SELECT COUNT(*) AS n FROM pieces").toArray(), [{ n: 0 }]);
  assert.deepEqual(await list(), [{ id: SET, bytes: 0, files: 0, complete: false }]);
});

test("a file sent again replaces the first", async () => {
  const { put, call } = setup();
  await put(SET, "volume.tar.gz.000", bytes(1_500_000, 1));
  const second = bytes(700_000, 2);
  await put(SET, "volume.tar.gz.000", second);
  const back = await call("GET", `/backups/${SET}/volume.tar.gz.000`);
  assert.equal(sha256(new Uint8Array(await back.arrayBuffer())), sha256(second));
});

test("what is not a set, a file name or a sized body is refused", async () => {
  const { put, call } = setup();
  const data = bytes(10);
  assert.equal((await put("latest", "a", data)).status, 400);
  assert.equal((await put("2026-12-07", "a", data)).status, 400);
  assert.equal((await put(SET, ".hidden", data)).status, 404);
  assert.equal((await put(SET, "a%2Fb", data)).status, 404);
  assert.equal((await call("PUT", `/backups/${SET}/a/b`, { body: data })).status, 404);
  assert.equal((await call("PUT", `/backups/${SET}/a`)).status, 411);
  assert.equal(
    (
      await call("PUT", `/backups/${SET}/a`, {
        body: data,
        headers: { "Content-Length": "10" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call("PUT", `/backups/${SET}/a`, {
        body: data,
        headers: { "Content-Length": String(FILE_LIMIT_BYTES + 1), "X-Sha256": sha256(data) },
      })
    ).status,
    413,
  );
  assert.equal((await call("DELETE", `/backups/${SET}/a`)).status, 404);
  assert.equal((await call("DELETE", `/backups/${SET}`)).status, 404);
  assert.equal((await call("GET", "/elsewhere")).status, 404);
});

test("a body longer than it claimed is cut off at the limit", async () => {
  const { call, sql } = setup();
  const data = bytes(FILE_LIMIT_BYTES + 10);
  const refused = await call("PUT", `/backups/${SET}/big`, {
    body: data,
    headers: { "Content-Length": "100", "X-Sha256": sha256(data) },
  });
  assert.equal(refused.status, 413);
  assert.deepEqual(sql.exec("SELECT COUNT(*) AS n FROM pieces").toArray(), [{ n: 0 }]);
});

test("a full store takes no more", async () => {
  const sql = memorySql();
  const full: SqlStorage = {
    exec: (query, ...bindings) => sql.exec(query, ...bindings),
    databaseSize: STORE_LIMIT_BYTES - 5,
  };
  const { put } = setup(full);
  assert.equal((await put(SET, "a", bytes(10))).status, 507);
  assert.equal((await put(SET, "a", bytes(5))).status, 200);
});

test("completing a set checks every file against the host's list", async () => {
  const { put, complete, call, list } = setup();
  const db = { name: "db.sql.gz.000", data: bytes(1_200_000, 3) };
  const volume = { name: "volume.tar.gz.000", data: bytes(300_000, 4) };
  await put(SET, db.name, db.data);
  assert.equal((await complete(SET, [db, volume])).status, 409);
  assert.equal((await complete(SET, [])).status, 400);
  assert.equal((await call("POST", `/backups/${SET}/complete`, { body: "not json" })).status, 400);
  await put(SET, volume.name, volume.data);
  assert.equal((await complete(SET, [db, { ...volume, data: bytes(300_000, 5) }])).status, 409);
  // A file from an earlier try that the list does not name is dropped.
  await put(SET, "stray.000", bytes(2_000_000, 6));

  const done = await complete(SET, [db, volume], { host: "paperclip" });
  assert.deepEqual(await done.json(), {
    ok: true,
    id: SET,
    bytes: 1_500_000,
    sets: 1,
    removed: [],
  });
  assert.deepEqual(await list(), [{ id: SET, bytes: 1_500_000, files: 2, complete: true }]);
  assert.equal((await call("GET", `/backups/${SET}/stray.000`)).status, 404);

  const set = (await (await call("GET", `/backups/${SET}`)).json()) as {
    complete: boolean;
    files: { name: string }[];
    manifest: { host: string };
  };
  assert.equal(set.complete, true);
  assert.deepEqual(
    set.files.map(({ name }) => name),
    [db.name, volume.name],
  );
  assert.equal(set.manifest.host, "paperclip");
  // A complete set takes no more files.
  assert.equal((await put(SET, "late.000", bytes(10))).status, 409);
  assert.equal((await call("GET", "/backups/2026-12-01T0920Z")).status, 404);
});

test("completing a set removes the sets that are too old, with their pieces", async () => {
  const { put, complete, list, sql } = setup();
  const file = { name: "db.sql.gz.000", data: bytes(1_100_000, 7) };
  const days = ["2026-11-20", "2026-11-21", "2026-11-30", "2026-12-05", "2026-12-06", "2026-12-07"];
  let last: Response | undefined;
  for (const day of days) {
    await put(`${day}T0920Z`, file.name, file.data);
    last = await complete(`${day}T0920Z`, [file]);
  }
  const body = (await last?.json()) as { removed: string[]; sets: number };
  assert.deepEqual(body.removed, []);
  assert.deepEqual(
    (await list()).map(({ id }) => id),
    ["2026-12-07T0920Z", "2026-12-06T0920Z", "2026-12-05T0920Z", "2026-11-30T0920Z"],
  );
  assert.deepEqual(sql.exec("SELECT COUNT(DISTINCT set_id) AS n FROM pieces").toArray(), [
    { n: 4 },
  ]);
});

test("two uploads of one file at once do not mix", async () => {
  const { store, call } = setup();
  const data = bytes(1_500_000, 8);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(data.subarray(0, 100));
      await gate;
      controller.enqueue(data.subarray(100));
      controller.close();
    },
  });
  const headers = { "Content-Length": String(data.length), "X-Sha256": sha256(data) };
  const first = store.fetch(
    new Request(`${ORIGIN}/backups/${SET}/a`, {
      method: "PUT",
      body: slow,
      headers,
      duplex: "half",
    } as RequestInit),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await call("PUT", `/backups/${SET}/a`, { body: data, headers })).status, 409);
  release();
  assert.equal((await first).status, 200);
  const back = await call("GET", `/backups/${SET}/a`);
  assert.equal(sha256(new Uint8Array(await back.arrayBuffer())), sha256(data));
});
