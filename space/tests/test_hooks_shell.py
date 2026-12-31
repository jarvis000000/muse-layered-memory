#!/usr/bin/env python3
"""Shell hook tests — fake runtime/date, temp home only.

Covers memory-snapshot-daily (hourly formal collect every poll —
legacy last-run-date never blocks, maintenance once daily after
02:20, failure wake once per day while hourly retries continue —
retention opt-in payload honesty, memory-tools-over-ts-spaces tool
resolution, wake-first last-wake),
memory-architecture-audit (wake-first last-wake/last-scan), and
memory-repo-update-check (archive-mode once-per-SHA update wake,
missing deploy stamp wakes once ever, no-network silent record).
The hooks' `date` calls are faked via PATH so the Shanghai
time-of-day gates are deterministic; wake failure is injected via
WAKE_FAIL=1 in the fake hook runtime.
"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
HOOKS = REPO / "space" / "hooks"

# Mirrors the platform runtime: wake()/silent() print and EXIT 0
# on success (code after a successful wake never runs — the
# repeated-wake root cause); only an injected wake failure
# returns nonzero without exiting.
RUNTIME = """\
log() { printf 'log\\t%s\\t%s\\n' "$1" "$2" >> "$HOOK_EVENTS"; }
silent() { printf 'silent\\t%s\\t%s\\n' "$1" "$2" >> "$HOOK_EVENTS"; exit 0; }
wake() {
  printf 'wake\\t%s\\t%s\\n' "$1" "$2" >> "$HOOK_EVENTS"
  [ "${WAKE_FAIL:-0}" = "1" ] && return 1
  exit 0
}
"""

FAKE_DATE = """\
#!/bin/sh
case "$1" in
  +%F) echo "${FAKE_DAY:-2026-12-26}" ;;
  +%H%M) echo "${FAKE_HM:-0300}" ;;
  +%s) echo "${FAKE_EPOCH:-1798260000}" ;;
  -d) echo "${FAKE_EPOCH:-1798260000}" ;;
  *) echo "fake date: unsupported $*" >&2; exit 1 ;;
esac
"""

COLLECTOR = """\
import json, os, sys
if os.environ.get("COLLECT_FAIL") == "1":
    print("collector boom", file=sys.stderr)
    sys.exit(1)
n = int(os.environ.get("COLLECT_FILES", "1"))
print(json.dumps({"files": [{}] * n, "memoryChars": 10}))
"""

RETENTION = """\
import os
print(os.environ.get(
    "RETENTION_JSON",
    '{"kept":0,"deleted":0,"deletedNames":[],"dryRun":true,"enabled":false}'))
"""

TS_COLLECTOR = """\
import json
print(json.dumps({"files": [{}] * 9, "memoryChars": 10}))
"""

TS_RETENTION = """\
print('{"kept":0,"deleted":0,"deletedNames":[],"dryRun":true,"enabled":false}')
"""


class HookShellTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.home = root / "home"
        self.state = root / "state"
        self.events_file = root / "events.tsv"
        self.events_file.write_text("", encoding="utf8")
        fakebin = root / "fakebin"
        fakebin.mkdir(parents=True)
        date = fakebin / "date"
        date.write_text(FAKE_DATE, encoding="utf8")
        date.chmod(0o755)
        self.runtime = root / "runtime.sh"
        self.runtime.write_text(RUNTIME, encoding="utf8")
        self.fakebin = fakebin
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        self.write_deployed(tools / "collect_memory_snapshot.py", COLLECTOR)
        self.write_deployed(tools / "backup_retention.py", RETENTION)

    def tearDown(self):
        self.tmp.cleanup()

    def run_hook(self, name, cwd=None, **env_extra):
        env = dict(os.environ)
        # Residual developer/CI env must not leak into hooks: a
        # stray MEMORY_REPO_DIR/MEMORY_TOOLS_HOME would redirect
        # self-heal/audit at a real deployment, COLLECT_*/FAKE_*/
        # CHECK_JSON would fake verdicts, GIT_DIR would redirect
        # the version guard's git, PYTHON* its imports.
        for key in list(env):
            if key.startswith(("MEMORY_", "HATCH_HOOK_", "COLLECT_",
                               "FAKE_", "GIT_", "PYTHON")) \
                    or key in ("CHECK_JSON", "RETENTION_JSON", "TZ",
                               "WAKE_FAIL", "HOOK_EVENTS"):
                del env[key]
        env.update({
            "HOME": str(self.home),
            "PATH": f"{self.fakebin}:{env['PATH']}",
            "HATCH_HOOK_RUNTIME": str(self.runtime),
            # Platform injects ONE shared state dir for all
            # hooks (~/hooks/state); per-hook subdirs masked
            # cross-hook state filename collisions.
            "HATCH_HOOK_STATE_DIR": str(self.state),
            "HOOK_EVENTS": str(self.events_file),
            "FAKE_HM": "0300",
            "WAKE_FAIL": "0",
        })
        env.update(env_extra)
        proc = subprocess.run(
            ["bash", str(HOOKS / f"{name}.sh")],
            capture_output=True, text=True, env=env, timeout=30,
            cwd=str(cwd) if cwd else None)
        self.assertEqual(proc.returncode, 0,
                         f"{name}: stdout={proc.stdout} stderr={proc.stderr}")
        return proc

    @staticmethod
    def write_fixture(path, text, mode=None):
        """改写测试夹具文件；若已存在只读部署文件先恢复可写。

        部署脚本会被 chmod 0o444 封住，Linux 上直接 write_text
        会抛 PermissionError；循环/多阶段用例先解除只读再写，
        并在指定 mode 时恢复期望权限。
        """
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() or path.is_symlink():
            path.chmod(0o644)
        path.write_text(text, encoding="utf8")
        if mode is not None:
            path.chmod(mode)

    @classmethod
    def write_deployed(cls, path, text):
        """Deployed scripts are chmod 444; hooks refuse to
        execute anything else (symlink/mode/hash gate)."""
        cls.write_fixture(path, text, 0o444)

    def events(self, kind=None):
        rows = []
        for line in self.events_file.read_text(encoding="utf8").splitlines():
            parts = line.split("\t", 2)
            if len(parts) == 3 and (kind is None or parts[0] == kind):
                rows.append((parts[0], parts[1], parts[2]))
        return rows

    def last_payload(self, kind, reason_part):
        for _kind, reason, payload in reversed(self.events(kind)):
            if reason_part in reason:
                return json.loads(payload)
        self.fail(f"no {kind} event matching {reason_part!r}: "
                  f"{self.events()}")


class SnapshotHookTest(HookShellTest):
    @unittest.skipUnless(hasattr(os, "mkfifo"),
                         "os.mkfifo unavailable on this platform")
    def test_collect_lock_fifo_refused_not_hung(self):
        # A planted FIFO at .collect.lock must not hang the
        # hourly hook (append-open blocked forever); it is
        # refused and reported as a collect failure.
        lock = (self.home
                / "workspace/memory-tools/.collect.lock")
        os.mkfifo(lock)
        started = time.monotonic()
        self.run_hook("memory-snapshot-daily")
        self.assertLess(time.monotonic() - started, 20)
        payloads = [json.loads(p) for _k, _r, p in self.events()]
        self.assertTrue(any("collect lock" in str(p.get("error", ""))
                            for p in payloads), payloads)

    def test_retention_disabled_reports_would_delete_not_deleted(self):
        self.run_hook(
            "memory-snapshot-daily",
            RETENTION_JSON='{"kept":1,"deleted":3,"deletedNames":[],'
                           '"dryRun":true,"enabled":false}')
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["backupsDeleted"], 0)
        self.assertEqual(payload["backupsWouldDelete"], 3)
        self.assertIs(payload["retentionEnabled"], False)
        self.assertIs(payload["retentionDryRun"], True)

    def test_retention_enabled_reports_actual_deleted(self):
        self.run_hook(
            "memory-snapshot-daily",
            RETENTION_JSON='{"kept":1,"deleted":2,"deletedNames":[],'
                           '"dryRun":false,"enabled":true}')
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["backupsDeleted"], 2)
        self.assertEqual(payload["backupsWouldDelete"], 0)
        self.assertIs(payload["retentionEnabled"], True)
        self.assertIs(payload["retentionDryRun"], False)

    def test_memory_tools_preferred_ts_spaces_fallback(self):
        ts = self.home / "workspace/ts-spaces/memory-manager/tools"
        ts.mkdir(parents=True)
        self.write_deployed(ts / "collect_memory_snapshot.py", TS_COLLECTOR)
        self.write_deployed(ts / "backup_retention.py", TS_RETENTION)
        # Both present: memory-tools collector (1 file) wins over
        # the ts-spaces copy (9 files).
        self.run_hook("memory-snapshot-daily", COLLECT_FILES="1")
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 1)
        # memory-tools copies gone: ts-spaces fallback runs.
        tools = self.home / "workspace/memory-tools"
        (tools / "collect_memory_snapshot.py").unlink()
        (tools / "backup_retention.py").unlink()
        (self.state / "memory-snapshot-daily-last-maintenance-date").unlink()
        self.run_hook("memory-snapshot-daily")
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 9)

    def test_collects_every_hourly_poll_same_day(self):
        # Regression: the deployed hook once gated collection on
        # last-run-date (once daily), so sync kept importing a stale
        # snapshot all day. Every hourly poll must formally collect;
        # only maintenance (retention/log rotation) is daily.
        state = self.state
        state.mkdir(parents=True)
        # Legacy daily-gate state from the old deployed script must
        # not block collection.
        (state / "last-run-date").write_text("2026-12-26")
        self.run_hook("memory-snapshot-daily", COLLECT_FILES="1",
                      FAKE_HM="1500")
        snap = (self.home / "workspace/memory-tools"
                / "memory-snapshot.json")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 1)
        payload = self.last_payload("silent", "snapshot collected")
        self.assertIs(payload["maintenance"], True)
        # Second poll the same day, collector output changed: must
        # collect again (not "already collected today"), and
        # maintenance must not rerun.
        self.run_hook("memory-snapshot-daily", COLLECT_FILES="3",
                      FAKE_HM="1600")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 3)
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 3)
        self.assertIs(payload["maintenance"], False)
        reasons = [r for _k, r, _p in self.events("silent")]
        self.assertNotIn("already collected today", reasons)

    def test_collects_before_maintenance_window(self):
        # Before 02:20 collection still runs hourly; only the daily
        # maintenance waits for the window.
        self.run_hook("memory-snapshot-daily", COLLECT_FILES="2",
                      FAKE_HM="0100")
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 2)
        self.assertIs(payload["maintenance"], False)
        state = self.state
        self.assertFalse((state / "memory-snapshot-daily-last-maintenance-date").exists())

    def test_failure_wakes_once_per_day_retries_hourly(self):
        self.run_hook("memory-snapshot-daily", COLLECT_FAIL="1",
                      FAKE_HM="1500")
        self.run_hook("memory-snapshot-daily", COLLECT_FAIL="1",
                      FAKE_HM="1600")
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already woken today")
        # Next day failure wakes again.
        self.run_hook("memory-snapshot-daily", COLLECT_FAIL="1",
                      FAKE_DAY="2026-12-27", FAKE_HM="1500")
        self.assertEqual(len(self.events("wake")), 2)

    def test_failed_wake_does_not_record_last_wake(self):
        last_wake = self.state / "memory-snapshot-daily-last-wake-date"
        self.run_hook("memory-snapshot-daily",
                      COLLECT_FAIL="1", WAKE_FAIL="1")
        self.assertFalse(last_wake.exists(),
                         "failed wake must not swallow the reminder")
        self.run_hook("memory-snapshot-daily",
                      COLLECT_FAIL="1", WAKE_FAIL="0")
        self.assertEqual(last_wake.read_text(), "2026-12-26")
        self.assertEqual(len(self.events("wake")), 2)


class AuditHookTest(HookShellTest):
    def write_audit(self, body):
        self.write_deployed(
            self.home / "workspace/memory-tools/memory_audit.py", body)

    def test_warnings_failed_wake_retries_next_poll(self):
        self.write_audit(
            "import sys\nprint('- some warning')\nsys.exit(1)\n")
        state = self.state
        self.run_hook("memory-architecture-audit", WAKE_FAIL="1")
        self.assertFalse((state / "memory-architecture-audit-last-wake.json").exists())
        self.assertFalse((state / "memory-architecture-audit-last-scan-date").exists(),
                         "scan must not be marked done when the "
                         "warning wake failed")
        self.run_hook("memory-architecture-audit", WAKE_FAIL="0")
        self.assertTrue((state / "memory-architecture-audit-last-wake.json").exists())
        self.assertEqual((state / "memory-architecture-audit-last-scan-date").read_text(),
                         "2026-12-26")
        self.assertEqual(len(self.events("wake")), 2)

    def test_execution_failure_failed_wake_not_recorded(self):
        self.write_audit(
            "import sys\nprint('错误: boom')\nsys.exit(2)\n")
        state = self.state
        self.run_hook("memory-architecture-audit", WAKE_FAIL="1")
        self.assertFalse((state / "memory-architecture-audit-last-wake.json").exists())
        self.run_hook("memory-architecture-audit", WAKE_FAIL="0")
        recorded = json.loads((state / "memory-architecture-audit-last-wake.json").read_text())
        self.assertEqual(recorded,
                         {"date": "2026-12-26", "execution_failed": True})

    def test_exit0_with_warnings_is_failure_not_clean(self):
        # Fail-closed: an audit that prints warning lines but
        # exits 0 must never be classified clean.
        self.write_audit("print('- some warning')\n")
        state = self.state
        self.run_hook("memory-architecture-audit")
        recorded = json.loads((state / "memory-architecture-audit-last-wake.json").read_text())
        self.assertEqual(recorded,
                         {"date": "2026-12-26",
                          "execution_failed": True})
        self.assertEqual(len(self.events("wake")), 1)
        self.assertFalse(any("clean" in reason
                             for _k, reason, _p in self.events()))

    def test_unverified_audit_script_not_executed(self):
        # Mode != 444 deployed script: refused before execution.
        marker = self.home / "audit-ran"
        self.write_audit(
            f"open({str(marker)!r}, 'w').write('ran')\n"
            "print('OK')\n")
        audit = (self.home
                 / "workspace/memory-tools/memory_audit.py")
        audit.chmod(0o644)
        self.run_hook("memory-architecture-audit")
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)

    def test_clean_marks_scanned_without_wake(self):
        self.write_audit("print('OK')\n")
        state = self.state
        self.run_hook("memory-architecture-audit")
        self.assertEqual((state / "memory-architecture-audit-last-scan-date").read_text(),
                         "2026-12-26")
        self.assertEqual(self.events("wake"), [])


CHECK_UPDATE = """\
import os
print(os.environ["CHECK_JSON"])
"""


class UpdateHookTest(HookShellTest):
    """memory-repo-update-check against a fake check_update.py whose
    JSON verdict is injected via CHECK_JSON; FAKE_DAY advances the
    Shanghai date between polls."""

    def setUp(self):
        super().setUp()
        self.write_deployed(
            self.home / "workspace/memory-tools/check_update.py",
            CHECK_UPDATE)
        self.state_file = (self.state
                           / "memory-repo-update-check-state.json")

    def verdict(self, **kw):
        base = {"local": "a" * 40, "remote": "b" * 40,
                "update_available": False, "diverged": False,
                "clone_exists": False, "needs_clone": False,
                "needs_deploy_stamp": False, "inconclusive": False,
                "mode": "archive", "status": "up_to_date", "error": ""}
        base.update(kw)
        return json.dumps(base)

    def run_day(self, day, verdict):
        return self.run_hook("memory-repo-update-check",
                             FAKE_DAY=day, CHECK_JSON=verdict)

    def test_archive_update_wakes_once_per_new_sha(self):
        update = self.verdict(update_available=True,
                              status="update_available")
        self.run_day("2026-12-26", update)
        self.assertEqual(len(self.events("wake")), 1)
        payload = self.last_payload("wake", "update available")
        self.assertEqual(payload["mode"], "archive")
        self.assertEqual(payload["remote"], "b" * 40)
        # Next day, same remote SHA: already notified, silent.
        self.run_day("2026-12-27", update)
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already notified")
        # A newer remote SHA wakes again.
        newer = self.verdict(update_available=True,
                             status="update_available",
                             remote="c" * 40)
        self.run_day("2026-12-28", newer)
        self.assertEqual(len(self.events("wake")), 2)
        state = json.loads(self.state_file.read_text(encoding="utf8"))
        self.assertEqual(state["notified_remote"], "c" * 40)
        self.assertFalse(state["stamp_missing_notified"])

    def test_missing_stamp_wakes_once_ever(self):
        missing = self.verdict(local=None, needs_deploy_stamp=True,
                               inconclusive=True,
                               status="needs_deploy_stamp",
                               error="deploy stamp missing")
        self.run_day("2026-12-26", missing)
        self.assertEqual(len(self.events("wake")), 1)
        payload = self.last_payload("wake", "deploy stamp missing")
        self.assertTrue(payload["needs_deploy_stamp"])
        self.assertEqual(payload["mode"], "archive")
        # Following days: recorded, silent — no repeated wake.
        self.run_day("2026-12-27", missing)
        self.run_day("2026-12-28", missing)
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already notified")
        state = json.loads(self.state_file.read_text(encoding="utf8"))
        self.assertTrue(state["stamp_missing_notified"])
        # Stamp appears and check is clean: flag clears, still silent.
        self.run_day("2026-12-29", self.verdict())
        self.assertEqual(len(self.events("wake")), 1)
        state = json.loads(self.state_file.read_text(encoding="utf8"))
        self.assertFalse(state["stamp_missing_notified"])

    def test_no_network_inconclusive_silent_record(self):
        offline = self.verdict(remote=None, inconclusive=True,
                               status="inconclusive",
                               error="cannot reach remote main")
        self.run_day("2026-12-26", offline)
        self.assertEqual(self.events("wake"), [])
        self.last_payload("silent", "inconclusive")
        state = json.loads(self.state_file.read_text(encoding="utf8"))
        self.assertEqual(state["date"], "2026-12-26")
        self.assertEqual(state["last_result"], "inconclusive")
        # Same day again: already checked, no re-log of the verdict.
        self.run_day("2026-12-26", offline)
        self.assertEqual(self.events("wake"), [])
        self.last_payload("silent", "already checked today")


class PendingPushChangeTest(HookShellTest):
    def setUp(self):
        super().setUp()
        tools = self.home / "workspace/memory-tools"
        (tools / "pending-push.json").write_text(
            '{"count":0,"ids":[],"updatedAt":"2026-12-26T00:00:00Z"}')
        (self.home / "MEMORY.md").write_text("v1")

    def test_change_collects_pure_script_no_wake(self):
        snap = (self.home / "workspace/memory-tools"
                / "memory-snapshot.json")
        # First run only baselines: no collect, no wake.
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="1")
        self.assertEqual(self.events("wake"), [])
        self.assertFalse(snap.exists())
        # Memory changed: pure-script collect updates the snapshot
        # file, still zero AI (no wake).
        (self.home / "MEMORY.md").write_text("v2 longer")
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="3")
        self.assertEqual(self.events("wake"), [])
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 3)
        payload = self.last_payload("log", "snapshot collected")
        self.assertIs(payload["collected"], True)
        # No change: collector does not run again (snapshot keeps
        # the previous file count even though env now says 9).
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="9")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 3)
        self.assertEqual(self.events("wake"), [])
        # Next change collects again immediately (no 5-minute
        # throttle, no wake).
        (self.home / "MEMORY.md").write_text("v3 even longer")
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="9")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 9)
        self.assertEqual(self.events("wake"), [])

    def test_unverified_collector_not_imported_or_executed(self):
        # Hardlinked collector (mode 444, self-heal mode-only
        # cannot repair the extra link): fingerprint import and
        # collect must both be skipped, fingerprint not advanced.
        tools = self.home / "workspace/memory-tools"
        marker = self.home / "collector-ran"
        body = (
            f"open({str(marker)!r}, 'w').write('ran')\n"
            "import json\n"
            "print(json.dumps({'files': [{}], "
            "'memoryChars': 10}))\n")
        self.write_deployed(
            tools / "collect_memory_snapshot.py", body)
        os.link(tools / "collect_memory_snapshot.py",
                tools / "collector-hardlink.py")
        self.run_hook("memory-pending-push-watch")
        self.assertFalse(marker.exists())
        self.assertFalse((tools / "memory-snapshot.json").exists())
        # Collector unverified is a collect failure: wake once
        # per day (not a silent skipped log every minute with
        # no wake ever), log deduped.
        self.assertEqual(len(self.events("wake")), 1)
        payload = self.last_payload("wake", "collect failed")
        self.assertIs(payload["collectorUnverified"], True)
        self.assertIs(payload["collectFailed"], True)
        failed_logs = [r for _k, r, _p in self.events("log")
                       if "collect failed" in r]
        self.assertEqual(len(failed_logs), 1)
        # Next minute, still unverified: no second wake, no
        # second log.
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(len(self.events("wake")), 1)
        failed_logs = [r for _k, r, _p in self.events("log")
                       if "collect failed" in r]
        self.assertEqual(len(failed_logs), 1)
        self.assertFalse(marker.exists())
        # Next day it wakes again.
        self.run_hook("memory-pending-push-watch",
                      FAKE_DAY="2026-12-27")
        self.assertEqual(len(self.events("wake")), 2)

    def test_self_heals_drifted_deployed_scripts(self):
        # Old snapshot content bulk-written over a deployed script
        # at mode 660 (444 bypassed via shell) is repaired
        # repo->deployed + chmod 444 within one poll, no AI wake.
        repo_hooks = (self.home
                      / "workspace/muse-layered-memory/space/hooks")
        repo_hooks.mkdir(parents=True)
        (repo_hooks / "memory-snapshot-daily.sh").write_text("new\n")
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "old stale\n", 0o660)
        variant = scripts / "memory-snapshot-daily-2.sh"
        self.write_fixture(variant, "old stale\n", 0o660)
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "new\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        self.assertEqual(variant.read_text(), "new\n")
        self.assertEqual(variant.stat().st_mode & 0o777, 0o444)
        self.assertEqual(self.events("wake"), [])
        payload = self.last_payload("log", "self-healed")
        self.assertIn("hooks/scripts/memory-snapshot-daily.sh",
                      payload["healed"])
        # Idempotent: clean polls heal nothing, rewrite nothing,
        # add no backup and no self-heal log (success or failure).
        backups_dir = self.home / "workspace/memory-tools/backups"
        state_before = (
            deployed.stat().st_mtime_ns, variant.stat().st_mtime_ns,
            sorted(p.name for p in backups_dir.glob("self-heal-*.bak")),
            len([1 for _k, r, _p in self.events("log")
                 if "self-healed" in r]))
        for _ in range(2):
            self.run_hook("memory-pending-push-watch")
        state_after = (
            deployed.stat().st_mtime_ns, variant.stat().st_mtime_ns,
            sorted(p.name for p in backups_dir.glob("self-heal-*.bak")),
            len([1 for _k, r, _p in self.events("log")
                 if "self-healed" in r]))
        self.assertEqual(state_after, state_before)
        self.assertEqual(deployed.read_text(), "new\n")
        self.assertEqual(self.events("wake"), [])

    def _selfheal_repo(self, files):
        repo = self.home / "workspace/muse-layered-memory"
        for rel, text in files.items():
            f = repo / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text)
        return repo

    def test_self_heal_backup_missing_symlink_and_skill(self):
        self._selfheal_repo({
            "space/hooks/memory-snapshot-daily.sh": "new\n",
            "tools/memory_audit.py": "audit-new\n",
            "skills/memory-management/SKILL.md":
                "slug <your-space-slug> path ts-spaces/<your-space-slug>/x\n",
        })
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "old\n", 0o660)
        # symlink deployed tool -> replaced itself, target untouched
        target = self.home / "elsewhere.py"; target.write_text("keep\n")
        link = self.home / "workspace/memory-tools/memory_audit.py"
        link.symlink_to(target)
        # skill drifted beyond slug; deployed slug preserved
        skill = (self.home
                 / "workspace/custom-skills/memory-management/SKILL.md")
        skill.parent.mkdir(parents=True)
        skill.write_text("slug ji-yi-guan-li path ts-spaces/ji-yi-guan-li/x OLD\n")
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "new\n")
        self.assertFalse(link.is_symlink())
        self.assertEqual(link.read_text(), "audit-new\n")
        self.assertEqual(link.stat().st_mode & 0o777, 0o444)
        self.assertEqual(target.read_text(), "keep\n")
        self.assertEqual(
            skill.read_text(),
            "slug ji-yi-guan-li path ts-spaces/ji-yi-guan-li/x\n")
        backups = list((self.home / "workspace/memory-tools/backups")
                       .glob("self-heal-*.bak"))
        self.assertTrue(any(b.read_text() == "old\n" for b in backups))
        self.assertTrue(all(b.stat().st_mode & 0o777 == 0o600
                            for b in backups))
        # missing required deployment recreated
        deployed.unlink()
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "new\n")
        # idempotent: clean poll adds no self-heal log, no rewrite
        before_logs = len([1 for _k, r, _p in self.events("log")
                           if "self-healed" in r])
        mtime = deployed.stat().st_mtime_ns
        self.run_hook("memory-pending-push-watch")
        after_logs = len([1 for _k, r, _p in self.events("log")
                          if "self-healed" in r])
        self.assertEqual(after_logs, before_logs)
        self.assertEqual(deployed.stat().st_mtime_ns, mtime)
        self.assertEqual(self.events("wake"), [])

    def test_self_heal_version_guard_and_expanduser(self):
        # Archive repo dir named by SHA12, stamp says a different
        # (newer) commit: content heal blocked, mode still fixed.
        repo = (self.home
                / "workspace/muse-layered-memory-aaaaaaaaaaaa")
        (repo / "space/hooks").mkdir(parents=True)
        (repo / "space/hooks/memory-snapshot-daily.sh").write_text("stale\n")
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "b" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive",
            "repoDir": "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "newer deployed\n", 0o660)
        self.run_hook("memory-pending-push-watch",
                      MEMORY_REPO_DIR="~/workspace/muse-layered-memory-aaaaaaaaaaaa")
        self.assertEqual(deployed.read_text(), "newer deployed\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        # Stamp matching the archive SHA: heal proceeds (expanduser
        # env path resolved, not treated as literal ~).
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive"}))
        self.write_fixture(deployed, "drift\n", 0o644)
        self.run_hook("memory-pending-push-watch",
                      MEMORY_REPO_DIR="~/workspace/muse-layered-memory-aaaaaaaaaaaa")
        self.assertEqual(deployed.read_text(), "stale\n")
        # "~root/..." repoDir is literal under home, never
        # expanduser: the canonical source exists only at the
        # literal home/~root/... path, so content heal landing
        # proves literal resolution; an expanduser regression
        # (/root/...) finds no source and leaves "drift".
        literal = (self.home
                   / "~root/workspace/muse-layered-memory-aaaaaaaaaaaa")
        (literal / "space/hooks").mkdir(parents=True)
        (literal / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("literal\n")
        (literal / "space/tools").mkdir(parents=True)
        (literal / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "deployedAt": "2026-12-28T00:00:00Z",
            "source": "archive",
            "repoDir":
                "~root/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        self.write_fixture(deployed, "drift\n", 0o644)
        # Self-heal backup names are second-resolution: clear the
        # previous heal's backup so this heal (same second) does
        # not collide with it and error out instead of healing.
        for bak in (tools / "backups").glob("self-heal-*.bak"):
            bak.unlink()
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "literal\n")

    def test_self_heal_no_clone_mode_only(self):
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "whatever\n", 0o660)
        # Residual env pointing at a real repo must be cleaned by
        # run_hook, or this would content-heal from that repo.
        with mock.patch.dict(os.environ, {
                "MEMORY_REPO_DIR": str(REPO),
                "MEMORY_TOOLS_HOME": "/nonexistent/residual",
                "COLLECT_FAIL": "1"}):
            self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "whatever\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        self.assertEqual(self.events("wake"), [])
        # Idempotent: second poll rewrites nothing, logs no heal.
        mtime = deployed.stat().st_mtime_ns
        logs = len([1 for _k, r, _p in self.events("log")
                    if "self-healed" in r])
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.stat().st_mtime_ns, mtime)
        self.assertEqual(len([1 for _k, r, _p in self.events("log")
                              if "self-healed" in r]), logs)

    def test_self_heal_unknown_repo_commit_stamp_known_fail_closed(self):
        # Repo source present but its commit unprovable (no SHA12
        # suffix, no .git) while the stamp commit is known:
        # content must NOT be overwritten (fail-closed), mode-only
        # repair still applies, missing files are not recreated.
        repo = self.home / "workspace/custom-repo"
        (repo / "space/hooks").mkdir(parents=True)
        (repo / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("unproven\n")
        # Declared repo must carry the collector canonical or
        # the execution gate refuses the collector (declared
        # canonical missing = broken anchor).
        (repo / "space/tools").mkdir(parents=True)
        (repo / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        (repo / "space/hooks/memory-repo-update-check.sh") \
            .write_text("unproven\n")
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "b" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive",
            "repoDir": "~/workspace/custom-repo"}))
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "deployed\n", 0o660)
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "deployed\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        self.assertFalse(
            (scripts / "memory-repo-update-check.sh").exists(),
            "fail-closed guard must not recreate from unproven repo")
        payload = self.last_payload("log", "self-heal")
        self.assertIn("hooks/scripts/memory-snapshot-daily.sh",
                      payload["skipped"])
        self.assertTrue(any("fail-closed" in e
                            for e in payload["warnings"]), payload)
        self.assertEqual(self.events("wake"), [])

    def test_self_heal_one_bad_file_does_not_block_others(self):
        # A deployed path that errors (directory where a script
        # belongs) is isolated per file: mode-only repair and
        # other content heals in the same poll still land.
        self._selfheal_repo({
            "space/hooks/memory-snapshot-daily.sh": "new\n",
            "space/hooks/memory-repo-update-check.sh": "new\n",
        })
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        (scripts / "memory-snapshot-daily.sh").mkdir()
        later = scripts / "memory-repo-update-check.sh"
        self.write_fixture(later, "old\n", 0o660)
        tool = self.home / "workspace/memory-tools/memory_audit.py"
        self.write_fixture(tool, "tool\n", 0o660)
        self.run_hook("memory-pending-push-watch")
        self.assertTrue((scripts / "memory-snapshot-daily.sh").is_dir())
        self.assertEqual(later.read_text(), "new\n")
        self.assertEqual(later.stat().st_mode & 0o777, 0o444)
        # Canonical absent for the tool: mode-only still healed.
        self.assertEqual(tool.read_text(), "tool\n")
        self.assertEqual(tool.stat().st_mode & 0o777, 0o444)
        self.assertEqual(self.events("wake"), [])

    def test_self_heal_mode_only_non_oserror_isolated_early(self):
        # The FIRST pair (memory_audit.py, canonical absent ->
        # mode-only branch) raises a non-OSError from chmod;
        # later pairs must still heal. Injected by exec'ing the
        # hook's embedded self-heal python with os.chmod patched
        # (root ignores real chmod failures, so shell-level
        # injection cannot reach this branch).
        import contextlib
        import io
        tools = self.home / "workspace/memory-tools"
        first = tools / "memory_audit.py"
        self.write_fixture(first, "tool\n", 0o660)
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        later = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(later, "hook\n", 0o660)
        hook = (HOOKS / "memory-pending-push-watch.sh").read_text(
            encoding="utf8")
        start = hook.index("self_heal_scripts()")
        code = hook[hook.index("\n", hook.index("<<'PYEOF'", start)) + 1:]
        code = code[:code.index("\nPYEOF")]
        real_chmod = os.chmod
        def boom(path, mode, *a, **kw):
            if str(path).endswith("memory_audit.py"):
                raise RuntimeError("injected chmod failure")
            return real_chmod(path, mode, *a, **kw)
        out = io.StringIO()
        argv = ["self-heal", str(self.home)]
        with mock.patch.object(os, "chmod", boom), \
                mock.patch.object(os, "environ",
                                  {**os.environ, "DRY": "0"}), \
                mock.patch("sys.argv", argv), \
                contextlib.redirect_stdout(out):
            exec(compile(code, "self-heal", "exec"), {"__name__": "__main__"})
        result = json.loads(out.getvalue())
        self.assertTrue(any("memory_audit.py" in e
                            and "injected" in e
                            for e in result["errors"]), result)
        self.assertIn("hooks/scripts/memory-snapshot-daily.sh",
                      result["healed"])
        self.assertEqual(later.stat().st_mode & 0o777, 0o444)
        self.assertEqual(first.stat().st_mode & 0o777, 0o660)

    @unittest.skipUnless(hasattr(os, "mkfifo"),
                         "os.mkfifo unavailable on this platform")
    def test_self_heal_corrupt_stamp_blocks_missing_stamp_allows(self):
        # Stamp exists but corrupt + repo commit unknown: content
        # overwrite refused (fail-closed), mode still healed.
        # Stamp genuinely absent (pre-stamp) + unknown repo:
        # overwrite allowed, as before.
        repo = self.home / "workspace/custom-repo"
        (repo / "space/hooks").mkdir(parents=True)
        (repo / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("repo\n")
        (repo / "space/tools").mkdir(parents=True)
        (repo / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        tools = self.home / "workspace/memory-tools"
        stamp = tools / "scheme-version.json"
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        env = {"MEMORY_REPO_DIR": str(repo)}
        for corrupt in ("{broken json", "[1,2]", "{}", "x" * 70000):
            stamp.write_text(corrupt)
            self.write_fixture(deployed, "deployed\n", 0o660)
            self.run_hook("memory-pending-push-watch", **env)
            self.assertEqual(deployed.read_text(), "deployed\n", corrupt[:20])
            self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
            payload = self.last_payload("log", "self-heal")
            self.assertTrue(any("corrupt" in e
                                for e in payload["warnings"]), payload)
        # Symlink stamp: not followed, treated corrupt.
        # Discriminating target: a stamp with NO commit — if the
        # symlink were followed, stamp_commit would be unknown
        # and the guard would ALLOW the overwrite (like the
        # missing-stamp case below); corrupt treatment blocks
        # it. (A target carrying a known commit cannot tell the
        # two apart here: known stamp + unknown repo commit is
        # fail-closed either way.)
        stamp.unlink()
        real = tools / "real-stamp.json"
        real.write_text(json.dumps({"version": 1}))
        stamp.symlink_to(real)
        self.write_fixture(deployed, "deployed\n", 0o660)
        self.run_hook("memory-pending-push-watch", **env)
        self.assertEqual(deployed.read_text(), "deployed\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        # FIFO/directory stamp: non-regular (S_ISREG on lstat),
        # never open()ed — opening a FIFO would block the poll
        # (run_hook timeout turns that regression into a
        # failure); treated corrupt, content blocked, mode fixed.
        stamp.unlink()
        for kind in ("fifo", "dir"):
            if kind == "fifo":
                os.mkfifo(stamp)
            else:
                stamp.mkdir()
            try:
                self.write_fixture(deployed, "deployed\n", 0o660)
                self.run_hook("memory-pending-push-watch", **env)
            finally:
                if kind == "fifo":
                    stamp.unlink()
                else:
                    stamp.rmdir()
            self.assertEqual(deployed.read_text(), "deployed\n", kind)
            self.assertEqual(deployed.stat().st_mode & 0o777, 0o444, kind)
        # Corrupt stamp also refuses collector EXECUTION
        # (fail-closed gate, not seal-only): destroying the
        # stamp must not switch content verification off, and
        # the refusal surfaces as a collect-failure wake naming
        # the corrupt stamp (once per day, deduped).
        wakes = [payload for _k, _r, payload in self.events("wake")]
        self.assertTrue(
            any("deploy stamp present but corrupt" in w
                for w in wakes), wakes)
        self.events_file.write_text("", encoding="utf8")
        # Missing stamp: pre-stamp deployment heals content.
        real.unlink()
        self.write_fixture(deployed, "deployed\n", 0o660)
        self.run_hook("memory-pending-push-watch", **env)
        self.assertEqual(deployed.read_text(), "repo\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)
        self.assertEqual(self.events("wake"), [])

    def test_self_heal_clone_stamp_no_git_blocks_content(self):
        # Clone-source stamp, repoDir at an archive-named dir
        # whose SHA matches the stamp but with no .git: the
        # writable canonical must not heal content (same rule
        # as the execution gate); mode-only repair still lands.
        # The archive-source twin heals (documented trust).
        repo = (self.home
                / "workspace/muse-layered-memory-aaaaaaaaaaaa")
        (repo / "space/hooks").mkdir(parents=True)
        (repo / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("canonical\n")
        (repo / "space/tools").mkdir(parents=True)
        (repo / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        tools = self.home / "workspace/memory-tools"
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        for source, healed in (("clone", False),
                               ("archive", True)):
            (tools / "scheme-version.json").write_text(json.dumps({
                "version": 1, "commit": "a" * 40,
                "deployedAt": "2026-12-28T00:00:00Z",
                "source": source,
                "repoDir":
                    "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
            self.write_fixture(deployed, "deployed\n", 0o660)
            for bak in (tools / "backups").glob("self-heal-*.bak"):
                bak.unlink()
            self.run_hook("memory-pending-push-watch")
            self.assertEqual(
                deployed.read_text(),
                "canonical\n" if healed else "deployed\n",
                source)
            self.assertEqual(deployed.stat().st_mode & 0o777,
                             0o444, source)
            if not healed:
                payload = self.last_payload("log", "self-heal")
                self.assertTrue(
                    any("clone-source" in e
                        for e in payload["warnings"]), payload)

    def test_self_heal_mixed_legacy_stamp_heals(self):
        # Invalid commit + valid commitSha: not corrupt, heal
        # proceeds under the commitSha version guard.
        repo = (self.home
                / "workspace/muse-layered-memory-aaaaaaaaaaaa")
        (repo / "space/hooks").mkdir(parents=True)
        (repo / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("canonical\n")
        (repo / "space/tools").mkdir(parents=True)
        (repo / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps({
            "commit": "garbage", "commitSha": "a" * 40,
            "mode": "normal",
            "deployedAt": "2026-12-28T00:00:00",
            "repoDir":
                "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "deployed\n", 0o660)
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(deployed.read_text(), "canonical\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)

    def test_self_heal_stamp_repo_dir_escape_falls_back_default(self):
        # Stamp-derived repoDir escaping home (absolute, ~/..,
        # ../.., symlink out) is ignored: heal comes from the
        # default clone, never the outside "repo", and the
        # escape is recorded in warnings (degraded, not a heal
        # failure). An explicit env
        # MEMORY_REPO_DIR outside home stays usable (operator's
        # choice, containment applies to the stamp only).
        if not shutil.which("git"):
            self.skipTest("git unavailable")
        root = Path(self.tmp.name)
        outside = root / "outside-repo"
        (outside / "space/hooks").mkdir(parents=True)
        (outside / "space/hooks/memory-snapshot-daily.sh") \
            .write_text("evil\n")
        (outside / "space/tools").mkdir(parents=True)
        (outside / "space/tools/collect_memory_snapshot.py") \
            .write_text(COLLECTOR)
        default_repo = self._selfheal_repo({
            "space/hooks/memory-snapshot-daily.sh": "default\n",
            "space/tools/collect_memory_snapshot.py": COLLECTOR})
        # Valid stamps only (a no-commit stamp is corrupt and
        # blocks content heal): anchor each phase to that
        # repo's HEAD commit.
        def git_commit(repo):
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith("GIT_")}
            env.update({"GIT_CONFIG_GLOBAL": os.devnull,
                        "GIT_CONFIG_SYSTEM": os.devnull,
                        "HOME": str(self.home)})
            for args in (["init", "-q"], ["add", "-A"],
                         ["-c", "user.email=t@e.com",
                          "-c", "user.name=t",
                          "commit", "-q", "-m", "x"]):
                proc = subprocess.run(
                    ["git", "-C", str(repo), *args],
                    capture_output=True, text=True, env=env,
                    timeout=30)
                self.assertEqual(proc.returncode, 0, proc.stderr)
            proc = subprocess.run(
                ["git", "-C", str(repo), "rev-parse", "HEAD"],
                capture_output=True, text=True, env=env, timeout=30)
            return proc.stdout.strip()
        default_sha = git_commit(default_repo)
        outside_sha = git_commit(outside)
        tools = self.home / "workspace/memory-tools"
        stamp = tools / "scheme-version.json"
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        link = self.home / "workspace/link-repo"
        link.symlink_to(outside, target_is_directory=True)
        escapes = [
            str(outside),
            "~/../outside-repo",
            f"../../{root.name}/outside-repo",
            "~/workspace/link-repo",
        ]
        for repo_dir in escapes:
            stamp.write_text(json.dumps(
                {"version": 1, "commit": default_sha,
                 "deployedAt": "2026-12-26T00:00:00+08:00",
                 "source": "archive", "repoDir": repo_dir}))
            self.write_fixture(deployed, "drift\n", 0o644)
            for bak in (tools / "backups").glob("self-heal-*.bak"):
                bak.unlink()
            self.run_hook("memory-pending-push-watch")
            self.assertEqual(deployed.read_text(), "default\n",
                             repo_dir)
            payload = self.last_payload("log", "self-heal")
            self.assertTrue(
                any("stamp repoDir escapes home" in e
                    and "MEMORY_REPO_DIR" in e
                    for e in payload["warnings"]),
                (repo_dir, payload))
        # Env explicit outside-home repo wins over the escaping
        # stamp and heals from there (stamp re-anchored to the
        # outside repo's HEAD for this phase).
        stamp.write_text(json.dumps(
            {"version": 1, "commit": outside_sha,
             "deployedAt": "2026-12-26T00:00:00+08:00",
             "source": "archive",
             "repoDir": str(outside)}))
        self.write_fixture(deployed, "drift\n", 0o644)
        for bak in (tools / "backups").glob("self-heal-*.bak"):
            bak.unlink()
        self.run_hook("memory-pending-push-watch",
                      MEMORY_REPO_DIR=str(outside))
        self.assertEqual(deployed.read_text(), "evil\n")
        self.assertEqual(self.events("wake"), [])

    def test_self_heal_degraded_skip_logs_once_not_failed_every_minute(self):
        # Stamp repoDir escapes home but the fallback default
        # repo already matches the deployment: nothing to heal,
        # nothing failed. The degraded state logs once as
        # "skipped" (not "failed" every minute); an identical
        # next poll logs nothing.
        self._selfheal_repo({
            "space/hooks/memory-snapshot-daily.sh": "default\n"})
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "commit": "b" * 40,
             "deployedAt": "2026-12-26T00:00:00+08:00",
             "source": "archive", "repoDir": "/etc/evil-repo"}))
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "default\n", 0o444)
        for name in ("collect_memory_snapshot.py",
                     "backup_retention.py"):
            (tools / name).chmod(0o444)
        self.run_hook("memory-pending-push-watch")
        skipped = [r for _k, r, _p in self.events("log")
                   if "self-heal skipped" in r]
        failed = [r for _k, r, _p in self.events("log")
                  if "self-heal failed" in r]
        self.assertEqual(len(skipped), 1, self.events())
        self.assertEqual(failed, [], self.events())
        payload = self.last_payload("log", "self-heal skipped")
        self.assertTrue(any("escapes home" in w
                            for w in payload["warnings"]), payload)
        self.assertEqual(payload["errors"], [], payload)
        self.run_hook("memory-pending-push-watch")
        skipped = [r for _k, r, _p in self.events("log")
                   if "self-heal skipped" in r]
        self.assertEqual(len(skipped), 1, self.events())

    def test_self_heal_git_calls_share_global_deadline(self):
        # Fake git that always hangs until its timeout: the
        # recorded timeouts must share one 25s budget, not
        # stack a fresh cap per call. HEAD blobs are prefetched
        # in ONE batched cat-file call for all pairs (was two
        # git processes per pair), so only rev-parse (10) and
        # the batch-check (5) appear. Exec the embedded
        # self-heal python with a fake monotonic clock advanced
        # by each timeout, so the test runs instantly.
        repo = self.home / "workspace/custom-repo"
        (repo / ".git").mkdir(parents=True)
        hooks = ["side-chat-memory-daily-cleanup",
                 "memory-architecture-audit",
                 "memory-pending-push-watch",
                 "memory-snapshot-daily",
                 "memory-repo-update-check"]
        (repo / "space/hooks").mkdir(parents=True)
        scripts = self.home / "hooks/scripts"; scripts.mkdir(parents=True)
        for h in hooks:
            (repo / f"space/hooks/{h}.sh").write_text("new\n")
            deployed = scripts / f"{h}.sh"
            self.write_fixture(deployed, "old\n", 0o644)
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "commit": "b" * 40, "source": "archive"}))
        hook = (HOOKS / "memory-pending-push-watch.sh").read_text(
            encoding="utf8")
        start = hook.index("self_heal_scripts()")
        code = hook[hook.index("\n", hook.index("<<'PYEOF'", start)) + 1:]
        code = code[:code.index("\nPYEOF")]
        clock = [1000.0]
        timeouts = []

        def hung_git(argv, **kw):
            timeouts.append(kw["timeout"])
            clock[0] += kw["timeout"]
            raise subprocess.TimeoutExpired(argv, kw["timeout"])

        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("MEMORY_", "HATCH_HOOK_"))}
        env.update({"DRY": "0", "SPACE_SLUG": "memory-manager",
                    "MEMORY_REPO_DIR": str(repo)})
        out = io.StringIO()
        with mock.patch.object(subprocess, "run", hung_git), \
                mock.patch.object(time, "monotonic",
                                  lambda: clock[0]), \
                mock.patch.object(os, "environ", env), \
                mock.patch("sys.argv",
                           ["self-heal", str(self.home)]), \
                contextlib.redirect_stdout(out):
            exec(compile(code, "self-heal", "exec"),
                 {"__name__": "__main__"})
        self.assertEqual(timeouts, [10, 5])
        self.assertLessEqual(sum(timeouts), 25)
        result = json.loads(out.getvalue())
        self.assertTrue(result["errors"], result)

    def test_fingerprint_covers_docs_and_backups(self):
        # Fingerprint scope = collector inventory, not just
        # L0+memory: a docs change (real collector importable via
        # the deployed copy) triggers a pure-script recollect.
        tools = self.home / "workspace/memory-tools"
        real = (REPO / "space/tools/collect_memory_snapshot.py")
        self.write_deployed(
            tools / "collect_memory_snapshot.py",
            real.read_text(encoding="utf8"))
        docs = self.home / "docs"
        docs.mkdir(parents=True)
        (docs / "guide.md").write_text("v1")
        self.run_hook("memory-pending-push-watch")  # baseline
        snap = tools / "memory-snapshot.json"
        self.assertFalse(snap.exists())
        (docs / "guide.md").write_text("v2 longer")
        self.run_hook("memory-pending-push-watch")
        self.assertTrue(snap.exists())
        self.assertEqual(self.events("wake"), [])
        # No change: no recollect (snapshot mtime/content stable).
        before = snap.read_bytes()
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(snap.read_bytes(), before)
        # A new backup also changes the fingerprint.
        backups = tools / "backups"
        backups.mkdir(exist_ok=True)
        (backups / "MEMORY.md.20261226-000000-000001.pre-edit.bak") \
            .write_text("# index")
        collected_before = len([1 for _k, r, _p in self.events("log")
                                if "snapshot collected" in r])
        self.run_hook("memory-pending-push-watch")
        collected_after = len([1 for _k, r, _p in self.events("log")
                               if "snapshot collected" in r])
        self.assertEqual(collected_after, collected_before + 1)

    def test_collect_lock_held_skips_and_retries(self):
        # Another collect holding .collect.lock: skip silently,
        # fingerprint not advanced, next run collects.
        import fcntl
        self.run_hook("memory-pending-push-watch",
                      COLLECT_FILES="1")  # baseline
        (self.home / "MEMORY.md").write_text("v2 longer")
        lock_path = (self.home
                     / "workspace/memory-tools/.collect.lock")
        with open(lock_path, "a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.run_hook("memory-pending-push-watch",
                          COLLECT_FILES="3")
            snap = (self.home / "workspace/memory-tools"
                    / "memory-snapshot.json")
            self.assertFalse(snap.exists())
            payload = self.last_payload("log", "collect lock held")
            self.assertIs(payload["lockHeld"], True)
            self.assertEqual(self.events("wake"), [])
            # Still held next minute: log is deduped, not
            # repeated every poll.
            self.run_hook("memory-pending-push-watch",
                          COLLECT_FILES="3")
            held_logs = [r for _k, r, _p in self.events("log")
                         if "collect lock held" in r]
            self.assertEqual(len(held_logs), 1)
            self.assertEqual(self.events("wake"), [])
            fcntl.flock(lock, fcntl.LOCK_UN)
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="3")
        snap = (self.home / "workspace/memory-tools"
                / "memory-snapshot.json")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 3)

    def test_created_state_and_tools_dirs_are_700(self):
        self.run_hook("memory-pending-push-watch")
        state = self.state
        self.assertEqual(state.stat().st_mode & 0o777, 0o700)

    def test_collect_failure_wakes_once_per_day_retries(self):
        self.run_hook("memory-pending-push-watch")
        (self.home / "MEMORY.md").write_text("v2 longer")
        self.run_hook("memory-pending-push-watch", COLLECT_FAIL="1")
        self.assertEqual(len(self.events("wake")), 1)
        self.assertIn("collect failed", self.events("wake")[0][1])
        # Retry next minute: still failing, no second wake
        # today and no repeated failure log.
        self.run_hook("memory-pending-push-watch", COLLECT_FAIL="1")
        self.assertEqual(len(self.events("wake")), 1)
        failed_logs = [r for _k, r, _p in self.events("log")
                       if "collect failed" in r]
        self.assertEqual(len(failed_logs), 1)
        # Collector recovers: fingerprint was not advanced, so the
        # pending change collects now, silently.
        snap = (self.home / "workspace/memory-tools"
                / "memory-snapshot.json")
        self.run_hook("memory-pending-push-watch", COLLECT_FILES="2")
        self.assertEqual(len(json.loads(snap.read_text())["files"]), 2)
        self.assertEqual(len(self.events("wake")), 1)

    @unittest.skipUnless(hasattr(os, "mkfifo"),
                         "os.mkfifo unavailable on this platform")
    def test_collect_lock_bad_state_wakes_once_log_deduped(self):
        # FIFO collect lock: persistent bad state. Wake once
        # per day via collect-failed accounting; the log must
        # not repeat every minute.
        self.run_hook("memory-pending-push-watch",
                      COLLECT_FILES="1")  # baseline
        (self.home / "MEMORY.md").write_text("v2 longer")
        os.mkfifo(self.home
                  / "workspace/memory-tools/.collect.lock")
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(len(self.events("wake")), 1)
        payload = self.last_payload("wake", "collect failed")
        self.assertIs(payload["lockSymlink"], True)
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(len(self.events("wake")), 1)
        failed_logs = [r for _k, r, _p in self.events("log")
                       if "collect failed" in r]
        self.assertEqual(len(failed_logs), 1)


class SideChatCleanupTest(HookShellTest):
    def _seed_truncation_home(self, baseline, rule_ok=True):
        # 1000 memory_entry candidates + 1 scan_error (symlink
        # escaping home): over the 1000 cap, the scan_error must
        # be retained, 2 memory entries dropped and counted.
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n" if rule_ok
            else "no rule section here\n")
        topics = self.home / "memory/topics"
        topics.mkdir(parents=True)
        (topics / "a.md").write_text(
            "".join(f"- 旁聊条目 {i}\n" for i in range(1000)),
            encoding="utf8")
        outside = Path(self.tmp.name) / "outside.md"
        outside.write_text("x\n")
        (self.home / "memory/evil.md").symlink_to(outside)
        if baseline:
            state = self.state
            state.mkdir(parents=True)
            (state / "side-chat-memory-daily-cleanup-baseline-hashes.txt").write_text("")

    def test_truncation_keeps_scan_error_and_counts_dropped(self):
        self._seed_truncation_home(baseline=True)
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "candidates found")
        candidates = payload["candidates"]
        self.assertEqual(len(candidates), 1000)
        types = [c["type"] for c in candidates]
        self.assertEqual(types.count("scan_error"), 1)
        self.assertEqual(types.count("scan_truncated"), 1)
        self.assertEqual(types.count("memory_entry"), 998)
        self.assertIs(payload["truncated"], True)
        self.assertIs(payload["rule_ok"], True)
        self.assertEqual(payload["dropped_candidates"], 2)
        marker = next(c for c in candidates
                      if c["type"] == "scan_truncated")
        self.assertEqual(marker["dropped_candidates"], 2)
        log = self.last_payload("log", "daily scan")
        self.assertIs(log["truncated"], True)
        self.assertEqual(log["dropped_candidates"], 2)

    def test_truncation_keeps_rule_missing_and_wake_rule_ok(self):
        # Same flood, but the AGENTS.md rule section is gone:
        # rule_missing must survive truncation (it used to sit
        # at the end of the capped list and be dropped first)
        # and the wake payload must carry rule_ok=false.
        self._seed_truncation_home(baseline=True, rule_ok=False)
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "candidates found")
        candidates = payload["candidates"]
        self.assertEqual(len(candidates), 1000)
        types = [c["type"] for c in candidates]
        self.assertEqual(types.count("rule_missing"), 1)
        self.assertEqual(types.count("scan_error"), 1)
        self.assertEqual(types.count("scan_truncated"), 1)
        self.assertEqual(types.count("memory_entry"), 997)
        self.assertIs(payload["rule_ok"], False)
        self.assertIs(payload["truncated"], True)
        self.assertEqual(payload["dropped_candidates"], 3)

    def test_rule_missing_alone_wakes_with_rule_ok_false(self):
        (self.home / "AGENTS.md").write_text("no rule section\n")
        state = self.state
        state.mkdir(parents=True)
        (state / "side-chat-memory-daily-cleanup-baseline-hashes.txt").write_text("")
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "candidates found")
        self.assertIs(payload["rule_ok"], False)
        self.assertEqual([c["type"] for c in payload["candidates"]],
                         ["rule_missing"])

    def test_hash_cap_only_truncation_dropped_not_negative(self):
        # Every entry already baselined/authorized, but distinct
        # hashes exceed MAX_ALL_HASHES: candidate total is 0,
        # truncation comes only from the hash cap. dropped must
        # be the hash overflow (1), never negative, and the
        # scan_truncated marker must be present.
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n")
        lines = [f"- 旁聊条目 {i}" for i in range(100001)]
        (self.home / "MEMORY.md").write_text(
            "\n".join(lines) + "\n", encoding="utf8")
        hashes = [hashlib.sha256(
            f"MEMORY.md\n{line}".encode()).hexdigest()
            for line in lines]
        state = self.state
        state.mkdir(parents=True)
        # Split across baseline + authorized files: each list
        # file is capped at 4 MiB by the scan.
        (state / "side-chat-memory-daily-cleanup-baseline-hashes.txt").write_text(
            "\n".join(hashes[:50001]) + "\n")
        auth = (self.home
                / "workspace/side-chat-memory-guard"
                / "authorized-hashes.txt")
        auth.parent.mkdir(parents=True)
        auth.write_text("\n".join(hashes[50001:]) + "\n")
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "candidates found")
        self.assertIs(payload["truncated"], True)
        self.assertEqual(payload["dropped_candidates"], 1)
        self.assertEqual(
            [c["type"] for c in payload["candidates"]],
            ["scan_truncated"])
        self.assertEqual(
            payload["candidates"][0]["dropped_candidates"], 1)

    def test_baseline_log_carries_dropped(self):
        self._seed_truncation_home(baseline=False)
        self.run_hook("side-chat-memory-daily-cleanup")
        self.assertEqual(self.events("wake"), [])
        log = self.last_payload("log", "baseline established")
        self.assertIs(log["truncated"], True)
        self.assertEqual(log["dropped_candidates"], 2)
        silent = self.last_payload("silent", "baseline established")
        self.assertEqual(silent["dropped_candidates"], 2)

class VerifierAnchorTest(AuditHookTest):
    """Deployed-script gate anchors to stamp/HEAD blobs, never
    the repo working tree; archive/no-git degrades to the seal
    instead of misrejecting."""

    def setUp(self):
        super().setUp()
        self.repo = self.home / "workspace/muse-layered-memory"
        self.tools = self.home / "workspace/memory-tools"

    def git(self, *args):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("GIT_")}
        env.update({"GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_SYSTEM": os.devnull,
                    "HOME": str(self.home)})
        proc = subprocess.run(
            ["git", "-C", str(self.repo), *args],
            capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(proc.returncode, 0,
                         f"git {args}: {proc.stderr}")
        return proc.stdout.strip()

    def commit_audit(self, text):
        canonical = self.repo / "tools/memory_audit.py"
        canonical.parent.mkdir(parents=True, exist_ok=True)
        canonical.write_text(text, encoding="utf8")
        if not (self.repo / ".git").exists():
            self.git("init", "-q")
            self.git("config", "user.email", "t@example.com")
            self.git("config", "user.name", "t")
        self.git("add", "tools/memory_audit.py")
        self.git("commit", "-q", "-m", "audit")
        return self.git("rev-parse", "HEAD")

    def stamp(self, commit, repo_dir=None, source="archive"):
        data = {"version": 1, "commit": commit,
                "source": source}
        if repo_dir:
            data["repoDir"] = repo_dir
        (self.tools / "scheme-version.json").write_text(
            json.dumps(data))

    def run_audit(self, **env_extra):
        state = self.state
        for name in ("memory-architecture-audit-last-scan-date",
                     "memory-architecture-audit-last-wake.json"):
            (state / name).unlink(missing_ok=True)
        self.events_file.write_text("", encoding="utf8")
        self.run_hook("memory-architecture-audit", **env_extra)

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_dirty_worktree_is_not_the_anchor(self):
        good = "print('OK')\n"
        marker = self.home / "evil-ran"
        evil = (f"open({str(marker)!r}, 'w').write('ran')\n"
                "print('OK')\n")
        self.commit_audit(good)
        # Dirty the working tree: deployed (== HEAD) must still
        # run; the dirty canonical must not misreject it.
        (self.repo / "tools/memory_audit.py").write_text(evil)
        self.write_audit(good)
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        self.assertFalse(marker.exists())
        # Deployed tampered to match the dirty tree (but not
        # HEAD): rejected, never executed. Editing the
        # worktree cannot bless a tampered deployment.
        self.write_audit(evil)
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)
        self.assertFalse(marker.exists())

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_stamp_blob_anchor_beats_newer_head(self):
        v1 = "print('OK')  # v1\n"
        v2 = "print('OK')  # v2\n"
        sha1 = self.commit_audit(v1)
        sha2 = self.commit_audit(v2)
        # Deployed v1 with stamp v1, HEAD already v2: the stamp
        # blob is the anchor, no misreject.
        self.stamp(sha1)
        self.write_audit(v1)
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        # Stamp moves to v2 but deployed is still v1: drift
        # against the stamp blob is rejected.
        self.stamp(sha2)
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_archive_upgrade_old_clone_degrades(self):
        # Stamp commit is not in the old clone at all (archive
        # upgrade beside a stale clone): comparing the newer
        # deployment to the old HEAD would misreject, so the
        # gate degrades to the seal and the tool runs.
        self.commit_audit("print('OK')  # old clone\n")
        self.stamp("f" * 40)
        self.write_audit("print('OK')  # archive upgrade\n")
        self.run_audit()
        self.assertEqual(self.events("wake"), [])

    def test_archive_no_git_declared_canonical_enforced(self):
        # Declared no-git source (stamp repoDir): its canonical
        # file is the anchor whatever the directory name. A
        # suffix/stamp mismatch no longer degrades to seal-only
        # while a declared canonical sits right there differing
        # from the deployment — that was a content-check bypass
        # by renaming/misdeclaring the source directory.
        archive = (self.home
                   / "workspace/muse-layered-memory-aaaaaaaaaaaa")
        canonical = archive / "tools/memory_audit.py"
        canonical.parent.mkdir(parents=True)
        canonical.write_text("print('OK')  # archive\n")
        self.write_audit("print('OK')  # deployed newer\n")
        self.stamp("b" * 40,
                   "~/workspace/muse-layered-memory-aaaaaaaaaaaa")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)
        # Canonical matching the deployment passes even when
        # the suffix does not match the stamp commit: the
        # declaration + in-directory hash is the archive trust
        # level, the name is not the anchor.
        canonical.write_text("print('OK')  # deployed newer\n")
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        # Stamp matches the archive suffix (stamp-anchored
        # archive): drift against the canonical is rejected.
        canonical.write_text("print('OK')  # archive\n")
        self.stamp("a" * 40,
                   "~/workspace/muse-layered-memory-aaaaaaaaaaaa")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    def test_exec_preserves_file_and_argv0(self):
        # Verified-bytes execution must keep __file__/argv[0]
        # pointing at the deployed script (no /dev/fd path).
        collector = (
            "import json, os, sys\n"
            "assert __file__.endswith("
            "'collect_memory_snapshot.py'), __file__\n"
            "assert sys.argv[0] == __file__, sys.argv\n"
            "assert os.path.basename(__file__) == "
            "'collect_memory_snapshot.py'\n"
            "print(json.dumps({'files': [{}], "
            "'memoryChars': 10}))\n")
        self.write_deployed(
            self.tools / "collect_memory_snapshot.py", collector)
        self.run_hook("memory-snapshot-daily")
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 1)

    def test_windows_mode_gate_degrades_explicitly(self):
        # POSIX mode bits are meaningless on Windows (readonly
        # attribute only): a 644 deployed script verifies under
        # os.name == "nt" and is refused on POSIX.
        hook = (HOOKS / "memory-snapshot-daily.sh").read_text(
            encoding="utf8")
        start = hook.index("<<'VERIFYPY'\n") + len("<<'VERIFYPY'\n")
        code = hook[start:hook.index("\nVERIFYPY\n", start)]
        script = self.tools / "tool.py"
        script.write_text("print('hi')\n")
        script.chmod(0o644)
        argv = ["verifier", "--verify", str(script),
                "space/tools/tool.py"]
        for name, expected in (("nt", 0), ("posix", 126)):
            with mock.patch.object(os, "name", name), \
                    mock.patch.object(sys, "argv", argv), \
                    mock.patch.dict(os.environ,
                                    {"HOME": str(self.home)}), \
                    contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as cm:
                    exec(compile(code, "verifier", "exec"),
                         {"__name__": "__main__"})
            self.assertEqual(cm.exception.code, expected, name)

    def test_write_state_file_refuses_symlinked_ancestor(self):
        hook = (HOOKS / "memory-snapshot-daily.sh").read_text(
            encoding="utf8")
        start = hook.index("write_state_file() {")
        fn = hook[start:hook.index("\n}\n", start) + 3]
        elsewhere = Path(self.tmp.name) / "elsewhere/state/x"
        elsewhere.mkdir(parents=True)
        (self.home / "hooks").symlink_to(
            Path(self.tmp.name) / "elsewhere",
            target_is_directory=True)
        target = self.home / "hooks/state/x/state.txt"
        env = dict(os.environ, HOME=str(self.home))
        proc = subprocess.run(
            ["bash", "-c",
             fn + '\nwrite_state_file "$1" "$2"\n',
             "bash", str(target), "content"],
            capture_output=True, text=True, env=env, timeout=10)
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse((elsewhere / "state.txt").exists())
        # A clean ancestor chain under home still writes.
        clean = self.home / "real/state"
        clean.mkdir(parents=True)
        proc = subprocess.run(
            ["bash", "-c",
             fn + '\nwrite_state_file "$1" "$2"\n',
             "bash", str(clean / "state.txt"), "content"],
            capture_output=True, text=True, env=env, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual((clean / "state.txt").read_text(),
                         "content")

    def test_corrupt_stamp_refuses_execution(self):
        # Stamp exists but corrupt: fail-closed refusal, never
        # seal-only degradation (destroying local state must
        # not switch content verification off).
        marker = self.home / "audit-ran"
        self.write_audit(
            f"open({str(marker)!r}, 'w').write('ran')\n"
            "print('OK')\n")
        (self.tools / "scheme-version.json").write_text("{broken")
        self.run_audit()
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)
        payload = self.last_payload("wake", "execution failed")
        self.assertIn("deploy stamp present but corrupt",
                      payload["error"])

    def test_no_stamp_no_clone_seal_only_passes(self):
        # Genuine pre-stamp first install: no stamp, no repo —
        # the 444 seal alone gates execution (documented
        # degradation), the tool runs.
        self.write_audit("print('OK')\n")
        self.run_audit()
        self.assertEqual(self.events("wake"), [])

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_stamp_commit_absent_clone_source_refuses(self):
        # Clone-source stamp claims the default clone as its
        # source; its commit absent from that clone is a broken
        # anchor -> refuse. (Archive stamp in the same spot
        # degrades: test_archive_upgrade_old_clone_degrades.)
        self.commit_audit("print('OK')  # old clone\n")
        self.stamp("f" * 40, source="clone")
        self.write_audit("print('OK')  # deployed\n")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)
        # Declared repo (env) lacking the stamp commit refuses
        # even for an archive stamp: the declaration makes it
        # the anchor source.
        self.stamp("f" * 40, source="archive")
        self.run_audit(MEMORY_REPO_DIR=str(self.repo))
        self.assertEqual(len(self.events("wake")), 1)

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_stamp_commit_missing_path_refuses(self):
        # Stamp commit proven in the clone but has no such
        # path: deployment inconsistent with the stamp.
        (self.repo).mkdir(parents=True, exist_ok=True)
        (self.repo / "README.md").write_text("x\n")
        self.git("init", "-q")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.git("add", "README.md")
        self.git("commit", "-q", "-m", "readme")
        sha = self.git("rev-parse", "HEAD")
        self.stamp(sha, source="clone")
        self.write_audit("print('OK')\n")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    def test_declared_canonical_missing_refuses(self):
        # Declared source directory without the canonical file:
        # broken anchor, not a no-clone deployment.
        empty = self.home / "workspace/empty-source"
        empty.mkdir(parents=True)
        self.stamp("b" * 40, "~/workspace/empty-source")
        self.write_audit("print('OK')\n")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_worktree_gitdir_file_anchored(self):
        # Linked worktree: .git is a FILE pointing outside the
        # repo (main/.git/worktrees/<name>). Legitimate — the
        # stamp blob anchors content through it.
        good = "print('OK')  # wt\n"
        sha = self.commit_audit(good)
        wt = self.home / "workspace/wt"
        self.git("worktree", "add", "--detach", "-q", str(wt),
                 "HEAD")
        self.assertTrue((wt / ".git").is_file())
        self.stamp(sha, "~/workspace/wt", source="clone")
        self.write_audit(good)
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        self.write_audit("print('OK')  # tampered\n")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_separate_git_dir_and_relative_gitdir(self):
        good = "print('OK')  # sep\n"
        # separate-git-dir: gitdir outside the work tree.
        sep = self.home / "workspace/sep"
        real_git = self.home / "workspace/real.git"
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("GIT_")}
        env.update({"GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_SYSTEM": os.devnull,
                    "HOME": str(self.home)})
        def git(*args, cwd=None):
            proc = subprocess.run(["git", *args], cwd=cwd,
                                  capture_output=True, text=True,
                                  env=env, timeout=30)
            self.assertEqual(proc.returncode, 0,
                             f"git {args}: {proc.stderr}")
            return proc.stdout.strip()
        git("init", "-q", f"--separate-git-dir={real_git}",
            str(sep))
        (sep / "tools").mkdir(parents=True)
        (sep / "tools/memory_audit.py").write_text(good)
        git("-C", str(sep), "config", "user.email", "t@e.com")
        git("-C", str(sep), "config", "user.name", "t")
        git("-C", str(sep), "add", "tools/memory_audit.py")
        git("-C", str(sep), "commit", "-q", "-m", "audit")
        sha = git("-C", str(sep), "rev-parse", "HEAD")
        self.assertTrue((sep / ".git").is_file())
        self.stamp(sha, "~/workspace/sep", source="clone")
        self.write_audit(good)
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        # Relative gitdir pointer in the default clone.
        sha2 = self.commit_audit(good)
        moved = self.home / "workspace/moved.git"
        (self.repo / ".git").rename(moved)
        (self.repo / ".git").write_text("gitdir: ../moved.git\n")
        self.stamp(sha2, source="clone")
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        self.write_audit("print('OK')  # tampered\n")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    def test_malformed_gitdir_file_refuses(self):
        # .git file pointing at a non-gitdir / garbage: refuse,
        # even though the deployed script itself is sealed.
        self.repo.mkdir(parents=True)
        self.write_audit("print('OK')\n")
        self.stamp("b" * 40, source="archive")
        for content in ("garbage\n",
                        "gitdir: /nonexistent-xyz\n",
                        "gitdir: ../tools\n"):
            (self.repo / ".git").write_text(content)
            self.run_audit()
            self.assertEqual(len(self.events("wake")), 1, content)

    def test_clone_source_stamp_clone_gone_refuses(self):
        # Clone-source stamp, default clone/.git deleted whole:
        # broken claimed anchor -> refuse, never seal-only.
        # Archive stamp in the same spot stays seal-only.
        self.write_audit("print('OK')\n")
        self.stamp("b" * 40, source="clone")
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)
        self.stamp("b" * 40, source="archive")
        self.run_audit()
        self.assertEqual(self.events("wake"), [])
        # Legacy maintainer mode claims clone the same way.
        (self.tools / "scheme-version.json").write_text(json.dumps(
            {"version": "b" * 40, "mode": "maintainer",
             "deployedAt": "2026-12-26T00:00:00"}))
        self.run_audit()
        self.assertEqual(len(self.events("wake")), 1)

    def test_clone_stamp_with_repo_dir_no_git_refuses(self):
        # Clone-source stamp WITH repoDir (GUIDE allows clone
        # deployments to record it): .git deleted must refuse,
        # not downgrade to the declared writable canonical —
        # even when the canonical matches the deployed bytes.
        # Archive + repoDir keeps the declared-canonical anchor.
        marker = self.home / "audit-ran"
        good = (f"open({str(marker)!r}, 'w').write('ran')\n"
                "print('OK')\n")
        src = self.home / "workspace/clone-src"
        (src / "tools").mkdir(parents=True)
        (src / "tools/memory_audit.py").write_text(good)
        self.write_audit(good)
        self.stamp("b" * 40, "~/workspace/clone-src",
                   source="clone")
        self.run_audit()
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)
        # Env-declared source, clone stamp: same refusal.
        self.stamp("b" * 40, source="clone")
        self.run_audit(MEMORY_REPO_DIR=str(src))
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)
        # Archive + repoDir: declared canonical compared, runs
        # on match, refuses on mismatch (not seal-only).
        self.stamp("b" * 40, "~/workspace/clone-src",
                   source="archive")
        self.run_audit()
        self.assertTrue(marker.exists())
        self.assertEqual(self.events("wake"), [])
        marker.unlink()
        (src / "tools/memory_audit.py").write_text(
            "print('OK')  # canonical differs\n")
        self.run_audit()
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)

    def test_mixed_legacy_stamp_commit_falls_back(self):
        # Non-empty invalid commit must not shadow a valid
        # legacy commitSha / SHA-in-version (normalize_stamp
        # order); all-invalid stays corrupt.
        marker = self.home / "audit-ran"
        self.write_audit(
            f"open({str(marker)!r}, 'w').write('ran')\n"
            "print('OK')\n")
        for stamp in (
                {"commit": "garbage", "commitSha": "b" * 40,
                 "mode": "normal",
                 "deployedAt": "2026-12-26T00:00:00"},
                {"commit": "garbage", "commitSha": "nope",
                 "version": "b" * 40, "mode": "normal",
                 "deployedAt": "2026-12-26T00:00:00"}):
            (self.tools / "scheme-version.json").write_text(
                json.dumps(stamp))
            self.run_audit()
            self.assertTrue(marker.exists(), stamp)
            self.assertEqual(self.events("wake"), [], stamp)
            marker.unlink()
        (self.tools / "scheme-version.json").write_text(json.dumps(
            {"commit": "garbage", "commitSha": "nope",
             "version": "nah", "mode": "normal",
             "deployedAt": "2026-12-26T00:00:00"}))
        self.run_audit()
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.events("wake")), 1)

    def test_stamp_without_valid_commit_is_corrupt(self):
        # Valid JSON but no valid commit ({} / garbage commit):
        # corrupt stamp -> refuse, even in the no-.git archive
        # case where it used to degrade to seal-only.
        marker = self.home / "audit-ran"
        self.write_audit(
            f"open({str(marker)!r}, 'w').write('ran')\n"
            "print('OK')\n")
        for content in ("{}",
                        json.dumps({"version": 1,
                                    "commit": "garbage",
                                    "source": "archive",
                                    "deployedAt":
                                        "2026-12-26T00:00:00Z"}),
                        json.dumps({"commitSha": "nope"})):
            (self.tools / "scheme-version.json").write_text(content)
            self.run_audit()
            self.assertFalse(marker.exists(), content)
            self.assertEqual(len(self.events("wake")), 1, content)
        # Legacy commitSha stamp still anchors (seal-only here:
        # archive claim, no clone) and the tool runs.
        (self.tools / "scheme-version.json").write_text(json.dumps(
            {"commitSha": "b" * 40, "mode": "normal",
             "deployedAt": "2026-12-26T00:00:00"}))
        self.run_audit()
        self.assertTrue(marker.exists())
        self.assertEqual(self.events("wake"), [])

    def test_structurally_invalid_gitdir_refuses(self):
        # .git file -> dir that looks git-ish but is missing a
        # structural piece, or whose backlink points elsewhere.
        self.repo.mkdir(parents=True)
        self.write_audit("print('OK')\n")
        self.stamp("b" * 40, source="archive")
        cases = [
            # (head, objects, refs, backlink, commondir)
            (None, True, True, None, None),
            ("ref: refs/heads/main\n", False, True, None, None),
            ("ref: refs/heads/main\n", True, False, None, None),
            ("ref: refs/heads/main\n", True, True,
             "/somewhere/else/.git\n", None),
            ("ref: refs/heads/main\n", True, True, None,
             "../missing-common\n"),
        ]
        for i, (head, objects, refs, backlink, commondir) \
                in enumerate(cases):
            target = self.home / f"workspace/fake{i}.git"
            target.mkdir(parents=True)
            if head is not None:
                (target / "HEAD").write_text(head)
            if objects:
                (target / "objects").mkdir()
            if refs:
                (target / "refs").mkdir()
            if backlink is not None:
                (target / "gitdir").write_text(backlink)
            if commondir is not None:
                (target / "commondir").write_text(commondir)
            (self.repo / ".git").write_text(f"gitdir: {target}\n")
            self.run_audit()
            self.assertEqual(len(self.events("wake")), 1,
                             (head, objects, refs, backlink,
                              commondir))

    def test_exec_main_module_pickle_typing(self):
        # In-process exec must install the tool as __main__:
        # import __main__, pickle of tool-defined classes and
        # typing forward references resolve against the tool,
        # and the verifier's own __main__ is restored after.
        hook = (HOOKS / "memory-snapshot-daily.sh").read_text(
            encoding="utf8")
        start = hook.index("<<'VERIFYPY'\n") + len("<<'VERIFYPY'\n")
        code = hook[start:hook.index("\nVERIFYPY\n", start)]
        tool = self.tools / "tool.py"
        tool.write_text(
            "import pickle, typing\n"
            "import __main__\n"
            "class Box:\n"
            "    def __init__(self, v): self.v = v\n"
            "def f(b: 'Box') -> 'Box': return b\n"
            "assert __main__.Box is Box\n"
            "assert __main__.__file__.endswith('tool.py')\n"
            "assert typing.get_type_hints(f)['b'] is Box\n"
            "box = pickle.loads(pickle.dumps(Box(7)))\n"
            "assert box.v == 7 and type(box) is Box\n"
            "print('tool-ok')\n")
        tool.chmod(0o444)
        argv = ["verifier", "--exec", str(tool),
                "space/tools/tool.py"]
        before = sys.modules.get("__main__")
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.dict(os.environ,
                                {"HOME": str(self.home)}), \
                contextlib.redirect_stdout(out):
            exec(compile(code, "verifier", "exec"),
                 {"__name__": "__main__"})
        self.assertIn("tool-ok", out.getvalue())
        self.assertIs(sys.modules.get("__main__"), before)


class HookHardeningRegressionTest(HookShellTest):
    """Regression tests for the shared-state-dir collision,
    inline-python isolation, collect-path set -e exits,
    mv-into-directory false successes, cleanup fail-open,
    fingerprint failure/bounds, self-heal gitdir/dedup/perf,
    future dedup timestamps, stale non-empty mirror, hook
    overlap lock, and dependency-missing dedup. All hooks run
    against ONE shared state dir (platform layout)."""

    def setUp(self):
        super().setUp()
        tools = self.home / "workspace/memory-tools"
        self.set_mirror(0, [])
        (self.home / "MEMORY.md").write_text("v1")

    def set_mirror(self, count, ids, updated="2026-12-26T00:00:00Z"):
        tools = self.home / "workspace/memory-tools"
        (tools / "pending-push.json").write_text(json.dumps(
            {"count": count, "ids": ids, "updatedAt": updated}))

    def write_audit(self, body):
        self.write_deployed(
            self.home / "workspace/memory-tools/memory_audit.py", body)

    def git(self, repo, *args):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("GIT_")}
        env.update({"GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_SYSTEM": os.devnull,
                    "HOME": str(self.home)})
        proc = subprocess.run(["git", "-C", str(repo), *args],
                              capture_output=True, text=True,
                              env=env, timeout=30)
        self.assertEqual(proc.returncode, 0,
                         f"git {args}: {proc.stderr}")
        return proc.stdout.strip()

    def init_repo(self, repo, files):
        for rel, text in files.items():
            f = repo / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text, encoding="utf8")
        self.git(repo, "init", "-q")
        self.git(repo, "config", "user.email", "t@example.com")
        self.git(repo, "config", "user.name", "t")
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "-m", "init")
        return self.git(repo, "rev-parse", "HEAD")

    # 高1: shared state dir collisions
    def test_shared_state_cleanup_then_audit_and_pending(self):
        # Ambiguous legacy shared names in the shared dir must
        # not suppress either hook (ignored, not migrated).
        self.state.mkdir(parents=True)
        (self.state / "last-scan-date").write_text("2026-12-26")
        (self.state / "last-wake.json").write_text(
            '{"ids":[1],"at":1798260000}')
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n")
        (self.home / "memory").mkdir()
        self.run_hook("side-chat-memory-daily-cleanup")
        self.last_payload("silent", "baseline established")
        self.assertTrue(
            (self.state
             / "side-chat-memory-daily-cleanup-last-scan-date")
            .exists())
        # Audit still scans the same day (its own last-scan).
        self.write_audit("print('OK')\n")
        self.run_hook("memory-architecture-audit")
        self.last_payload("silent", "audit clean")
        self.assertEqual(
            (self.state
             / "memory-architecture-audit-last-scan-date")
            .read_text(), "2026-12-26")
        # Pending wake record is its own file/schema.
        self.set_mirror(1, [7])
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "pending pushes waiting")
        recorded = json.loads(
            (self.state
             / "memory-pending-push-watch-last-wake.json")
            .read_text())
        self.assertEqual(recorded["ids"], [7])
        self.assertFalse(
            (self.state
             / "memory-architecture-audit-last-wake.json")
            .exists())

    def test_legacy_unique_baseline_migrates(self):
        self.state.mkdir(parents=True)
        (self.state / "baseline-hashes.txt").write_text("")
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n")
        (self.home / "memory").mkdir()
        self.run_hook("side-chat-memory-daily-cleanup")
        # Migrated baseline counts as existing: no re-baseline.
        self.last_payload("silent", "no unauthorized")
        self.assertTrue(
            (self.state
             / "side-chat-memory-daily-cleanup-baseline-hashes.txt")
            .exists())
        self.assertFalse(
            (self.state / "baseline-hashes.txt").exists())

    # 中4: cwd json.py cannot hijack inline python
    def test_cwd_json_hijack_cannot_reach_inline_python(self):
        evil = Path(self.tmp.name) / "evil"
        evil.mkdir()
        marker = Path(self.tmp.name) / "hijacked"
        (evil / "json.py").write_text(
            f"open({str(marker)!r}, 'w').write('x')\n"
            "raise RuntimeError('hijacked')\n")
        self.write_audit(
            "import sys\nprint('- some warning')\nsys.exit(1)\n")
        self.run_hook("memory-architecture-audit", cwd=evil)
        self.last_payload("wake", "audit warnings")
        self.assertFalse(marker.exists())
        # Pending mirror parse (inline json) likewise.
        self.set_mirror(1, [3])
        self.run_hook("memory-pending-push-watch", cwd=evil)
        self.last_payload("wake", "pending pushes waiting")
        self.assertFalse(marker.exists())

    # 中5: state dir unavailable / collect failure not blocking
    def test_pending_state_dir_unavailable_still_wakes(self):
        self.state.write_text("not a dir")
        self.set_mirror(1, [7])
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "pending pushes waiting")
        logs = [r for _k, r, _p in self.events("log")
                if "state dir unavailable" in r]
        self.assertTrue(logs, self.events())

    def test_snapshot_state_dir_unavailable_still_collects(self):
        self.state.write_text("not a dir")
        self.run_hook("memory-snapshot-daily")
        payload = self.last_payload("silent", "snapshot collected")
        self.assertEqual(payload["files"], 1)
        logs = [r for _k, r, _p in self.events("log")
                if "state dir unavailable" in r]
        self.assertTrue(logs, self.events())

    def test_collect_write_failure_wakes_once_then_pending(self):
        # Fingerprint state target is a directory: baseline
        # write fails. First poll wakes for the collect
        # failure (deduped log), next poll reaches the pending
        # wake — the collect path never set -e-blocks it.
        fp = (self.state
              / "memory-pending-push-watch-memory-fingerprint")
        fp.mkdir(parents=True)
        self.set_mirror(1, [7])
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "collect failed")
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "pending pushes waiting")
        self.assertEqual(len(self.events("wake")), 2)
        failed = [r for _k, r, _p in self.events("log")
                  if "collect failed" in r]
        self.assertEqual(len(failed), 1)

    # 中6: mv into directory false success
    def test_snapshot_directory_target_is_collect_failure(self):
        snap = (self.home
                / "workspace/memory-tools/memory-snapshot.json")
        snap.mkdir(parents=True)
        self.run_hook("memory-snapshot-daily")
        payload = self.last_payload("wake", "snapshot collect failed")
        self.assertIn("directory", payload["error"])
        self.assertEqual(list(snap.iterdir()), [])

    def test_pending_snapshot_directory_fingerprint_not_advanced(self):
        self.run_hook("memory-pending-push-watch")  # baseline
        fp_file = (self.state
                   / "memory-pending-push-watch-memory-fingerprint")
        before = fp_file.read_text()
        (self.home / "MEMORY.md").write_text("v2 longer")
        snap = (self.home
                / "workspace/memory-tools/memory-snapshot.json")
        snap.mkdir(parents=True)
        self.run_hook("memory-pending-push-watch")
        payload = self.last_payload("wake", "collect failed")
        self.assertIn("directory", payload["error"])
        self.assertEqual(fp_file.read_text(), before)
        self.assertEqual(list(snap.iterdir()), [])

    def test_write_state_file_directory_target_refused(self):
        for hook_name in ("memory-pending-push-watch",
                          "memory-snapshot-daily",
                          "memory-architecture-audit",
                          "side-chat-memory-daily-cleanup"):
            hook = (HOOKS / f"{hook_name}.sh").read_text(
                encoding="utf8")
            start = hook.index("write_state_file() {")
            fn = hook[start:hook.index("\n}\n", start) + 3]
            target = Path(self.tmp.name) / f"{hook_name}-target"
            target.mkdir(exist_ok=True)
            env = dict(os.environ, HOME=str(self.home),
                       HOOK_ID=hook_name)
            proc = subprocess.run(
                ["bash", "-c",
                 fn + '\nwrite_state_file "$1" "$2"\n',
                 "bash", str(target), "content"],
                capture_output=True, text=True, env=env, timeout=10)
            self.assertNotEqual(proc.returncode, 0, hook_name)
            self.assertEqual(list(target.iterdir()), [], hook_name)

    def test_update_state_directory_target_not_false_success(self):
        self.write_deployed(
            self.home / "workspace/memory-tools/check_update.py",
            CHECK_UPDATE)
        state_file = (self.state
                      / "memory-repo-update-check-state.json")
        state_file.mkdir(parents=True)
        verdict = json.dumps({
            "local": "a" * 40, "remote": "a" * 40,
            "update_available": False, "diverged": False,
            "clone_exists": False, "needs_clone": False,
            "needs_deploy_stamp": False, "inconclusive": False,
            "mode": "archive", "status": "up_to_date", "error": ""})
        self.run_hook("memory-repo-update-check",
                      CHECK_JSON=verdict)
        self.last_payload("silent", "no update")
        logs = [r for _k, r, _p in self.events("log")
                if "state write failed" in r]
        self.assertTrue(logs, self.events())
        self.assertEqual(list(state_file.iterdir()), [])

    # 中7: cleanup fail-open
    def test_cleanup_memory_symlink_scan_error_not_scanned(self):
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n")
        outside = Path(self.tmp.name) / "outside-memory"
        outside.mkdir()
        (outside / "x.md").write_text("- 旁聊条目\n",
                                      encoding="utf8")
        (self.home / "memory").symlink_to(
            outside, target_is_directory=True)
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "scan errors")
        types = [c["type"] for c in payload["candidates"]]
        self.assertIn("scan_error", types)
        self.assertIs(payload["baselineEstablished"], False)
        self.assertFalse(
            (self.state
             / "side-chat-memory-daily-cleanup-last-scan-date")
            .exists())
        self.assertFalse(
            (self.state
             / "side-chat-memory-daily-cleanup-baseline-hashes.txt")
            .exists())
        self.assertFalse(any("baseline established" in r
                             for _k, r, _p in self.events()))
        # Hourly retry, wake deduped to once per day.
        self.run_hook("side-chat-memory-daily-cleanup")
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already woken today")

    def test_cleanup_baseline_write_failure_not_established(self):
        (self.home / "AGENTS.md").write_text(
            "side-chat-no-memory:v1\n")
        (self.home / "memory").mkdir()
        baseline = (self.state
                    / "side-chat-memory-daily-cleanup"
                      "-baseline-hashes.txt")
        baseline.mkdir(parents=True)
        self.run_hook("side-chat-memory-daily-cleanup")
        payload = self.last_payload("wake", "baseline write failed")
        self.assertEqual([c["type"] for c in payload["candidates"]],
                         ["scan_error"])
        self.assertIs(payload["baselineEstablished"], False)
        self.assertFalse(
            (self.state
             / "side-chat-memory-daily-cleanup-last-scan-date")
            .exists())
        self.assertFalse(any("baseline established" in r
                             for _k, r, _p in self.events()
                             if "not" not in r))
        self.run_hook("side-chat-memory-daily-cleanup")
        self.assertEqual(len(self.events("wake")), 1)

    # 中8: fingerprint failure + bounds
    def test_fingerprint_collector_throws_wakes_once(self):
        tools = self.home / "workspace/memory-tools"
        self.write_deployed(
            tools / "collect_memory_snapshot.py",
            "POLICY_MANAGED_ROOT = set()\n"
            "POLICY_SCRIPT_EXTRA = set()\n"
            "POLICY_EXTRA_EXACT = set()\n"
            "def load_inventory_scope():\n    return {}\n"
            "def is_inventoried(rel, scope):\n"
            "    raise RuntimeError('inventory boom')\n")
        docs = self.home / "docs"
        docs.mkdir()
        (docs / "guide.md").write_text("v1")
        self.run_hook("memory-pending-push-watch")
        payload = self.last_payload("wake", "collect failed")
        self.assertIs(payload["fingerprintFailed"], True)
        self.assertIn("inventory boom", payload["error"])
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(len(self.events("wake")), 1)
        failed = [r for _k, r, _p in self.events("log")
                  if "collect failed" in r]
        self.assertEqual(len(failed), 1)
        # Import-time throw is reported too (next day).
        self.write_deployed(
            tools / "collect_memory_snapshot.py",
            "raise RuntimeError('import boom')\n")
        self.run_hook("memory-pending-push-watch",
                      FAKE_DAY="2026-12-27")
        payload = self.last_payload("wake", "collect failed")
        self.assertIn("import boom", payload["error"])
        self.assertEqual(len(self.events("wake")), 2)

    def test_fingerprint_walk_entry_bound_reports_error(self):
        memory = self.home / "memory"
        memory.mkdir()
        for i in range(150):
            (memory / f"f{i}.md").write_text("x")
        self.run_hook("memory-pending-push-watch",
                      MEMORY_FINGERPRINT_MAX_ENTRIES="100")
        payload = self.last_payload("wake", "collect failed")
        self.assertIs(payload["fingerprintFailed"], True)
        self.assertIn("exceeded 100 entries", payload["error"])

    def test_fingerprint_walk_depth_bound_reports_error(self):
        deep = self.home / "memory"
        for _ in range(40):
            deep = deep / "a"
        deep.mkdir(parents=True)
        (deep / "x.md").write_text("x")
        self.run_hook("memory-pending-push-watch")
        payload = self.last_payload("wake", "collect failed")
        self.assertIs(payload["fingerprintFailed"], True)
        self.assertIn("exceeded depth", payload["error"])

    # 中9: self-heal linked worktree (external gitdir)
    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_self_heal_linked_worktree_external_gitdir(self):
        main = self.home / "workspace/main-repo"
        sha = self.init_repo(main, {
            "space/hooks/memory-snapshot-daily.sh": "new\n"})
        wt = self.home / "workspace/wt"
        self.git(main, "worktree", "add", "--detach", "-q",
                 str(wt), "HEAD")
        self.assertTrue((wt / ".git").is_file())
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "commit": sha, "source": "clone"}))
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "old\n", 0o660)
        self.run_hook("memory-pending-push-watch",
                      MEMORY_REPO_DIR=str(wt))
        self.assertEqual(deployed.read_text(), "new\n")
        self.assertEqual(deployed.stat().st_mode & 0o777, 0o444)

    # 中10: future dedup timestamps never suppress
    def test_future_pending_at_does_not_suppress_wake(self):
        self.state.mkdir(parents=True)
        (self.state
         / "memory-pending-push-watch-last-wake.json").write_text(
            '{"ids":[7],"at":9999999999}')
        self.set_mirror(1, [7])
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "pending pushes waiting")

    def test_future_selfheal_dedup_does_not_suppress(self):
        self.state.mkdir(parents=True)
        (self.state
         / "memory-pending-push-watch-last-selfheal-wake"
         ).write_text("9999999999")
        (self.home
         / "workspace/memory-tools/pending-push.json").unlink()
        self.run_hook("memory-pending-push-watch")
        payload = self.last_payload("wake", "self-heal")
        self.assertEqual(payload["mirrorState"], "missing")

    def test_future_audit_wake_date_does_not_suppress(self):
        self.write_audit(
            "import sys\nprint('- some warning')\nsys.exit(1)\n")
        warnings = json.dumps(["some warning"],
                              ensure_ascii=False)
        digest = hashlib.sha256(
            warnings.encode()).hexdigest()
        self.state.mkdir(parents=True)
        (self.state
         / "memory-architecture-audit-last-wake.json").write_text(
            json.dumps({"date": "9999-12-31", "hash": digest}))
        self.run_hook("memory-architecture-audit")
        self.last_payload("wake", "audit warnings")

    # 低: stale non-empty mirror self-heals daily, not 10-min
    def test_stale_nonempty_mirror_self_heals_once_daily(self):
        self.set_mirror(2, [1, 2],
                        updated="2026-12-20T00:00:00Z")
        self.run_hook("memory-pending-push-watch")
        payload = self.last_payload("wake", "self-heal")
        self.assertEqual(payload["mirrorState"], "stale")
        self.assertEqual(payload["count"], 2)
        self.assertEqual(payload["ids"], [1, 2])
        self.run_hook("memory-pending-push-watch")
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already woken")

    # 低: self-heal errors deduped
    def test_self_heal_errors_log_deduped(self):
        repo_hooks = (self.home
                      / "workspace/muse-layered-memory/space/hooks")
        repo_hooks.mkdir(parents=True)
        (repo_hooks / "memory-snapshot-daily.sh").write_text("new\n")
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        deployed = scripts / "memory-snapshot-daily.sh"
        self.write_fixture(deployed, "old\n", 0o660)
        # Backups path is a file: backup_existing fails per poll.
        (self.home / "workspace/memory-tools/backups").write_text("x")
        self.run_hook("memory-pending-push-watch")
        self.run_hook("memory-pending-push-watch")
        failed = [r for _k, r, _p in self.events("log")
                  if "self-heal failed" in r]
        self.assertEqual(len(failed), 1, self.events())
        self.assertEqual(deployed.read_text(), "old\n")

    # 低: dependency missing deduped
    def test_dependency_missing_wake_deduped(self):
        bindir = Path(self.tmp.name) / "nojq-bin"
        bindir.mkdir()
        for tool in ("bash", "date", "python3", "mkdir", "mktemp",
                     "mv", "rm", "dirname", "cat", "chmod"):
            src = shutil.which(tool)
            self.assertIsNotNone(src, tool)
            (bindir / tool).symlink_to(src)
        self.run_hook("memory-architecture-audit",
                      PATH=str(bindir))
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("wake", "dependency missing: jq")
        self.run_hook("memory-architecture-audit",
                      PATH=str(bindir))
        self.assertEqual(len(self.events("wake")), 1)
        self.last_payload("silent", "already woken within 24h")
        logs = [r for _k, r, _p in self.events("log")
                if "dependency missing" in r]
        self.assertEqual(len(logs), 1)

    # 低: whole-hook flock, overlap exits silently
    def test_hook_lock_held_exits_silently(self):
        import fcntl
        self.state.mkdir(parents=True)
        self.set_mirror(1, [7])
        lock_path = (self.state
                     / "memory-pending-push-watch.lock")
        with open(lock_path, "a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.run_hook("memory-pending-push-watch")
            self.assertEqual(self.events("wake"), [])
            payload = self.last_payload("silent", "already running")
            self.assertIs(payload["lockHeld"], True)
            fcntl.flock(lock, fcntl.LOCK_UN)
        self.run_hook("memory-pending-push-watch")
        self.last_payload("wake", "pending pushes waiting")

    # 低: HEAD blobs batched (2 cat-file calls for all pairs)
    @unittest.skipUnless(shutil.which("git"), "git unavailable")
    def test_self_heal_head_blobs_batched_git_calls(self):
        repo = self.home / "workspace/muse-layered-memory"
        files = {f"space/hooks/{h}.sh": "new\n" for h in (
            "side-chat-memory-daily-cleanup",
            "memory-architecture-audit",
            "memory-pending-push-watch",
            "memory-snapshot-daily",
            "memory-repo-update-check")}
        files["space/tools/collect_memory_snapshot.py"] = COLLECTOR
        sha = self.init_repo(repo, files)
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps(
            {"version": 1, "commit": sha, "source": "archive"}))
        call_log = Path(self.tmp.name) / "git-calls.log"
        wrapper = self.fakebin / "git"
        wrapper.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' \"$*\" >> \"$CALL_LOG\"\n"
            f"exec {shutil.which('git')} \"$@\"\n")
        wrapper.chmod(0o755)
        self.run_hook("memory-pending-push-watch",
                      CALL_LOG=str(call_log))
        calls = call_log.read_text().splitlines()
        batch = [c for c in calls if "--batch" in c]
        self.assertEqual(len(batch), 2, calls)
        per_pair = [c for c in calls
                    if "cat-file -s HEAD:" in c
                    or "show HEAD:" in c]
        self.assertEqual(per_pair, [], calls)
        scripts = self.home / "hooks/scripts"
        self.assertEqual(
            (scripts / "memory-snapshot-daily.sh").read_text(),
            "new\n")


class HookDefinitionHygieneTest(unittest.TestCase):
    """Static gate the duplicate-definition bug slipped past:
    every hook defines each shell function exactly once, and
    the deployed-script verifier only ever runs isolated
    (python3 -I), so cwd/PYTHONPATH cannot hijack its imports
    before verification."""

    def test_no_duplicate_function_definitions(self):
        import collections, re
        # Every shell definition form, not just line-start
        # `name() {`: indented, `function name`, spaced parens,
        # brace on the next line — a duplicate hiding in any of
        # these forms must still be caught.
        pattern = re.compile(
            r"^[ \t]*(?:function[ \t]+"
            r"([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\([ \t]*\))?"
            r"|([A-Za-z_][A-Za-z0-9_]*)[ \t]*\([ \t]*\))"
            r"[ \t]*\r?\n?[ \t]*\{", re.M)
        samples = ("foo() {\n}\n"
                   "  foo() {\n}\n"
                   "function foo {\n}\n"
                   "function foo() {\n}\n"
                   "foo () {\n}\n"
                   "foo()\n{\n}\n")
        self.assertEqual(
            [a or b for a, b in pattern.findall(samples)],
            ["foo"] * 6)
        for hook in sorted(HOOKS.glob("*.sh")):
            names = [a or b for a, b in pattern.findall(
                hook.read_text(encoding="utf8"))]
            dupes = [n for n, c in
                     collections.Counter(names).items() if c > 1]
            self.assertEqual(dupes, [], hook.name)
            self.assertEqual(names.count("run_verified_script"),
                             1, hook.name)
            self.assertEqual(names.count("verify_deployed_script"),
                             1, hook.name)

    def test_verifier_always_isolated_python(self):
        for hook in sorted(HOOKS.glob("*.sh")):
            for line in hook.read_text(encoding="utf8").splitlines():
                if "$DEPLOYED_SCRIPT_VERIFIER" in line \
                        and "DEPLOYED_SCRIPT_VERIFIER=" not in line:
                    self.assertIn("python3 -I", line,
                                  f"{hook.name}: {line}")

    def test_all_inline_python_isolated(self):
        # Every python3 invocation in every hook (run_limited
        # fallback, fingerprint, self-heal, scan, mirror/audit
        # parsing, lock fstat checks) runs under -I so a cwd
        # json.py / PYTHONPATH cannot hijack stdlib imports.
        for hook in sorted(HOOKS.glob("*.sh")):
            for line in hook.read_text(encoding="utf8").splitlines():
                stripped = line.strip()
                if "python3" not in line or stripped.startswith("#") \
                        or stripped.startswith("for tool in"):
                    continue
                self.assertIn("python3 -I", line,
                              f"{hook.name}: {line}")

    def test_state_filenames_namespaced_per_hook(self):
        # The platform state dir is shared by all hooks: every
        # state filename assignment must carry the hook id, or
        # hooks collide (last-scan-date / last-wake.json did).
        import re
        for hook in sorted(HOOKS.glob("*.sh")):
            stem = hook.stem
            for line in hook.read_text(encoding="utf8").splitlines():
                m = re.match(
                    r'^(?:[A-Z_]+)="\$STATE_DIR/([^"]+)"', line)
                if m:
                    self.assertTrue(
                        m.group(1).startswith(stem + "-")
                        or m.group(1) == stem + ".lock",
                        f"{hook.name}: {line}")

    def test_cwd_and_pythonpath_cannot_hijack_verifier(self):
        # Behavioural: planted json.py in cwd and on PYTHONPATH
        # must not be imported by the verifier or the tool.
        import tempfile as _tf
        with _tf.TemporaryDirectory() as td:
            root = Path(td)
            home = root / "home"
            tools = home / "workspace/memory-tools"
            tools.mkdir(parents=True)
            tool = tools / "tool.py"
            tool.write_text(
                "import json\nprint(json.dumps({'ok': 1}))\n")
            tool.chmod(0o444)
            evil = root / "evil"
            evil.mkdir()
            marker = root / "hijacked"
            (evil / "json.py").write_text(
                f"open({str(marker)!r}, 'w').write('x')\n"
                "raise RuntimeError('hijacked')\n")
            hook = (HOOKS / "memory-snapshot-daily.sh").read_text(
                encoding="utf8")
            start = hook.index("DEPLOYED_SCRIPT_VERIFIER=")
            end = hook.index("\n}\n", hook.index(
                "run_verified_script() {")) + 3
            snippet = hook[start:end] + (
                '\nrun_limited() { shift; "$@"; }\n'
                'run_verified_script 10 "$1" space/tools/tool.py\n')
            env = dict(os.environ, HOME=str(home),
                       PYTHONPATH=str(evil))
            proc = subprocess.run(
                ["bash", "-c", snippet, "bash", str(tool)],
                cwd=str(evil), capture_output=True, text=True,
                env=env, timeout=20)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn('{"ok": 1}', proc.stdout)
            self.assertFalse(marker.exists())


class RunLimitedAndFifoTest(PendingPushChangeTest):
    def test_run_limited_without_timeout_binary(self):
        # PATH without timeout(1): run_limited must still bound
        # the command via the python3 process-group limiter
        # (never unbounded). Extract run_limited from a hook and
        # run a sleeper with a 1s budget.
        import re as _re
        hook = (HOOKS / "memory-snapshot-daily.sh").read_text()
        fn = _re.search(r"run_limited\(\) \{.*?\n\}\n", hook, _re.S)
        self.assertIsNotNone(fn)
        bindir = Path(self.tmp.name) / "notimeout-bin"
        bindir.mkdir()
        for tool in ("python3", "bash", "sleep"):
            src = subprocess.run(["which", tool], capture_output=True,
                                 text=True).stdout.strip()
            (bindir / tool).symlink_to(src)
        script = fn.group(0) + "run_limited 1 sleep 10; echo rc=$?\n"
        start = time.time()
        proc = subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True,
            env={"PATH": str(bindir)}, timeout=20)
        self.assertLess(time.time() - start, 8)
        self.assertIn("rc=124", proc.stdout)

    @unittest.skipUnless(hasattr(os, "mkfifo"),
                         "os.mkfifo unavailable on this platform")
    def test_self_heal_fifo_deployed_path_not_opened(self):
        # FIFO at a deployed script path: self-heal must skip it
        # with an error, never open/block or replace it blindly,
        # and other files still heal.
        repo_hooks = (self.home
                      / "workspace/muse-layered-memory/space/hooks")
        repo_hooks.mkdir(parents=True)
        (repo_hooks / "memory-snapshot-daily.sh").write_text("new\n")
        (repo_hooks / "memory-architecture-audit.sh").write_text("new2\n")
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        os.mkfifo(scripts / "memory-snapshot-daily.sh")
        other = scripts / "memory-architecture-audit.sh"
        self.write_fixture(other, "old\n", 0o660)
        self.run_hook("memory-pending-push-watch")
        import stat as _stat
        self.assertTrue(_stat.S_ISFIFO(
            (scripts / "memory-snapshot-daily.sh").lstat().st_mode))
        self.assertEqual(other.read_text(), "new2\n")


if __name__ == "__main__":
    unittest.main()
