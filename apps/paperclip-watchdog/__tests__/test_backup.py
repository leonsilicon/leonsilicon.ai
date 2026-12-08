"""The daily offsite backup: what goes into a set, and how it reaches the store."""

import gzip
import hashlib
import http.server
import io
import json
import os
import socket
import sqlite3
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import backup  # noqa: E402
from backup import BACKUP_DEFAULTS, BackupError, Store, back_up, excluded, newest_dump, store_from  # noqa: E402
from watchdog import DEFAULT_CONFIG  # noqa: E402

NOW = 1_796_635_200.0  # 2026-12-07T09:20:00Z


class Clock:
    """`time` as backup.py alone sees it: its waits are written down and skipped, the rest is real.

    Replacing `time.sleep` itself replaces it for the whole process. Python waits for a subprocess
    with a timeout by sleeping in steps of up to 0.05 s, so those steps were written down as well,
    and without a real sleep they span as fast as the processor went: 4,629 of them on a slow
    runner, where the test expected the two waits of the backup (2026-12-08).
    """

    def __init__(self, sleeps: list):
        self.sleep = sleeps.append

    def __getattr__(self, name: str):
        return getattr(time, name)


class Patterns(unittest.TestCase):
    def test_a_pattern_matches_part_for_part(self):
        patterns = ["instances/*/db", ".cache", "**/.venv", "leon-plugin/*-deploy-*", "orca-device/tailscale/bin"]
        for path in [
            "instances/default/db",
            ".cache",
            "kvm-pilot/.venv",
            "a/b/c/.venv",
            ".venv",
            "leon-plugin/gmail-deploy-20261204-2",
            "orca-device/tailscale/bin",
        ]:
            self.assertTrue(excluded(path, patterns), path)
        for path in [
            "instances/default/companies/x/db",
            "instances/default/dbs",
            "instances/db",
            "beeperd/.cache",
            "kvm-pilot/.venv2",
            "leon-plugin/env",
            "orca-device/tailscale/state",
            "orca-device/tailscale",
        ]:
            self.assertFalse(excluded(path, patterns), path)


class FakeStore(http.server.BaseHTTPRequestHandler):
    """Takes parts as backup-store.ts does: the hash must match, and a set is completed once."""

    def do_PUT(self):
        test = self.server.test
        data = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        test.requests.append(("PUT", self.path, self.headers.get("Authorization")))
        if test.failures and test.failures.pop(0):
            return self.answer(502, {"error": "bad gateway"})
        if test.refuse:
            return self.answer(test.refuse, {"error": "the store is full"})
        if hashlib.sha256(data).hexdigest() != self.headers.get("X-Sha256"):
            return self.answer(422, {"error": "what arrived does not have that hash"})
        test.stored[self.path] = data
        self.answer(200, {"ok": True, "bytes": len(data)})

    def do_POST(self):
        test = self.server.test
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        test.requests.append(("POST", self.path, self.headers.get("Authorization")))
        test.manifests[self.path] = json.loads(body)
        self.answer(200, {"ok": True, "sets": 1, "removed": []})

    def answer(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def log_message(self, *args):
        pass


class Backup(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        self.volume = root / "volume"
        self.hostfiles = root / "host"
        self.requests, self.stored, self.manifests = [], {}, {}
        self.failures, self.refuse = [], 0

        def write(relative, data=b"x"):
            path = self.volume / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data if isinstance(data, bytes) else data.encode())
            return path

        self.write = write
        write("instances/default/secrets/master.key", "the master key")
        write("instances/default/db/base/1", b"live database" * 1000)
        write("instances/default/companies/c/db/notes.txt", "a folder named db further down")
        write("leon-plugin/env", "SLACK_BOT_TOKEN=xoxb-1\n")
        write("leon-plugin/gmail-deploy-20261204-2/worker.js", b"old bundle" * 5000)
        write("leon-plugin/plugin-installs/20261207T170042836Z/worker.js", b"kept bundle" * 5000)
        write("leon-plugin/plugin-installs/current.json", '{"workerSha256": "abc"}')
        write("kvm-pilot/.venv/bin/python", b"python" * 5000)
        write("kvm-pilot/src/serve.py", "print('serve')")
        write(".cache/uv/archive", b"cache" * 5000)
        write("beeperd/bin/beeperd", b"binary" * 5000)
        write("beeperd/state/session.json", "{}")
        os.symlink("session.json", self.volume / "beeperd/state/current")
        # A dump that reads to its end, and a newer one that is still being written.
        dumps = self.volume / "instances/default/data/backups"
        dumps.mkdir(parents=True)
        self.dump = gzip.compress(os.urandom(700_000))
        (dumps / "paperclip-20261207-030800.sql.gz").write_bytes(self.dump)
        os.utime(dumps / "paperclip-20261207-030800.sql.gz", (NOW - 3600, NOW - 3600))
        (dumps / "paperclip-20261207-040800.sql.gz").write_bytes(gzip.compress(b"half" * 90000)[:-40])
        os.utime(dumps / "paperclip-20261207-040800.sql.gz", (NOW - 60, NOW - 60))
        # A SQLite database in use: its newest rows are only in the write-ahead log.
        database = self.volume / "leon-plugin/slack-gateway.db"
        self.live = sqlite3.connect(database)
        self.live.execute("PRAGMA journal_mode=WAL")
        self.live.execute("PRAGMA wal_autocheckpoint=0")
        self.live.execute("CREATE TABLE seen (ts TEXT)")
        self.live.executemany("INSERT INTO seen VALUES (?)", [(str(n),) for n in range(500)])
        self.live.commit()
        # A database a daemon keeps only as a lock, and holds for as long as it runs.
        (self.volume / "orca-device/state").mkdir(parents=True)
        self.lock = sqlite3.connect(self.volume / "orca-device/state/link.lock", isolation_level=None)
        self.lock.execute("CREATE TABLE holder (pid INTEGER)")
        self.lock.execute("BEGIN EXCLUSIVE")
        # A socket, as the daemons leave in their state folders.
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.bind(str(self.volume / "beeperd/state/daemon.sock"))

        (self.hostfiles / "systemd").mkdir(parents=True)
        (self.hostfiles / "systemd/beeperd.service").write_text("[Service]\n")
        (self.hostfiles / "authorized_keys").write_text("ssh-ed25519 AAAA\n")

        self.server = http.server.HTTPServer(("127.0.0.1", 0), FakeStore)
        self.server.test = self
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.store = Store(f"http://127.0.0.1:{self.server.server_address[1]}/backups", "secret")
        self.config = {
            **DEFAULT_CONFIG,
            **BACKUP_DEFAULTS,
            "volume": str(self.volume),
            "tokenFile": "/nonexistent/token",
            "backupWorkDir": str(root / "work"),
            "backupHostPaths": [
                str(self.hostfiles / "systemd"),
                str(self.hostfiles / "authorized_keys"),
                str(self.hostfiles / "missing"),
            ],
            "backupPartBytes": 300_000,
        }
        self.sleeps = []
        backup.time = Clock(self.sleeps)

    def tearDown(self):
        backup.time = time
        self.live.close()
        self.lock.close()
        self.socket.close()
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def whole(self, name):
        """A file of the set, put back together from its parts in the store."""
        keys = sorted(key for key in self.stored if key.startswith(f"/backups/2026-12-07T0920Z/{name}."))
        return b"".join(self.stored[key] for key in keys)

    def test_a_set_holds_the_dump_the_volume_and_the_host_files(self):
        manifest = back_up(self.config, self.store, NOW)

        self.assertEqual(manifest["set"], "2026-12-07T0920Z")
        self.assertEqual(self.whole("db.sql.gz"), self.dump)
        self.assertEqual(manifest["whole"]["db.sql.gz"]["source"], "paperclip-20261207-030800.sql.gz")
        self.assertEqual(manifest["whole"]["db.sql.gz"]["written"], "2026-12-07T08:20:00Z")
        # 700 KB of dump in parts of 300 KB.
        self.assertEqual(
            [part["name"] for part in manifest["files"] if part["name"].startswith("db")],
            ["db.sql.gz.000", "db.sql.gz.001", "db.sql.gz.002"],
        )
        for name, facts in manifest["whole"].items():
            data = self.whole(name)
            self.assertEqual(len(data), facts["bytes"], name)
            self.assertEqual(hashlib.sha256(data).hexdigest(), facts["sha256"], name)
        self.assertEqual(manifest["bytes"], sum(part["bytes"] for part in manifest["files"]))
        self.assertTrue(all(auth == "Bearer secret" for _, _, auth in self.requests))
        self.assertEqual(self.requests[-1][:2], ("POST", "/backups/2026-12-07T0920Z/complete"))
        sent = self.manifests["/backups/2026-12-07T0920Z/complete"]
        self.assertEqual(sent["files"], manifest["files"])

        volume = tarfile.open(fileobj=io.BytesIO(self.whole("volume.tar.gz")))
        names = set(volume.getnames())
        for kept in [
            "instances/default/secrets/master.key",
            "instances/default/companies/c/db/notes.txt",
            "leon-plugin/env",
            "leon-plugin/slack-gateway.db",
            "leon-plugin/plugin-installs/current.json",
            "kvm-pilot/src/serve.py",
            "beeperd/state/session.json",
            "beeperd/state/current",
        ]:
            self.assertIn(kept, names)
        for left_out in [
            "instances/default/db",
            "instances/default/db/base/1",
            "instances/default/data/backups",
            "leon-plugin/gmail-deploy-20261204-2",
            "leon-plugin/plugin-installs/20261207T170042836Z",
            "kvm-pilot/.venv",
            ".cache",
            "beeperd/bin",
            "beeperd/state/daemon.sock",
            "leon-plugin/slack-gateway.db-wal",
            "leon-plugin/slack-gateway.db-shm",
        ]:
            self.assertNotIn(left_out, names)
        self.assertEqual(volume.extractfile("instances/default/secrets/master.key").read(), b"the master key")
        self.assertEqual(volume.getmember("beeperd/state/current").linkname, "session.json")
        self.assertEqual(
            volume.getmember("leon-plugin/env").mode, (self.volume / "leon-plugin/env").stat().st_mode & 0o7777
        )

        # The copy of the database in use is whole, with the rows that were only in its log.
        copy = Path(self.dir.name) / "copy.db"
        copy.write_bytes(volume.extractfile("leon-plugin/slack-gateway.db").read())
        restored = sqlite3.connect(copy)
        self.assertEqual(restored.execute("SELECT COUNT(*) FROM seen").fetchone(), (500,))
        self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        restored.close()
        self.assertEqual(manifest["whole"]["volume.tar.gz"]["sqliteSnapshots"], ["leon-plugin/slack-gateway.db"])
        self.assertEqual(manifest["whole"]["volume.tar.gz"]["sqliteTakenRaw"], [])
        # The lock is taken as the file it is, without waiting for its holder.
        self.assertIn("orca-device/state/link.lock", names)

        host = tarfile.open(fileobj=io.BytesIO(self.whole("host.tar.gz")))
        base = str(self.hostfiles).lstrip("/")
        self.assertIn(f"{base}/systemd/beeperd.service", host.getnames())
        self.assertIn(f"{base}/authorized_keys", host.getnames())
        self.assertEqual(len(manifest["whole"]["host.tar.gz"]["paths"]), 2)
        # Nothing of it stays on the host.
        self.assertFalse(os.path.exists(self.config["backupWorkDir"]))

    def test_a_dry_run_makes_the_files_and_sends_nothing(self):
        manifest = back_up(self.config, None, NOW)
        self.assertEqual(self.requests, [])
        self.assertEqual(manifest["files"], [])
        self.assertGreater(manifest["whole"]["volume.tar.gz"]["entries"], 10)

    def test_a_part_the_store_fails_to_take_is_sent_again(self):
        self.failures = [True, True, False]
        back_up(self.config, self.store, NOW)
        self.assertEqual(self.whole("db.sql.gz"), self.dump)
        self.assertEqual(self.sleeps, [5, 10])

    def test_a_full_store_ends_the_backup_with_its_reason_and_no_complete_set(self):
        self.refuse = 507
        with self.assertRaises(BackupError) as raised:
            back_up(self.config, self.store, NOW)
        self.assertIn("HTTP 507", str(raised.exception))
        self.assertIn("the store is full", str(raised.exception))
        self.assertEqual(self.manifests, {})
        self.assertEqual(len(self.requests), 1)
        self.assertFalse(os.path.exists(self.config["backupWorkDir"]))

    def test_a_set_that_is_too_large_is_not_sent_and_names_what_is_large(self):
        self.write("muse-gadget/recording.bin", os.urandom(400_000))
        with self.assertRaises(BackupError) as raised:
            back_up({**self.config, "backupMaxBytes": 900_000}, self.store, NOW)
        self.assertIn("over the limit", str(raised.exception))
        self.assertIn("muse-gadget/recording.bin (0.4 MB)", str(raised.exception))
        self.assertEqual(self.requests, [])

    def test_without_a_whole_dump_or_a_volume_nothing_is_sent(self):
        for dump in (self.volume / "instances/default/data/backups").iterdir():
            dump.write_bytes(b"not gzip")
        with self.assertRaises(BackupError) as raised:
            back_up(self.config, self.store, NOW)
        self.assertIn("no database dump", str(raised.exception))
        with self.assertRaises(BackupError):
            back_up({**self.config, "volume": str(self.volume / "missing")}, self.store, NOW)
        self.assertEqual(self.requests, [])

    def test_the_newest_whole_dump_is_chosen(self):
        path, written = newest_dump(str(self.volume / "instances/default/data/backups"))
        self.assertEqual(os.path.basename(path), "paperclip-20261207-030800.sql.gz")
        self.assertEqual(written, NOW - 3600)
        self.assertIsNone(newest_dump(str(self.volume / "missing")))

    def test_the_store_is_beside_the_address_the_host_reports_to(self):
        store = store_from(
            {
                "PAPERCLIP_WATCHDOG_HEARTBEAT_URL": "https://monitor.example/beat",
                "PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN": "secret",
            }
        )
        self.assertEqual((store.url, store.token), ("https://monitor.example/backups", "secret"))
        self.assertIsNone(store_from({}))
        self.assertIsNone(store_from({"PAPERCLIP_WATCHDOG_HEARTBEAT_URL": "https://monitor.example/beat"}))


if __name__ == "__main__":
    unittest.main()
