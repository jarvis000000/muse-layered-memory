#!/usr/bin/env python3
"""Cross-side contract tests: Python tools/hooks vs the space server.

The receipt-note validator below replicates actions.ts backupNoteOk
exactly, so a note-shape drift on either side fails here instead of
at flush time. Also covers collector Shanghai-time/inventory
alignment, check_update robustness, and the side-chat hook's
restrictionHash mirror (vectors produced by the JS implementation).
Temp homes only; no network (git is stubbed where needed).
"""
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
REPO = TOOLS.parent.parent
APPLY = TOOLS / "apply_write_queue.py"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


collector = load("collect_memory_snapshot", TOOLS / "collect_memory_snapshot.py")
apply_queue = load("apply_write_queue", APPLY)
check_update = load("check_update", REPO / "tools" / "check_update.py")


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


# --- actions.ts backupNoteOk replica ---
_BACKUP_NAME_RE = re.compile(r"^\.?[\w][\w.-]*$", re.UNICODE)


def is_allowed_backup_name(name):
    return (
        isinstance(name, str)
        and 0 < len(name) <= 255
        and bool(_BACKUP_NAME_RE.match(name))
        and ".." not in name
    )


def backup_note_ok(kind, note):
    # Replica of the current actions.ts backupNoteOk.
    if not note.strip():
        return False

    def backup_name_in(prefix):
        for m in re.finditer(prefix + r"([^\s\"'）)，,、;；]+)", note):
            name = re.sub(r"[。.]+$", "", m.group(1))
            if name.endswith(".bak") and is_allowed_backup_name(name):
                return True
        return False

    if kind == "delete-backups":
        if re.search(r"(已删|删除)备份\s*0\s*个", note) and \
                re.search(r"已不存在|无备份", note):
            return True
        return backup_name_in(r"backups/") or \
            backup_name_in(r"(?:^|[\s：:，,、])")
    if backup_name_in(r"backups/"):
        return True
    if kind == "save-file" and "新建" in note:
        return True
    return bool(re.search(
        r"已是目标(内容|版本)|内容已是目标|文件已不存在|原文已不存在|"
        r"无匹配行|已删除过|无需(保存|删除)|no-?op|"
        r"already (saved|deleted|gone)", note, re.I))


class ReceiptNoteContractTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "MEMORY.md").write_text("# index\n", encoding="utf8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_ops(self, ops, extra=()):
        proc = subprocess.run(
            [sys.executable, str(APPLY), "--batch", "t1", "--token", "tok",
             "--home", str(self.home), *extra],
            input=json.dumps(ops), capture_output=True, text=True)
        receipt = json.loads(proc.stdout.strip().splitlines()[-1])
        return proc.returncode, receipt

    def save_op(self, path, content, base="", **payload_extra):
        payload = {"path": path, "content": content, "baseHash": base,
                   "newHash": sha(content)}
        payload.update(payload_extra)
        return {"opId": 1, "kind": "save-file", "payloadJson": payload}

    def assert_note_ok(self, kind, receipt):
        result = receipt["results"][0]
        self.assertTrue(result["ok"], receipt)
        self.assertTrue(
            backup_note_ok(kind, result["note"]),
            f"{kind} note fails server backupNoteOk: {result['note']!r}")
        return result["note"]

    def test_six_receipt_notes_pass_server_validator(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\nkeep\n- remove me\n", encoding="utf8")

        # 1. save-file over existing content: names backups/<name>
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/a.md", "new\nkeep\n- remove me\n", sha(
                "old\nkeep\n- remove me\n"))])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("save-file", r)
        self.assertIn("backups/", note)

        # 2. idempotent save: explicit 已是目标内容 no-op
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/a.md", "new\nkeep\n- remove me\n", sha(
                "old\nkeep\n- remove me\n"))])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("save-file", r)
        self.assertIn("已是目标内容", note)

        # 3. delete-lines: names backups/<name>
        code, r = self.run_ops([{"opId": 1, "kind": "delete-lines",
                                 "payloadJson": {"items": [{
                                     "path": "~/memory/topics/a.md",
                                     "line": 3, "text": "- remove me"}]}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertIn("backups/", note)
        self.assertEqual(target.read_text(), "new\nkeep\n")

        # 4. delete-file: names backups/<name>
        code, r = self.run_ops([{"opId": 1, "kind": "delete-file",
                                 "payloadJson": {
                                     "path": "~/memory/topics/a.md"}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-file", r)
        self.assertIn("backups/", note)
        self.assertFalse(target.exists())

        # 5. delete-backups: names a deleted .bak file
        backup_dir = self.home / "workspace/memory-tools/backups"
        names = sorted(p.name for p in backup_dir.iterdir())
        self.assertTrue(names)
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": names[:1]}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-backups", r)
        self.assertIn(names[0], note)

        # 6. newly created file: 新建 marker, truthful no-backup note
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/created.md", "fresh\n")])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("save-file", r)
        self.assertIn("新建", note)

    def test_noop_notes_pass_server_validator(self):
        # delete-file on a missing file
        code, r = self.run_ops([{"opId": 1, "kind": "delete-file",
                                 "payloadJson": {
                                     "path": "~/memory/topics/gone.md"}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-file", r)
        # delete-lines with no matching line
        (self.home / "memory/topics/a.md").write_text("keep\n")
        code, r = self.run_ops([{"opId": 1, "kind": "delete-lines",
                                 "payloadJson": {"items": [{
                                     "path": "~/memory/topics/a.md",
                                     "line": 1, "text": "- absent"}]}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertIn("原文已不存在", note)
        # delete-backups with only absent names / empty list
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": [
                                     "a.md.20260101-000000-000001.pre-edit.bak"]}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-backups", r)
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": []}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-backups", r)

    def test_delete_lines_duplicate_text_multiple_items(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("- dup\nkeep\n- dup\n- dup\n", encoding="utf8")
        items = [{"path": "~/memory/topics/a.md", "line": n, "text": "- dup"}
                 for n in (1, 3)]
        code, r = self.run_ops([{"opId": 1, "kind": "delete-lines",
                                 "payloadJson": {"items": items}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-lines", r)
        # gone == requested count (2) is valid; one occurrence remains
        self.assertEqual(target.read_text(), "keep\n- dup\n")

    def test_delete_lines_long_line_prefix(self):
        target = self.home / "memory/topics/a.md"
        long_line = "- " + "x" * 2500 + " tail"
        target.write_text(f"keep\n{long_line}\n", encoding="utf8")
        # Server sends text truncated to 2000 chars; prefix match must
        # delete the line and the readback must really verify it.
        code, r = self.run_ops([{"opId": 1, "kind": "delete-lines",
                                 "payloadJson": {"items": [{
                                     "path": "~/memory/topics/a.md",
                                     "line": 2,
                                     "text": long_line[:2000]}]}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-lines", r)
        self.assertEqual(target.read_text(), "keep\n")

    def test_restore_deleted_file(self):
        # createIfMissing marker + non-empty base: recreate
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/restored.md", "back\n", sha("before\n"),
            createIfMissing=True)])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("save-file", r)
        self.assertIn("新建", note)
        self.assertEqual(
            (self.home / "memory/topics/restored.md").read_text(), "back\n")
        # empty-content base (recreated snapshot entry) without marker
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/restored2.md", "back\n", sha(""))])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("save-file", r)
        # non-empty base, no marker: still a conflict, not recreated
        code, r = self.run_ops([self.save_op(
            "~/memory/topics/restored3.md", "back\n", sha("before\n"))])
        self.assertEqual(code, 1, r)
        self.assertFalse((self.home / "memory/topics/restored3.md").exists())

    def test_empty_stdin_and_ops_file_and_help(self):
        proc = subprocess.run(
            [sys.executable, str(APPLY), "--batch", "t", "--token", "x",
             "--home", str(self.home)],
            input="", capture_output=True, text=True)
        self.assertEqual(proc.returncode, 2)
        receipt = json.loads(proc.stdout.strip())
        self.assertIn("stdin", receipt["summary"])
        self.assertIn("为空", receipt["summary"])

        ops_file = self.home / "ops.json"
        ops_file.write_text(json.dumps([self.save_op(
            "~/memory/topics/via-file.md", "x\n")]), encoding="utf8")
        proc = subprocess.run(
            [sys.executable, str(APPLY), "--batch", "t", "--token", "x",
             "--home", str(self.home), "--ops", str(ops_file)],
            input="", capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertTrue((self.home / "memory/topics/via-file.md").exists())

        proc = subprocess.run([sys.executable, str(APPLY), "--help"],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("validated server-side", proc.stdout)
        self.assertIn("does not verify", proc.stdout)


class CollectorContractTest(unittest.TestCase):
    def test_five_hooks_shanghai_trigger_desc(self):
        ids = [h["id"] for h in collector.HOOKS]
        self.assertEqual(len(ids), 5)
        self.assertIn("memory-repo-update-check", ids)
        for hook in collector.HOOKS:
            if hook["kind"] == "daily":
                self.assertIn("Asia/Shanghai", hook["triggerDesc"], hook["id"])
                self.assertNotIn("（UTC）", hook["triggerDesc"], hook["id"])

    def test_fmt_and_next_formal_shanghai(self):
        # 2026-12-26T02:00:00Z == 2026/12/26 10:00:00 Asia/Shanghai
        import calendar
        epoch_ms = calendar.timegm((2026, 12, 26, 2, 0, 0)) * 1000
        self.assertEqual(collector.fmt(epoch_ms), "2026/12/26 10:00:00")
        self.assertEqual(collector.fmt(0), "")
        # Shanghai 2026-12-26 01:00, formal 02:20 not yet run -> today
        now_ms = calendar.timegm((2026, 12, 25, 17, 0, 0)) * 1000
        self.assertEqual(collector.next_formal(2, 20, 0, now_ms),
                         "2026/12/26 02:20:00")
        # already ran today (Shanghai) -> tomorrow
        last_ms = calendar.timegm((2026, 12, 25, 18, 30, 0)) * 1000
        self.assertEqual(collector.next_formal(2, 20, last_ms, now_ms),
                         "2026/12/27 02:20:00")

    def test_parse_routing_only_inventoried(self):
        text = (
            "## 组\n| 场景 | 文件 |\n|---|---|\n"
            "| 主题 | `~/memory/topics/ok.md` |\n"
            "| 人物索引 | `~/memory/people/INDEX.md` |\n"
            "| 清单外 | `~/workspace/random/notes.md` |\n"
            "| 逃逸 | `~/../.ssh/evil.md` |\n"
            "| 密钥 | `~/.ssh/config.md` |\n"
        )
        routes, _ = collector.parse_routing(text)
        self.assertEqual(set(routes),
                         {"memory/topics/ok.md", "memory/people/INDEX.md"})
        self.assertTrue(collector.is_inventoried(
            "hooks/definitions/memory-repo-update-check.json"))
        self.assertTrue(collector.is_inventoried(
            "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py"))
        # Unicode filename segments are inventoried on both sides.
        self.assertTrue(collector.is_inventoried("memory/topics/中文主题.md"))
        self.assertFalse(collector.is_inventoried("workspace/random/notes.md"))


class CheckUpdateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clone = Path(self.tmp.name) / "clone"
        (self.clone / ".git").mkdir(parents=True)
        self._ls = check_update.ls_remote_main
        self._run = check_update.git_run

    def tearDown(self):
        check_update.ls_remote_main = self._ls
        check_update.git_run = self._run
        self.tmp.cleanup()

    def stub_git(self, handler):
        check_update.git_run = lambda args, cwd=None, timeout=60: handler(args)

    def test_no_clone_needs_clone_not_update(self):
        check_update.ls_remote_main = lambda: ("abc123", "")
        out = check_update.check(Path(self.tmp.name) / "absent")
        self.assertFalse(out["clone_exists"])
        self.assertTrue(out["needs_clone"])
        self.assertFalse(out["update_available"])
        self.assertEqual(out["remote"], "abc123")

    def test_fetch_failure_never_reads_stale_origin_main(self):
        def handler(args):
            if args[:2] == ["rev-parse", "HEAD"]:
                return 0, "local1", ""
            if args[0] == "fetch":
                return 1, "", "network unreachable"
            raise AssertionError(f"must not run {args} after fetch failure")
        self.stub_git(handler)
        check_update.ls_remote_main = lambda: (None, "network unreachable")
        out = check_update.check(self.clone)
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertIsNone(out["remote"])

    def test_merge_base_error_is_inconclusive_not_update(self):
        def handler(args):
            if args[:2] == ["rev-parse", "HEAD"]:
                return 0, "local1", ""
            if args[0] == "fetch":
                return 0, "", ""
            if args[:2] == ["rev-parse", "origin/main"]:
                return 0, "remote1", ""
            if args[0] == "merge-base":
                return 128, "", "fatal: bad object"
            raise AssertionError(args)
        self.stub_git(handler)
        out = check_update.check(self.clone)
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertFalse(out["diverged"])

    def test_diverged_and_fast_forward(self):
        def make(remote_ancestor, local_ancestor):
            answers = iter([remote_ancestor, local_ancestor])
            def handler(args):
                if args[:2] == ["rev-parse", "HEAD"]:
                    return 0, "local1", ""
                if args[0] == "fetch":
                    return 0, "", ""
                if args[:2] == ["rev-parse", "origin/main"]:
                    return 0, "remote1", ""
                if args[0] == "merge-base":
                    return (0 if next(answers) else 1), "", ""
                raise AssertionError(args)
            return handler
        self.stub_git(make(False, False))
        out = check_update.check(self.clone)
        self.assertTrue(out["update_available"])
        self.assertTrue(out["diverged"])
        self.stub_git(make(False, True))
        out = check_update.check(self.clone)
        self.assertTrue(out["update_available"])
        self.assertFalse(out["diverged"])

    def test_git_missing_and_timeout_no_traceback(self):
        real_run = check_update.subprocess.run
        try:
            def missing(*a, **k):
                raise FileNotFoundError("git")
            check_update.subprocess.run = missing
            rc, _out, err = check_update.git_run(["rev-parse", "HEAD"])
            self.assertIsNone(rc)
            self.assertIn("not found", err)

            def slow(*a, **k):
                raise check_update.subprocess.TimeoutExpired("git", 60)
            check_update.subprocess.run = slow
            rc, _out, err = check_update.git_run(["fetch"])
            self.assertIsNone(rc)
            self.assertIn("timed out", err)
        finally:
            check_update.subprocess.run = real_run


class RestrictionHashMirrorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        hook = (REPO / "space/hooks/side-chat-memory-daily-cleanup.sh") \
            .read_text(encoding="utf8")
        py = re.search(r"<<'PY'\n(.*?)\nPY\n", hook, re.S).group(1)
        cls.ns = {"__name__": "hook_extract"}
        exec(py, cls.ns)  # noqa: S102 - our own hook source

    def test_js_vectors(self):
        rh = self.ns["restriction_hash"]
        # Vectors from actions.ts restrictionHash under node.
        self.assertEqual(rh("~/memory/topics/a.md", "- 示例  条目  测试"),
                         rh("~/memory/topics/a.md", "- 示例 条目 测试"))
        self.assertEqual(rh("~/MEMORY.md", "hello world"),
                         "e3c38dda0fb264a9bc8fe086d259c137")
        self.assertEqual(rh("~/memory/topics/a.md", "x" * 2500),
                         "681f69659572acae23f7a7d4827330d7")
        self.assertEqual(rh("~/memory/topics/emoji.md", "条目 😀 test"),
                         "b5173cf37a635548198610de5a28fdf1")

    def test_whitelist_hit_long_line_and_snippet(self):
        rh = self.ns["restriction_hash"]
        hit = self.ns["whitelist_hit"]
        rel = "memory/topics/a.md"
        # Server-truncated (2000) hash still matches a longer line.
        self.assertTrue(hit(rel, "  " + "x" * 2500,
                            {rh("~/memory/topics/a.md", "x" * 2000)}, {}))
        # Full-line hash matches too (post-truncation-fix server).
        self.assertTrue(hit(rel, "x" * 2500,
                            {rh("~/memory/topics/a.md", "x" * 2500)}, {}))
        line = "- 示例 " + "长" * 600
        snippet = line[:500]
        by_path = {rel: [(snippet, self.ns["normalize_text"](snippet))]}
        self.assertTrue(hit(rel, line, set(), by_path))
        short = line[:50]
        by_path = {rel: [(short, self.ns["normalize_text"](short))]}
        self.assertFalse(hit(rel, line, set(), by_path))


class HookSyntaxTest(unittest.TestCase):
    def test_all_hooks_bash_n(self):
        hooks = sorted((REPO / "space/hooks").glob("*.sh"))
        self.assertEqual(len(hooks), 5)
        for hook in hooks:
            proc = subprocess.run(["bash", "-n", str(hook)],
                                  capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"{hook}: {proc.stderr}")



class PermissionFallbackContractTest(unittest.TestCase):
    """L0 protected files: script reports errorCode=permission (never
    fake success), conflicts stay conflict, dispatch prompt carries
    the file-tool fallback with the same receipt-note contract."""

    def test_permission_failure_carries_error_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "TOOLS.md").write_text("old\n")
            applier = apply_queue.Applier(home, False)
            def denied(abs_path, data):
                raise apply_queue.permission_op_error(
                    "写入 ~/TOOLS.md",
                    PermissionError(1, "Operation not permitted"))
            applier.atomic_write = denied
            with self.assertRaises(apply_queue.OpError) as ctx:
                applier.apply({"kind": "save-file", "payloadJson": {
                    "path": "~/TOOLS.md", "content": "new\n",
                    "baseHash": sha("old\n")}})
            self.assertEqual(ctx.exception.code, "permission")
            self.assertIn("[permission]", str(ctx.exception))
            self.assertEqual((home / "TOOLS.md").read_text(), "old\n")

    def test_conflict_is_not_permission(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "TOOLS.md").write_text("current\n")
            applier = apply_queue.Applier(home, False)
            with self.assertRaises(apply_queue.OpError) as ctx:
                applier.apply({"kind": "save-file", "payloadJson": {
                    "path": "~/TOOLS.md", "content": "new\n",
                    "baseHash": sha("stale\n")}})
            self.assertEqual(ctx.exception.code, "conflict")

    def test_dispatch_prompt_has_file_tool_fallback(self):
        actions = (REPO / "space/server/src/actions.ts").read_text()
        for marker in ["errorCode", "permission", "muse.write",
                       "backups/<备份名>.bak", "不得强写"]:
            self.assertIn(marker, actions)


if __name__ == "__main__":
    unittest.main()
