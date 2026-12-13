import hashlib
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

CONFIG = Path("/config")
DESTINATION = Path("/backups")
NAME = re.compile(r"classroom-first-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}\.sqlite")
RETENTION = 14
BEIJING = timezone(timedelta(hours=8))
PULL_HOUR = 4

def write_status(state):
    filename = DESTINATION / ".sync-status.tmp"
    filename.write_text(json.dumps({"checkedAt": int(time.time()), **state}), encoding="utf8")
    filename.replace(DESTINATION / "sync-status.json")

def request(operation, key, target, output=subprocess.PIPE):
    return subprocess.run([
        "ssh", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=/config/known_hosts",
        "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
        "-i", str(key), "--", target, operation,
    ], stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL, check=True, timeout=180).stdout

def validate_manifest(payload):
    manifest = json.loads(payload)
    if (manifest.get("verified") is not True or not NAME.fullmatch(manifest["filename"])
        or not re.fullmatch(r"[0-9a-f]{64}", manifest["sha256"])
        or type(manifest.get("bytes")) is not int or not 0 < manifest["bytes"] <= 1024 ** 3):
        raise ValueError("Invalid manifest")
    return manifest

def check_database(path, manifest, integrity=False):
    if path.stat().st_size != manifest["bytes"]:
        return False
    with path.open("rb") as database:
        if hashlib.file_digest(database, "sha256").hexdigest() != manifest["sha256"]:
            return False
    if integrity:
        connection = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
        try:
            return connection.execute("PRAGMA quick_check").fetchone() == ("ok",) and not connection.execute("PRAGMA foreign_key_check").fetchone()
        finally:
            connection.close()
    return True

def unpack(source, destination, manifest):
    limits = {"latest.json": 4096, "email-verification.key": 32, manifest["filename"]: manifest["bytes"]}
    seen = set()
    with tarfile.open(source, mode="r|") as archive:
        for member in archive:
            name = member.name
            if name not in limits or name in seen or not member.isfile() or member.size > limits[name]:
                raise ValueError("Unexpected backup entry")
            seen.add(name)
            with archive.extractfile(member) as source_file, (destination / name).open("xb") as output:
                shutil.copyfileobj(source_file, output)
    if validate_manifest((destination / "latest.json").read_bytes()) != manifest:
        raise ValueError("Manifest changed")
    if (destination / "email-verification.key").exists() and (destination / "email-verification.key").stat().st_size != 32:
        raise ValueError("Invalid MFA key")
    if not check_database(destination / manifest["filename"], manifest, integrity=True):
        raise ValueError("Database verification failed")

class BackupNotReady(Exception):
    pass

def backup_day(timestamp):
    return datetime.fromtimestamp(timestamp / 1000, BEIJING).date()

def synchronize(key, target, expected_day=None):
    manifest = validate_manifest(request("manifest", key, target))
    if expected_day is not None and backup_day(manifest["createdAt"]) != expected_day:
        raise BackupNotReady("Today's backup is not published")
    filename = manifest["filename"]
    snapshot = DESTINATION / filename.removesuffix(".sqlite")
    if snapshot.is_symlink():
        raise ValueError("Unexpected snapshot link")
    if snapshot.is_dir() and (snapshot / filename).is_file() and check_database(snapshot / filename, manifest):
        return manifest, "unchanged"
    with tempfile.TemporaryDirectory(prefix=".pull-", dir=DESTINATION) as staging:
        staged = Path(staging)
        bundle = staged / "backup.tar"
        output = staged / "snapshot"
        output.mkdir(mode=0o700)
        with bundle.open("wb") as stream:
            request("download " + manifest["sha256"], key, target, stream)
        unpack(bundle, output, manifest)
        if snapshot.exists():
            snapshot.rename(DESTINATION / (".damaged-" + snapshot.name + "-" + str(time.time_ns())))
        output.rename(snapshot)
    dated = sorted((p for p in DESTINATION.iterdir() if not p.is_symlink() and p.is_dir()
        and NAME.fullmatch(p.name + ".sqlite") and (p / "latest.json").is_file()), reverse=True)
    for old in dated[RETENTION:]:
        shutil.rmtree(old)
    return manifest, "saved"

def last_successful_day():
    try:
        status = json.loads((DESTINATION / "sync-status.json").read_text(encoding="utf8"))
        if status.get("ok") is True:
            return backup_day(status["backupAt"])
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        pass
    return None

def next_check(now, completed_day):
    daily = now.replace(hour=PULL_HOUR, minute=0, second=0, microsecond=0)
    if completed_day == now.date():
        return daily + timedelta(days=1)
    return max(now, daily)

def retry_at(now):
    hour = now.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    return next_check(hour, None)

def wait_until(when):
    print("Next backup check: " + when.isoformat(timespec="seconds"), flush=True)
    while (remaining := (when - datetime.now(BEIJING)).total_seconds()) > 0:
        time.sleep(min(remaining, 300))

def main():
    os.umask(0o077)
    target = os.environ.get("BACKUP_SSH_TARGET", "").strip()
    if not target:
        sys.exit("Set BACKUP_SSH_TARGET to the backup SSH user and host")
    with tempfile.TemporaryDirectory() as runtime:
        key = Path(runtime) / "key"
        key.write_bytes((CONFIG / "backup.key").read_bytes())
        key.chmod(0o600)
        completed_day = last_successful_day()
        while True:
            now = datetime.now(BEIJING)
            scheduled = next_check(now, completed_day)
            if scheduled > now:
                wait_until(scheduled)
                continue
            try:
                manifest, outcome = synchronize(key, target, expected_day=now.date())
                write_status({"ok": True, "outcome": outcome, "backupAt": manifest["createdAt"],
                              "snapshot": manifest["filename"].removesuffix(".sqlite")})
                completed_day = now.date()
                print("Backup verified: " + outcome, flush=True)
            except (BackupNotReady, OSError, ValueError, TypeError, KeyError, OverflowError, subprocess.SubprocessError, sqlite3.Error, tarfile.TarError) as error:
                write_status({"ok": False, "error": type(error).__name__})
                print("Backup check failed: " + type(error).__name__, flush=True)
                wait_until(retry_at(datetime.now(BEIJING)))

if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    main()
