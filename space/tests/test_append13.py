#!/usr/bin/env python3
"""Append-13 verification fixes: chained-repair landed state,
repair race guards, MEMORY_REPO_DIR warning path, stamp TOCTOU,
hook false-failure logs, and the low-severity batch (6-13).
Temp homes only."""
import importlib.util
from source_text import read_source_concat
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPACE = ROOT / "space"


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


find_duplicates = load("fd13", "tools/find_duplicates.py")
check_update = load("cu13", "tools/check_update.py")
bootstrap = load("bs13", "tools/bootstrap.py")
audit = load("ma13", "tools/memory_audit.py")
collector = load("col13", "space/tools/collect_memory_snapshot.py")


class FindDuplicatesLowTest(unittest.TestCase):
    def test_norm_empty_lines_not_exact_duplicates(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "user"
            (home / "memory").mkdir(parents=True)
            a = home / "memory/a.md"
            b = home / "memory/b.md"
            a.write_text("2026-12-29 2026-12-29\nreal content line here\n")
            b.write_text("2027-01-01 2027-01-01\nreal content line here\n")
            rows = find_duplicates.collect_rows(home, [a, b])
            texts = [r[2] for r in rows]
            self.assertEqual(texts, ["real content line here"] * 2)
            self.assertEqual(rows[0][0], "~/memory/a.md")

    def test_display_prefix_not_rewritten_for_sibling_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "user"
            sibling = Path(tmp) / "user2"
            home.mkdir(); sibling.mkdir()
            f = sibling / "x.md"
            f.write_text("a sufficiently long content line\n")
            rows = find_duplicates.collect_rows(home, [f])
            self.assertEqual(rows[0][0], str(f))


class CanonicalExpandLowTest(unittest.TestCase):
    def test_tilde_user_never_expands(self):
        p = check_update._canonical_expand("~root/repo")
        self.assertNotEqual(str(p), "/root/repo")
        self.assertTrue(str(p).endswith("/~root/repo"), p)
        rel = check_update._canonical_expand("workspace/repo")
        self.assertTrue(rel.is_absolute())
        self.assertTrue(str(rel).endswith("/workspace/repo"))

    def test_stamp_repo_dir_control_chars_rejected_both(self):
        stamp = {"version": 1, "commit": "a" * 40,
                 "deployedAt": "2026-12-28T00:00:00Z",
                 "source": "archive", "repoDir": "~/repo\n/etc"}
        self.assertIsNone(check_update.normalize_stamp(stamp)[0])
        self.assertIsNone(bootstrap.normalize_stamp(stamp)[0])

    def test_ls_remote_invalid_sha_inconclusive(self):
        with mock.patch.object(check_update, "git_run",
                               return_value=(0, "notasha refs/heads/main", "")):
            sha, err = check_update.ls_remote_main()
        self.assertIsNone(sha)
        self.assertIn("no valid main SHA", err)


class StampParentToctouTest(unittest.TestCase):
    def _home_with_symlinked_tools(self, tmp):
        home = Path(tmp) / "home"
        outside = Path(tmp) / "outside"
        (home / "workspace").mkdir(parents=True)
        outside.mkdir()
        (outside / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive",
            "repoDir": "~/workspace/repo"}))
        (home / "workspace/memory-tools").symlink_to(
            outside, target_is_directory=True)
        return home

    def test_bootstrap_and_audit_refuse_symlinked_stamp_parent(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = self._home_with_symlinked_tools(tmp)
            stamp, err = bootstrap.read_stamp(home)
            self.assertIsNone(stamp)
            self.assertIn("symlink", err)
            with self.assertRaises(ValueError):
                audit.read_stamp_bounded(home)

    def test_audit_stamp_valid_and_hardlink_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            tools = home / "workspace/memory-tools"
            tools.mkdir(parents=True)
            stamp = tools / "scheme-version.json"
            stamp.write_text(json.dumps({"version": 1, "commit": "a" * 40}))
            self.assertEqual(audit.read_stamp_bounded(home)["commit"],
                             "a" * 40)
            os.link(stamp, tools / "other.json")
            with self.assertRaises(ValueError):
                audit.read_stamp_bounded(home)


class CollectorFingerprintLowTest(unittest.TestCase):
    def test_no_hash_file_mtime_moves_fingerprint(self):
        base = [{"path": "~/memory/a.md", "contentHash": "",
                 "sizeBytes": 10, "modifiedAt": "2026/12/28 00:00:00"}]
        later = [dict(base[0], modifiedAt="2026/12/29 00:00:00")]
        self.assertNotEqual(
            collector.snapshot_fingerprint(base, []),
            collector.snapshot_fingerprint(later, []))
        # Hashed files stay time-independent.
        hashed = [dict(base[0], contentHash="a" * 64)]
        hashed_later = [dict(hashed[0],
                             modifiedAt="2026/12/29 00:00:00")]
        self.assertEqual(
            collector.snapshot_fingerprint(hashed, []),
            collector.snapshot_fingerprint(hashed_later, []))

    def test_no_hash_backup_mtime_moves_fingerprint(self):
        b1 = [{"name": "a.bak", "contentHash": "", "sizeBytes": 3,
               "modifiedAt": "2026/12/28 00:00:00"}]
        b2 = [dict(b1[0], modifiedAt="2026/12/29 00:00:00")]
        self.assertNotEqual(
            collector.snapshot_fingerprint([], b1),
            collector.snapshot_fingerprint([], b2))


class RetentionLowTest(unittest.TestCase):
    def test_deleted_names_capped_and_tilde_dir_uses_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            backups = home / "workspace/memory-tools/backups"
            backups.mkdir(parents=True)
            now = time.time()
            for i in range(502):
                p = backups / f"a.md.20260101-{i:06d}-000001.pre-edit.bak"
                p.write_text("x")
                t = now - i * 60
                os.utime(p, (t, t))
            env = {k: v for k, v in os.environ.items()
                   if k != "MEMORY_RETENTION_ENABLED"}
            env["HOME"] = "/nonexistent/process-home"
            proc = subprocess.run(
                [sys.executable,
                 str(SPACE / "tools/backup_retention.py"),
                 "--home", str(home),
                 "--dir", "~/workspace/memory-tools/backups",
                 "--dry-run", "--keep", "1"],
                capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["deleted"], 501)
            self.assertEqual(len(out["deletedNames"]), 500)
            self.assertTrue(out["deletedNamesTruncated"])


class SourcePinsLowTest(unittest.TestCase):
    def test_hooks_state_writes_atomic_no_symlink_follow(self):
        for name in ("memory-architecture-audit",
                     "side-chat-memory-daily-cleanup",
                     "memory-repo-update-check"):
            text = (SPACE / f"hooks/{name}.sh").read_text()
            self.assertNotIn('> "$LAST_SCAN_FILE"', text, name)
            self.assertNotIn('> "$LAST_WAKE_FILE"', text, name)
            self.assertNotIn('> "$LAST_FAIL_WAKE_FILE"', text, name)
            self.assertNotIn('tmp="$STATE.tmp.$$"', text, name)
        for name in ("memory-architecture-audit",
                     "side-chat-memory-daily-cleanup"):
            text = (SPACE / f"hooks/{name}.sh").read_text()
            self.assertIn("write_state_file()", text, name)

    def test_privileged_meta_hardlink_and_cap_pins(self):
        text = read_source_concat(SPACE / "server/src/privileged.ts", SPACE / "server/src/privileged")
        self.assertIn("FILE_HASH_CAP_BYTES = 8_000_000", text)
        self.assertIn("meta.hardlink", text)
        # Env repo declaration is read on the warning path.
        self.assertIn("process.env.MEMORY_REPO_DIR", text)
        self.assertIn("readStampText(home)", text)

    def test_hook_warnings_not_errors_for_degraded(self):
        text = (SPACE / "hooks/memory-pending-push-watch.sh").read_text()
        self.assertIn('"warnings": warnings', text)
        self.assertIn("self-heal skipped (degraded state", text)
        self.assertIn("LAST_SELFHEAL_SKIP_FILE", text)


if __name__ == "__main__":
    unittest.main()
