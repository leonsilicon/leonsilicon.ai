#!/usr/bin/env python3
"""Sends a copy of what Paperclip cannot be rebuilt without to the offsite store, once a day.

A set of three files goes to the outside monitor's /backups (backup-store.ts), in parts:

  db.sql.gz      the newest database dump Paperclip wrote itself (one every three hours)
  volume.tar.gz  Paperclip's volume, without the live database, the dumps, and the programs and
                 caches that each component's deploy script puts back. SQLite databases in it are
                 copied through SQLite, so each is a consistent snapshot.
  host.tar.gz    what the host adds: the systemd units, the watchdog's settings, the Docker Compose
                 files, the SSH keys and the Tailscale state

The store checks each part's hash and removes old sets when a new one is complete. This host can
add files and cannot read them back. README.md has the way to restore.

Standard library only, like watchdog.py, whose settings and helpers it shares.
"""

from __future__ import annotations

import argparse
import fnmatch
import gzip
import hashlib
import io
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from watchdog import DEFAULT_CONFIG, Host, load_json, read_env_file, run, save_json

BACKUP_DEFAULTS: dict[str, Any] = {
    "backupWorkDir": "/var/lib/paperclip-watchdog/backup-work",
    # Left out of volume.tar.gz, as patterns on paths in the volume. Each part of a pattern matches
    # one part of the path, and a pattern that starts with **/ matches at any depth.
    "backupExclude": [
        # The live database, whose dump goes instead, and the dumps, whose newest goes.
        "instances/*/db",
        "instances/*/data/backups",
        # Programs and caches. Each component's deploy script puts them back.
        ".cache",
        ".local/bin",
        ".codex/tmp",
        "**/.venv",
        "**/node_modules",
        "**/__pycache__",
        "muse-gadget/sdk",
        "muse-gadget/bin",
        "beeperd/bin",
        "beeperd/releases",
        "orca-device/runtimes",
        "orca-device/releases",
        "orca-device/bundle",
        "orca-device/bundle.prev",
        "orca-device/tailscale/bin",
        "leon-plugin/*-deploy-*",
        # The bundles the installer keeps to go back to. Its record of the one in use stays, since
        # the watchdog compares the plugin with it.
        "leon-plugin/plugin-installs/2*",
    ],
    # What host.tar.gz holds. A path that does not exist is skipped.
    "backupHostPaths": [
        "/etc/systemd/system",
        "/etc/paperclip-watchdog",
        "/opt/paperclip-watchdog",
        "/docker",
        "/root/.ssh/authorized_keys",
        "/etc/ssh/sshd_config",
        "/etc/ssh/sshd_config.d",
        "/var/lib/tailscale",
        "/etc/docker/daemon.json",
        "/etc/cron.d",
        "/var/spool/cron/crontabs",
        "/etc/sysctl.d",
        "/etc/apt/sources.list.d",
        "/etc/apt/apt.conf.d",
        "/etc/needrestart/conf.d",
        "/etc/chrony/conf.d",
    ],
    "backupPartBytes": 16 * 1024 * 1024,
    # A set larger than this is not sent: something large and new is in the volume, and the
    # store would fill. The error names the largest entries.
    "backupMaxBytes": 600 * 1024 * 1024,
}

SQLITE_MAGIC = b"SQLite format 3\x00"
SQLITE_SIDE_FILES = ("-wal", "-shm", "-journal")
# A file this small is read whole before it goes into the archive, so one that changes meanwhile
# cannot break the archive. A larger one is copied first.
IN_MEMORY_BYTES = 32 * 1024 * 1024

# Runs as root, as the backup does: the databases lie under /var/lib/docker, which only root can
# enter, so their owner cannot reach them from the host. SQLite may create the -shm and -wal files
# beside a database it opens, and as root it gives them to the database's owner. A file left to
# root there would lock the owner out of its own database, so own_side_files checks that after.
SQLITE_SNAPSHOT = """
import os, sqlite3, sys, tempfile, urllib.parse
handle, path = tempfile.mkstemp(suffix=".db")
os.close(handle)
try:
    source = sqlite3.connect("file:" + urllib.parse.quote(sys.argv[1]) + "?mode=ro", uri=True, timeout=30)
    copy = sqlite3.connect(path)
    source.backup(copy)
    copy.close()
    source.close()
    with open(path, "rb") as snapshot:
        sys.stdout.buffer.write(snapshot.read())
finally:
    os.unlink(path)
"""


class BackupError(Exception):
    """Why no set was sent, as a sentence for Leon."""


# --------------------------------------------------------------------------------------------
# Choosing what goes in
# --------------------------------------------------------------------------------------------


def excluded(relative: str, patterns: list[str]) -> bool:
    """Whether a path in the volume matches one of the patterns to leave out."""
    parts = relative.split("/")
    for pattern in patterns:
        wanted = pattern.split("/")
        if wanted[0] == "**":
            wanted = wanted[1:]
            candidates = [parts[len(parts) - len(wanted) :]] if len(parts) >= len(wanted) else []
        else:
            candidates = [parts] if len(parts) == len(wanted) else []
        for candidate in candidates:
            if all(fnmatch.fnmatchcase(part, want) for part, want in zip(candidate, wanted)):
                return True
    return False


def walk(root: str, patterns: list[str]) -> Iterator[tuple[str, str, os.stat_result]]:
    """Every directory, file and link under root that is not left out: (relative, full, lstat)."""
    for folder, folders, files in os.walk(root):
        inside = os.path.relpath(folder, root)
        kept = []
        for name in sorted(folders):
            relative = name if inside == "." else f"{inside}/{name}"
            if excluded(relative, patterns):
                continue
            full = os.path.join(folder, name)
            try:
                info = os.lstat(full)
            except OSError:
                continue
            yield relative, full, info
            if stat.S_ISDIR(info.st_mode):
                kept.append(name)
        folders[:] = kept
        for name in sorted(files):
            relative = name if inside == "." else f"{inside}/{name}"
            if excluded(relative, patterns):
                continue
            full = os.path.join(folder, name)
            try:
                info = os.lstat(full)
            except OSError:
                continue
            # Sockets, pipes and devices are not data.
            if stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                yield relative, full, info


def is_sqlite(path: str, info: os.stat_result) -> bool:
    if not stat.S_ISREG(info.st_mode) or info.st_size < 100:
        return False
    # A lock file some programs keep as a database: what it holds is nothing, and its holder
    # never lets a reader in.
    if path.endswith((*SQLITE_SIDE_FILES, ".lock")):
        return False
    try:
        with open(path, "rb") as handle:
            return handle.read(16) == SQLITE_MAGIC
    except OSError:
        return False


def sqlite_snapshot(path: str, info: os.stat_result) -> bytes | None:
    """A consistent copy of a SQLite database that may be in use, or None when SQLite refuses."""
    try:
        done = subprocess.run(
            [sys.executable, "-I", "-c", SQLITE_SNAPSHOT, path],
            capture_output=True,
            timeout=120,
            check=False,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    finally:
        own_side_files(path, info)
    if done.returncode != 0 or not done.stdout.startswith(SQLITE_MAGIC):
        return None
    return done.stdout


def own_side_files(path: str, info: os.stat_result) -> list[str]:
    """Gives a database's side files to its owner when they are not theirs. Returns those changed."""
    changed = []
    for suffix in SQLITE_SIDE_FILES:
        side = path + suffix
        try:
            found = os.lstat(side)
            if not stat.S_ISREG(found.st_mode):
                continue
            if (found.st_uid, found.st_gid) != (info.st_uid, info.st_gid):
                os.chown(side, info.st_uid, info.st_gid)
                changed.append(side)
        except OSError:
            continue
    return changed


def newest_dump(folder: str) -> tuple[str, float] | None:
    """The newest database dump that reads to its end: (path, when it was written)."""
    try:
        names = [name for name in os.listdir(folder) if name.endswith(".sql.gz")]
    except OSError:
        return None
    dumps = []
    for name in names:
        path = os.path.join(folder, name)
        try:
            dumps.append((os.path.getmtime(path), path))
        except OSError:
            continue
    for written, path in sorted(dumps, reverse=True)[:5]:
        try:
            with gzip.open(path, "rb") as handle:
                while handle.read(1024 * 1024):
                    pass
        except (OSError, EOFError):
            # Still being written, or cut short. The one before it is whole.
            continue
        return path, written
    return None


# --------------------------------------------------------------------------------------------
# Making the files
# --------------------------------------------------------------------------------------------


def add_bytes(archive: tarfile.TarFile, entry: tarfile.TarInfo, data: bytes) -> None:
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))


def archive_volume(root: str, target: str, patterns: list[str], scratch: str) -> dict[str, Any]:
    """Writes volume.tar.gz. Returns what it holds and what it could not take."""
    snapshots: list[str] = []
    raw: list[str] = []
    skipped: list[str] = []
    largest: list[tuple[int, str]] = []
    entries = 0
    side_files: set[str] = set()
    with tarfile.open(target, "w:gz", compresslevel=6) as archive:
        for relative, full, info in walk(root, patterns):
            if relative in side_files:
                continue
            try:
                entry = archive.gettarinfo(full, arcname=relative)
            except OSError:
                skipped.append(relative)
                continue
            if entry is None:
                continue
            if not entry.isreg():
                archive.addfile(entry)
                entries += 1
                continue
            try:
                if is_sqlite(full, info):
                    data = sqlite_snapshot(full, info)
                    if data is not None:
                        add_bytes(archive, entry, data)
                        snapshots.append(relative)
                        side_files.update(relative + suffix for suffix in SQLITE_SIDE_FILES)
                        largest.append((len(data), relative))
                        entries += 1
                        continue
                    # Taken as it lies, with its side files after it. Usually whole, not surely.
                    raw.append(relative)
                if info.st_size <= IN_MEMORY_BYTES:
                    with open(full, "rb") as handle:
                        add_bytes(archive, entry, handle.read())
                else:
                    copy = os.path.join(scratch, "large-file")
                    shutil.copyfile(full, copy)
                    entry.size = os.path.getsize(copy)
                    with open(copy, "rb") as handle:
                        archive.addfile(entry, handle)
                    os.unlink(copy)
                largest.append((entry.size, relative))
                entries += 1
            except OSError:
                # Removed or unreadable since it was listed.
                skipped.append(relative)
    return {
        "entries": entries,
        "sqliteSnapshots": snapshots,
        "sqliteTakenRaw": raw,
        "skipped": skipped[:50],
        "largest": [
            {"path": path, "megabytes": round(size / 1024 / 1024, 1)}
            for size, path in sorted(largest, reverse=True)[:8]
        ],
    }


def archive_host(paths: list[str], target: str) -> dict[str, Any]:
    """Writes host.tar.gz from the paths that exist."""
    taken: list[str] = []

    def data_only(entry: tarfile.TarInfo) -> tarfile.TarInfo | None:
        return entry if entry.isreg() or entry.isdir() or entry.issym() or entry.islnk() else None

    with tarfile.open(target, "w:gz", compresslevel=6) as archive:
        for path in paths:
            if not os.path.lexists(path):
                continue
            try:
                archive.add(path, arcname=path.lstrip("/"), filter=data_only)
                taken.append(path)
            except OSError:
                continue
    return {"paths": taken}


def file_hash(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def parts(path: str, name: str, part_bytes: int) -> Iterator[tuple[str, bytes]]:
    """A file as the parts it is sent in: ("db.sql.gz.000", data), ..."""
    with open(path, "rb") as handle:
        index = 0
        while chunk := handle.read(part_bytes):
            yield f"{name}.{index:03d}", chunk
            index += 1


# --------------------------------------------------------------------------------------------
# Sending
# --------------------------------------------------------------------------------------------


class Store:
    """The offsite store, as this host reaches it."""

    def __init__(self, url: str, token: str) -> None:
        self.url = url.rstrip("/")
        self.token = token

    def call(self, method: str, path: str, data: bytes, headers: dict[str, str]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.url}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "User-Agent": "paperclip-watchdog/1.0",
                **headers,
            },
        )
        last = ""
        for attempt in range(4):
            if attempt:
                time.sleep(5 * attempt)
            try:
                with urllib.request.urlopen(request, timeout=300) as response:
                    body = json.load(response)
                    return body if isinstance(body, dict) else {}
            except urllib.error.HTTPError as err:
                detail = err.read(300).decode("utf-8", "replace")
                last = f"HTTP {err.code} {detail}".strip()
                # The store's own refusals do not change on a second try.
                if err.code in (400, 401, 404, 409, 411, 413, 507):
                    break
            except (urllib.error.URLError, OSError, ValueError) as err:
                last = f"unreachable: {getattr(err, 'reason', '') or err}"
        raise BackupError(f"The offsite store refused {method} {path}: {last[:200]}")

    def put(self, set_id: str, name: str, data: bytes) -> dict[str, Any]:
        digest = hashlib.sha256(data).hexdigest()
        self.call(
            "PUT",
            f"/{set_id}/{name}",
            data,
            {"Content-Type": "application/octet-stream", "X-Sha256": digest},
        )
        return {"name": name, "bytes": len(data), "sha256": digest}

    def complete(self, set_id: str, manifest: dict[str, Any]) -> dict[str, Any]:
        body = json.dumps(manifest).encode()
        return self.call("POST", f"/{set_id}/complete", body, {"Content-Type": "application/json"})


def store_from(env: dict[str, str]) -> Store | None:
    """The store beside the address this host reports to (…/beat), or None when it reports nowhere."""
    url = env.get("PAPERCLIP_WATCHDOG_HEARTBEAT_URL", "")
    token = env.get("PAPERCLIP_WATCHDOG_HEARTBEAT_TOKEN", "")
    if not url.endswith("/beat") or not token:
        return None
    return Store(url.removesuffix("/beat") + "/backups", token)


def set_name(now: float) -> str:
    return time.strftime("%Y-%m-%dT%H%MZ", time.gmtime(now))


def iso(when: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(when))


def back_up(config: dict[str, Any], store: Store | None, now: float) -> dict[str, Any]:
    """Makes the three files and sends them. Returns the manifest, with "bytes" for the whole set."""
    host = Host(config)
    volume = host.volume()
    if not volume or not os.path.isdir(volume):
        raise BackupError("Paperclip's volume was not found on the host.")
    dump = newest_dump(os.path.join(volume, str(config["backupDumps"])))
    if dump is None:
        raise BackupError("Paperclip has written no database dump that reads to its end.")
    dump_path, dump_written = dump

    work = str(config["backupWorkDir"])
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work, mode=0o700)
    try:
        volume_file = os.path.join(work, "volume.tar.gz")
        host_file = os.path.join(work, "host.tar.gz")
        volume_facts = archive_volume(volume, volume_file, list(config["backupExclude"]), work)
        host_facts = archive_host(list(config["backupHostPaths"]), host_file)

        files = [("db.sql.gz", dump_path), ("volume.tar.gz", volume_file), ("host.tar.gz", host_file)]
        total = sum(os.path.getsize(path) for _, path in files)
        if total > int(config["backupMaxBytes"]):
            large = ", ".join(
                f"{entry['path']} ({entry['megabytes']} MB)" for entry in volume_facts["largest"][:4]
            )
            raise BackupError(
                f"The backup set is {total // 1024 // 1024} MB, over the limit of "
                f"{int(config['backupMaxBytes']) // 1024 // 1024} MB. The largest files in the "
                f"volume: {large}. Add what can be rebuilt to backupExclude, or raise backupMaxBytes."
            )

        code, image = run(
            ["docker", "inspect", "--format", "{{.Image}} {{.Config.Image}}", host.container]
        )
        set_id = set_name(now)
        manifest: dict[str, Any] = {
            "set": set_id,
            "made": iso(now),
            "host": socket.gethostname(),
            "image": image if code == 0 else "",
            "restore": "apps/paperclip-watchdog/README.md, Restore",
            "whole": {
                "db.sql.gz": {
                    "bytes": os.path.getsize(dump_path),
                    "sha256": file_hash(dump_path),
                    "source": os.path.basename(dump_path),
                    "written": iso(dump_written),
                },
                "volume.tar.gz": {
                    "bytes": os.path.getsize(volume_file),
                    "sha256": file_hash(volume_file),
                    "excluded": list(config["backupExclude"]),
                    **volume_facts,
                },
                "host.tar.gz": {
                    "bytes": os.path.getsize(host_file),
                    "sha256": file_hash(host_file),
                    **host_facts,
                },
            },
            "files": [],
            "bytes": total,
        }
        if store is None:
            return manifest
        for name, path in files:
            for part_name, data in parts(path, name, int(config["backupPartBytes"])):
                manifest["files"].append(store.put(set_id, part_name, data))
        manifest["store"] = store.complete(set_id, manifest)
        return manifest
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", default="/etc/paperclip-watchdog/config.json")
    parser.add_argument(
        "--dry-run", action="store_true", help="make the files and print what a set would hold; send nothing"
    )
    args = parser.parse_args()

    config = {**DEFAULT_CONFIG, **BACKUP_DEFAULTS, **load_json(args.config)}
    store = store_from(read_env_file(str(config.get("envFile") or "")))
    started = time.time()
    result: dict[str, Any] = {"at": started, "ok": False}
    try:
        if store is None and not args.dry_run:
            raise BackupError(
                "This host has no outside monitor to send backups to (/etc/paperclip-watchdog/env)."
            )
        manifest = back_up(config, None if args.dry_run else store, started)
        if args.dry_run:
            print(json.dumps(manifest, indent=1))
            return 0
        result.update(ok=True, set=manifest["set"], bytes=manifest["bytes"])
        result["dumpWritten"] = manifest["whole"]["db.sql.gz"]["written"]
        raw = manifest["whole"]["volume.tar.gz"]["sqliteTakenRaw"]
        result["rawSqlite"] = raw[:20]
        print(
            f"sent {manifest['set']}: {manifest['bytes'] // 1024 // 1024} MB in "
            f"{len(manifest['files'])} parts"
            + (f"; SQLite refused a snapshot of {', '.join(raw)}" if raw else ""),
            flush=True,
        )
    except BackupError as err:
        result["error"] = str(err)
        print(f"no backup sent: {err}", file=sys.stderr, flush=True)
    except Exception as err:  # noqa: BLE001 - whatever it is, the watchdog reports it
        result["error"] = f"The backup stopped on an error: {type(err).__name__}: {err}"[:400]
        print(f"no backup sent: {result['error']}", file=sys.stderr, flush=True)
    result["seconds"] = round(time.time() - started)
    if not args.dry_run:
        save_json(str(config["backupResultFile"]), result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
