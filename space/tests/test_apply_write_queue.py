#!/usr/bin/env python3
"""apply_write_queue tests — temp home only, never real memory files."""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "tools" / "apply_write_queue.py"


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


class ApplyWriteQueueTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "MEMORY.md").write_text("# index\n", encoding="utf8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_ops(self, ops, dry_run=False):
        cmd = [sys.executable, str(SCRIPT), "--batch", "t1", "--token", "tok",
               "--home", str(self.home)]
        if dry_run:
            cmd.append("--dry-run")
        proc = subprocess.run(cmd, input=json.dumps(ops), capture_output=True,
                              text=True)
        receipt = json.loads(proc.stdout.strip().splitlines()[-1])
        return proc.returncode, receipt

    def save_op(self, path, content, base=""):
        return {"opId": 1, "kind": "save-file", "summary": "s",
                "payloadJson": json.dumps(
                    {"path": path, "content": content, "baseHash": base,
                     "newHash": sha(content)})}

    def backups(self):
        d = self.home / "workspace/memory-tools/backups"
        return sorted(p.name for p in d.iterdir()) if d.is_dir() else []

    def test_save_and_idempotent_and_conflict(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "new\n", sha("old\n"))])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), "new\n")
        self.assertEqual(len(self.backups()), 1)
        self.assertRegex(self.backups()[0],
                         r"^memory__topics__a\.md\.\d{8}-\d{6}-\d{6}\.pre-edit\.bak$")
        # already at newHash -> success, no new backup
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "new\n", sha("old\n"))])
        self.assertEqual(code, 0, r)
        self.assertEqual(len(self.backups()), 1)
        # conflict: current != base and != new -> fail, not overwritten
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "other\n", sha("old\n"))])
        self.assertEqual(code, 1, r)
        self.assertFalse(r["results"][0]["ok"])
        self.assertEqual(target.read_text(), "new\n")

    def test_backup_failure_aborts(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        # backups path is a regular file -> backup cannot be written
        (self.home / "workspace/memory-tools/backups").write_text("x")
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "new\n", sha("old\n"))])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), "old\n")
        # delete also aborts
        code, r = self.run_ops([{"opId": 2, "kind": "delete-file",
                                 "payloadJson": {"path": "~/memory/topics/a.md"}}])
        self.assertEqual(code, 1, r)
        self.assertTrue(target.exists())

    def test_delete_lines_exact_duplicate_and_sub_lines(self):
        target = self.home / "memory/topics/a.md"
        target.write_text(
            "keep1\n- dup line\n  quote: first\nkeep2\n- dup line\n"
            "  claim: second\n  sources: x\nkeep3\n", encoding="utf8")
        ops = [{"opId": 1, "kind": "delete-lines", "payloadJson": {"items": [
            {"path": "~/memory/topics/a.md", "line": 5, "text": "- dup line"}]}}]
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)
        # nearest occurrence (line 5) plus its subordinate lines removed
        self.assertEqual(target.read_text(),
                         "keep1\n- dup line\n  quote: first\nkeep2\nkeep3\n")
        self.assertEqual(len(self.backups()), 1)
        # retry: remaining occurrence is a different line; deleting a
        # now-absent text succeeds (idempotent)
        ops[0]["payloadJson"]["items"][0]["text"] = "- gone line"
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)

    def test_path_whitelist_rejects(self):
        for bad in ["../etc/passwd", "~/../etc/passwd", "~/.ssh/id_ed25519",
                    ".ssh/config", "/etc/passwd", "~/memory/topics/../topics/a.md",
                    "~/memory//topics/a.md", "~/./MEMORY.md", "~/workspace/.env",
                    "~/hooks/scripts/memory-architecture-audit.sh",
                    "~/workspace/memory-tools/memory_audit.py",
                    "~/not-inventoried.txt"]:
            code, r = self.run_ops([self.save_op(bad, "x\n")])
            self.assertEqual(code, 1, (bad, r))
            self.assertFalse(r["results"][0]["ok"], bad)
        self.assertFalse((self.home / ".ssh").exists())

    def test_symlink_escape_rejected(self):
        (self.home / ".ssh").mkdir()
        secret = self.home / ".ssh/id_ed25519"
        secret.write_text("SECRET", encoding="utf8")
        link = self.home / "memory/topics/evil.md"
        link.symlink_to(secret)
        code, r = self.run_ops([self.save_op("~/memory/topics/evil.md", "x\n")])
        self.assertEqual(code, 1, r)
        self.assertEqual(secret.read_text(), "SECRET")

    def test_whitelist_and_pending_atomic(self):
        ops = [
            {"opId": 1, "kind": "whitelist-sync", "payloadJson": {"entries": [
                {"hash": "h1", "path": "~/memory/topics/a.md", "line": 3,
                 "snippet": "- 旁聊条目"}]}},
            {"opId": 2, "kind": "pending-mirror",
             "payloadJson": {"count": 2, "ids": [7, 8]}},
        ]
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)
        wl = json.loads((self.home / "workspace/memory-tools/restriction-whitelist.json").read_text())
        self.assertEqual(wl["count"], 1)
        self.assertEqual(wl["hashes"], ["h1"])
        self.assertTrue(wl["updatedAt"].endswith("Z"))
        pm = json.loads((self.home / "workspace/memory-tools/pending-push.json").read_text())
        self.assertEqual(set(pm), {"count", "ids", "updatedAt"})
        self.assertEqual((pm["count"], pm["ids"]), (2, [7, 8]))
        leftovers = [p.name for p in (self.home / "workspace/memory-tools").iterdir()
                     if ".tmp-" in p.name]
        self.assertEqual(leftovers, [])

    def _seed_whitelist(self, n):
        target = self.home / "workspace/memory-tools/restriction-whitelist.json"
        entries = [{"hash": f"h{i}", "path": "~/memory/topics/a.md",
                    "line": i + 1, "snippet": f"line {i}"} for i in range(n)]
        target.write_text(json.dumps(
            {"version": 1, "count": n,
             "hashes": [e["hash"] for e in entries], "entries": entries}),
            encoding="utf8")
        return target

    def test_whitelist_sudden_drop_refused_and_old_kept(self):
        target = self._seed_whitelist(78)
        before = target.read_text()
        # empty export (the real wipe) must be refused, old file intact
        code, r = self.run_ops([{"opId": 1, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": []}}])
        self.assertEqual(code, 1, r)
        self.assertFalse(r["results"][0]["ok"])
        self.assertIn("骤降", r["results"][0]["error"])
        self.assertEqual(target.read_text(), before)
        # drop to under half also refused
        few = [{"hash": f"h{i}"} for i in range(10)]
        code, r = self.run_ops([{"opId": 2, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": few}}])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), before)

    def test_whitelist_explicit_clear_and_backup(self):
        target = self._seed_whitelist(78)
        code, r = self.run_ops([{"opId": 1, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": [],
                                                 "all": True}}])
        self.assertEqual(code, 0, r)
        self.assertEqual(json.loads(target.read_text())["count"], 0)
        # old 78-entry file was backed up before the wipe landed
        wl_backups = [b for b in self.backups()
                      if "restriction-whitelist" in b]
        self.assertEqual(len(wl_backups), 1)
        bak = json.loads((self.home / "workspace/memory-tools/backups"
                          / wl_backups[0]).read_text())
        self.assertEqual(bak["count"], 78)
        self.assertIn("backups/", r["results"][0]["note"])

    def test_whitelist_normal_sync_backs_up_old(self):
        self._seed_whitelist(4)
        entries = [{"hash": f"h{i}"} for i in range(5)]
        code, r = self.run_ops([{"opId": 1, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": entries}}])
        self.assertEqual(code, 0, r)
        self.assertEqual(len([b for b in self.backups()
                              if "restriction-whitelist" in b]), 1)

    def test_delete_backups_keeps_batch_new(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        backup_dir = self.home / "workspace/memory-tools/backups"
        backup_dir.mkdir(parents=True)
        (backup_dir / "memory__topics__a.md.20260101-000000-000001.pre-edit.bak").write_text("older")
        (backup_dir / "中文主题.md.20260101-000000-000002.pre-edit.bak").write_text("unicode")
        ops = [self.save_op("~/memory/topics/a.md", "new\n", sha("old\n")),
               {"opId": 2, "kind": "delete-backups", "payloadJson": {"all": True}}]
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)
        remaining = self.backups()
        self.assertEqual(len(remaining), 1)  # only this batch's new backup
        self.assertIn("pre-edit", remaining[0])
        # illegal names rejected
        code, r = self.run_ops([{"opId": 3, "kind": "delete-backups",
                                 "payloadJson": {"names": ["../MEMORY.md"]}}])
        self.assertEqual(code, 1, r)

    def test_hook_toggle_whitelist(self):
        defs = self.home / "hooks/definitions"
        defs.mkdir(parents=True)
        (defs / "memory-repo-update-check.json").write_text(json.dumps(
            {"id": "memory-repo-update-check", "enabled": True, "other": 1}))
        code, r = self.run_ops([{"opId": 1, "kind": "hook-toggle", "payloadJson":
                                 {"hookId": "memory-repo-update-check", "enabled": False}}])
        self.assertEqual(code, 0, r)
        back = json.loads((defs / "memory-repo-update-check.json").read_text())
        self.assertEqual((back["enabled"], back["other"]), (False, 1))
        self.assertIn("updated_at_ms", back)
        code, r = self.run_ops([{"opId": 2, "kind": "hook-toggle", "payloadJson":
                                 {"hookId": "evil-hook", "enabled": True}}])
        self.assertEqual(code, 1, r)

    def test_dry_run_writes_nothing_and_audit_missing(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "new\n", sha("old\n"))],
                               dry_run=True)
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), "old\n")
        self.assertEqual(self.backups(), [])
        # real save: audit script missing -> ran=false with explanation
        code, r = self.run_ops([self.save_op("~/memory/topics/a.md", "new\n", sha("old\n"))])
        self.assertEqual(code, 0, r)
        self.assertFalse(r["audit"]["ran"])
        self.assertTrue(r["audit"]["warnings"])

    def test_bad_ops_exit_2(self):
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--batch", "t", "--token", "x",
             "--home", str(self.home)],
            input="not json", capture_output=True, text=True)
        self.assertEqual(proc.returncode, 2)


if __name__ == "__main__":
    unittest.main()
