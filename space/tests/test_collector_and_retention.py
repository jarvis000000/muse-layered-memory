#!/usr/bin/env python3
"""Collector + backup_retention tests — temp home only."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import date, timedelta
from unittest import mock
from pathlib import Path

TOOLS = Path(__file__).resolve().parent.parent / "tools"


def load(name):
    spec = importlib.util.spec_from_file_location(name, TOOLS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


collector = load("collect_memory_snapshot")
retention = load("backup_retention")


class ClassifyBrokenGitTest(unittest.TestCase):
    def _classify(self, payload):
        row = {"payload": payload, "outcome": "silent", "script_logs": []}
        return collector.classify("memory-repo-update-check", row)[1]

    def test_broken_git_fallback_up_to_date_not_failure(self):
        result = self._classify({
            "update_available": False, "inconclusive": False,
            "needs_deploy_stamp": False, "clone_exists": False,
            "error": "ignored broken .git at /x (cannot read HEAD: "
                     "fatal); fell back to deploy stamp"})
        self.assertIn("已是最新版本", result)
        self.assertIn("已忽略损坏的 .git", result)
        self.assertNotIn("更新检查失败", result)

    def test_broken_git_fallback_update_available_not_failure(self):
        result = self._classify({
            "update_available": True, "inconclusive": False,
            "needs_deploy_stamp": False,
            "error": "ignored broken .git at /x; fell back to deploy stamp"})
        self.assertIn("有更新", result)
        self.assertNotIn("更新检查失败", result)

    def test_real_error_still_failure(self):
        result = self._classify({"error": "boom"})
        self.assertIn("更新检查失败", result)


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools/backups").mkdir(parents=True)
        collector.HOME = str(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def test_snapshot_fingerprint_stable_and_content_sensitive(self):
        files = [{"path": "~/MEMORY.md", "contentHash": "a" * 64,
                  "sizeBytes": 10},
                 {"path": "~/memory/topics/x.md", "contentHash": "b" * 64,
                  "sizeBytes": 20}]
        fp1 = collector.snapshot_fingerprint(files, [])
        # Order does not matter; re-collecting unchanged memory at a
        # later time yields the identical fingerprint.
        fp2 = collector.snapshot_fingerprint(list(reversed(files)), [])
        self.assertEqual(fp1, fp2)
        changed = [dict(files[0], contentHash="c" * 64), files[1]]
        self.assertNotEqual(fp1, collector.snapshot_fingerprint(changed, []))
        self.assertNotEqual(
            fp1,
            collector.snapshot_fingerprint(
                files, [{"name": "x.bak", "sizeBytes": 1}]))

    def test_parse_routing_filters_illegal(self):
        text = (
            "## 组\n| 场景 | 文件 |\n|---|---|\n"
            "| 好 | `~/memory/topics/ok.md` |\n"
            "| 逃逸 | `~/../.ssh/evil.md` |\n"
            "| 绝对 | `~//etc/passwd.md` |\n"
            "| 密钥 | `~/.ssh/config.md` |\n"
            "| 中文 | `~/memory/topics/中文主题.md` |\n"
        )
        routes, _ = collector.parse_routing(text)
        self.assertIn("memory/topics/ok.md", routes)
        self.assertIn("memory/topics/中文主题.md", routes)
        self.assertEqual(len(routes), 2, routes)

    def test_safe_rel(self):
        self.assertEqual(collector.safe_rel("~/memory/topics/a.md"),
                         "memory/topics/a.md")
        for bad in ["../x.md", "/etc/passwd", "~/./MEMORY.md",
                    "~/memory//a.md", "~/.env", ".ssh/config", "a\\b.md"]:
            self.assertIsNone(collector.safe_rel(bad), bad)

    def test_unicode_backup_name_and_guess(self):
        name = "memory__topics__中文主题.md.20261226-101010-123456.pre-edit.bak"
        (self.home / "workspace/memory-tools/backups" / name).write_text("备份内容")
        old = "MEMORY.md.20261225-093209.pre-edit.bak"
        (self.home / "workspace/memory-tools/backups" / old).write_text("old")
        backups = collector.collect_backups(
            ["~/memory/topics/中文主题.md", "~/MEMORY.md"])
        by_name = {b["name"]: b for b in backups}
        self.assertIn(name, by_name)
        self.assertEqual(by_name[name]["sourcePath"], "~/memory/topics/中文主题.md")
        self.assertEqual(by_name[name]["content"], "备份内容")
        # Display times are Asia/Shanghai "YYYY/MM/DD HH:mm:ss" (stored
        # capturedAt stays UTC ISO; per-file modifiedAt is display format).
        self.assertRegex(by_name[name]["modifiedAt"],
                         r"^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}$")
        self.assertEqual(by_name[old]["sourcePath"], "~/MEMORY.md")
        self.assertEqual(collector.guess_source_name(name),
                         "memory/topics/中文主题.md")

    def test_collect_backups_same_mtime_keeps_alphabetically_first(self):
        # Heap tie-break intent: among equal mtimes the
        # alphabetically-first names are kept. _RevStr reversed
        # only __lt__, so the admission `key > heap[0]` used
        # normal str.__gt__ and inverted the tie-break.
        backups_dir = self.home / "workspace/memory-tools/backups"
        names = [f"{c}.md.20260101-000000-000001.pre-edit.bak"
                 for c in "abc"]
        stamp = 1_700_000_000
        for order in (names[::-1], names):
            for name in order:
                path = backups_dir / name
                path.write_text("x", encoding="utf8")
                os.utime(path, (stamp, stamp))
            with mock.patch.object(collector, "MAX_BACKUPS", 2):
                kept = {b["name"] for b in collector.collect_backups(
                    [], scope={"source": "default", "added": [],
                               "removed": []})}
            self.assertEqual(kept, set(names[:2]), order)
            for name in names:
                (backups_dir / name).unlink()

    def test_symlink_to_secret_excluded_and_script_readonly(self):
        (self.home / ".ssh").mkdir()
        (self.home / ".ssh/id_ed25519").write_text("SECRET")
        (self.home / "memory/topics/evil.md").symlink_to(
            self.home / ".ssh/id_ed25519")
        self.assertIsNone(collector.file_info(
            "memory/topics/evil.md", "g", "s"))
        script = self.home / "hooks/scripts"
        script.mkdir(parents=True)
        (script / "memory-architecture-audit.sh").write_text("#!/bin/sh\n")
        info = collector.file_info(
            "hooks/scripts/memory-architecture-audit.sh", "脚本与守卫", "s")
        self.assertTrue(info["readonly"])

    def test_old_daily_metadata_only(self):
        old_day = (date.today() - timedelta(days=200)).isoformat()
        (self.home / "memory" / f"{old_day}.md").write_text("旧流水正文")
        info = collector.file_info(f"memory/{old_day}.md", "每日流水", "s")
        self.assertEqual(info["content"], "")
        self.assertTrue(info["truncated"])
        self.assertGreater(info["chars"], 0)
        recent = date.today().isoformat()
        (self.home / "memory" / f"{recent}.md").write_text("新流水")
        info = collector.file_info(f"memory/{recent}.md", "每日流水", "s")
        self.assertEqual(info["content"], "新流水")

    def test_snapshot_caps_truncate(self):
        (self.home / "MEMORY.md").write_text("# index\n")
        for i in range(6):
            (self.home / f"memory/topics/t{i}.md").write_text("x" * 500)
        old_max, old_cap = collector.MAX_FILES, collector.TOTAL_CONTENT_CAP
        try:
            collector.MAX_FILES = 3
            collector.TOTAL_CONTENT_CAP = 600
            files, *_rest, truncated, _budget = collector.collect_files("# index\n")
        finally:
            collector.MAX_FILES, collector.TOTAL_CONTENT_CAP = old_max, old_cap
        self.assertLessEqual(len(files), 3)
        self.assertTrue(truncated)
        total = sum(len(f["content"].encode()) for f in files)
        self.assertLessEqual(total, 600)


    def test_secret_named_files_excluded_everywhere(self):
        for rel in ("notes/api-token.md", "notes/db-password.md",
                    "notes/credential-rotation.md",
                    "notes/my-secret.md", "config/token.yaml",
                    # Expanded filename shapes (three-side pattern):
                    "notes/foo.env.md", "notes/.envrc.md",
                    "notes/api-key.md", "notes/private_key.md",
                    "notes/keys.md", "notes/id_rsa_backup.md",
                    "notes/key.pem.bak.md", "notes/cert.key.old.md",
                    "notes/store.p12.md", "notes/.netrc.bak.md"):
            self.assertTrue(collector.is_secret_rel(rel), rel)
            self.assertIsNone(collector.safe_rel(rel), rel)
            self.assertFalse(collector.is_inventoried(rel), rel)
            with self.assertRaises(Exception, msg=rel):
                collector.validate_scope_entry(rel)
        (self.home / "MEMORY.md").write_text("# index\n")
        (self.home / "memory/topics/api-token.md").write_text(
            "TOKEN-VALUE-123")
        (self.home / "memory/topics/ok.md").write_text("# ok\n")
        files, *_rest = collector.collect_files("# index\n")
        paths = [f["path"] for f in files]
        self.assertIn("~/memory/topics/ok.md", paths)
        self.assertNotIn("~/memory/topics/api-token.md", paths)
        self.assertNotIn("TOKEN-VALUE-123", json.dumps(files))

    def test_secret_pattern_identical_three_sides(self):
        # pathPolicy.ts / collector / apply carry the same pattern
        # text; bounded key word must not eat ordinary names.
        apply_mod = load("apply_write_queue")
        self.assertEqual(collector.SECRET_NAME_RE.pattern,
                         apply_mod.SECRET_NAME_RE.pattern)
        ts = (Path(__file__).resolve().parents[1]
              / "server/src/pathPolicy.ts").read_text(encoding="utf8")
        self.assertIn(collector.SECRET_NAME_RE.pattern, ts)
        for rel in ("notes/monkey.md", "notes/keyboard.md",
                    "notes/keynote.md", "notes/environment.md",
                    "notes/env.md"):
            self.assertFalse(collector.is_secret_rel(rel), rel)
            self.assertFalse(apply_mod.is_secret_rel(rel), rel)

    def test_scope_file_secret_entry_dropped_not_whole_scope(self):
        # One secret entry in inventory-scope.json (hand-edited or
        # reclassified by the widened pattern) drops alone; the
        # rest of the scope still applies on both readers.
        apply_mod = load("apply_write_queue")
        scope_file = (self.home
                      / "workspace/memory-tools/inventory-scope.json")
        scope_file.write_text(json.dumps({
            "version": 1,
            "added": ["notes/ok.md", "notes/api-key.md"],
            "removed": ["docs/**/*.md", "notes/db-password.md"],
        }), encoding="utf8")
        for loaded in (collector.load_inventory_scope(),
                       apply_mod.load_inventory_scope(self.home)):
            self.assertEqual(loaded["source"], "inventory-scope.json")
            self.assertEqual(loaded["added"], ["notes/ok.md"])
            self.assertEqual(loaded["removed"], ["docs/**/*.md"])
            self.assertIn("api-key", loaded["error"])
        # The write path still rejects a secret entry outright.
        with self.assertRaises(Exception):
            collector.validate_scope_entries(["notes/api-key.md"], [])

    def test_apply_creates_private_dirs_700(self):
        # Creation即700: backups/memory-tools born owner-only even
        # under a loose umask, matching the audit's exact-700 rule;
        # existing dirs are not silently re-moded.
        apply_mod = load("apply_write_queue")
        old_umask = os.umask(0o022)
        try:
            fresh = self.home / "fresh/memory-tools/backups"
            apply_mod.ensure_private_dir(fresh)
            for directory in (self.home / "fresh",
                              self.home / "fresh/memory-tools", fresh):
                self.assertEqual(
                    directory.stat().st_mode & 0o777, 0o700, directory)
            fresh.chmod(0o755)
            apply_mod.ensure_private_dir(fresh)
            self.assertEqual(fresh.stat().st_mode & 0o777, 0o755)
        finally:
            os.umask(old_umask)

    def test_config_hook_cron_metadata_only(self):
        (self.home / "MEMORY.md").write_text("# index\n")
        (self.home / "config").mkdir()
        (self.home / "config/home.yaml").write_text(
            "api_key: CONFIG-SECRET-1\n")
        (self.home / "hooks/definitions").mkdir(parents=True)
        (self.home / "hooks/definitions/memory-snapshot-daily.json") \
            .write_text('{"enabled": true, "env": "HOOK-SECRET-2"}')
        (self.home / "hooks/logs").mkdir(parents=True)
        (self.home / "hooks/logs/memory-snapshot-daily.jsonl") \
            .write_text('{"payload": "LOG-SECRET-3"}\n')
        cron = self.home / "workspace/cron.d/daily"
        cron.mkdir(parents=True)
        (cron / "memory-manager-daily.md").write_text(
            "prompt CRON-SECRET-4\n")
        files, *_rest = collector.collect_files("# index\n")
        by_path = {f["path"]: f for f in files}
        for rel in ("~/config/home.yaml",
                    "~/hooks/definitions/memory-snapshot-daily.json",
                    "~/hooks/logs/memory-snapshot-daily.jsonl",
                    "~/workspace/cron.d/daily/memory-manager-daily.md"):
            self.assertIn(rel, by_path)
            self.assertEqual(by_path[rel]["content"], "", rel)
            self.assertTrue(by_path[rel]["truncated"], rel)
            self.assertGreater(by_path[rel]["sizeBytes"], 0, rel)
        dumped = json.dumps(files)
        for secret in ("CONFIG-SECRET-1", "HOOK-SECRET-2",
                       "LOG-SECRET-3", "CRON-SECRET-4"):
            self.assertNotIn(secret, dumped)

    def test_backup_secret_excluded_and_config_content_suppressed(self):
        backups = self.home / "workspace/memory-tools/backups"
        (backups / "notes__api-token.md.20261226-000000-000001"
         ".pre-edit.bak").write_text("TOKEN-VALUE-123")
        (backups / "config__home.yaml.20261226-000000-000002"
         ".pre-edit.bak").write_text("api_key: CONFIG-SECRET-1\n")
        (backups / "MEMORY.md.20261226-000000-000003.pre-edit.bak") \
            .write_text("# index backup\n")
        entries = collector.collect_backups(
            ["~/MEMORY.md", "~/config/home.yaml"])
        by_name = {b["name"]: b for b in entries}
        self.assertFalse(any("api-token" in n for n in by_name),
                         by_name)
        config_bak = [b for b in entries
                      if b["name"].startswith("config__home")][0]
        self.assertEqual(config_bak["content"], "")
        self.assertTrue(config_bak["truncated"])
        self.assertNotIn("CONFIG-SECRET-1", json.dumps(entries))
        self.assertNotIn("TOKEN-VALUE-123", json.dumps(entries))

    def test_run_audit_empty_and_silent_script_not_ok(self):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        script = tools / "memory_audit.py"
        for content in ("", "  \n# only a comment\n",
                        "import sys; sys.exit(0)\n"):
            script.write_text(content)
            ok, _output, warnings, _degraded = collector.run_audit()
            self.assertIs(ok, False, content)
            self.assertTrue(warnings, content)

    def test_run_audit_degraded_is_not_a_warning(self):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        (tools / "memory_audit.py").write_text(
            "import sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            "print('WARNING: no clone')\n"
            "print('DEGRADED: hashes skipped')\n"
            "sys.exit(2)\n")
        ok, _output, warnings, degraded = collector.run_audit()
        self.assertIs(ok, False)
        self.assertEqual(warnings, [])
        self.assertEqual(len(degraded), 2)

    def test_run_audit_locks_home_against_residual_env(self):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        # Residual HOME/MEMORY_TOOLS_HOME cannot redirect the
        # audit home; MEMORY_REPO_DIR is the operator's explicit
        # repo declaration (the stamp-escape warning names it)
        # and IS honored, winning over stamp/default.
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"home = {str(self.home)!r}\n"
            "ok = (sys.argv[1:] == ['--home', home, '--repo',\n"
            "       '/operator/declared-repo']\n"
            "      and os.environ.get('HOME') == home\n"
            "      and os.environ.get('MEMORY_TOOLS_HOME') == home\n"
            "      and os.environ.get('MEMORY_REPO_DIR')\n"
            "          == '/operator/declared-repo')\n"
            "print('OK: locked' if ok else 'wrong home')\n"
            "sys.exit(0 if ok else 3)\n")
        saved = {k: os.environ.get(k) for k in
                 ("HOME", "MEMORY_TOOLS_HOME", "MEMORY_REPO_DIR")}
        os.environ.update({
            "HOME": "/nonexistent/residual",
            "MEMORY_TOOLS_HOME": "/nonexistent/residual",
            "MEMORY_REPO_DIR": "/operator/declared-repo",
        })
        try:
            ok, output, _warnings, _degraded = collector.run_audit()
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        self.assertIs(ok, True, output)


    def test_run_audit_stamp_repo_dir_tilde_follows_home(self):
        # Stamp repoDir "~/..." expands against the collector
        # HOME, not residual process $HOME.
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive",
            "repoDir": "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"home = {str(self.home)!r}\n"
            "repo = home + '/workspace/muse-layered-memory-aaaaaaaaaaaa'\n"
            "ok = (sys.argv[1:] == ['--home', home, '--repo', repo]\n"
            "      and os.environ.get('MEMORY_REPO_DIR') == repo)\n"
            "print('OK: repoDir' if ok else 'wrong repo ' + repr(sys.argv))\n"
            "sys.exit(0 if ok else 3)\n")
        with mock.patch.dict(os.environ,
                             {"HOME": "/nonexistent/residual"}):
            ok, output, _w, _d = collector.run_audit()
        self.assertIs(ok, True, output)


    def test_run_audit_symlink_stamp_falls_back_default(self):
        # Unified stamp acceptance: symlink stamp never followed;
        # audit runs against the default clone path.
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        real = tools / "real-stamp.json"
        real.write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "repoDir": "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        (tools / "scheme-version.json").symlink_to(real)
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"home = {str(self.home)!r}\n"
            "ok = (sys.argv[1:] == ['--home', home, '--repo',\n"
            "       home + '/workspace/muse-layered-memory'])\n"
            "print('OK: fallback' if ok else 'wrong repo ' + repr(sys.argv))\n"
            "sys.exit(0 if ok else 3)\n")
        ok, output, _w, _d = collector.run_audit()
        self.assertIs(ok, True, output)

    def test_run_audit_tilde_user_repo_dir_literal_under_home(self):
        # repoDir "~root/..." is a plain relative path under the
        # collector HOME, never expanduser: the fake audit only
        # passes when --repo is the literal home/~root/... path,
        # so an expanduser regression (/root/...) fails here.
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "repoDir": "~root/workspace/archive-repo"}))
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"home = {str(self.home)!r}\n"
            "repo = home + '/~root/workspace/archive-repo'\n"
            "ok = (sys.argv[1:] == ['--home', home, '--repo', repo]\n"
            "      and os.environ.get('MEMORY_REPO_DIR') == repo)\n"
            "print('OK: literal' if ok else 'wrong repo ' + repr(sys.argv))\n"
            "sys.exit(0 if ok else 3)\n")
        ok, output, _w, _d = collector.run_audit()
        self.assertIs(ok, True, output)

    def test_run_audit_nonregular_stamp_not_opened(self):
        # FIFO/directory stamp: rejected by S_ISREG on the lstat
        # without open() (a FIFO open would block forever), audit
        # falls back to the default clone path. Subprocess with a
        # timeout so a regression fails instead of hanging.
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True, exist_ok=True)
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"home = {str(self.home)!r}\n"
            "ok = (sys.argv[1:] == ['--home', home, '--repo',\n"
            "       home + '/workspace/muse-layered-memory'])\n"
            "print('OK: fallback' if ok else 'wrong repo ' + repr(sys.argv))\n"
            "sys.exit(0 if ok else 3)\n")
        stamp = tools / "scheme-version.json"
        driver = (
            "import importlib.util, json, sys\n"
            f"spec = importlib.util.spec_from_file_location('c', {str(TOOLS / 'collect_memory_snapshot.py')!r})\n"
            "mod = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(mod)\n"
            f"mod.HOME = {str(self.home)!r}\n"
            "print(json.dumps(mod.run_audit()[0]))\n")
        for kind in ("fifo", "dir"):
            if kind == "fifo":
                os.mkfifo(stamp)
            else:
                stamp.mkdir()
            try:
                proc = subprocess.run(
                    [sys.executable, "-c", driver],
                    capture_output=True, text=True, timeout=20)
            finally:
                if kind == "fifo":
                    stamp.unlink()
                else:
                    stamp.rmdir()
            self.assertEqual(proc.returncode, 0,
                             f"{kind}: {proc.stdout} {proc.stderr}")
            self.assertEqual(json.loads(proc.stdout.strip()), True,
                             f"{kind}: {proc.stdout}")


class RetentionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir()
        # --dir is confined to the backup directory (batch 3), so the
        # fixture lives at the real deployed location under home.
        self.dir = self.home / "workspace/memory-tools/backups"
        self.dir.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def make(self, name, age_days=0):
        p = self.dir / name
        p.write_text("x")
        t = time.time() - age_days * 86400
        os.utime(p, (t, t))
        return p

    def run_retention(self, *extra):
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_RETENTION_ENABLED"}
        proc = subprocess.run(
            [sys.executable, str(TOOLS / "backup_retention.py"),
             "--dir", str(self.dir), "--home", str(self.home), *extra],
            capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_keep_newest_delete_beyond_and_old(self):
        # 7 backups of same source, newest first by age
        names = []
        for i in range(7):
            names.append(self.make(
                f"memory__topics__a.md.2026122{i}-000000-00000{i}.pre-edit.bak",
                age_days=i).name)
        out = self.run_retention("--enable", "--keep", "5", "--max-age-days", "30")
        self.assertEqual(out["deleted"], 2)
        remaining = sorted(p.name for p in self.dir.iterdir())
        self.assertEqual(len(remaining), 5)
        self.assertIn(names[0], remaining)  # newest kept

    def test_newest_never_deleted_even_when_old(self):
        only = self.make("MEMORY.md.20200101-000000-000001.pre-edit.bak",
                         age_days=400)
        out = self.run_retention("--enable", "--keep", "5", "--max-age-days", "30")
        self.assertEqual(out["deleted"], 0)
        self.assertTrue(only.exists())

    def test_unicode_and_old_new_naming_group_together(self):
        new = self.make("memory__topics__中文.md.20261226-000000-123456.pre-edit.bak",
                        age_days=0)
        old = self.make("memory__topics__中文.md.20261225-000000.pre-edit.bak",
                        age_days=40)
        self.assertTrue(retention.is_backup_name(new.name))
        self.assertEqual(retention.guess_source_name(new.name),
                         "memory/topics/中文.md")
        self.assertEqual(retention.guess_source_name(old.name),
                         "memory/topics/中文.md")
        out = self.run_retention("--enable", "--keep", "5", "--max-age-days", "30")
        self.assertEqual(out["deleted"], 1)  # old one, same group
        self.assertTrue(new.exists())
        self.assertFalse(old.exists())

    def test_illegal_names_untouched_and_dry_run(self):
        weird = self.make("..hidden..bak", age_days=400)
        victim = self.make("a.md.20200101-000000.pre-edit.bak", age_days=400)
        self.make("a.md.20261226-000000-000001.pre-edit.bak", age_days=0)
        out = self.run_retention("--dry-run")
        self.assertTrue(out["dryRun"])
        self.assertTrue(victim.exists())  # dry-run deletes nothing
        out = self.run_retention("--enable")
        self.assertFalse(victim.exists())
        self.assertTrue(weird.exists())  # illegal name never touched

    def test_default_off_reports_but_deletes_nothing(self):
        victim = self.make("a.md.20200101-000000.pre-edit.bak", age_days=400)
        self.make("a.md.20261226-000000-000001.pre-edit.bak", age_days=0)
        out = self.run_retention()  # no opt-in anywhere
        self.assertFalse(out["enabled"])
        self.assertTrue(out["dryRun"])
        self.assertEqual(out["deleted"], 1)  # would-delete count
        self.assertTrue(victim.exists())  # but nothing removed

    def test_config_file_opt_in(self):
        victim = self.make("a.md.20200101-000000.pre-edit.bak", age_days=400)
        self.make("a.md.20261226-000000-000001.pre-edit.bak", age_days=0)
        config = self.home / "workspace/memory-tools/retention-config.json"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(json.dumps({"enabled": True, "keep": 5,
                                      "maxAgeDays": 30}))
        out = self.run_retention()
        self.assertTrue(out["enabled"])
        self.assertFalse(victim.exists())


if __name__ == "__main__":
    unittest.main()
