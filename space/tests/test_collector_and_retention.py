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
from pathlib import Path

TOOLS = Path(__file__).resolve().parent.parent / "tools"


def load(name):
    spec = importlib.util.spec_from_file_location(name, TOOLS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


collector = load("collect_memory_snapshot")
retention = load("backup_retention")


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools/backups").mkdir(parents=True)
        collector.HOME = str(self.home)

    def tearDown(self):
        self.tmp.cleanup()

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
