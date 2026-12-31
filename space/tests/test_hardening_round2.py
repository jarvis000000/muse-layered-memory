"""Hardening round 2: symlink/hardlink/TOCTOU, audit integrity
token, caps-up-front, deep JSON, apply bounds, evidence locks."""
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, REPO / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


collector = load("collector_r2", "space/tools/collect_memory_snapshot.py")
apply_q = load("apply_r2", "space/tools/apply_write_queue.py")
evidence = load("evidence_r2", "tools/evidence_log.py")
audit = load("audit_r2", "tools/memory_audit.py")
retention = REPO / "space/tools/backup_retention.py"
DEEP = "[" * 500 + "]" * 500


class HomeCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools/backups").mkdir(
            parents=True)
        (self.home / "MEMORY.md").write_text("# index\n")
        collector.HOME = str(self.home)

    def tearDown(self):
        self.tmp.cleanup()


class RetentionSymlinkTest(HomeCase):
    def run_retention(self, *extra):
        return subprocess.run(
            [sys.executable, str(retention), "--home",
             str(self.home), "--enable", "--keep", "1",
             *extra], capture_output=True, text=True, timeout=30)

    def test_symlinked_backups_dir_refused_target_intact(self):
        outside = self.home / "outside"
        outside.mkdir()
        victim = outside / "a.md.20260101-000000.pre-edit.bak"
        victim.write_text("keep me")
        backups = self.home / "workspace/memory-tools/backups"
        backups.rmdir()
        backups.symlink_to(outside, target_is_directory=True)
        proc = self.run_retention()
        self.assertEqual(proc.returncode, 2, proc.stdout)
        self.assertTrue(victim.exists())

    def test_symlinked_subdir_via_dir_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        victim = outside / "a.md.20260101-000000.pre-edit.bak"
        victim.write_text("keep me")
        sub = self.home / "workspace/memory-tools/backups/sub"
        sub.symlink_to(outside, target_is_directory=True)
        proc = self.run_retention("--dir", str(sub))
        self.assertEqual(proc.returncode, 2, proc.stdout)
        self.assertTrue(victim.exists())

    def test_deep_json_config_does_not_enable(self):
        # Present-but-unparseable config refuses the run (exit 2,
        # deletes nothing) instead of silently falling back to
        # default keep/maxAgeDays.
        (self.home / "workspace/memory-tools/retention-config.json"
         ).write_text(DEEP)
        proc = subprocess.run(
            [sys.executable, str(retention), "--home",
             str(self.home)], capture_output=True, text=True,
            timeout=30)
        self.assertEqual(proc.returncode, 2, proc.stdout)
        out = json.loads(proc.stdout)
        self.assertFalse(out["enabled"])
        self.assertIn("error", out)


class CollectLockHookTest(unittest.TestCase):
    def test_hooks_append_lock_and_safe_state_write(self):
        for name in ("memory-snapshot-daily.sh",
                     "memory-pending-push-watch.sh"):
            text = (REPO / "space/hooks" / name).read_text()
            # RDWR open: append-open (>>) blocks forever on a
            # planted FIFO before flock applies; <> never blocks
            # and never truncates.
            self.assertIn('exec 9<>"$HOME/workspace/memory-tools/'
                          '.collect.lock"', text, name)
            self.assertNotIn('exec 9>>"', text, name)
            self.assertNotIn('exec 9>"', text, name)
            self.assertIn("write_state_file()", text, name)
            self.assertNotIn('> "$LAST_', text, name)
            self.assertNotIn('> "$FINGERPRINT_FILE"', text, name)

    def test_write_state_file_replaces_symlink_not_target(self):
        text = (REPO / "space/hooks/memory-snapshot-daily.sh"
                ).read_text()
        start = text.index("write_state_file() {")
        end = text.index("\n}\n", start) + 3
        fn = text[start:end]
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "victim"
            target.write_text("original")
            state = Path(td) / "state"
            state.symlink_to(target)
            proc = subprocess.run(
                ["bash", "-c",
                 fn + f'\nwrite_state_file {state} newcontent\n'],
                capture_output=True, text=True, timeout=10)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(target.read_text(), "original")
            self.assertFalse(state.is_symlink())
            self.assertEqual(state.read_text(), "newcontent")


class HardlinkSecretTest(HomeCase):
    def test_collector_file_info_hardlink_metadata_only(self):
        secret = self.home / "secret.txt"
        secret.write_text("TOPSECRET")
        link = self.home / "memory/topics/notes.md"
        os.link(secret, link)
        info = collector.file_info("memory/topics/notes.md", "g", "s")
        self.assertEqual(info["content"], "")
        self.assertEqual(info["contentHash"], "")
        self.assertTrue(info["readonly"])
        with self.assertRaises(OSError):
            collector.read_text("memory/topics/notes.md")

    def test_collector_backup_hardlink_no_content_or_hash(self):
        secret = self.home / "secret.txt"
        secret.write_text("TOPSECRET")
        name = "memory__topics__a.md.20260101-000000.pre-edit.bak"
        os.link(secret,
                self.home / "workspace/memory-tools/backups" / name)
        backups = collector.collect_backups(
            ["~/memory/topics/a.md"], scope={
                "source": "default", "added": [], "removed": []})
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0]["content"], "")
        self.assertEqual(backups[0]["contentHash"], "")

    def test_apply_save_hardlink_target_refused_no_backup(self):
        secret = self.home / "secret.txt"
        secret.write_text("TOPSECRET")
        target = self.home / "memory/topics/a.md"
        os.link(secret, target)
        applier = apply_q.Applier(self.home, dry_run=False)
        with self.assertRaises(apply_q.OpError):
            applier.op_save_file({
                "path": "memory/topics/a.md", "content": "new",
                "baseHash": hashlib.sha256(b"TOPSECRET").hexdigest()})
        self.assertEqual(secret.read_text(), "TOPSECRET")
        self.assertEqual(list(
            (self.home / "workspace/memory-tools/backups")
            .iterdir()), [])

    def test_evidence_append_hardlink_refused(self):
        secret = self.home / "secret.txt"
        secret.write_text("TOPSECRET")
        (self.home / "memory").mkdir(exist_ok=True)
        os.link(secret, self.home / "memory/evidence-abcd1234.md")
        with self.assertRaises(ValueError):
            evidence.append_evidence(
                self.home, "abcd1234", "req", ["x.md:1 — y"])
        self.assertEqual(secret.read_text(), "TOPSECRET")


class AuditIntegrityTest(HomeCase):
    def write_fake_audit(self, body):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        (tools / "memory_audit.py").write_text(body)

    def test_static_ok_script_fails_token(self):
        self.write_fake_audit("print('\\nOK: fine')\n")
        ok, output, warnings, _ = collector.run_audit()
        self.assertIs(ok, False)
        self.assertIn("token", output + " ".join(warnings))

    def test_canonical_mismatch_never_executes(self):
        marker = self.home / "ran"
        self.write_fake_audit(
            f"open({str(marker)!r}, 'w').write('x')\n"
            "print('\\nOK: fine')\n")
        repo = self.home / "workspace/muse-layered-memory/tools"
        repo.mkdir(parents=True)
        (repo / "memory_audit.py").write_text("# canonical\n")
        ok, output, warnings, _ = collector.run_audit()
        self.assertIs(ok, False)
        self.assertFalse(marker.exists())
        self.assertIn("canonical", output + " ".join(warnings))

    def test_real_audit_echoes_token_hash(self):
        env = dict(os.environ,
                   MEMORY_AUDIT_INTEGRITY_TOKEN="a" * 32)
        proc = subprocess.run(
            [sys.executable, str(REPO / "tools/memory_audit.py"),
             "--home", str(self.home), "--repo",
             str(self.home / "no-repo")],
            capture_output=True, text=True, env=env, timeout=30)
        expected = "AUDIT-INTEGRITY: " + hashlib.sha256(
            b"a" * 32).hexdigest()
        self.assertIn(expected, proc.stdout)
        self.assertNotIn("a" * 32, proc.stdout)


class CollectorCapsFrontTest(HomeCase):
    def test_file_cap_before_reading_overflow(self):
        for i in range(6):
            (self.home / f"memory/topics/t{i}.md").write_text("x")
        calls = []
        real = collector.file_info

        def counting(*a, **kw):
            calls.append(a[0])
            return real(*a, **kw)

        with mock.patch.object(collector, "MAX_FILES", 3), \
                mock.patch.object(collector, "file_info", counting):
            files, *_rest, truncated, _budget = \
                collector.collect_files("# index\n")
        self.assertLessEqual(len(files), 3)
        self.assertTrue(truncated)
        # Overflow topic files were never opened/read (missing
        # L0 probes aside, at most cap-1 topics are read).
        topic_calls = [c for c in calls
                       if c.startswith("memory/topics/")]
        self.assertLessEqual(len(topic_calls), 2)

    def test_oversize_file_bounded_hash(self):
        big = self.home / "memory/topics/big.md"
        with open(big, "wb") as f:
            f.seek(9_000_000)
            f.write(b"end")
        info = collector.file_info("memory/topics/big.md", "g", "s")
        self.assertTrue(info["truncated"])
        self.assertLessEqual(len(info["content"]), 1_000_000)
        self.assertEqual(len(info["contentHash"]), 64)


class DeepJsonTest(HomeCase):
    def test_all_loaders_reject_deep(self):
        for mod in (collector, apply_q, audit):
            with self.assertRaises(ValueError):
                mod.loads_json_safe(DEEP)
        scope = self.home / "workspace/memory-tools/inventory-scope.json"
        scope.write_text(DEEP)
        self.assertEqual(
            collector.load_inventory_scope()["source"],
            "fallback-invalid")
        self.assertEqual(
            apply_q.load_inventory_scope(self.home)["source"],
            "fallback-invalid")

    def test_apply_ops_deep_json_clean_exit(self):
        env = dict(os.environ, MEMORY_WRITE_QUEUE_TOKEN="t")
        proc = subprocess.run(
            [sys.executable,
             str(REPO / "space/tools/apply_write_queue.py"),
             "--batch", "b", "--home", str(self.home)],
            input=DEEP, capture_output=True, text=True, env=env,
            timeout=30)
        self.assertEqual(proc.returncode, 2)
        self.assertFalse(json.loads(proc.stdout)["ok"])


class ApplyBoundsTest(HomeCase):
    def test_oversize_target_refused_before_backup(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("x" * 100)
        applier = apply_q.Applier(self.home, dry_run=False)
        with mock.patch.object(apply_q, "MAX_TARGET_BYTES", 10):
            with self.assertRaises(apply_q.OpError):
                applier.op_save_file({
                    "path": "memory/topics/a.md", "content": "new",
                    "baseHash": hashlib.sha256(
                        b"x" * 100).hexdigest()})

    def test_delete_lines_total_items_cap(self):
        applier = apply_q.Applier(self.home, dry_run=True)
        item = {"text": "x", "line": 1,
                "contextHash": "a" * 64}
        stage = {"path": "memory/topics/a.md",
                 "baseHash": "b" * 64, "afterHash": "c" * 64,
                 "items": [item] * 3000}
        with self.assertRaises(apply_q.OpError):
            applier._delete_lines_stages(
                {"stages": [stage, dict(stage)]})

    def test_whitelist_snippet_total_cap(self):
        applier = apply_q.Applier(self.home, dry_run=True)
        entries = [{"hash": f"h{i}", "snippet": "x" * 100_000}
                   for i in range(21)]
        with self.assertRaises(apply_q.OpError):
            applier.op_whitelist_sync({"entries": entries})


class EvidenceBoundsTest(HomeCase):
    def test_lock_wait_bounded(self):
        import fcntl
        (self.home / "memory").mkdir(exist_ok=True)
        lock = self.home / "memory/.evidence-abcd1234.lock"
        fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            start = time.monotonic()
            with mock.patch.object(
                    evidence, "LOCK_TIMEOUT_SECONDS", 0.3):
                with self.assertRaises(ValueError):
                    evidence.append_evidence(
                        self.home, "abcd1234", "req", ["x:1 — y"])
            self.assertLess(time.monotonic() - start, 5)
        finally:
            os.close(fd)

    def test_evidence_caps_and_keep_cap(self):
        with self.assertRaises(ValueError):
            evidence.append_evidence(
                self.home, "abcd1234", "req",
                ["x" * (evidence.MAX_EVIDENCE_LINE_CHARS + 1)])
        with self.assertRaises(ValueError):
            evidence.cleanup_evidence(
                self.home, keep_chat_ids=["a"] * 10001)

    def test_render_many_sections_linear_and_capped(self):
        sections = [f"## s{i}\n" + "x" * 1000 for i in range(1000)]
        text = evidence._render(sections)
        self.assertLessEqual(
            len(text.encode()), evidence.MAX_BYTES)
        self.assertIn("## s0", text)


class ToctouTest(HomeCase):
    def test_collector_symlinked_parent_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        (outside / "a.md").write_text("secret-ish")
        topics = self.home / "memory/topics"
        topics.rmdir()
        topics.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            collector.read_text("memory/topics/a.md")
        self.assertIsNone(
            collector.file_info("memory/topics/a.md", "g", "s"))

    def test_apply_atomic_write_symlinked_parent_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        topics = self.home / "memory/topics"
        topics.rmdir()
        topics.symlink_to(outside, target_is_directory=True)
        applier = apply_q.Applier(self.home, dry_run=False)
        with self.assertRaises(apply_q.OpError):
            applier.atomic_write(topics / "a.md", b"data")
        self.assertFalse((outside / "a.md").exists())

    def test_quarantine_delete_swapped_inode_restored(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("original")
        inode = target.lstat().st_ino
        # Swap in a different file after preflight.
        target.unlink()
        # Linux 文件系统可能复用刚释放的 inode，重建出的“新”
        # 文件会与旧 inode 相同而使测试前提失效；复用时就建一个
        # 占位文件把该 inode 占住再重建 target，直到 inode 不同。
        attempt = 0
        while True:
            target.write_text("swapped")
            if target.lstat().st_ino != inode or attempt >= 16:
                break
            target.unlink()
            (self.home / "memory/topics" / f"filler-{attempt}.md") \
                .write_text("filler")
            attempt += 1
        self.assertNotEqual(target.lstat().st_ino, inode)
        applier = apply_q.Applier(self.home, dry_run=False)
        with self.assertRaises(apply_q.OpError):
            applier.quarantine_delete(target, expected_inode=inode)
        self.assertEqual(target.read_text(), "swapped")


if __name__ == "__main__":
    unittest.main()
