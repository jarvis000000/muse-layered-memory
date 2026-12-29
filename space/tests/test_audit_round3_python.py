#!/usr/bin/env python3
"""Round-3 Python hardening regressions (temp homes only).

Covers: backup-name __ collision + long-path bound, altBaseHashes
parsing, audit inventory-scope semantic validation + hook-toggle
fencing keys, bootstrap fail-closed exit codes, collector
aggregate hash budget, evidence cleanup truncation reporting.
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, REPO / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


apply_mod = load("apply_round3", "space/tools/apply_write_queue.py")
collector = load("collector_round3",
                 "space/tools/collect_memory_snapshot.py")
retention = load("retention_round3", "space/tools/backup_retention.py")
audit = load("audit_round3", "tools/memory_audit.py")
bootstrap = load("bootstrap_round3", "tools/bootstrap.py")
evidence = load("evidence_round3", "tools/evidence_log.py")

STAMP = ".20261226-030000-000001.pre-edit.bak"


class BackupNameTest(unittest.TestCase):
    def test_double_underscore_sources_do_not_collide(self):
        a = apply_mod.encode_backup_source("a__b/c.md")
        b = apply_mod.encode_backup_source("a/b__c.md")
        self.assertNotEqual(a, b)
        self.assertEqual(collector.guess_source_name(a + STAMP),
                         "a__b/c.md")
        self.assertEqual(collector.guess_source_name(b + STAMP),
                         "a/b__c.md")
        self.assertEqual(retention.guess_source_name(a + STAMP),
                         "a__b/c.md")
        self.assertEqual(retention.guess_source_name(b + STAMP),
                         "a/b__c.md")

    def test_long_and_unicode_paths_bounded(self):
        rel = "memory/topics/" + "x" * 300 + ".md"
        name = apply_mod.encode_backup_source(rel) + STAMP
        self.assertLessEqual(len(name.encode("utf8")), 255)
        self.assertTrue(apply_mod.is_backup_name(name))
        # Truncated form guesses a stable grouping token, never a
        # wrong path.
        guessed = collector.guess_source_name(name)
        self.assertTrue(guessed.startswith("v2hash:"), guessed)
        self.assertEqual(retention.guess_source_name(name), guessed)
        uni = "memory/topics/中文 笔记.md"
        enc = apply_mod.encode_backup_source(uni)
        self.assertEqual(collector.guess_source_name(enc + STAMP), uni)

    def test_alt_base_hashes_parsing(self):
        h = ["a" * 64, "b" * 64, "c" * 64, "d" * 64, "e" * 64]
        self.assertEqual(apply_mod.alt_base_hashes(h), h[:4])
        self.assertEqual(
            apply_mod.alt_base_hashes(["nope", 42, None, h[0], h[0]]),
            [h[0]])
        self.assertEqual(apply_mod.alt_base_hashes("a" * 64), [])
        self.assertEqual(apply_mod.alt_base_hashes(None), [])


class AuditScopeTest(unittest.TestCase):
    def problems(self, scope):
        return audit._scope_problems(
            scope, datetime.now(timezone.utc))

    def test_fencing_keys_allowed(self):
        self.assertIn("settingId", audit.HOOK_DEFINITION_KEYS)
        self.assertIn("setAt", audit.HOOK_DEFINITION_KEYS)

    def test_illegal_added_entry_reported(self):
        problems = self.problems(
            {"version": 1, "added": ["../escape.md"], "removed": []})
        self.assertTrue(problems)

    def test_evidence_entry_reported_like_collector(self):
        # Collector treats memory/evidence-*.md as script-written
        # readonly and fails closed (fallback-invalid) over a
        # custom added/removed entry naming one; audit used to
        # pass it clean. Both sides must agree, including the
        # combining-mark charset; the bare pattern as a removed
        # default stays legal, and a non-evidence lookalike
        # (empty prefix) stays a legal custom entry.
        for entry in ("memory/evidence-abc123.md",
                      "memory/evidence-e\u0301.md"):
            with self.assertRaises(ValueError):
                collector.validate_scope_entry(entry)
            for scope in ({"version": 1, "added": [entry],
                           "removed": []},
                          {"version": 1, "added": [],
                           "removed": [entry]}):
                problems = self.problems(scope)
                self.assertTrue(
                    any("evidence-" in p for p in problems),
                    (entry, scope, problems))
        self.assertEqual(self.problems(
            {"version": 1, "added": [],
             "removed": ["memory/evidence-*.md"]}), [])
        self.assertEqual(self.problems(
            {"version": 1, "added": ["memory/evidence-.md"],
             "removed": []}), [])

    def test_parent_symlink_warning_once_per_file(self):
        # The same deployed file is visited by the existence,
        # read-only-mode and ts-spaces fallback loops; one
        # symlinked parent must warn once per file, not per loop.
        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            (home / "memory/topics").mkdir(parents=True)
            (home / "memory/topics/a.md").write_text("# a\n")
            (home / "MEMORY.md").write_text(
                "# MEMORY.md\nintro\nmore\nmore\n"
                "| scene | ~/memory/topics/a.md |\n")
            outside_mt = Path(td) / "outside-mt"
            outside_mt.mkdir()
            for tool in ("memory_audit.py", "apply_write_queue.py",
                         "collect_memory_snapshot.py",
                         "backup_retention.py", "find_duplicates.py",
                         "check_update.py", "evidence_log.py"):
                (outside_mt / tool).write_text("# tool\n")
            (home / "workspace").mkdir()
            os.symlink(outside_mt, home / "workspace/memory-tools")
            outside_ts = Path(td) / "outside-ts"
            outside_ts.mkdir()
            for tool in ("collect_memory_snapshot.py",
                         "backup_retention.py",
                         "apply_write_queue.py"):
                (outside_ts / tool).write_text("# tool\n")
            ts_tools = (home / "workspace/ts-spaces/memory-manager")
            ts_tools.mkdir(parents=True)
            os.symlink(outside_ts, ts_tools / "tools")
            warnings, _notes = audit.audit(home, home / "no-repo")
            for rel in (
                    "workspace/memory-tools/memory_audit.py",
                    "workspace/ts-spaces/memory-manager/tools/"
                    "collect_memory_snapshot.py"):
                hits = [w for w in warnings
                        if rel in w and "symlinked parent" in w]
                self.assertEqual(len(hits), 1, (rel, hits))

    def test_added_removed_overlap_reported(self):
        problems = self.problems({
            "version": 1,
            "added": ["notes/custom.md"],
            "removed": ["notes/custom.md"],
        })
        self.assertTrue(any("overlap" in p or "重叠" in p
                            for p in problems), problems)

    def test_over_cap_and_bad_entries_reported(self):
        problems = self.problems({
            "version": 1,
            "added": [f"notes/f{i}.md" for i in range(201)],
            "removed": [],
        })
        self.assertTrue(problems)
        problems = self.problems({
            "version": 1, "added": [], "removed": [],
            "entries": [{"path": 42}],
        })
        self.assertTrue(problems)

    def test_future_fencing_stamp_reported(self):
        future = (datetime.now(timezone.utc)
                  + timedelta(days=30)).isoformat()
        problems = audit.stamp_problems(
            {"settingId": "s1", "setAt": future}, "hook",
            datetime.now(timezone.utc))
        self.assertTrue(problems)


class BootstrapFailClosedTest(unittest.TestCase):
    def test_missing_home_exit2_empty_home_exit1(self):
        with tempfile.TemporaryDirectory() as td:
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(
                    bootstrap.main(
                        ["--home", str(Path(td) / "nope")]), 2)
            home = Path(td) / "home"
            home.mkdir()
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    bootstrap.main(["--home", str(home)]), 1)


class CollectorHashBudgetTest(unittest.TestCase):
    def test_aggregate_budget_truncates_later_files(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            (home / "memory/topics").mkdir(parents=True)
            (home / "MEMORY.md").write_text("# index\n" + "m" * 500)
            (home / "memory/topics/a.md").write_text("a" * 500)
            (home / "memory/topics/b.md").write_text("b" * 500)
            old_home = collector.HOME
            collector.HOME = str(home)
            try:
                files, *_rest = collector.collect_files(
                    "# index\n",
                    hash_budget=collector.HashBudget(600))
            finally:
                collector.HOME = old_home
            truncated = [f for f in files if f.get("truncated")]
            self.assertTrue(truncated, files)
            # Budget unit semantics: allowance bounded by remaining.
            budget = collector.HashBudget(10)
            self.assertEqual(budget.allowance(100), 10)
            budget.spend(25)
            self.assertEqual(budget.remaining, 0)
            self.assertEqual(budget.allowance(100), 0)


class EvidenceCleanupTruncationTest(unittest.TestCase):
    def test_counts_exact_lists_capped_and_scan_flag(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            mem = home / "memory"
            mem.mkdir()
            old = time.time() - 30 * 86400
            for i in range(150):
                p = mem / f"evidence-{i:08x}.md"
                p.write_text("x")
                os.utime(p, (old, old))
            listed = evidence.list_evidence(home)
            self.assertIn("scanTruncated", listed)
            result = evidence.cleanup_evidence(
                home, days=7, max_deletions=1000)
            self.assertEqual(result["deletedCount"], 150)
            self.assertLessEqual(len(result["deleted"]), 100)
            self.assertIn("scanTruncated", result)
            self.assertIn("locksDeletedCount", result)


if __name__ == "__main__":
    unittest.main()
