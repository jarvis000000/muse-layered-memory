#!/usr/bin/env python3
"""Hardening batch behavior tests (Python tools only).

Covers: collector server-cap truncation (backups/audit), poisoned
hook-log tolerance, inventory-scope fail-closed (symlink/oversize/
corrupt), backup full-text bypass closure, fingerprint content
hash; apply global lock + setting/hook fencing, pending-mirror
validation, atomic-write mode/expected-hash/create-only; evidence
cleanup/append lock protocol; audit blind spots (hook definition
command/id/poll/env, whitelist shape, stamp repoDir traversal,
-2.sh reference/existence, unknown scheme script, pending shape);
low-risk tools (retention grouping/config, check_update git env,
bootstrap bounded reads, find_duplicates bounds).

Temp homes only; no network.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
TOOLS = TESTS.parent / "tools"
REPO = TESTS.parent.parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


collector = load("collect_memory_snapshot_h",
                 TOOLS / "collect_memory_snapshot.py")
apply_queue = load("apply_write_queue_h",
                   TOOLS / "apply_write_queue.py")
evidence_log = load("evidence_log_h", REPO / "tools/evidence_log.py")
memory_audit = load("memory_audit_h", REPO / "tools/memory_audit.py")
check_update = load("check_update_h", REPO / "tools/check_update.py")
bootstrap = load("bootstrap_h", REPO / "tools/bootstrap.py")
find_dup = load("find_duplicates_h", REPO / "tools/find_duplicates.py")


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


class HomeCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "MEMORY.md").write_text("# index\n")
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools/backups").mkdir(
            parents=True)
        collector.HOME = str(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel, text):
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path


class CollectorCapsTest(HomeCase):
    def test_backups_capped_at_1000_newest(self):
        backups = self.home / "workspace/memory-tools/backups"
        for i in range(1005):
            name = (f"memory__topics__t{i}.md."
                    f"20260101-000000-{i:06d}.pre-edit.bak")
            path = backups / name
            path.write_text("x")
            os.utime(path, (1_700_000_000 + i, 1_700_000_000 + i))
        out = collector.collect_backups([], scope={"source": "default",
                                                   "added": [],
                                                   "removed": []})
        self.assertEqual(len(out), 1000)
        self.assertTrue(collector.LAST_BACKUPS_TRUNCATED)
        # Newest kept, oldest five dropped.
        names = {b["name"] for b in out}
        self.assertTrue(any("t1004" in n for n in names))
        self.assertFalse(any(".t0.md." in n or "t0.md" in n
                             for n in names))

    def test_audit_slice_caps(self):
        ok, output, warnings, degraded = collector.cap_audit_slice(
            False, "x" * 30000 + "\nWARNINGS:\n - boom",
            [f"w{i}" + "y" * 600 for i in range(150)],
            [f"d{i}" + "z" * 600 for i in range(30)])
        self.assertLessEqual(len(output), 20000)
        self.assertIn("boom", output)  # tail conclusion kept
        self.assertLessEqual(len(warnings), 100)
        self.assertTrue(all(len(w) <= 500 for w in warnings))
        self.assertLessEqual(len(degraded), 20)
        self.assertTrue(all(len(d) <= 500 for d in degraded))

    def test_poisoned_hook_log_and_definition(self):
        hook = collector.HOOKS[0]
        self.write(f"hooks/definitions/{hook['id']}.json",
                   json.dumps(["not", "a", "dict"]))
        rows = [
            "42",
            json.dumps({"started_at_ms": "soon", "dry_run": "yes",
                        "payload": "nope"}),
            json.dumps({"started_at_ms": 1_700_000_000_000,
                        "outcome": ["unhashable"],
                        "payload": {"candidates": True,
                                    "warnings": -5,
                                    "script_logs": [
                                        {"message": 7}, "junk",
                                        {"message": "ok"}]}}),
            json.dumps({"started_at_ms": 1_700_000_100_000,
                        "payload": {"reason": ["x"],
                                    "count": 10 ** 30}}),
            "not json at all",
            json.dumps({"started_at_ms": float("nan")}),
        ]
        self.write(f"hooks/logs/{hook['id']}.jsonl",
                   "\n".join(rows) + "\n")
        result = collector.collect_hook(hook)  # must not raise
        self.assertEqual(result["id"], hook["id"])
        for record in result["records"]:
            self.assertIsInstance(record["label"], str)
            self.assertLessEqual(len(record["result"]), 500)

    def test_classify_poisoned_counts(self):
        label, result, *_rest = collector.classify(
            "memory-snapshot-daily",
            {"payload": {"files": True, "backupsDeleted": -1,
                         "error": "e" * 1000}})
        self.assertIsInstance(label, str)
        self.assertLessEqual(len(result), 500)

    def test_scope_symlink_and_oversize_fail_closed(self):
        scope = self.home / "workspace/memory-tools/inventory-scope.json"
        target = self.write("elsewhere.json", json.dumps(
            {"version": 1, "added": [], "removed": []}))
        scope.symlink_to(target)
        loaded = collector.load_inventory_scope()
        self.assertEqual(loaded["source"], "fallback-invalid")
        self.assertTrue(collector.is_inventoried("MEMORY.md", loaded))
        self.assertFalse(collector.is_inventoried(
            "memory/topics/keep.md", loaded))
        scope.unlink()
        scope.write_text(" " * (collector.SCOPE_FILE_MAX_BYTES + 1))
        self.assertEqual(collector.load_inventory_scope()["source"],
                         "fallback-invalid")
        # Backups are not even listed under a corrupt scope.
        self.write("workspace/memory-tools/backups/"
                   "MEMORY.md.20260101-000000-000001.pre-edit.bak",
                   "secret-ish")
        self.assertEqual(collector.collect_backups(
            [], scope=loaded), [])

    def test_backup_full_text_bypass_closed(self):
        self.write("memory/topics/keep.md", "keep body")
        backups = "workspace/memory-tools/backups"
        cases = {
            # legitimate inventoried topic backup: full text
            "memory__topics__keep.md.20260101-000000-000001.pre-edit.bak":
                "keep body",
            # unknown source: metadata only
            "random-notes.20260101-000000-000002.pre-edit.bak":
                "unknown body",
            # case-variant metadata-only path
            "CONFIG__settings.json.20260101-000000-000003.pre-edit.bak":
                "config body",
            # legacy name guessing a topic that is not inventoried
            "ghost-topic-2026-01-01.md": "ghost body",
            # evidence log backup
            "memory__evidence-abc12345.md.20260101-000000-000004.pre-edit.bak":
                "evidence body",
            # memory-tools state backup
            "workspace__memory-tools__pending-push.json.20260101-000000-000005.pre-edit.bak":
                "state body",
        }
        for name, body in cases.items():
            self.write(f"{backups}/{name}", body)
        scope = {"source": "default", "added": [], "removed": []}
        out = {b["name"]: b for b in
               collector.collect_backups([], scope=scope)}
        legit = [n for n in cases if "keep" in n][0]
        self.assertEqual(out[legit]["content"], "keep body")
        for name in cases:
            if name != legit:
                self.assertEqual(out[name]["content"], "", name)

    def test_fingerprint_backup_content_hash(self):
        files = [{"path": "~/MEMORY.md", "contentHash": "a" * 64,
                  "sizeBytes": 10}]
        base = [{"name": "b.bak", "sizeBytes": 5,
                 "contentHash": "b" * 64, "content": "12345"}]
        changed = [dict(base[0], contentHash="c" * 64,
                        content="54321")]
        self.assertNotEqual(
            collector.snapshot_fingerprint(files, base, True, [], []),
            collector.snapshot_fingerprint(files, changed, True, [], []))
        # Hook-log files do not churn the fingerprint.
        with_log = files + [{"path": "~/hooks/logs/x.jsonl",
                             "contentHash": "d" * 64, "sizeBytes": 99}]
        self.assertEqual(
            collector.snapshot_fingerprint(files, base, True, [], []),
            collector.snapshot_fingerprint(with_log, base, True, [], []))

    def test_stamp_repo_dir_traversal(self):
        default = self.home / "workspace/muse-layered-memory"
        for evil in ("~/..", "/etc", "~/../../etc", "~root/x"):
            resolved = collector.resolve_stamp_repo_dir(
                str(self.home), evil, default)
            real = Path(os.path.realpath(resolved))
            home_real = Path(os.path.realpath(self.home))
            self.assertTrue(
                real == home_real or home_real in real.parents,
                (evil, resolved))
        inside = collector.resolve_stamp_repo_dir(
            str(self.home), "~/workspace/archive-abc", default)
        self.assertEqual(
            Path(inside), Path(self.home) / "workspace/archive-abc")
        # Escaping repoDir: fallback + exactly one warning naming
        # MEMORY_REPO_DIR; inside repoDir warns never.
        warnings = []
        resolved = collector.resolve_stamp_repo_dir(
            str(self.home), "~/../../etc", default, warnings)
        self.assertEqual(Path(resolved), default)
        self.assertEqual(len(warnings), 1)
        self.assertIn("stamp repoDir escapes home", warnings[0])
        self.assertIn("MEMORY_REPO_DIR", warnings[0])
        collector.resolve_stamp_repo_dir(
            str(self.home), "~/workspace/archive-abc", default,
            warnings)
        self.assertEqual(len(warnings), 1)

    def test_run_audit_stamp_escape_warns_once_degraded(self):
        # Fake audit passes clean against the fallback repo; the
        # escaping stamp repoDir must still surface once as a
        # degraded reason naming MEMORY_REPO_DIR, never ok.
        tools = self.home / "workspace/memory-tools"
        (tools / "memory_audit.py").write_text(
            "import hashlib, os\n"
            "print('\\nOK: fine')\n"
            "print('AUDIT-INTEGRITY: ' + hashlib.sha256(os.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n")
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "source": "archive",
             "repoDir": "~/../../etc"}))
        ok, output, warnings, degraded = collector.run_audit()
        self.assertIs(ok, False)
        self.assertEqual(warnings, [])
        self.assertEqual(len(degraded), 1)
        self.assertIn("stamp repoDir escapes home", degraded[0])
        self.assertIn("MEMORY_REPO_DIR", degraded[0])
        self.assertEqual(
            output.count("stamp repoDir escapes home"), 1)


class ApplyFencingTest(HomeCase):
    def applier(self, dry=False):
        return apply_queue.Applier(self.home, dry)

    def bool_op(self, enabled, set_at, setting_id="s1"):
        return {"kind": "evidence-card-setting", "payloadJson": {
            "version": 1, "enabled": enabled,
            "settingId": setting_id, "setAt": set_at}}

    def test_late_old_setting_does_not_roll_back(self):
        applier = self.applier()
        applier.apply(self.bool_op(False, "2026-01-02T00:00:00Z"))
        note = applier.apply(
            self.bool_op(True, "2026-01-01T00:00:00Z", "s0"))
        self.assertIn("过期跳过", note)
        self.assertIn("evidence-card.json", note)
        self.assertIn("enabled=true", note)
        data = json.loads((self.home / "workspace/memory-tools"
                           / "evidence-card.json").read_text())
        self.assertIs(data["enabled"], False)
        # Equal setAt still applies (retry / same-ms toggle).
        applier.apply(self.bool_op(True, "2026-01-02T00:00:00Z", "s2"))
        data = json.loads((self.home / "workspace/memory-tools"
                           / "evidence-card.json").read_text())
        self.assertIs(data["enabled"], True)

    def test_future_set_at_clamped_not_poisoning(self):
        applier = self.applier()
        applier.apply(self.bool_op(False, "2999-01-01T00:00:00Z"))
        data = json.loads((self.home / "workspace/memory-tools"
                           / "evidence-card.json").read_text())
        stored = apply_queue.parse_iso8601(data["setAt"])
        self.assertLess(stored.year, 2100)

    def test_hook_toggle_fencing(self):
        hook_id = "memory-snapshot-daily"
        self.write(f"hooks/definitions/{hook_id}.json", json.dumps(
            {"id": hook_id, "enabled": True,
             "script_path": f"~/hooks/scripts/{hook_id}.sh"}))
        applier = self.applier()

        def toggle(enabled, set_at, sid):
            return {"kind": "hook-toggle", "payloadJson": {
                "version": 1, "hookId": hook_id, "enabled": enabled,
                "settingId": sid, "setAt": set_at}}

        applier.apply(toggle(False, "2026-01-02T00:00:00Z", "h1"))
        note = applier.apply(toggle(True, "2026-01-01T00:00:00Z", "h0"))
        self.assertIn("过期跳过", note)
        data = json.loads((self.home / "hooks/definitions"
                           / f"{hook_id}.json").read_text())
        self.assertIs(data["enabled"], False)

    def test_run_audit_stamp_escape_warns_once_degraded(self):
        tools = self.home / "workspace/memory-tools"
        (tools / "memory_audit.py").write_text(
            "import hashlib, os\n"
            "print('\\nOK: fine')\n"
            "print('AUDIT-INTEGRITY: ' + hashlib.sha256(os.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n")
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "source": "archive",
             "repoDir": "/etc"}))
        applier = self.applier()
        applier.memory_changed = True
        result = applier.run_audit()
        self.assertIs(result["ok"], False)
        self.assertIs(result["degraded"], True)
        self.assertEqual(len(result["warnings"]), 1)
        self.assertIn("stamp repoDir escapes home",
                      result["warnings"][0])
        self.assertIn("MEMORY_REPO_DIR", result["warnings"][0])

    def test_run_audit_early_return_keeps_stamp_warning(self):
        # Missing/empty audit script returns before the audit
        # runs; a stamp repoDir escaping home must still surface
        # (degraded), not be dropped with the early return.
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "source": "archive", "repoDir": "/etc"}))
        for script in (None, ""):
            if script is None:
                (tools / "memory_audit.py").unlink(missing_ok=True)
            else:
                (tools / "memory_audit.py").write_text(script)
            applier = self.applier()
            applier.memory_changed = True
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MEMORY_REPO_DIR", None)
                result = applier.run_audit()
            self.assertFalse(result["ran"], result)
            self.assertTrue(result["degraded"], result)
            self.assertTrue(
                any("stamp repoDir escapes home" in w
                    for w in result["warnings"]), result)
            self.assertTrue(
                any("审计脚本" in w for w in result["warnings"]),
                result)

    def test_pending_mirror_validation(self):
        applier = self.applier()
        for payload in ({"count": 2, "ids": [1]},
                        {"count": 1, "ids": [1, 1]},
                        {"count": 1, "ids": [0]},
                        {"count": 1, "ids": [True]},
                        {"ids": [1]},
                        {"count": 0},
                        {"count": 1, "ids": [1],
                         "updatedAt": "2999-01-01T00:00:00Z"}):
            with self.assertRaises(apply_queue.OpError, msg=str(payload)):
                applier.apply({"kind": "pending-mirror",
                               "payloadJson": payload})
        note = applier.apply({"kind": "pending-mirror", "payloadJson":
                              {"count": 2, "ids": [3, 4]}})
        self.assertIn("count=2", note)
        self.assertIn("ids=2", note)

    def test_pending_mirror_set_at_fencing(self):
        applier = self.applier()
        target = (self.home / "workspace/memory-tools"
                  / "pending-push.json")
        now = datetime.now(timezone.utc)

        def iso(dt):
            return dt.astimezone(timezone.utc).isoformat() \
                .replace("+00:00", "Z")

        def mirror(ids, set_at=None):
            payload = {"count": len(ids), "ids": ids}
            if set_at is not None:
                payload["setAt"] = iso(set_at)
            return applier.apply({"kind": "pending-mirror",
                                  "payloadJson": payload})

        # Delayed landing must not mis-fence: first mirror set
        # 2h ago lands now (updatedAt=now); a second mirror set
        # 1h ago is newer by setAt even though its setAt is
        # older than the file's updatedAt landing time.
        mirror([1], now - timedelta(hours=2))
        data = json.loads(target.read_text())
        self.assertEqual(data["setAt"], iso(now - timedelta(hours=2)))
        self.assertGreater(
            apply_queue.parse_iso8601(data["updatedAt"]),
            now - timedelta(hours=1))
        note = mirror([2], now - timedelta(hours=1))
        self.assertNotIn("过期跳过", note)
        self.assertEqual(json.loads(target.read_text())["ids"], [2])
        # Older setAt fences: late old batch does not roll back.
        note = mirror([3], now - timedelta(hours=3))
        self.assertIn("过期跳过", note)
        self.assertEqual(json.loads(target.read_text())["ids"], [2])
        # Legacy payload without setAt never fences, but the
        # overwrite preserves the stored setAt: dropping it
        # would disarm fencing for late older batches.
        note = mirror([4])
        self.assertNotIn("过期跳过", note)
        data = json.loads(target.read_text())
        self.assertEqual(data["ids"], [4])
        self.assertEqual(data["setAt"], iso(now - timedelta(hours=1)))
        # A late batch older than the preserved stamp still
        # fences after the legacy overwrite.
        note = mirror([7], now - timedelta(hours=2))
        self.assertIn("过期跳过", note)
        self.assertEqual(json.loads(target.read_text())["ids"], [4])
        # Legacy file without setAt carries no fencing stamp:
        # its fresh updatedAt does not block a setAt payload.
        target.write_text(json.dumps(
            {"count": 1, "ids": [9], "updatedAt": iso(now)}))
        note = mirror([5], now - timedelta(hours=1))
        self.assertNotIn("过期跳过", note)
        self.assertEqual(json.loads(target.read_text())["ids"], [5])
        # Future setAt (>5min) still rejected, file untouched.
        with self.assertRaises(apply_queue.OpError):
            mirror([6], now + timedelta(hours=1))
        self.assertEqual(json.loads(target.read_text())["ids"], [5])

    def test_scope_corrupt_only_memory_writable_but_repairable(self):
        self.write("workspace/memory-tools/inventory-scope.json",
                   "{broken")
        self.assertTrue(apply_queue.is_writable_rel(
            "MEMORY.md", self.home))
        self.assertFalse(apply_queue.is_writable_rel(
            "memory/topics/keep.md", self.home))
        applier = self.applier()
        note = applier.apply({
            "kind": "inventory-scope-setting",
            "payloadJson": {"version": 1, "settingId": "fix",
                            "setAt": "2026-01-01T00:00:00Z",
                            "added": [], "removed": []}})
        self.assertIn("inventory-scope.json", note)
        self.assertTrue(apply_queue.is_writable_rel(
            "memory/topics/keep.md", self.home))

    def test_atomic_write_mode_and_guards(self):
        applier = self.applier()
        target = self.write("memory/topics/mode.md", "old")
        os.chmod(target, 0o777)
        applier.atomic_write(target, b"new")
        self.assertEqual(target.stat().st_mode & 0o7777, 0o755)
        os.chmod(target, 0o4755)
        applier.atomic_write(target, b"newer")
        self.assertEqual(target.stat().st_mode & 0o7777, 0o755)
        with self.assertRaises(apply_queue.OpError):
            applier.atomic_write(target, b"x",
                                 expected_hash=sha("other"))
        self.assertEqual(target.read_text(), "newer")
        with self.assertRaises(apply_queue.OpError):
            applier.atomic_write(target, b"x", create_only=True)
        fresh = self.home / "memory/topics/fresh.md"
        applier.atomic_write(fresh, b"born", create_only=True)
        self.assertEqual(fresh.read_text(), "born")

    def test_backup_name_collision_never_overwrites(self):
        applier = self.applier()
        first = applier.backup("MEMORY.md", b"one", "pre-edit")
        with mock.patch.object(
                apply_queue, "datetime",
                wraps=apply_queue.datetime) as fake_dt:
            # Force the same stamp as the first backup.
            stamp = first.split(".")[2]
            parsed = apply_queue.datetime.strptime(
                stamp, "%Y%m%d-%H%M%S-%f").replace(
                tzinfo=apply_queue.timezone.utc)
            fake_dt.now.return_value = parsed
            second = applier.backup("MEMORY.md", b"two", "pre-edit")
        self.assertNotEqual(first, second)
        backups = self.home / "workspace/memory-tools/backups"
        self.assertEqual((backups / first).read_bytes(), b"one")
        self.assertEqual((backups / second).read_bytes(), b"two")

    def test_global_lock_blocks_second_batch(self):
        fd = apply_queue.acquire_global_lock(self.home, dry_run=False)
        try:
            with self.assertRaises(apply_queue.OpError):
                apply_queue.acquire_global_lock(
                    self.home, dry_run=False, timeout=0.3)
        finally:
            os.close(fd)
        fd = apply_queue.acquire_global_lock(
            self.home, dry_run=False, timeout=1)
        os.close(fd)

    def test_dry_run_creates_no_lock(self):
        fresh = Path(self.tmp.name) / "fresh-home"
        fresh.mkdir()
        self.assertIsNone(apply_queue.acquire_global_lock(
            fresh, dry_run=True))
        self.assertFalse((fresh / "workspace").exists())


class EvidenceLockTest(HomeCase):
    def test_cleanup_waits_for_append_lock_and_rechecks(self):
        result = evidence_log.append_evidence(
            self.home, "chat12345678", "req", ["ev one"])
        path = self.home / "memory/evidence-chat1234.md"
        old = time.time() - 30 * 86400
        os.utime(path, (old, old))
        lock_path = self.home / "memory/.evidence-chat1234.lock"
        fd = evidence_log._acquire_lock(lock_path)
        outcome = {}

        def run_cleanup():
            outcome.update(evidence_log.cleanup_evidence(
                self.home, days=7))

        thread = threading.Thread(target=run_cleanup)
        thread.start()
        time.sleep(0.3)
        # Cleanup must not delete while the append lock is held;
        # simulate the append landing (fresh mtime) then release.
        self.assertTrue(path.exists())
        evidence_log.append_evidence(
            self.home, "other9999999", "req", ["x"])  # unrelated
        os.utime(path, None)
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
        thread.join(timeout=10)
        self.assertFalse(thread.is_alive())
        # Refreshed file survived; reported deferred, not deleted.
        self.assertTrue(path.exists())
        self.assertEqual(outcome["deleted"], [])

    def test_lock_generation_retry(self):
        mem = self.home / "memory"
        mem.mkdir(exist_ok=True)
        lock_path = mem / ".evidence-gen12345.lock"
        fd1 = evidence_log._acquire_lock(lock_path)
        # Cleanup-style unlink while held, then a new generation.
        lock_path.unlink()
        fd2 = evidence_log._acquire_lock(lock_path, timeout=1)
        self.assertIsNotNone(fd2)
        self.assertNotEqual(os.fstat(fd1).st_ino,
                            os.fstat(fd2).st_ino)
        for fd in (fd1, fd2):
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def test_symlink_lock_refused_and_mode_stripped(self):
        mem = self.home / "memory"
        mem.mkdir(exist_ok=True)
        target = self.write("elsewhere.lock", "")
        (mem / ".evidence-sym12345.lock").symlink_to(target)
        with self.assertRaises(ValueError):
            evidence_log.append_evidence(
                self.home, "sym123456789", "req", ["ev"])
        evidence_log.append_evidence(
            self.home, "mode12345678", "req", ["ev"])
        path = mem / "evidence-mode1234.md"
        os.chmod(path, 0o777)
        evidence_log.append_evidence(
            self.home, "mode12345678", "req2", ["ev2"])
        self.assertEqual(path.stat().st_mode & 0o7777, 0o755)


class AuditBlindSpotsTest(HomeCase):
    def audit_warnings(self):
        warnings, _notes = memory_audit.audit(self.home, None)
        return warnings

    def test_hook_definition_command_id_poll_env(self):
        hook_id = "memory-snapshot-daily"
        self.write(f"hooks/definitions/{hook_id}.json", json.dumps({
            "id": "someone-else", "enabled": True,
            "script_path": "~/hooks/scripts/evil.sh",
            "poll_interval_secs": "fast",
            "env": {"LD_PRELOAD": "/tmp/x.so"}}))
        warnings = self.audit_warnings()
        joined = "\n".join(warnings)
        self.assertIn("id mismatch", joined)
        self.assertIn("does not reference its own script", joined)
        self.assertIn("poll_interval_secs mismatch", joined)
        self.assertIn("unknown keys", joined)

    def test_referenced_missing_minus2_and_unknown_script(self):
        hook_id = "memory-pending-push-watch"
        self.write(f"hooks/definitions/{hook_id}.json", json.dumps({
            "id": hook_id, "enabled": True,
            "script_path": f"~/hooks/scripts/{hook_id}-2.sh",
            "poll_interval_secs": 60}))
        self.write("hooks/scripts/memory-evil-extra.sh", "#!/bin/sh\n")
        self.write("hooks/scripts/other-product.sh", "#!/bin/sh\n")
        joined = "\n".join(self.audit_warnings())
        self.assertIn("references missing -2 script", joined)
        self.assertIn("unknown scheme hook script", joined)
        self.assertNotIn("other-product", joined)

    def test_whitelist_shape_and_legacy_ok(self):
        tools = self.home / "workspace/memory-tools"
        (tools / "restriction-whitelist.json").write_text(json.dumps(
            {"version": 1, "count": 3, "hashes": ["a", "b"],
             "entries": [{"hash": "a"}, {"hash": "a"}]}))
        joined = "\n".join(self.audit_warnings())
        self.assertIn("disagree", joined)
        self.assertIn("duplicate hashes", joined)
        (tools / "restriction-whitelist.json").write_text(json.dumps(
            {"count": 0, "hashes": []}))
        joined = "\n".join(self.audit_warnings())
        self.assertNotIn("restriction-whitelist.json count", joined)
        self.assertNotIn("disagree", joined)

    def test_pending_shape_and_future_stamp(self):
        tools = self.home / "workspace/memory-tools"
        (tools / "pending-push.json").write_text(json.dumps(
            {"count": 5, "ids": [1],
             "updatedAt": "2999-01-01T00:00:00Z"}))
        joined = "\n".join(self.audit_warnings())
        self.assertIn("count/ids mismatch", joined)
        self.assertIn("in the future", joined)

    def test_stamp_repo_dir_traversal_degrades(self):
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "commit": "a" * 40,
             "deployedAt": "2026-01-01T00:00:00Z",
             "source": "archive", "repoDir": "~/../../etc"}))
        proc = subprocess.run(
            [sys.executable, str(REPO / "tools/memory_audit.py"),
             "--home", str(self.home)],
            capture_output=True, text=True, timeout=60)
        self.assertIn("stamp repoDir escapes home", proc.stdout)
        self.assertIn("MEMORY_REPO_DIR", proc.stdout)
        self.assertEqual(
            proc.stdout.count("stamp repoDir escapes home"), 1)


class LowRiskToolsTest(HomeCase):
    def run_retention(self, *extra):
        proc = subprocess.run(
            [sys.executable, str(TOOLS / "backup_retention.py"),
             "--home", str(self.home), *extra],
            capture_output=True, text=True, timeout=60)
        return proc.returncode, json.loads(proc.stdout)

    def test_retention_unknown_grouping_and_config_guards(self):
        backups = self.home / "workspace/memory-tools/backups"
        for i in range(4):
            path = backups / f"mystery-{i}.bak"
            path.write_text("x")
            old = time.time() - (100 + i) * 86400
            os.utime(path, (old, old))
        # Same-stem unknown backups group together: keep=1 keeps
        # only the newest instead of each being its own newest.
        for i in range(3):
            path = backups / f"orphan.2026010{i}-000000.pre-edit.bak"
            path.write_text("x")
            old = time.time() - (50 + i) * 86400
            os.utime(path, (old, old))
        code, out = self.run_retention(
            "--enable", "--keep", "1", "--max-age-days", "36500")
        self.assertEqual(code, 0, out)
        self.assertGreaterEqual(out["deleted"], 2)
        # NaN / oversize config values refuse.
        (self.home / "workspace/memory-tools"
         / "retention-config.json").write_text(
            '{"enabled": true, "maxAgeDays": NaN}')
        code, out = self.run_retention()
        self.assertEqual(code, 2)
        self.assertIn("error", out)

    def test_check_update_git_env_sanitized(self):
        seen = {}

        def fake_popen(cmd, **kwargs):
            seen["cmd"] = cmd
            seen["env"] = kwargs.get("env", {})
            seen["cwd"] = kwargs.get("cwd")
            # git_run captures bounded output via select on pipes.
            def pipe(text):
                read_fd, write_fd = os.pipe()
                os.write(write_fd, text.encode())
                os.close(write_fd)
                return os.fdopen(read_fd, "rb")
            proc = mock.Mock(returncode=0)
            proc.stdout = pipe("a" * 40 + "\trefs")
            proc.stderr = pipe("")
            proc.wait = lambda timeout=None: 0
            return proc

        with mock.patch.dict(os.environ,
                             {"GIT_DIR": "/evil", "GIT_SSH_COMMAND": "x",
                              "https_proxy": "http://evil"}), \
                mock.patch.object(check_update.subprocess, "Popen",
                                  fake_popen):
            sha, err = check_update.ls_remote_main()
        self.assertEqual(sha, "a" * 40)
        self.assertNotIn("GIT_DIR", seen["env"])
        self.assertNotIn("GIT_SSH_COMMAND", seen["env"])
        self.assertNotIn("https_proxy", seen["env"])
        self.assertEqual(seen["env"]["GIT_CONFIG_GLOBAL"], os.devnull)
        self.assertEqual(seen["cwd"], "/")

    def test_check_update_gitdir_escape_falls_back(self):
        clone = self.home / "clone"
        clone.mkdir()
        (clone / ".git").write_text("gitdir: /etc/evil\n")
        stamp = self.home / "stamp.json"
        stamp.write_text(json.dumps(
            {"version": 1, "commit": "b" * 40,
             "deployedAt": "2026-01-01T00:00:00Z",
             "source": "archive"}))
        with mock.patch.object(check_update, "remote_main",
                               return_value=("b" * 40, "")):
            result = check_update.check(clone, stamp)
        self.assertEqual(result["mode"], "archive")
        self.assertIn("broken .git", result["error"])

    def test_bootstrap_bounded_and_definition_checks(self):
        self.write("AGENTS.md", "layered memory " + "x" * 2_000_000)
        hook_id = "memory-snapshot-daily"
        self.write(f"hooks/definitions/{hook_id}.json", json.dumps({
            "id": "wrong", "enabled": True,
            "script_path": "~/hooks/scripts/evil.sh"}))
        done, todo = bootstrap.inventory(self.home, None)
        joined = "\n".join(todo)
        self.assertIn("AGENTS.md", joined)
        self.assertIn(hook_id, joined)

    def test_find_duplicates_bounded_and_still_works(self):
        line = "这是一条足够长的重复记忆行用于检测完全重复候选"
        self.write("memory/topics/a.md", line + "\n")
        self.write("memory/topics/b.md", line + "\n")
        big = self.write("memory/topics/big.md",
                         "y" * 3_000_000 + "\n")
        outside = self.write("outside.md", line + "\n")
        (self.home / "memory/topics/link.md").symlink_to(outside)
        rows = find_dup.collect_rows(
            self.home, find_dup.collect_files(self.home))
        displays = {r[0] for r in rows}
        self.assertIn("~/memory/topics/a.md", displays)
        self.assertNotIn("~/memory/topics/big.md", displays)
        self.assertNotIn("~/memory/topics/link.md", displays)
        proc = subprocess.run(
            [sys.executable, str(REPO / "tools/find_duplicates.py"),
             "--home", str(self.home)],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("完全重复组: 1", proc.stdout)


if __name__ == "__main__":
    unittest.main()
