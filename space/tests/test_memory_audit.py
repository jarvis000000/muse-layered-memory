#!/usr/bin/env python3
"""memory_audit.py deployment-health tests — temp home only."""
import importlib.util
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "memory_audit", REPO / "tools" / "memory_audit.py")
audit_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit_mod)


class AuditHealthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "memory/topics/a.md").write_text("# a\n")
        (self.home / "MEMORY.md").write_text(
            "# MEMORY.md\nintro\nmore\nmore\n"
            "| scene | ~/memory/topics/a.md |\n")
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        now = datetime.now(timezone.utc)
        (tools / "memory-snapshot.json").write_text(json.dumps(
            {"capturedAt": now.isoformat().replace("+00:00", "Z"),
             "files": []}))
        (tools / "restriction-whitelist.json").write_text(
            json.dumps({"count": 0, "hashes": []}))
        (tools / "pending-push.json").write_text(
            json.dumps({"count": 0, "ids": []}))
        definitions = self.home / "hooks/definitions"
        definitions.mkdir(parents=True)
        for hook_id in audit_mod.HOOK_IDS:
            (definitions / f"{hook_id}.json").write_text(
                json.dumps({"id": hook_id, "enabled": True}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_clean_without_repo_skips_hash_check(self):
        warnings, notes = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertEqual(warnings, [])
        self.assertTrue(any("skipped" in n for n in notes))

    def test_missing_hook_definition_warns(self):
        (self.home / "hooks/definitions/memory-snapshot-daily.json").unlink()
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("memory-snapshot-daily" in w for w in warnings))

    def test_stale_snapshot_and_bad_json_warn(self):
        tools = self.home / "workspace/memory-tools"
        old = datetime.now(timezone.utc) - timedelta(hours=30)
        (tools / "memory-snapshot.json").write_text(json.dumps(
            {"capturedAt": old.isoformat().replace("+00:00", "Z")}))
        (tools / "restriction-whitelist.json").write_text("{broken")
        (tools / "pending-push.json").write_text("{broken")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("stale" in w for w in warnings))
        self.assertTrue(any("whitelist" in w for w in warnings))
        self.assertTrue(any("pending-push" in w for w in warnings))

    def test_deployed_differs_from_repo_warns(self):
        repo = self.home / "repo"
        (repo / "tools").mkdir(parents=True)
        (repo / "tools/memory_audit.py").write_text("# canonical\n")
        deployed = self.home / "workspace/memory-tools/memory_audit.py"
        deployed.write_text("# drifted\n")
        warnings, _ = audit_mod.audit(self.home, repo)
        self.assertTrue(any("differs from repo" in w for w in warnings))


if __name__ == "__main__":
    unittest.main()
