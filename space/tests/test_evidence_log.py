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
        # Keep list: cccccccc's chat is gone -> orphan deleted even
        # though fresh; bbbbbbbb kept.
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


if __name__ == "__main__":
    unittest.main()
