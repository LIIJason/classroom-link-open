import hashlib
import io
import json
import sqlite3
import tarfile
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import pull

SSH_TARGET = "backup@classroom.example.com"


class PullTest(unittest.TestCase):
    def test_first_copy_deduplication_and_restore_of_damaged_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            backup_dir = root / "destination"
            backup_dir.mkdir()
            database = root / "source.sqlite"
            db = sqlite3.connect(database)
            db.execute("CREATE TABLE classrooms (name TEXT)")
            db.execute("INSERT INTO classrooms VALUES ('测试班级')")
            db.commit()
            db.close()
            name = "classroom-first-2026-12-02T00-00-00-000Z-00000000-0000-4000-8000-000000000000.sqlite"
            contents = database.read_bytes()
            manifest = {"verified": True, "filename": name, "bytes": len(contents),
                        "sha256": hashlib.sha256(contents).hexdigest(), "createdAt": 123}
            payload = json.dumps(manifest).encode()
            downloads = []

            def request(operation, key, target, output=None):
                self.assertEqual(target, SSH_TARGET)
                if operation == "manifest":
                    return payload
                self.assertEqual(operation, "download " + manifest["sha256"])
                downloads.append(operation)
                with tarfile.open(fileobj=output, mode="w") as archive:
                    for filename, data in [(name, contents), ("latest.json", payload)]:
                        member = tarfile.TarInfo(filename)
                        member.size = len(data)
                        archive.addfile(member, io.BytesIO(data))
            with patch.object(pull, "DESTINATION", backup_dir), patch.object(pull, "request", request):
                self.assertEqual(pull.synchronize(None, SSH_TARGET), (manifest, "saved"))
                self.assertEqual(pull.synchronize(None, SSH_TARGET), (manifest, "unchanged"))
                self.assertEqual(len(downloads), 1)
                target = backup_dir / name.removesuffix(".sqlite") / name
                target.write_bytes(b"damaged")
                self.assertEqual(pull.synchronize(None, SSH_TARGET), (manifest, "saved"))
                self.assertEqual(target.read_bytes(), contents)

    def test_daily_schedule_and_retry_crossing_midnight(self):
        date = datetime(2026, 12, 3, tzinfo=pull.BEIJING)
        self.assertEqual(pull.next_check(date.replace(hour=3, minute=59), None), date.replace(hour=4))
        self.assertEqual(pull.next_check(date.replace(hour=4), None), date.replace(hour=4))
        self.assertEqual(pull.next_check(date.replace(hour=14), None), date.replace(hour=14))
        tomorrow = date.replace(hour=4) + timedelta(days=1)
        self.assertEqual(pull.next_check(date.replace(hour=14), date.date()), tomorrow)
        self.assertEqual(pull.retry_at(date.replace(hour=4, minute=1)), date.replace(hour=5))
        self.assertEqual(pull.retry_at(date.replace(hour=23, minute=59)), tomorrow)

    def test_previous_day_is_not_treated_as_success(self):
        date = datetime(2026, 12, 3, 4, tzinfo=pull.BEIJING).date()
        with patch.object(pull, "request", return_value=b"{}") as request, patch.object(
            pull, "validate_manifest", return_value={"createdAt": 1796151623694}
        ):
            with self.assertRaises(pull.BackupNotReady):
                pull.synchronize(None, SSH_TARGET, expected_day=date)
            request.assert_called_once_with("manifest", None, SSH_TARGET)

    def test_rejects_archive_traversal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle = root / "test.tar"
            with tarfile.open(bundle, "w") as archive:
                entry = tarfile.TarInfo("../escaped")
                entry.size = 3
                archive.addfile(entry, io.BytesIO(b"bad"))
            with self.assertRaisesRegex(ValueError, "Unexpected backup entry"):
                pull.unpack(bundle, root, {"filename": "test.sqlite", "bytes": 1})


if __name__ == "__main__":
    unittest.main()
