#!/usr/bin/env python3
"""evidence_log.py tests — temp home only.

Covers append (newest section on top, per-chat isolation), titles
(two-level: top heading = chat title, updated on append, default
fallback; section title first sentence, 20-char truncation, time
first), cleanup (expiry,
keep-list orphans, dry-run), list, and the 200KB oldest-section
truncation.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "evidence_log", REPO / "tools" / "evidence_log.py")
evidence_log = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(evidence_log)

NOW = datetime(2026, 12, 26, 14, 27, tzinfo=evidence_log.SHANGHAI)


class EvidenceLogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def read(self, prefix="5655aa1a"):
        return (self.home / "memory" / f"evidence-{prefix}.md") \
            .read_text(encoding="utf8")

    def test_append_creates_file_and_title(self):
        r = evidence_log.append_evidence(
            self.home, "5655aa1a-5a55-4321-9327-aed7da7dec3b",
            "测试记录一条。后面还有话",
            ["~/memory/topics/memory-architecture.md:40 — 逐层加载"],
            now=NOW)
        self.assertEqual(r, {
            "file": "~/memory/evidence-5655aa1a.md",
            "title": "2026-12-26 14:27 测试记录一条",
            "count": 1,
        })
        text = self.read()
        self.assertTrue(text.startswith("# 记忆证据（本对话）\n\n"))
        self.assertIn("## 2026-12-26 14:27 测试记录一条\n"
                      "- ~/memory/topics/memory-architecture.md:40 — 逐层加载",
                      text)

    def test_title_truncates_first_sentence_to_20_chars(self):
        title = evidence_log.section_title(
            "你这样的话把用户的请求作为标题放到里面,第一句话超出二十个字就截断",
            now=NOW)
        self.assertEqual(
            title,
            "2026-12-26 14:27 你这样的话把用户的请求作为标题放到里面,")
        self.assertEqual(len(title.split(" ", 2)[2]), 20)

    def test_append_newest_on_top_history_kept(self):
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第一条",
            ["~/MEMORY.md:57 — 路由"], now=NOW)
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第二条",
            ["~/AGENTS.md — 旁聊规则", "- ~/TOOLS.md — 已带横线"],
            now=NOW)
        text = self.read()
        self.assertLess(text.index("第二条"), text.index("第一条"))
        self.assertIn("- ~/TOOLS.md — 已带横线", text)
        self.assertEqual(text.count("## 2026-12-26"), 2)

    def test_per_chat_isolation(self):
        evidence_log.append_evidence(
            self.home, "aaaaaaaa-1", "甲对话", ["~/MEMORY.md:1 — 甲"],
            now=NOW)
        evidence_log.append_evidence(
            self.home, "bbbbbbbb-2", "乙对话", ["~/MEMORY.md:2 — 乙"],
            now=NOW)
        self.assertIn("甲", self.read("aaaaaaaa"))
        self.assertNotIn("乙", self.read("aaaaaaaa"))
        listed = evidence_log.list_evidence(self.home)["files"]
        self.assertEqual([f["chatPrefix"] for f in listed],
                         ["aaaaaaaa", "bbbbbbbb"])

    def test_chat_title_top_heading_written_and_updated(self):
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第一条",
            ["~/MEMORY.md:57 — 路由"], now=NOW,
            chat_title="记忆方案部署")
        text = self.read()
        self.assertTrue(text.startswith("# 记忆证据 · 记忆方案部署\n\n"))
        self.assertIn("## 2026-12-26 14:27 第一条", text)
        # Renamed chat: next append syncs the top heading, history kept.
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第二条",
            ["~/AGENTS.md — 旁聊规则"], now=NOW,
            chat_title="记忆方案部署与证据流水")
        text = self.read()
        self.assertTrue(
            text.startswith("# 记忆证据 · 记忆方案部署与证据流水\n\n"))
        self.assertEqual(text.count("# 记忆证据"), 1)
        self.assertLess(text.index("第二条"), text.index("第一条"))

    def test_no_chat_title_keeps_existing_then_default(self):
        # No title on a new file -> default heading.
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第一条",
            ["~/MEMORY.md:57 — 路由"], now=NOW)
        self.assertTrue(self.read().startswith("# 记忆证据（本对话）\n\n"))
        # Title set once, then appends without it keep that heading.
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第二条",
            ["~/AGENTS.md — 旁聊规则"], now=NOW, chat_title="某会话")
        evidence_log.append_evidence(
            self.home, "5655aa1a-x", "第三条",
            ["~/TOOLS.md — 备注"], now=NOW)
        text = self.read()
        self.assertTrue(text.startswith("# 记忆证据 · 某会话\n\n"))
        self.assertEqual(text.count("# 记忆证据"), 1)
        self.assertEqual(text.count("## 2026-12-26"), 3)

    def test_cleanup_expiry_and_keep_list(self):
        for prefix in ("aaaaaaaa", "bbbbbbbb", "cccccccc"):
            evidence_log.append_evidence(
                self.home, f"{prefix}-x", "请求",
                ["~/MEMORY.md:1 — x"], now=NOW)
        old = time.time() - 8 * 86400
        os.utime(self.home / "memory/evidence-aaaaaaaa.md", (old, old))
        # Expiry only: the 8-day file goes, fresh ones stay.
        r = evidence_log.cleanup_evidence(self.home, days=7)
        self.assertEqual(r["deleted"], ["~/memory/evidence-aaaaaaaa.md"])
        self.assertEqual(r["kept"], 2)
        # Keep list: cccccccc's chat is gone, but the file is fresh
        # -> orphan grace period keeps it and reports graceKept.
        r = evidence_log.cleanup_evidence(
            self.home, days=7, keep_chat_ids=["bbbbbbbb-full-id"])
        self.assertEqual(r["deleted"], [])
        self.assertEqual(r["graceKept"],
                         ["~/memory/evidence-cccccccc.md"])
        # Once its mtime is at least 1 day old, the orphan goes;
        # bbbbbbbb (in keep list) stays.
        two_days = time.time() - 2 * 86400
        os.utime(self.home / "memory/evidence-cccccccc.md",
                 (two_days, two_days))
        r = evidence_log.cleanup_evidence(
            self.home, days=7, keep_chat_ids=["bbbbbbbb-full-id"])
        self.assertEqual(r["deleted"], ["~/memory/evidence-cccccccc.md"])
        self.assertTrue(
            (self.home / "memory/evidence-bbbbbbbb.md").is_file())

    def test_cleanup_dry_run_deletes_nothing(self):
        evidence_log.append_evidence(
            self.home, "aaaaaaaa-x", "请求", ["~/MEMORY.md:1 — x"],
            now=NOW)
        old = time.time() - 30 * 86400
        os.utime(self.home / "memory/evidence-aaaaaaaa.md", (old, old))
        r = evidence_log.cleanup_evidence(self.home, dry_run=True)
        self.assertEqual(r["deleted"], ["~/memory/evidence-aaaaaaaa.md"])
        self.assertTrue(r["dryRun"])
        self.assertTrue(
            (self.home / "memory/evidence-aaaaaaaa.md").is_file())

    def _evidence_file(self, prefix, age_days):
        mem = self.home / "memory"
        mem.mkdir(parents=True, exist_ok=True)
        path = mem / f"evidence-{prefix}.md"
        path.write_text("# 记忆证据（本对话）\n", encoding="utf8")
        ts = time.time() - age_days * 86400
        os.utime(path, (ts, ts))
        return path

    def test_cleanup_rejects_empty_keep_and_bad_days(self):
        path = self._evidence_file("aaaaaaaa", 30)
        for keep in ([], [""], ["  "], "", " ", ["bbbbbbbb-x", ""]):
            with self.assertRaises(ValueError, msg=repr(keep)):
                evidence_log.cleanup_evidence(
                    self.home, days=7, keep_chat_ids=keep)
        for days in (0, -1, -7):
            with self.assertRaises(ValueError, msg=str(days)):
                evidence_log.cleanup_evidence(self.home, days=days)
        self.assertTrue(path.is_file())  # nothing deleted
        # CLI: --keep-chat-ids "" and --days 0 exit 1, delete nothing.
        env = dict(os.environ, MEMORY_TOOLS_HOME=str(self.home))
        for argv in (["cleanup", "--keep-chat-ids", ""],
                     ["cleanup", "--keep-chat-ids", " , "],
                     ["cleanup", "--days", "0"],
                     ["cleanup", "--days", "-3"]):
            out = subprocess.run(
                [sys.executable, str(REPO / "tools" / "evidence_log.py"),
                 *argv], capture_output=True, text=True, env=env)
            self.assertEqual(out.returncode, 1, (argv, out.stdout))
            self.assertFalse(json.loads(out.stdout)["ok"])
            self.assertTrue(path.is_file(), argv)

    def test_cleanup_orphan_cap_oldest_50_and_remaining(self):
        # 55 orphans, all past grace; oldest first, cap 50.
        for i in range(55):
            self._evidence_file(f"orphan{i:02d}", 2 + i)
        keep_path = self._evidence_file("keepkeep", 3)
        r = evidence_log.cleanup_evidence(
            self.home, days=365, keep_chat_ids=["keepkeep-full-id"])
        self.assertEqual(len(r["deleted"]), 50)
        # Shared single-run budget: the 50 evidence deletions
        # exhaust maxDeletions, so the stale-lock sweep (the 50
        # locks those deletions created) defers entirely instead
        # of deleting another 50 on top.
        self.assertEqual(r["locksDeletedCount"], 0)
        self.assertEqual(r["locksDeferred"], 50)
        self.assertEqual(r["remaining"], 55)
        self.assertEqual(len(r["deferred"]), 5)
        self.assertEqual(r["maxDeletions"], 50)
        # Oldest (orphan54, 56 days) deleted; youngest orphans remain.
        self.assertIn("~/memory/evidence-orphan54.md", r["deleted"])
        self.assertIn("~/memory/evidence-orphan00.md", r["deferred"])
        self.assertTrue((self.home / "memory/evidence-orphan00.md")
                        .is_file())
        self.assertTrue(keep_path.is_file())
        self.assertEqual(r["kept"], 6)  # 5 deferred + 1 kept chat

    def test_cleanup_prefix_collision_kept_and_reported(self):
        # Short/legacy filename prefix inside a keep id, and an
        # over-long filename prefix starting with a keep prefix:
        # both ambiguous -> conservatively kept + reported, even
        # past the grace period.
        short = self._evidence_file("abcd", 2)
        overlong = self._evidence_file("abcdefghXYZ", 2)
        orphan = self._evidence_file("zzzzzzzz", 2)
        r = evidence_log.cleanup_evidence(
            self.home, days=7,
            keep_chat_ids=["abcdefgh-full-id"])
        self.assertEqual(r["deleted"],
                         ["~/memory/evidence-zzzzzzzz.md"])
        self.assertEqual(
            sorted(r["collisionKept"]),
            ["~/memory/evidence-abcd.md",
             "~/memory/evidence-abcdefghXYZ.md"])
        self.assertEqual(len(r["collisions"]), 2)
        for entry in r["collisions"]:
            self.assertEqual(entry["keepPrefixes"], ["abcdefgh"])
            self.assertEqual(entry["keepChatIds"],
                             ["abcdefgh-full-id"])
        self.assertTrue(short.is_file())
        self.assertTrue(overlong.is_file())
        self.assertFalse(orphan.exists())

    def test_cleanup_exact_prefix_keep_not_collision(self):
        exact = self._evidence_file("abcdefgh", 2)
        r = evidence_log.cleanup_evidence(
            self.home, days=7,
            keep_chat_ids=["abcdefgh-full-id", "abcdefgh-other-id"])
        self.assertEqual(r["deleted"], [])
        self.assertEqual(r["collisionKept"], [])
        self.assertTrue(exact.is_file())

    def test_truncation_drops_oldest_sections_over_200kb(self):
        big = "~/memory/topics/x.md:1 — " + "证" * 4000
        for i in range(30):
            evidence_log.append_evidence(
                self.home, "5655aa1a-x", f"请求{i:02d}", [big], now=NOW)
        text = self.read()
        self.assertLessEqual(len(text.encode("utf8")),
                             evidence_log.MAX_BYTES)
        self.assertIn("请求29", text)       # newest kept
        self.assertNotIn("请求00", text)    # oldest dropped

    def test_nonexistent_home_is_error_not_empty_success(self):
        missing = self.home / "no-such-home"
        with self.assertRaises(ValueError):
            evidence_log.append_evidence(
                missing, "5655aa1a-x", "请求", ["~/MEMORY.md:1 — x"])
        self.assertFalse(missing.exists())  # no fake home created
        with self.assertRaises(ValueError):
            evidence_log.list_evidence(missing)
        with self.assertRaises(ValueError):
            evidence_log.cleanup_evidence(missing)
        # A file as home is likewise refused.
        not_dir = self.home / "a-file"
        not_dir.write_text("x")
        with self.assertRaises(ValueError):
            evidence_log.list_evidence(not_dir)
        # CLI: exit 1 with ok=false for every subcommand.
        for argv in (["list"], ["cleanup"],
                     ["append", "--chat-id", "5655aa1a-x",
                      "--request", "请求",
                      "--evidence", "~/MEMORY.md:1 — x"]):
            out = subprocess.run(
                [sys.executable, str(REPO / "tools" / "evidence_log.py"),
                 "--home", str(missing), *argv],
                capture_output=True, text=True)
            self.assertEqual(out.returncode, 1, (argv, out.stdout))
            self.assertFalse(json.loads(out.stdout)["ok"], argv)
        self.assertFalse(missing.exists())
        # Existing home without memory/ yet still lists cleanly.
        self.assertEqual(evidence_log.list_evidence(self.home),
                         {"files": [], "scanTruncated": False})

    def test_unicode_evidence_name_recognized_and_dir_700(self):
        # JS/Python agree on Unicode evidence names: a manually
        # named evidence-中文.md lists/cleans like an ASCII one.
        mem = self.home / "memory"
        mem.mkdir()
        (mem / "evidence-中文对话.md").write_text("# 证据\n")
        files = evidence_log.list_evidence(self.home)["files"]
        self.assertEqual([f["chatPrefix"] for f in files], ["中文对话"])
        # Append creates ~/memory owner-only (700) from birth.
        import os as _os
        other = Path(self.tmp.name) / "other-home"
        other.mkdir()
        old_umask = _os.umask(0o022)
        try:
            evidence_log.append_evidence(
                other, "abcd1234", "请求", ["~/MEMORY.md:1 — 索引"],
                now=NOW)
        finally:
            _os.umask(old_umask)
        self.assertEqual((other / "memory").stat().st_mode & 0o777,
                         0o700)

    def test_cli_append_and_list_json(self):
        env = dict(os.environ, MEMORY_TOOLS_HOME=str(self.home))
        out = subprocess.run(
            [sys.executable, str(REPO / "tools" / "evidence_log.py"),
             "append", "--chat-id", "5655aa1a-5a55",
             "--chat-title", "证据流水测试",
             "--request", "测试新增一条",
             "--evidence", "~/MEMORY.md:57 — 路由索引",
             "--evidence", "~/AGENTS.md — 旁聊规则"],
            capture_output=True, text=True, env=env, check=True)
        r = json.loads(out.stdout)
        self.assertEqual(r["file"], "~/memory/evidence-5655aa1a.md")
        self.assertEqual(r["count"], 2)
        self.assertTrue(r["title"].endswith("测试新增一条"))
        self.assertTrue(self.read().startswith(
            "# 记忆证据 · 证据流水测试\n\n"))
        out = subprocess.run(
            [sys.executable, str(REPO / "tools" / "evidence_log.py"),
             "list"], capture_output=True, text=True, env=env, check=True)
        files = json.loads(out.stdout)["files"]
        self.assertEqual([f["chatPrefix"] for f in files], ["5655aa1a"])


    def test_cleanup_lock_deletions_share_total_cap(self):
        # One single-run budget: evidence deletions + stale-lock
        # deletions together must not exceed max_deletions (the
        # lock sweep used to get its own full cap, 2x total).
        mem = self.home / "memory"
        mem.mkdir(parents=True)
        old = time.time() - 100 * 86400
        for i in range(3):
            p = mem / f"evidence-aaa{i}.md"
            p.write_text("x", encoding="utf8")
            os.utime(p, (old, old))
            lock = mem / f".evidence-bbb{i}.lock"
            lock.write_text("", encoding="utf8")
            os.utime(lock, (old, old))
        r = evidence_log.cleanup_evidence(
            self.home, days=30, max_deletions=2, dry_run=True)
        self.assertEqual(r["deletedCount"], 2, r)
        self.assertEqual(r["locksDeletedCount"], 0, r)
        self.assertLessEqual(
            r["deletedCount"] + r["locksDeletedCount"], 2, r)
        self.assertEqual(r["locksDeferred"], 3, r)
        # Real run: same total, rest deferred to the next run.
        r = evidence_log.cleanup_evidence(
            self.home, days=30, max_deletions=4)
        self.assertEqual(
            r["deletedCount"] + r["locksDeletedCount"], 4, r)
        self.assertGreater(r["remaining"], 0, r)

if __name__ == "__main__":
    unittest.main()
