import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  OutsideMonitor,
  backUp,
  excluded,
  nextBackupAt,
  setName,
  type BackupPlan,
} from "#outside-monitor";

/** The offsite store as backup-store.ts answers the host: parts checked by hash, then complete. */
function fakeStore() {
  const parts = new Map<string, Buffer>();
  const completed: Record<string, unknown>[] = [];
  const beats: unknown[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (new Headers(init?.headers).get("Authorization") !== "Bearer t0ken")
      return new Response("{}", { status: 401 });
    if (url.pathname === "/beat") {
      beats.push(JSON.parse(init?.body as string));
      return new Response('{"ok":true}');
    }
    const [, root, set, name] = url.pathname.split("/");
    assert.equal(root, "backups");
    if (init?.method === "PUT") {
      const data = Buffer.from(init.body as Uint8Array);
      const expected = new Headers(init.headers).get("X-Sha256");
      if (createHash("sha256").update(data).digest("hex") !== expected)
        return new Response('{"error":"hash"}', { status: 400 });
      parts.set(`${set}/${name}`, data);
      return new Response(JSON.stringify({ name, bytes: data.length }));
    }
    completed.push(JSON.parse(init?.body as string) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: set, complete: true }));
  }) as typeof fetch;
  /** A whole file of a set, from its parts in order. */
  const whole = (set: string, name: string) =>
    Buffer.concat(
      [...parts.entries()]
        .filter(([key]) => key.startsWith(`${set}/${name}.`))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, data]) => data),
    );
  return { fetcher, parts, completed, beats, whole };
}

test("a path is left out by a pattern on it or on a folder it is in", () => {
  const patterns = ["**/node_modules", "nanoclaw/data/*.lock", "**/.codex-shared/tmp"];
  assert.equal(excluded("nanoclaw/groups/leon/node_modules/x/index.js", patterns), true);
  assert.equal(excluded("node_modules", patterns), true);
  assert.equal(excluded("nanoclaw/data/runtime.lock", patterns), true);
  assert.equal(excluded("nanoclaw/data/sub/runtime.lock", patterns), false);
  assert.equal(excluded("nanoclaw/data/v2-sessions/ag/.codex-shared/tmp/a", patterns), true);
  assert.equal(excluded("nanoclaw/data/v2-sessions/ag/.codex-shared/sessions/a", patterns), false);
});

test("a set is named for its minute in UTC, and the daily one is due at 09:20 UTC", () => {
  assert.equal(setName(Date.UTC(2026, 11, 18, 9, 20, 41)), "2026-12-18T0920Z");
  assert.equal(nextBackupAt(Date.UTC(2026, 11, 18, 8, 0)), Date.UTC(2026, 11, 18, 9, 20));
  assert.equal(nextBackupAt(Date.UTC(2026, 11, 18, 9, 20)), Date.UTC(2026, 11, 19, 9, 20));
});

test("a backup set reaches the store in parts and unpacks to the files and consistent databases", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "leon-backup-"));
  try {
    const home = path.join(root, "home");
    mkdirSync(path.join(home, "nanoclaw/groups/leon/node_modules/pkg"), { recursive: true });
    mkdirSync(path.join(home, "nanoclaw/data"), { recursive: true });
    mkdirSync(path.join(home, ".onecli"), { recursive: true });
    // Random, so it does not compress into one part.
    const persona = randomBytes(1500).toString("hex");
    writeFileSync(path.join(home, "nanoclaw/groups/leon/AGENTS.md"), persona);
    writeFileSync(path.join(home, "nanoclaw/groups/leon/node_modules/pkg/index.js"), "rebuilt");
    writeFileSync(path.join(home, "nanoclaw/data/runtime.lock"), "1");
    writeFileSync(path.join(home, ".onecli/.env"), "KEY=1\n");
    // A database in WAL mode whose last write is still only in its -wal file.
    const db = new DatabaseSync(path.join(home, "nanoclaw/data/v2.db"));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept');");
    assert.ok(existsSync(path.join(home, "nanoclaw/data/v2.db-wal")));
    // A database its owner holds locked goes in as it lies, rather than keeping the backup waiting.
    const held = new DatabaseSync(path.join(home, "nanoclaw/groups/leon/held.db"));
    held.exec("PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE t (v); INSERT INTO t VALUES (1);");

    const plan: BackupPlan = {
      home,
      trees: ["nanoclaw/data", "nanoclaw/groups"],
      exclude: ["**/node_modules", "**/*.lock"],
      hostPaths: [".onecli", ".ssh/authorized_keys"],
    };
    const store = fakeStore();
    const now = Date.UTC(2026, 11, 18, 9, 20);
    const manifest = await backUp({
      plan,
      workDir: path.join(root, "work"),
      now,
      partBytes: 512,
      store: { url: "https://monitor.test/backups/", token: "t0ken", fetch: store.fetcher },
    });
    db.close();
    held.close();

    assert.equal(manifest.set, "2026-12-18T0920Z");
    const facts = manifest.whole as Record<string, { sqliteRefused?: string[] }>;
    assert.deepEqual(facts["databases.tar.gz"]!.sqliteRefused, ["nanoclaw/groups/leon/held.db"]);
    assert.ok(facts["databases-raw.tar.gz"], "the locked database is sent as it lies");
    assert.ok(manifest.files.length > 3, "the files went in several parts");
    assert.equal(store.completed.length, 1);
    assert.deepEqual(
      (store.completed[0]!.files as { name: string }[]).map((f) => f.name),
      manifest.files.map((f) => f.name),
    );
    assert.equal(existsSync(path.join(root, "work")), false, "the scratch files are removed");

    const out = path.join(root, "out");
    for (const name of ["files", "databases", "host"]) {
      const archive = path.join(root, `${name}.tar.gz`);
      const data = store.whole(manifest.set, `${name}.tar.gz`);
      const listed = (manifest.whole as Record<string, { sha256: string }>)[`${name}.tar.gz`]!;
      assert.equal(createHash("sha256").update(data).digest("hex"), listed.sha256);
      writeFileSync(archive, data);
      mkdirSync(path.join(out, name), { recursive: true });
      execFileSync("tar", ["-xzf", archive, "-C", path.join(out, name)]);
    }
    assert.equal(
      readFileSync(path.join(out, "files/nanoclaw/groups/leon/AGENTS.md"), "utf8"),
      persona,
    );
    assert.equal(existsSync(path.join(out, "files/nanoclaw/groups/leon/node_modules")), false);
    assert.equal(existsSync(path.join(out, "files/nanoclaw/data/runtime.lock")), false);
    assert.equal(existsSync(path.join(out, "files/nanoclaw/data/v2.db")), false);
    assert.equal(existsSync(path.join(out, "files/nanoclaw/data/v2.db-wal")), false);
    const copy = new DatabaseSync(path.join(out, "databases/nanoclaw/data/v2.db"), {
      readOnly: true,
    });
    assert.deepEqual(
      copy
        .prepare("SELECT v FROM t")
        .all()
        .map((row) => row.v),
      ["kept"],
    );
    copy.close();
    assert.equal(readFileSync(path.join(out, "host/.onecli/.env"), "utf8"), "KEY=1\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the report names the problems, a failed backup among them, and a pause", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "leon-monitor-"));
  try {
    const store = fakeStore();
    const monitor = new OutsideMonitor({
      url: "https://monitor.test",
      token: "t0ken",
      dataDir,
      log: () => {},
      problems: () => ["slack-gateway"],
      fetch: store.fetcher,
    });
    assert.equal(await monitor.report(), true);
    writeFileSync(
      path.join(dataDir, "backup.json"),
      JSON.stringify({ at: 1, ok: false, error: "x" }),
    );
    writeFileSync(path.join(dataDir, "paused"), "");
    assert.equal(await monitor.report(), true);
    assert.deepEqual(store.beats, [
      { problems: ["slack-gateway"], paused: false, unsent: null, failed: "" },
      { problems: ["slack-gateway", "backup"], paused: true, unsent: null, failed: "" },
    ]);
    const refused = new OutsideMonitor({
      url: "https://monitor.test",
      token: "wrong",
      dataDir,
      log: () => {},
      problems: () => [],
      fetch: store.fetcher,
    });
    assert.equal(await refused.report(), false);
    assert.equal((refused.status().lastBeat as { detail: string }).detail, "HTTP 401");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
