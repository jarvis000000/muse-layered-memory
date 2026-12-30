#!/usr/bin/env python3
"""Batch-2 contract tests: simplified update model (differ-only +
main-chat handoff), canonical deploy stamp, inventory fixes.

Pins the cross-end contracts so the script side (check_update /
bootstrap / collector / apply), the space side (actions / client /
privileged / pathPolicy) and the docs cannot drift apart again.
"""
import importlib.util
from source_text import read_source_concat
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, REPO / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


check_update = load("check_update_b2", "tools/check_update.py")
bootstrap = load("bootstrap_b2", "tools/bootstrap.py")
collector = load("collector_b2", "space/tools/collect_memory_snapshot.py")
apply_mod = load("apply_b2", "space/tools/apply_write_queue.py")
audit_mod = load("audit_b2", "tools/memory_audit.py")

SHA = "a" * 40
SHA2 = "b" * 40


class StampSchemaTest(unittest.TestCase):
    """Canonical {version:1,commit,deployedAt,source} everywhere;
    legacy formats normalize; boolean version never passes."""

    def both(self):
        # normalize_stamp returns (stamp|None, error) on both sides.
        return (lambda d: check_update.normalize_stamp(d)[0],
                lambda d: bootstrap.normalize_stamp(d)[0])

    def test_canonical_accepted_both_sides(self):
        stamp = {"version": 1, "commit": SHA,
                 "deployedAt": "2026-12-26T10:00:00+08:00",
                 "source": "archive"}
        for fn in self.both():
            self.assertEqual(fn(dict(stamp)), stamp)

    def test_legacy_sha_in_version_normalizes(self):
        for fn in self.both():
            out = fn({"version": SHA, "deployedAt": "2026-12-26T13:36:00+08:00",
                      "mode": "maintainer"})
            self.assertEqual(out, {"version": 1, "commit": SHA,
                                   "deployedAt": "2026-12-26T13:36:00+08:00",
                                   "source": "clone"})
            out = fn({"version": SHA, "deployedAt": "2026-12-26T13:36:00+08:00",
                      "mode": "normal"})
            self.assertEqual(out["source"], "archive")

    def test_legacy_commit_sha_normalizes(self):
        for fn in self.both():
            out = fn({"repo": "x", "version": "1", "commitSha": SHA,
                      "deployedAt": "2026-12-26T10:00:00+08:00"})
            self.assertEqual(out["commit"], SHA)
            self.assertEqual(out["version"], 1)
            self.assertEqual(out["source"], "archive")

    def test_legacy_naive_deployed_at_accepted_canonical_rejected(self):
        # Legacy writers stamped naive local ISO8601; the
        # compatible read accepts it verbatim (next deploy
        # rewrites canonical). A canonical stamp without a
        # timezone is still rejected.
        for fn in self.both():
            out = fn({"version": SHA,
                      "deployedAt": "2026-12-26T13:36:00",
                      "mode": "normal"})
            self.assertEqual(out["deployedAt"],
                             "2026-12-26T13:36:00")
            self.assertEqual(out["source"], "archive")
            out = fn({"repo": "x", "version": "1",
                      "commitSha": SHA,
                      "deployedAt": "2026-12-26T10:00:00"})
            self.assertEqual(out["commit"], SHA)
            self.assertIsNone(fn(
                {"version": 1, "commit": SHA,
                 "deployedAt": "2026-12-26T10:00:00",
                 "source": "archive"}))
            self.assertIsNone(fn(
                {"version": SHA, "deployedAt": "not-a-time",
                 "mode": "normal"}))

    def test_boolean_version_rejected(self):
        # True == 1 in Python; the strict int check must reject it.
        for fn in self.both():
            self.assertIsNone(fn({"version": True, "commit": SHA,
                                  "deployedAt": "2026-12-26T10:00:00+08:00",
                                  "source": "archive"}))

    def test_bad_source_and_missing_fields_rejected(self):
        for fn in self.both():
            self.assertIsNone(fn({"version": 1, "commit": SHA,
                                  "deployedAt": "x", "source": "ftp"}))
            self.assertIsNone(fn({"version": 1, "commit": "not-a-sha",
                                  "deployedAt": "x", "source": "archive"}))
            self.assertIsNone(fn(None))
            self.assertIsNone(fn("nope"))


class DifferOnlyCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.stamp = Path(self.tmp.name) / "scheme-version.json"

    def tearDown(self):
        self.tmp.cleanup()

    def write_stamp(self, commit=SHA):
        self.stamp.write_text(json.dumps(
            {"version": 1, "commit": commit,
             "deployedAt": "2026-12-26T10:00:00+08:00",
             "source": "archive"}), encoding="utf-8")

    def test_archive_different_is_update_with_canonical_stamp(self):
        self.write_stamp()
        with mock.patch.object(check_update, "ls_remote_main",
                               lambda: (SHA2, "")):
            out = check_update.check(Path(self.tmp.name) / "absent",
                                     stamp_path=self.stamp)
        self.assertEqual(out["mode"], "archive")
        self.assertTrue(out["update_available"])
        self.assertEqual(out["status"], "update_available")
        self.assertFalse(out["diverged"])
        self.assertFalse(out["needs_clone"])
        self.assertEqual(out["stamp"]["commit"], SHA)
        self.assertEqual(out["stamp"]["version"], 1)
        self.assertEqual(out["stamp"]["source"], "archive")

    def test_archive_same_is_up_to_date(self):
        self.write_stamp()
        with mock.patch.object(check_update, "ls_remote_main",
                               lambda: (SHA, "")):
            out = check_update.check(Path(self.tmp.name) / "absent",
                                     stamp_path=self.stamp)
        self.assertFalse(out["update_available"])
        self.assertEqual(out["status"], "up_to_date")

    def test_missing_stamp_needs_deploy_stamp(self):
        with mock.patch.object(check_update, "ls_remote_main",
                               lambda: (SHA2, "")):
            out = check_update.check(Path(self.tmp.name) / "absent",
                                     stamp_path=self.stamp)
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertFalse(out["update_available"])
        self.assertIsNone(out["stamp"])


class InventoryValidationSyncTest(unittest.TestCase):
    """Same accept/reject table on collector + apply sides
    (pathPolicy.ts mirror is pinned in tests/update-contract.test.ts)."""

    ACCEPT = ["notes/a.md", "notes/FOO.MD", "notes", "notes/sub"]
    REJECT = [
        "notes/.hidden.md", ".notes/a.md",          # hidden segments
        "memory/topics/foo.md", "docs", "docs/sub",  # default-covered
        "memory/materials/x.md", "dreams/x",
        "workspace/ts-spaces",                      # ts-spaces zone
        "workspace/ts-spaces/memory-manager",
        "workspace/ts-spaces/memory-manager/tools",
        "workspace/memory-tools/sub", "hooks/scripts/sub",
    ]

    def test_accept_table(self):
        for mod in (collector, apply_mod):
            for raw in self.ACCEPT:
                self.assertEqual(mod.validate_scope_entry(raw), raw,
                                 f"{mod.__name__} {raw}")

    def test_reject_table(self):
        for mod in (collector, apply_mod):
            for raw in self.REJECT:
                with self.assertRaises(Exception, msg=f"{mod.__name__} {raw}"):
                    mod.validate_scope_entry(raw)

    def test_md_case_and_hidden_coverage(self):
        scope = {"added": ["notes"], "removed": []}
        self.assertTrue(collector.is_inventoried("notes/FOO.MD", scope))
        self.assertFalse(collector.is_inventoried("notes/.hidden.md", scope))
        self.assertFalse(collector.is_inventoried("notes/.sub/a.md", scope))
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            tools = home / "workspace/memory-tools"
            tools.mkdir(parents=True)
            (tools / "inventory-scope.json").write_text(json.dumps(
                {"version": 1, "added": ["notes"], "removed": []}))
            self.assertTrue(apply_mod.is_writable_rel("notes/FOO.MD", home))
            self.assertFalse(
                apply_mod.is_writable_rel("notes/.hidden.md", home))

    def test_collector_script_extra_complete(self):
        for rel in ("workspace/memory-tools/collect_memory_snapshot.py",
                    "workspace/memory-tools/backup_retention.py",
                    "workspace/memory-tools/find_duplicates.py",
                    "workspace/memory-tools/evidence_log.py"):
            self.assertIn(rel, collector.SCRIPT_EXTRA)
            self.assertIn(rel, apply_mod.SCRIPT_EXTRA)

    def test_scope_rel_single_assignment(self):
        for rel in ("space/tools/collect_memory_snapshot.py",
                    "space/tools/apply_write_queue.py"):
            src = (REPO / rel).read_text(encoding="utf-8")
            self.assertNotIn("SCOPE_REL =SCOPE_REL", src)
            self.assertEqual(src.count("SCOPE_REL = "), 1, rel)


class AuditCapturedAtTest(unittest.TestCase):
    def test_null_and_non_dict_snapshot_warn_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "memory/topics").mkdir(parents=True)
            (home / "memory/topics/a.md").write_text("# a\n")
            (home / "MEMORY.md").write_text(
                "# MEMORY.md\nintro\nmore\nmore\n"
                "| scene | ~/memory/topics/a.md |\n")
            tools = home / "workspace/memory-tools"
            tools.mkdir(parents=True)
            definitions = home / "hooks/definitions"
            definitions.mkdir(parents=True)
            for hook_id in audit_mod.HOOK_IDS:
                (definitions / f"{hook_id}.json").write_text(
                    json.dumps({"id": hook_id, "enabled": True}))
            for payload in ('{"capturedAt": null, "files": []}',
                            '["not", "a", "dict"]',
                            '{"capturedAt": 12345}'):
                (tools / "memory-snapshot.json").write_text(payload)
                warnings, _ = audit_mod.audit(home, home / "no-repo")
                self.assertTrue(
                    any("snapshot unparseable" in w for w in warnings),
                    (payload, warnings))


class SpaceSourcePinTest(unittest.TestCase):
    """Simplified update model + inventory fixes, pinned in source."""

    @classmethod
    def setUpClass(cls):
        cls.actions = read_source_concat(REPO / "space/server/src/actions.ts", REPO / "space/server/src/actions", REPO / "space/server/src/domain")
        cls.client = read_source_concat(REPO / "space/client/src/App.tsx", REPO / "space/client/src/types.ts", REPO / "space/client/src/lib", REPO / "space/client/src/components", REPO / "space/client/src/panels")
        cls.privileged = read_source_concat(REPO / "space/server/src/privileged.ts", REPO / "space/server/src/privileged")
        cls.policy = (REPO / "space/server/src/pathPolicy.ts").read_text(
            encoding="utf-8")

    def test_no_two_step_pull_or_divergence_actions(self):
        self.assertNotIn("pullUpdate", self.actions)
        self.assertNotIn("resolveDivergence", self.actions)
        self.assertIn("getUpdatePrompt", self.actions)
        self.assertIn("复制更新提示词", self.client)
        self.assertIn("有更新", self.client)

    def test_main_chat_prompt_preserves_local_and_memory(self):
        for needle in ("备份", "绝不覆盖记忆数据", "merge",
                       "https://github.com/jarvis000000/muse-layered-memory",
                       "scheme-version.json", "不要自行推送"):
            self.assertIn(needle, self.actions)

    def test_canonical_stamp_fields_in_actions(self):
        for needle in ("schemeCommit", "schemeDeployedAt", "schemeSource",
                       "needsDeployStamp"):
            self.assertIn(needle, self.actions)
        self.assertNotIn("schemeCommitSha:", self.actions)

    def test_snapshot_import_filters_not_rejects(self):
        self.assertIn("partitionSnapshotEntries", self.actions)
        self.assertIn("validateSnapshotData", self.actions)
        self.assertIn("RETIRED_CUSTOM_WINDOW_MS", self.actions)
        self.assertIn("retiredCustom", self.actions)
        self.assertIn("droppedEntries", self.privileged)
        self.assertNotIn("已整份拒绝导入", self.privileged)

    def test_removed_default_writability_gate(self):
        self.assertIn("removedDefaultWriteError", self.actions)
        self.assertIn("isRemovedDefaultPath", self.policy)

    def test_privileged_lists_custom_and_materials(self):
        self.assertIn("memory/materials", self.privileged)
        self.assertIn("自定义盘点范围", self.privileged)
        self.assertIn("scopeEntries", self.privileged)

    def test_action_count_is_38(self):
        self.assertEqual(self.actions.count("defineAction({"), 38)


class DocsPinTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.zh = (REPO / "GUIDE.zh-CN.md").read_text(encoding="utf-8")
        cls.en = (REPO / "GUIDE.en.md").read_text(encoding="utf-8")
        cls.readme = (REPO / "README.md").read_text(encoding="utf-8")
        cls.skill = (REPO / "skills/memory-management/SKILL.md").read_text(
            encoding="utf-8")

    def test_step_zero_and_repo_url_both_guides(self):
        for doc in (self.zh, self.en):
            self.assertIn(
                "https://github.com/jarvis000000/muse-layered-memory", doc)
            self.assertIn("scheme-version.json", doc)
            self.assertIn('"version":1', doc.replace(" ", ""))
        self.assertIn("第 0 步", self.zh)
        self.assertIn("step 0", self.en.lower())

    def test_action_count_38_both_guides(self):
        self.assertIn("共 38 个", self.zh)
        self.assertIn("Actions (38", self.en)
        for doc in (self.zh, self.en, self.readme, self.skill):
            self.assertNotIn("pullUpdate", doc)
            self.assertNotIn("resolveDivergence", doc)

    def test_english_seven_tools_and_evidence_log(self):
        for tool in ("memory_audit.py", "collect_memory_snapshot.py",
                     "backup_retention.py", "apply_write_queue.py",
                     "find_duplicates.py", "check_update.py",
                     "evidence_log.py"):
            self.assertIn(tool, self.en)
        self.assertIn("Evidence log", self.en)

    def test_zero_ai_and_hourly_wording(self):
        for doc in (self.zh, self.en, self.readme, self.skill):
            self.assertNotIn("infeasible", doc)
            self.assertNotIn("零 AI 导入在当前平台不可行", doc)
            self.assertNotIn("零 AI 导入当前不可行", doc)
        self.assertIn("每小时", self.zh)
        self.assertIn("hourly", self.en.lower())


if __name__ == "__main__":
    unittest.main()
