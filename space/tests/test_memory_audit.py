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
        (tools / "memory-snapshot.json").chmod(0o600)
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

    def test_missing_whitelist_is_note_not_warning(self):
        (self.home / "workspace/memory-tools"
         / "restriction-whitelist.json").unlink()
        warnings, notes = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertEqual(warnings, [])
        self.assertTrue(any("restriction-whitelist.json absent" in n
                            for n in notes))

    def test_zero_whitelist_with_scan_exclusions_warns(self):
        # count=0 (fixture) + scan log showing past exclusions = wipe alarm
        logs = self.home / "hooks/logs"
        logs.mkdir(parents=True)
        (logs / "side-chat-memory-daily-cleanup.jsonl").write_text(
            json.dumps({"outcome": "silent",
                        "payload": {"excluded_whitelist": 78}}) + "\n")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("count=0" in w and "excluded_whitelist=78" in w
                            for w in warnings), warnings)

    def test_zero_whitelist_with_backup_entries_warns(self):
        backups = self.home / "workspace/memory-tools/backups"
        backups.mkdir(parents=True)
        (backups / "workspace__memory-tools__restriction-whitelist.json"
         ".20261226-000000-000001.pre-edit.bak").write_text(json.dumps(
            {"count": 78, "entries": [{"hash": "h"}] * 78}))
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("count=0" in w and "78 entries" in w
                            for w in warnings), warnings)

    def test_zero_whitelist_without_history_is_quiet(self):
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertEqual(warnings, [])

    def test_unparseable_whitelist_still_warns(self):
        (self.home / "workspace/memory-tools"
         / "restriction-whitelist.json").write_text("{broken")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("whitelist" in w and "unparseable" in w
                            for w in warnings))

    def test_ts_spaces_copy_drift_warns_absent_and_same_ok(self):
        repo = self.home / "repo"
        (repo / "space/tools").mkdir(parents=True)
        (repo / "space/tools/collect_memory_snapshot.py").write_text(
            "# canonical\n")
        (self.home / "workspace/memory-tools"
         / "collect_memory_snapshot.py").write_text("# canonical\n")
        # Absent fallback copy: note only, no warning about it.
        warnings, notes = audit_mod.audit(self.home, repo)
        self.assertFalse(any("ts-spaces" in w for w in warnings), warnings)
        self.assertTrue(any("ts-spaces fallback copy absent" in n
                            for n in notes))
        # Present and identical: clean.
        ts = (self.home / "workspace/ts-spaces/memory-manager/tools")
        ts.mkdir(parents=True)
        (ts / "collect_memory_snapshot.py").write_text("# canonical\n")
        warnings, _ = audit_mod.audit(self.home, repo)
        self.assertFalse(any("ts-spaces" in w for w in warnings), warnings)
        # Present but drifted: warning naming the fallback copy.
        (ts / "collect_memory_snapshot.py").write_text("# stale\n")
        warnings, _ = audit_mod.audit(self.home, repo)
        self.assertTrue(any("ts-spaces fallback copy differs" in w
                            for w in warnings), warnings)
        # Repo absent: drift is still caught against the primary
        # memory-tools deployment.
        primary = (self.home / "workspace/memory-tools"
                   / "collect_memory_snapshot.py")
        primary.write_text("# canonical\n")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("ts-spaces fallback copy differs" in w
                            for w in warnings), warnings)

    def test_deployed_differs_from_repo_warns(self):
        repo = self.home / "repo"
        (repo / "tools").mkdir(parents=True)
        (repo / "tools/memory_audit.py").write_text("# canonical\n")
        deployed = self.home / "workspace/memory-tools/memory_audit.py"
        deployed.write_text("# drifted\n")
        warnings, _ = audit_mod.audit(self.home, repo)
        self.assertTrue(any("differs from repo" in w for w in warnings))


class LayeredRoutingTest(unittest.TestCase):
    """MEMORY.md routes to index/topic files only, never detail layer."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "memory/topics/material-library.md").write_text("# lib\n")
        (self.home / "memory/materials").mkdir(parents=True)
        (self.home / "memory/materials/p-001.md").write_text("# P-001\n")
        (self.home / "memory/people").mkdir(parents=True)
        (self.home / "memory/people/INDEX.md").write_text("# idx\n")
        (self.home / "memory/people/someone.md").write_text("# s\n")
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        now = datetime.now(timezone.utc)
        (tools / "memory-snapshot.json").write_text(json.dumps(
            {"capturedAt": now.isoformat().replace("+00:00", "Z"),
             "files": []}))
        (tools / "memory-snapshot.json").chmod(0o600)
        definitions = self.home / "hooks/definitions"
        definitions.mkdir(parents=True)
        for hook_id in audit_mod.HOOK_IDS:
            (definitions / f"{hook_id}.json").write_text(
                json.dumps({"id": hook_id, "enabled": True}))

    def tearDown(self):
        self.tmp.cleanup()

    def write_memory(self, extra=""):
        (self.home / "MEMORY.md").write_text(
            "# MEMORY.md\nintro\nmore\nmore\n"
            "| 素材 | ~/memory/topics/material-library.md |\n"
            "| 人物 | ~/memory/people/INDEX.md |\n" + extra)

    def test_index_only_routing_clean(self):
        self.write_memory()
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertEqual(warnings, [])

    def test_detail_layer_route_warns(self):
        self.write_memory("| P-001 | ~/memory/materials/p-001.md |\n"
                          "| 某人 | ~/memory/people/someone.md |\n")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("detail-layer" in w and "p-001" in w
                            for w in warnings))
        self.assertTrue(any("detail-layer" in w and "someone" in w
                            for w in warnings))

    def test_duplicate_routing_warns(self):
        self.write_memory(
            "| 素材2 | ~/memory/topics/material-library.md |\n")
        warnings, _ = audit_mod.audit(self.home, self.home / "no-repo")
        self.assertTrue(any("duplicate routing" in w for w in warnings))


if __name__ == "__main__":
    unittest.main()
