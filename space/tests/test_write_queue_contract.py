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
from source_text import read_source_concat
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

# This file lives in space/tests/ (moved from space/tools/ so
# `python -m unittest discover -s space/tests` finds it).
TESTS = Path(__file__).resolve().parent
TOOLS = TESTS.parent / "tools"
REPO = TESTS.parent.parent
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


def context_hash(prev_line, target, next_line):
    """Independent delete-lines context framing (see apply script)."""
    framed = b""
    for part in (prev_line, target, next_line):
        if part is None:
            framed += b"-1:"
        else:
            raw = part.encode()
            framed += str(len(raw)).encode() + b":" + raw
    return hashlib.sha256(framed).hexdigest()


def delete_stage(path, before, after, occurrences):
    lines = before.split("\n")
    items = []
    for line_no, text in occurrences:
        idx = line_no - 1
        prev_line = lines[idx - 1] if idx > 0 else None
        j = idx + 1
        while j < len(lines) and re.match(
                r"\s+(quote|claim|sources?|原文|来源)\s*[:：]",
                lines[j], re.I):
            j += 1
        next_line = lines[j] if j < len(lines) else None
        items.append({
            "hash": "h", "path": path, "line": line_no, "text": text,
            "contextHash": context_hash(prev_line, text.strip(),
                                        next_line),
        })
    return {"path": path, "baseHash": sha(before),
            "afterHash": sha(after), "items": items}


def delete_lines_op(stages, op_id=1):
    return {"opId": op_id, "kind": "delete-lines",
            "payloadJson": {
                "version": 2,
                "items": [it for s in stages for it in s["items"]],
                "stages": stages}}


# --- actions.ts backupNoteOk replica ---
_BACKUP_NAME_RE = re.compile(r"^\.?[\w][\w.-]*$", re.UNICODE)


def is_allowed_backup_name(name):
    return (
        isinstance(name, str)
        and 0 < len(name) <= 255
        and bool(_BACKUP_NAME_RE.match(name))
        and ".." not in name
    )


def backup_note_ok(kind, note, payload_names=None):
    # Replica of the current actions.ts backupNoteOk (delete-backups
    # additionally verified against payload.names).
    if not note.strip():
        return False
    if re.search(r"dry-?run", note, re.I):
        return False

    def backup_name_in(prefix):
        for m in re.finditer(prefix + r"([^\s\"\'）)，,、;；]+)", note):
            name = re.sub(r"[。.]+$", "", m.group(1))
            if name.endswith(".bak") and is_allowed_backup_name(name):
                return True
        return False

    if kind == "delete-backups":
        if payload_names is None:
            return False
        payload = set(payload_names)
        def count_of(pattern):
            m = re.search(pattern, note)
            return int(m.group(1)) if m else None
        deleted = count_of(r"(?:已删|删除)备份\s*(\d+)\s*个")
        if deleted is None:
            return False
        missing = count_of(r"已不存在\s*(\d+)\s*个") or 0
        kept = count_of(r"保留本批新备份\s*(\d+)\s*个") or 0
        if deleted + missing + kept != len(payload):
            return False
        listed = []
        for tok in re.split(r"[\s、；;，,：:（）()]+", note):
            tok = re.sub(r"^backups/", "", tok)
            tok = re.sub(r"[。.]+$", "", tok)
            if tok.endswith(".bak"):
                listed.append(tok)
        if not all(t in payload and is_allowed_backup_name(t)
                   for t in listed):
            return False
        if deleted > 0 and not listed:
            return False
        return True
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
            [sys.executable, str(APPLY), "--batch", "t1",
             "--home", str(self.home), *extra],
            input=json.dumps(ops), capture_output=True, text=True,
            env={**os.environ, "MEMORY_WRITE_QUEUE_TOKEN": "tok"})
        receipt = json.loads(proc.stdout.strip().splitlines()[-1])
        return proc.returncode, receipt

    def save_op(self, path, content, base="", **payload_extra):
        payload = {"path": path, "content": content, "baseHash": base,
                   "newHash": sha(content)}
        payload.update(payload_extra)
        return {"opId": 1, "kind": "save-file", "payloadJson": payload}

    def assert_note_ok(self, kind, receipt, payload_names=None):
        result = receipt["results"][0]
        self.assertTrue(result["ok"], receipt)
        self.assertTrue(
            backup_note_ok(kind, result["note"], payload_names),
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

        # 3. delete-lines (guarded): names backups/<name>
        code, r = self.run_ops([delete_lines_op([delete_stage(
            "~/memory/topics/a.md", "new\nkeep\n- remove me\n",
            "new\nkeep\n", [(3, "- remove me")])])])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertIn("backups/", note)
        self.assertEqual(target.read_text(), "new\nkeep\n")

        # 4. delete-file: names backups/<name>
        code, r = self.run_ops([{"opId": 1, "kind": "delete-file",
                                 "payloadJson": {
                                     "path": "~/memory/topics/a.md",
                                     "baseHash": sha("new\nkeep\n")}}])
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
        note = self.assert_note_ok("delete-backups", r, names[:1])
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
        # delete-lines already deleted (retry): afterHash state,
        # explicit 已删除过/原文已不存在 no-op note
        (self.home / "memory/topics/a.md").write_text("x\ny\n")
        code, r = self.run_ops([delete_lines_op([delete_stage(
            "~/memory/topics/a.md", "x\n- absent\ny\n", "x\ny\n",
            [(2, "- absent")])])])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertIn("已删除过", note)
        self.assertIn("原文已不存在", note)
        # delete-backups with an absent name: already-deleted
        # success (receipt-lost retry must not wedge in preflight);
        # empty list is a no-op. Both notes account against payload.
        absent = "a.md.20260101-000000-000001.pre-edit.bak"
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": [absent]}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-backups", r, [absent])
        self.assertIn("已删备份 0 个", note)
        self.assertIn("已不存在 1 个", note)
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": []}}])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-backups", r, [])

    def test_delete_lines_multi_stage_retry_idempotent(self):
        # Two stages for one file; stage 2 deletes stage 1's context
        # neighbour, so per-stage context re-framing alone conflicts
        # on a receipt-lost retry — the chain afterHash must carry it.
        target = self.home / "memory/topics/a.md"
        before = "P\n- first\n- second\nQ\n"
        mid = "P\n- second\nQ\n"
        after = "P\nQ\n"
        target.write_text(before, encoding="utf8")
        op = delete_lines_op([
            delete_stage("~/memory/topics/a.md", before, mid,
                         [(2, "- first")]),
            delete_stage("~/memory/topics/a.md", mid, after,
                         [(2, "- second")]),
        ])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)
        # Receipt lost: identical payload retries as already-deleted,
        # never conflict, never deletes anything else.
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertIn("已删除过 2 条", note)
        self.assertEqual(target.read_text(), after)
        # Prefix landed only (file at stage 1 afterHash): resume at
        # stage 2 instead of conflicting on stage 1.
        target.write_text(mid, encoding="utf8")
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)
        # Three-stage chain, fully landed, retries clean too.
        before3 = "P\n- a\n- b\n- c\nQ\n"
        op3 = delete_lines_op([
            delete_stage("~/memory/topics/a.md", before3,
                         "P\n- b\n- c\nQ\n", [(2, "- a")]),
            delete_stage("~/memory/topics/a.md", "P\n- b\n- c\nQ\n",
                         "P\n- c\nQ\n", [(2, "- b")]),
            delete_stage("~/memory/topics/a.md", "P\n- c\nQ\n",
                         "P\nQ\n", [(2, "- c")]),
        ])
        target.write_text(before3, encoding="utf8")
        code, r = self.run_ops([op3])
        self.assertEqual(code, 0, r)
        code, r = self.run_ops([op3])
        self.assertEqual(code, 0, r)
        self.assertIn("已删除过 3 条", r["results"][0]["note"])
        self.assertEqual(target.read_text(), "P\nQ\n")

    def test_delete_backups_partial_missing_and_payload_accounting(self):
        backup_dir = self.home / "workspace/memory-tools/backups"
        backup_dir.mkdir(parents=True)
        present = "a.md.20260101-000000-000001.pre-edit.bak"
        absent = "gone.md.20260101-000000-000002.pre-edit.bak"
        (backup_dir / present).write_text("x")
        names = [present, absent]
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": names}}])
        self.assertEqual(code, 0, r)
        self.assertFalse((backup_dir / present).exists())
        note = self.assert_note_ok("delete-backups", r, names)
        self.assertIn("已删备份 1 个", note)
        self.assertIn("已不存在 1 个", note)
        # Receipt-lost retry: everything missing now, still ok.
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": names}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-backups", r, names)
        self.assertIn("已不存在 2 个", note)
        # Server replica: a foreign .bak name or under-accounted
        # count never passes, however legal the name looks.
        foreign = "other.md.20260101-000000-000009.pre-edit.bak"
        self.assertFalse(backup_note_ok(
            "delete-backups", f"已删备份 2 个： {foreign}", names))
        self.assertFalse(backup_note_ok(
            "delete-backups", f"已删备份 1 个： {present}", names))
        self.assertFalse(backup_note_ok(
            "delete-backups", "已删备份 2 个", names))
        self.assertTrue(backup_note_ok(
            "delete-backups",
            f"已删备份 1 个： {present}；已不存在 1 个： {absent}", names))

    def test_long_receipt_notes_segmented_under_cap(self):
        # Many-file delete-lines: note stays under the script cap,
        # keeps an L0 evidence segment, counts the omitted tail.
        stages = []
        l0 = self.home / "MEMORY.md"
        l0.write_text("keep\n- l0 remove\n", encoding="utf8")
        stages.append(delete_stage(
            "~/MEMORY.md", "keep\n- l0 remove\n", "keep\n",
            [(2, "- l0 remove")]))
        for i in range(120):
            rel = f"memory/topics/topic-{i:03d}-{'x' * 40}.md"
            (self.home / rel).write_text(
                f"keep{i}\n- remove {i}\n", encoding="utf8")
            stages.append(delete_stage(
                f"~/{rel}", f"keep{i}\n- remove {i}\n", f"keep{i}\n",
                [(2, f"- remove {i}")]))
        code, r = self.run_ops([delete_lines_op(stages)])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-lines", r)
        self.assertLessEqual(len(note), apply_queue.NOTE_MAX_CHARS)
        self.assertIn("~/MEMORY.md", note)
        self.assertIn("MEMORY.md.", note)  # L0 timestamped backup name
        self.assertIn("段省略", note)
        # Many-names delete-backups: capped list, full accounting.
        backup_dir = self.home / "workspace/memory-tools/backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        names = []
        for i in range(200):
            name = (f"memory__topics__t{i:03d}-{'y' * 60}.md."
                    f"20260101-000000-{i:06d}.pre-edit.bak")
            (backup_dir / name).write_text("x")
            names.append(name)
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": names}}])
        self.assertEqual(code, 0, r)
        note = self.assert_note_ok("delete-backups", r, names)
        self.assertLessEqual(len(note), apply_queue.NOTE_MAX_CHARS)
        self.assertIn("已删备份 200 个", note)
        remaining = {q.name for q in backup_dir.iterdir()}
        self.assertTrue(remaining.isdisjoint(names))

    def test_delete_lines_duplicate_text_multiple_items(self):
        target = self.home / "memory/topics/a.md"
        before = "- dup\nkeep\n- dup\n- dup\n"
        target.write_text(before, encoding="utf8")
        code, r = self.run_ops([delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, "keep\n- dup\n",
            [(1, "- dup"), (3, "- dup")])])])
        self.assertEqual(code, 0, r)
        self.assert_note_ok("delete-lines", r)
        # gone == requested count (2) is valid; one occurrence remains
        self.assertEqual(target.read_text(), "keep\n- dup\n")

    def test_delete_lines_long_line_prefix(self):
        target = self.home / "memory/topics/a.md"
        long_line = "- " + "x" * 2500 + " tail"
        before = f"keep\n{long_line}\n"
        target.write_text(before, encoding="utf8")
        # Text truncated to 2000 chars; prefix match + context hash
        # over the truncated text must delete exactly that line.
        code, r = self.run_ops([delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, "keep\n",
            [(2, long_line[:2000])])])])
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
            [sys.executable, str(APPLY), "--batch", "t",
             "--home", str(self.home)],
            input="", capture_output=True, text=True,
            env={**os.environ, "MEMORY_WRITE_QUEUE_TOKEN": "x"})
        self.assertEqual(proc.returncode, 2)
        receipt = json.loads(proc.stdout.strip())
        self.assertIn("stdin", receipt["summary"])
        self.assertIn("为空", receipt["summary"])

        ops_file = self.home / "ops.json"
        ops_file.write_text(json.dumps([self.save_op(
            "~/memory/topics/via-file.md", "x\n")]), encoding="utf8")
        proc = subprocess.run(
            [sys.executable, str(APPLY), "--batch", "t",
             "--home", str(self.home), "--ops", str(ops_file)],
            input="", capture_output=True, text=True,
            env={**os.environ, "MEMORY_WRITE_QUEUE_TOKEN": "x"})
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertTrue((self.home / "memory/topics/via-file.md").exists())

        proc = subprocess.run([sys.executable, str(APPLY), "--help"],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)
        flat = " ".join(proc.stdout.split())
        self.assertIn("validated server-side", flat)
        self.assertIn("does not verify", flat)
        self.assertIn("never in argv", flat)


class DeleteDataGuardsContractTest(unittest.TestCase):
    """Delete-data P0 cross-side pins: context-hash framing vector
    shared by actions.ts and apply_write_queue.py, guarded stage
    generation on the server, names-only delete-backups."""

    def test_context_hash_vectors(self):
        # Same vectors pinned in space/tests/delete-data-guards.test.ts
        # (TS mirror) — framing drift on either side fails here.
        self.assertEqual(
            apply_queue.delete_lines_context_hash(
                "keep1", "- dup line", "keep3"),
            "1bc1941e64934bb5de5c5a5a8fee95bc199a0026409dba5fffa70d8bd6c152c1")
        self.assertEqual(
            apply_queue.delete_lines_context_hash(None, "- 首行", "下一行"),
            "3191b41d2e897fe7d070658251e4aafff8e1897da6534466f50e13675273b9a1")
        self.assertEqual(
            apply_queue.delete_lines_context_hash("上一行", "- 末行", None),
            "68370df10c94fefe270a19c40ea7f127eb1017df8bdcf53019dd807631e437c2")
        # Independent framing implementation agrees.
        self.assertEqual(
            context_hash("keep1", "- dup line", "keep3"),
            apply_queue.delete_lines_context_hash(
                "keep1", "- dup line", "keep3"))

    def test_actions_generates_guarded_stages(self):
        actions = read_source_concat(REPO / "space/server/src/actions.ts", REPO / "space/server/src/actions", REPO / "space/server/src/domain")
        for marker in [
            "deleteLinesContextHash",
            "baseHash: await sha256Hex(draft.before)",
            "afterHash: await sha256Hex(draft.after)",
            "contextHash: await deleteLinesContextHashAt",
            "payload: { version: 2, items, stages }",
            # Truncated snapshot files reject instead of queueing
            # unguarded deletions.
            "truncatedPaths",
        ]:
            self.assertIn(marker, actions)

    def test_delete_backups_names_only_both_sides(self):
        actions = read_source_concat(REPO / "space/server/src/actions.ts", REPO / "space/server/src/actions", REPO / "space/server/src/domain")
        # Pending-snapshot display must not sweep all backups on
        # all=true; only the expanded names list is filtered out.
        self.assertNotIn("snapshot.backups = []", actions)
        apply_src = APPLY.read_text(encoding="utf8")
        # Apply must never re-list the backup directory to expand
        # all=true.
        self.assertNotIn("os.listdir(backup_dir)", apply_src)
        self.assertIn("delete-backups 预检未通过", apply_src)


class GuardFilesReadonlyTest(unittest.TestCase):
    """side-chat-memory-guard files are SCRIPT_EXTRA (read-only) on
    both sides: pathPolicy.ts lists them there, so apply_write_queue
    must refuse save/delete/delete-lines for them too — the queue
    must never rewrite the authorization record the cleanup hook
    trusts."""

    GUARD = [
        "workspace/side-chat-memory-guard/README.md",
        "workspace/side-chat-memory-guard/authorized-hashes.txt",
    ]

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        guard = self.home / "workspace/side-chat-memory-guard"
        guard.mkdir(parents=True)
        (guard / "README.md").write_text("# guard\n- keep me\n", encoding="utf8")
        (guard / "authorized-hashes.txt").write_text("abc123\n", encoding="utf8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_ops(self, ops):
        proc = subprocess.run(
            [sys.executable, str(APPLY), "--batch", "t1",
             "--home", str(self.home)],
            input=json.dumps(ops), capture_output=True, text=True,
            env={**os.environ, "MEMORY_WRITE_QUEUE_TOKEN": "tok"})
        return proc.returncode, json.loads(
            proc.stdout.strip().splitlines()[-1])

    def test_guard_files_in_script_extra_not_writable(self):
        for rel in self.GUARD:
            self.assertIn(rel, apply_queue.SCRIPT_EXTRA)
            self.assertNotIn(rel, apply_queue.EXTRA_EXACT)
            self.assertTrue(apply_queue.is_script_rel(rel), rel)
            self.assertFalse(
                apply_queue.is_writable_rel(rel, self.home), rel)

    def test_guard_save_delete_delete_lines_rejected(self):
        for rel in self.GUARD:
            path = "~/" + rel
            original = (self.home / rel).read_text(encoding="utf8")
            ops = [
                {"opId": 1, "kind": "save-file", "payloadJson": {
                    "path": path, "content": "tampered\n",
                    "baseHash": sha(original), "newHash": sha("tampered\n")}},
                {"opId": 2, "kind": "delete-file",
                 "payloadJson": {"path": path}},
                delete_lines_op([delete_stage(
                    path, original,
                    "\n".join(original.splitlines()[1:]) + "\n",
                    [(1, original.splitlines()[0])])], op_id=3),
            ]
            for op in ops:
                code, r = self.run_ops([op])
                self.assertEqual(code, 1, (rel, op["kind"], r))
                self.assertFalse(r["results"][0]["ok"], (rel, op["kind"]))
            self.assertEqual((self.home / rel).read_text(encoding="utf8"),
                             original)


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

    def test_next_formal_hourly_collect_is_next_poll(self):
        # Snapshot collect is formal every hourly poll: even after
        # collecting today, next formal is the next poll (~+1h),
        # never tomorrow 02:20 (that gate is maintenance only).
        import calendar
        now_ms = calendar.timegm((2026, 12, 26, 7, 0, 0)) * 1000
        last_ms = calendar.timegm((2026, 12, 26, 6, 0, 0)) * 1000
        self.assertEqual(
            collector.next_formal(2, 20, last_ms, now_ms,
                                  poll_secs=3600, hourly=True),
            "2026/12/26 16:00:00")
        hook = next(h for h in collector.HOOKS
                    if h["id"] == "memory-snapshot-daily")
        self.assertIs(hook.get("hourlyCollect"), True)
        privileged = read_source_concat(REPO / "space/server/src/privileged.ts", REPO / "space/server/src/privileged")
        self.assertIn("hourlyCollect: true", privileged)

    def test_snapshot_trigger_desc_states_retention_opt_in(self):
        hook = next(h for h in collector.HOOKS
                    if h["id"] == "memory-snapshot-daily")
        self.assertIn("opt-in", hook["triggerDesc"])
        self.assertIn("默认关闭", hook["triggerDesc"])
        self.assertIn("不删任何备份", hook["triggerDesc"])

    def test_classify_snapshot_would_delete_not_claimed_deleted(self):
        row = {"payload": {"files": 10, "backupsDeleted": 0,
                           "backupsWouldDelete": 3,
                           "retentionEnabled": False,
                           "retentionDryRun": True, "logsRotated": 1},
               "script_logs": [], "outcome": "silent"}
        _label, result, _formal = collector.classify(
            "memory-snapshot-daily", row)
        self.assertIn("本应删除 3 个（未删）", result)
        self.assertNotIn("备份保留删除 3", result)
        # Enabled + actually deleted keeps the plain wording.
        row["payload"] = {"files": 10, "backupsDeleted": 2,
                          "backupsWouldDelete": 0,
                          "retentionEnabled": True,
                          "retentionDryRun": False, "logsRotated": 0}
        _label, result, _formal = collector.classify(
            "memory-snapshot-daily", row)
        self.assertIn("备份保留删除 2 个", result)

    def test_next_formal_first_poll_daily(self):
        # update-check hook: no time gate, first poll of the day is
        # formal. Shanghai 2026-12-26 10:00, not run today -> next
        # poll today (now + 1h), NOT tomorrow 00:00.
        import calendar
        now_ms = calendar.timegm((2026, 12, 26, 2, 0, 0)) * 1000
        self.assertEqual(
            collector.next_formal(0, 0, 0, now_ms, first_poll=True,
                                  poll_secs=3600),
            "2026/12/26 11:00:00")
        # Already ran today (Shanghai) -> tomorrow's first poll
        # boundary.
        last_ms = calendar.timegm((2026, 12, 26, 1, 0, 0)) * 1000
        self.assertEqual(
            collector.next_formal(0, 0, last_ms, now_ms, first_poll=True,
                                  poll_secs=3600),
            "2026/12/27 00:00:00")
        # The HOOKS entry must carry the flag collect_hook passes.
        hook = next(h for h in collector.HOOKS
                    if h["id"] == "memory-repo-update-check")
        self.assertTrue(hook.get("firstPollDaily"))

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
        # Archive mode must not read the real deploy stamp.
        self._stamp = check_update.DEFAULT_STAMP
        check_update.DEFAULT_STAMP = \
            Path(self.tmp.name) / "scheme-version.json"

    def tearDown(self):
        check_update.ls_remote_main = self._ls
        check_update.git_run = self._run
        check_update.DEFAULT_STAMP = self._stamp
        self.tmp.cleanup()

    def stub_git(self, handler):
        check_update.git_run = lambda args, cwd=None, timeout=60: handler(args)

    def test_no_clone_no_stamp_needs_deploy_stamp_not_clone(self):
        # Ordinary users have no clone by default: a missing clone
        # is never needs_clone; without a deploy stamp the verdict
        # is the explicit needs_deploy_stamp state, not an update.
        check_update.ls_remote_main = lambda: ("abc123", "")
        out = check_update.check(Path(self.tmp.name) / "absent")
        self.assertEqual(out["mode"], "archive")
        self.assertFalse(out["clone_exists"])
        self.assertFalse(out["needs_clone"])
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertEqual(out["remote"], "abc123")

    def test_remote_unreachable_is_inconclusive_not_update(self):
        # Simplified model: clone mode compares HEAD against a fresh
        # ls-remote; unreachable remote is inconclusive, never an
        # update verdict, and no fetch/merge-base ever runs.
        def handler(args):
            if args[:2] == ["rev-parse", "HEAD"]:
                return 0, "a" * 40, ""
            raise AssertionError(f"must not run {args}")
        self.stub_git(handler)
        check_update.ls_remote_main = lambda: (None, "network unreachable")
        out = check_update.check(self.clone)
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertFalse(out["diverged"])
        self.assertIsNone(out["remote"])

    def test_clone_different_is_update_never_diverged(self):
        # Any difference (remote ahead, local ahead, or diverged
        # history) is simply "有更新": no ancestry verdict exists.
        def handler(args):
            if args[:2] == ["rev-parse", "HEAD"]:
                return 0, "a" * 40, ""
            raise AssertionError(f"must not run {args}")
        self.stub_git(handler)
        check_update.ls_remote_main = lambda: ("b" * 40, "")
        out = check_update.check(self.clone)
        self.assertEqual(out["mode"], "clone")
        self.assertEqual(out["status"], "update_available")
        self.assertTrue(out["update_available"])
        self.assertFalse(out["diverged"])
        self.assertFalse(out["needs_clone"])

    def test_clone_same_is_up_to_date(self):
        def handler(args):
            if args[:2] == ["rev-parse", "HEAD"]:
                return 0, "c" * 40, ""
            raise AssertionError(f"must not run {args}")
        self.stub_git(handler)
        check_update.ls_remote_main = lambda: ("c" * 40, "")
        out = check_update.check(self.clone)
        self.assertEqual(out["status"], "up_to_date")
        self.assertFalse(out["update_available"])

    def test_default_clone_reads_memory_repo_dir_env(self):
        # DEFAULT_CLONE is read at import time, so load a fresh
        # module object under each environment (the shared
        # check_update module the other tests stub stays untouched).
        import contextlib
        import io
        import os
        from unittest import mock
        path = REPO / "tools" / "check_update.py"
        with mock.patch.dict(
                os.environ, {"MEMORY_REPO_DIR": "~/custom-clone"}):
            mod = load("check_update_env", path)
            self.assertEqual(mod.DEFAULT_CLONE,
                             Path.home() / "custom-clone")
            # main() with no argv uses the env-derived default.
            seen = {}
            mod.check = lambda clone: seen.update(
                clone=clone) or {"update_available": False}
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(mod.main([]), 0)
            self.assertEqual(seen["clone"], Path.home() / "custom-clone")
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MEMORY_REPO_DIR", None)
            mod = load("check_update_noenv", path)
            self.assertEqual(
                mod.DEFAULT_CLONE,
                Path.home() / "workspace/muse-layered-memory")

    def test_git_missing_and_timeout_no_traceback(self):
        real_popen = check_update.subprocess.Popen
        writers = []
        try:
            def missing(*a, **k):
                raise FileNotFoundError("git")
            check_update.subprocess.Popen = missing
            rc, _out, err = check_update.git_run(["rev-parse", "HEAD"])
            self.assertIsNone(rc)
            self.assertIn("not found", err)

            def slow(*a, **k):
                # Pipes held open with no output: git_run's own
                # deadline must fire (bounded capture, no hang).
                import types
                proc = types.SimpleNamespace(returncode=None)
                for attr in ("stdout", "stderr"):
                    read_fd, write_fd = os.pipe()
                    writers.append(write_fd)
                    setattr(proc, attr, os.fdopen(read_fd, "rb"))
                proc.kill = lambda: None
                proc.wait = lambda timeout=None: -9
                return proc
            check_update.subprocess.Popen = slow
            rc, _out, err = check_update.git_run(["fetch"], timeout=0.2)
            self.assertIsNone(rc)
            self.assertIn("timed out", err)
        finally:
            check_update.subprocess.Popen = real_popen
            for fd in writers:
                os.close(fd)


class RestrictionHashMirrorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        hook = (REPO / "space/hooks/side-chat-memory-daily-cleanup.sh") \
            .read_text(encoding="utf8")
        py = re.search(r"<<'(PYEOF|PY)'\n(.*?)\n\1\n", hook, re.S).group(2)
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

    def test_whitelist_prefix_only_old_truncated_format(self):
        hit = self.ns["whitelist_hit"]
        norm = self.ns["normalize_text"]
        rel = "memory/topics/a.md"

        def by_path(snippet):
            return {rel: [(snippet, norm(snippet))]}

        # Old format: snippet truncated at exactly 500 units, cut
        # mid-flow, line continues -> hit (existing behavior kept).
        line = "- 示例 " + "长" * 600
        self.assertTrue(hit(rel, line, set(), by_path(line[:500])))
        # Complete snippet shorter than the old cap (new format):
        # a longer line sharing the prefix is a NEW entry, no hit.
        complete = "- 示例 " + "长" * 300
        self.assertFalse(hit(rel, complete + "长" * 300, set(),
                             by_path(complete)))
        # Full-line snippet longer than 500 (new format): prefix
        # sharing still does not exclude a different longer line.
        full = "- 示例 " + "长" * 600
        self.assertFalse(hit(rel, full + "新条目", set(), by_path(full)))
        # Exactly 500 but ending at a natural boundary: complete
        # entry + appended text, not a truncation cut.
        boundary = "- 示例 " + "长" * 494 + "。"
        self.assertEqual(len(boundary), 500)
        self.assertFalse(hit(rel, boundary + "后续新内容", set(),
                             by_path(boundary)))
        # Exactly 500, remainder starts with a space: snippet ended
        # at a word boundary, appended clause is a new entry.
        wordy = ("词 " * 250)[:500]
        self.assertEqual(len(wordy), 500)
        self.assertFalse(hit(rel, wordy + " 新的旁聊条目", set(),
                             by_path(wordy)))
        # Exact equality still hits at any length.
        self.assertTrue(hit(rel, complete, set(), by_path(complete)))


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
            def denied(abs_path, data, **kwargs):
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
        actions = read_source_concat(REPO / "space/server/src/actions.ts", REPO / "space/server/src/actions", REPO / "space/server/src/domain")
        for marker in ["errorCode", "permission", "muse.write",
                       "backups/<备份名>.bak", "不得强写"]:
            self.assertIn(marker, actions)


class SettingOpsContractTest(unittest.TestCase):
    """evidence-card-setting + praise-memory-setting +
    inventory-scope-setting ops and the
    collector/apply shared inventory-scope.json format. Temp home
    only; collector.HOME is pointed at the same temp home."""

    SETTING = {"version": 1, "settingId": "test-setting-1",
               "setAt": "2026-12-26T05:24:11.000Z"}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "MEMORY.md").write_text("# index\n", encoding="utf8")
        self._old_home = collector.HOME
        collector.HOME = str(self.home)

    def tearDown(self):
        collector.HOME = self._old_home
        self.tmp.cleanup()

    def run_ops(self, ops, dry_run=False):
        cmd = [sys.executable, str(APPLY), "--batch", "t1",
               "--home", str(self.home)]
        if dry_run:
            cmd.append("--dry-run")
        proc = subprocess.run(cmd, input=json.dumps(ops),
                              capture_output=True, text=True,
                              env={**os.environ,
                                   "MEMORY_WRITE_QUEUE_TOKEN": "tok"})
        return proc.returncode, json.loads(
            proc.stdout.strip().splitlines()[-1])

    def evidence_op(self, **over):
        payload = {**self.SETTING, "enabled": True, **over}
        return {"opId": 1, "kind": "evidence-card-setting",
                "payloadJson": payload}

    def praise_op(self, **over):
        payload = {**self.SETTING, "enabled": False, **over}
        return {"opId": 1, "kind": "praise-memory-setting",
                "payloadJson": payload}

    def scope_op(self, added, removed, **over):
        payload = {**self.SETTING, "added": added,
                   "removed": removed, **over}
        return {"opId": 1, "kind": "inventory-scope-setting",
                "payloadJson": payload}

    def server_scope_op(self, added, removed_defaults, entries=None,
                        **over):
        """Server payload shape: {entries, added:[{path,kind}],
        removedDefaults:[id...]} with entries = effective scope
        (defaults minus removedDefaults, plus customs), mirroring
        pathPolicy.effectiveInventoryScope."""
        if entries is None:
            removed = set(removed_defaults)
            entries = [
                {"path": d["path"], "kind": d["kind"],
                 "source": "default", "label": d["label"],
                 "readonly": d["readonly"]}
                for d in apply_queue.DEFAULT_INVENTORY_SCOPE
                if d["id"] not in removed]
            entries += [
                {"path": a.get("path", ""), "kind": a.get("kind", "file"),
                 "source": "custom", "label": "自定义",
                 "readonly": False}
                for a in added]
        payload = {**self.SETTING, "entries": entries,
                   "added": added,
                   "removedDefaults": removed_defaults, **over}
        return {"opId": 1, "kind": "inventory-scope-setting",
                "payloadJson": payload}

    def scope_file(self):
        return (self.home / "workspace/memory-tools"
                / "inventory-scope.json")

    def read_scope(self):
        return json.loads(self.scope_file().read_text())

    def collected_paths(self):
        files, *_ = collector.collect_files("# index\n")
        return {f["path"] for f in files}

    # --- evidence-card-setting ---
    def test_evidence_card_write_and_note(self):
        for enabled in (True, False):
            code, r = self.run_ops([self.evidence_op(enabled=enabled)])
            self.assertEqual(code, 0, r)
            note = r["results"][0]["note"]
            self.assertIn("evidence-card.json", note)
            self.assertIn(f"enabled={str(enabled).lower()}", note)
            self.assertNotIn("dry-run", note)
            data = json.loads((self.home / "workspace/memory-tools"
                               / "evidence-card.json").read_text())
            self.assertEqual(set(data),
                             {"version", "enabled", "updatedAt",
                              "settingId", "setAt"})
            self.assertEqual(data["version"], 1)
            self.assertIs(data["enabled"], enabled)
            self.assertTrue(data["updatedAt"].endswith("Z"))

    def test_evidence_card_strict_validation(self):
        bad_payloads = [
            {"enabled": 1}, {"enabled": 0}, {"enabled": "true"},
            {"enabled": None}, {"version": 2}, {"version": True},
            {"version": "1"}, {"settingId": ""}, {"settingId": 3},
            {"setAt": "not-a-date"}, {"setAt": ""},
        ]
        for over in bad_payloads:
            code, r = self.run_ops([self.evidence_op(**over)])
            self.assertEqual(code, 1, (over, r))
            self.assertFalse(r["results"][0]["ok"], over)
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "evidence-card.json").exists())

    def test_evidence_card_dry_run(self):
        code, r = self.run_ops([self.evidence_op(enabled=False)],
                               dry_run=True)
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        self.assertTrue(note.startswith("dry-run"), note)
        self.assertIn("enabled=false", note)
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "evidence-card.json").exists())

    # --- praise-memory-setting (default OFF, mirrors evidence) ---
    def test_praise_memory_write_and_note(self):
        for enabled in (False, True):
            code, r = self.run_ops([self.praise_op(enabled=enabled)])
            self.assertEqual(code, 0, r)
            note = r["results"][0]["note"]
            self.assertIn("praise-memory.json", note)
            self.assertIn(f"enabled={str(enabled).lower()}", note)
            self.assertNotIn("dry-run", note)
            data = json.loads((self.home / "workspace/memory-tools"
                               / "praise-memory.json").read_text())
            self.assertEqual(set(data),
                             {"version", "enabled", "updatedAt",
                              "settingId", "setAt"})
            self.assertEqual(data["version"], 1)
            self.assertIs(data["enabled"], enabled)
            self.assertTrue(data["updatedAt"].endswith("Z"))
        # The evidence-card file is untouched by a praise op.
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "evidence-card.json").exists())

    def test_praise_memory_strict_validation(self):
        bad_payloads = [
            {"enabled": 1}, {"enabled": 0}, {"enabled": "false"},
            {"enabled": None}, {"version": 2}, {"version": True},
            {"version": "1"}, {"settingId": ""}, {"settingId": 3},
            {"setAt": "not-a-date"}, {"setAt": ""},
        ]
        for over in bad_payloads:
            code, r = self.run_ops([self.praise_op(**over)])
            self.assertEqual(code, 1, (over, r))
            self.assertFalse(r["results"][0]["ok"], over)
        # No file is created by a rejected op (absent file = OFF).
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "praise-memory.json").exists())

    def test_praise_memory_dry_run(self):
        code, r = self.run_ops([self.praise_op(enabled=True)],
                               dry_run=True)
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        self.assertTrue(note.startswith("dry-run"), note)
        self.assertIn("praise-memory.json", note)
        self.assertIn("enabled=true", note)
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "praise-memory.json").exists())

    # --- inventory-scope-setting op (legacy string format) ---
    def test_scope_write_normalizes_and_counts(self):
        code, r = self.run_ops([self.scope_op(
            ["~/notes/extra.md", "notes/extra.md", "projects"],
            ["docs/old.md"])])
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        self.assertIn("inventory-scope.json", note)
        self.assertIn("added=2", note)
        self.assertIn("removed=1", note)
        # Legacy payload synthesizes effective entries: all 66
        # defaults (docs/old.md is not a default entry) + 2 customs.
        self.assertIn("entries=69", note)
        self.assertIn("removedDefaults=0", note)
        data = self.read_scope()
        self.assertEqual(
            set(data), {"version", "entries", "added", "removed",
                        "removedDefaults", "updatedAt",
                        "settingId", "setAt"})
        self.assertEqual(data["version"], 1)
        self.assertEqual(len(data["entries"]), 69)
        self.assertEqual(data["added"], ["notes/extra.md", "projects"])
        self.assertEqual(data["removed"], ["docs/old.md"])
        self.assertEqual(data["removedDefaults"], [])
        self.assertTrue(data["updatedAt"].endswith("Z"))
        customs = [e for e in data["entries"] if e["source"] == "custom"]
        self.assertEqual(
            {(e["path"], e["kind"]) for e in customs},
            {("notes/extra.md", "file"), ("projects", "dir")})
        # Legacy removal of a default path records its id.
        code, r = self.run_ops([self.scope_op(
            [], ["config/skills.yaml", "docs/old.md"])])
        self.assertEqual(code, 0, r)
        self.assertIn("entries=66", r["results"][0]["note"])
        data = self.read_scope()
        self.assertEqual(data["removedDefaults"], ["config/skills.yaml"])
        self.assertNotIn("config/skills.yaml",
                         {e["path"] for e in data["entries"]})
        # dry-run writes nothing new
        code, r = self.run_ops([self.scope_op([], [])], dry_run=True)
        self.assertEqual(code, 0, r)
        self.assertTrue(r["results"][0]["note"].startswith("dry-run"))
        self.assertIn("entries=67", r["results"][0]["note"])
        self.assertEqual(self.read_scope()["removed"], data["removed"])

    def test_scope_illegal_paths_rejected(self):
        bad = [
            (["../outside.md"], []), (["/etc/passwd.md"], []),
            (["~/.ssh/config.md"], []), (["workspace/.env"], []),
            (["workspace/memory-tools/memory_audit.py"], []),
            (["hooks/scripts/memory-architecture-audit.sh"], []),
            (["workspace/side-chat-memory-guard/README.md"], []),
            (["hooks/scripts"], []), (["workspace/memory-tools"], []),
            (["workspace"], []),  # ancestor of script/guard dirs
            (["notes/data.json"], []), (["notes/data.txt"], []),
            (["notes/*.md"], []),  # custom wildcard
            # Unknown (non-default) script/JSON/wildcard removals
            # stay rejected; only exact default paths may leave.
            ([], ["workspace/memory-tools/evil.py"]),
            ([], ["notes/data.json"]),
            ([], ["notes/*.md"]),
            (["notes/a.md"], ["notes"]),  # added/removed overlap
            (["notes"], ["notes/a.md"]),
            # Glob-pattern removal overlapping a custom addition.
            (["memory/topics/a.md"], ["memory/topics/*.md"]),
        ]
        for added, removed in bad:
            code, r = self.run_ops([self.scope_op(added, removed)])
            self.assertEqual(code, 1, (added, removed, r))
            self.assertFalse(r["results"][0]["ok"], (added, removed))
        self.assertFalse((self.home / "workspace/memory-tools"
                          / "inventory-scope.json").exists())
        # Missing pieces of either format and bad version rejected.
        for payload in ({**self.SETTING, "added": []},
                        {**self.SETTING, "removed": []},
                        {**self.SETTING, "entries": [], "added": []},
                        {**self.SETTING, "added": [],
                         "removedDefaults": []},
                        {**self.SETTING, "added": [], "removed": [],
                         "version": True}):
            code, r = self.run_ops([{
                "opId": 1, "kind": "inventory-scope-setting",
                "payloadJson": payload}])
            self.assertEqual(code, 1, r)
        self.assertFalse(self.scope_file().exists())

    # --- inventory-scope-setting op (server payload) ---
    def test_scope_server_payload_write_note_and_collect(self):
        (self.home / "memory/topics").mkdir(exist_ok=True)
        (self.home / "memory/topics/topic.md").write_text("topic\n")
        (self.home / "notes").mkdir()
        (self.home / "notes/extra.md").write_text("extra\n")
        (self.home / "projects").mkdir()
        (self.home / "projects/a.md").write_text("a\n")
        hooks_def = self.home / "hooks/definitions"
        hooks_def.mkdir(parents=True)
        (hooks_def / "memory-architecture-audit.json").write_text("{}\n")
        added = [{"path": "notes/extra.md", "kind": "file"},
                 {"path": "projects", "kind": "dir"}]
        # Pattern, JSON and script defaults may all be removed.
        removed_defaults = [
            "memory/topics/*.md",
            "hooks/definitions/memory-architecture-audit.json",
            "hooks/scripts/memory-architecture-audit.sh",
        ]
        op = self.server_scope_op(added, removed_defaults)
        entries_n = len(op["payloadJson"]["entries"])
        self.assertEqual(entries_n, 67 - 3 + 2)
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        # Server receipt contract: file name + entries=<N> exact.
        self.assertIn("inventory-scope.json", note)
        self.assertRegex(note, rf"entries={entries_n}(?!\d)")
        self.assertIn("added=2", note)
        self.assertIn("removed=3", note)
        self.assertIn("removedDefaults=3", note)
        self.assertNotIn("dry-run", note)
        data = self.read_scope()
        self.assertEqual(
            set(data), {"version", "entries", "added", "removed",
                        "removedDefaults", "updatedAt",
                        "settingId", "setAt"})
        self.assertEqual(data["version"], 1)
        self.assertEqual(data["entries"], op["payloadJson"]["entries"])
        # added/removed are string arrays for the collector; removed
        # is removedDefaults mapped id -> path.
        self.assertEqual(data["added"], ["notes/extra.md", "projects"])
        self.assertEqual(data["removed"], sorted(removed_defaults))
        self.assertEqual(data["removedDefaults"],
                         sorted(removed_defaults))
        self.assertTrue(all(isinstance(x, str)
                            for x in data["added"] + data["removed"]))
        self.assertTrue(data["updatedAt"].endswith("Z"))
        # Collector applies the new file: pattern removal drops the
        # topic, JSON/script defaults drop out, customs come in.
        paths = self.collected_paths()
        self.assertIn("~/MEMORY.md", paths)
        self.assertIn("~/notes/extra.md", paths)
        self.assertIn("~/projects/a.md", paths)
        self.assertNotIn("~/memory/topics/topic.md", paths)
        self.assertNotIn(
            "~/hooks/definitions/memory-architecture-audit.json", paths)
        self.assertEqual(collector.LAST_SCOPE["source"],
                         "inventory-scope.json")
        self.assertEqual(collector.LAST_SCOPE["added"], data["added"])
        self.assertEqual(collector.LAST_SCOPE["removed"],
                         data["removed"])
        # Writability follows the same mapping (pattern included).
        self.assertFalse(apply_queue.is_writable_rel(
            "memory/topics/topic.md", self.home))
        self.assertTrue(apply_queue.is_writable_rel(
            "notes/extra.md", self.home))
        # Dry-run: same counts, nothing written.
        before = self.scope_file().read_text()
        code, r = self.run_ops(
            [self.server_scope_op([], [])], dry_run=True)
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        self.assertTrue(note.startswith("dry-run"), note)
        self.assertIn("entries=67", note)
        self.assertEqual(self.scope_file().read_text(), before)

    def test_scope_server_payload_unmapped_removed_default(self):
        op = self.server_scope_op(
            [], ["config/skills.yaml", "no-such-default-entry"])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        note = r["results"][0]["note"]
        self.assertRegex(note, r"entries=66(?!\d)")
        self.assertIn("added=0", note)
        self.assertIn("removed=1", note)
        self.assertIn("removedDefaults=2", note)
        # Unmappable id is named in the note, kept in the file's
        # removedDefaults, and contributes no removed path.
        self.assertIn("未映射", note)
        self.assertIn("no-such-default-entry", note)
        data = self.read_scope()
        self.assertEqual(data["removed"], ["config/skills.yaml"])
        self.assertEqual(data["removedDefaults"],
                         ["config/skills.yaml",
                          "no-such-default-entry"])
        self.assertEqual(
            collector.load_inventory_scope()["removed"],
            ["config/skills.yaml"])

    def test_scope_server_payload_illegal_rejected(self):
        good_entry = {"path": "MEMORY.md", "kind": "file",
                      "source": "default", "label": "路由索引",
                      "readonly": False}

        def entry(**over):
            return {**good_entry, **over}

        bad_ops = [
            # Illegal paths anywhere in entries/added.
            self.server_scope_op([], [], entries=[entry(
                path="../outside.md")]),
            self.server_scope_op([], [], entries=[entry(
                path="/etc/passwd.md")]),
            self.server_scope_op([], [], entries=[entry(
                path=".ssh/config.md")]),
            self.server_scope_op([], [], entries=[entry(
                path="workspace/.env")]),
            self.server_scope_op(
                [{"path": "../outside.md", "kind": "file"}], []),
            self.server_scope_op(
                [{"path": "hooks/scripts/x.sh", "kind": "file"}], []),
            self.server_scope_op(
                [{"path": "notes/*.md", "kind": "file"}], []),
            self.server_scope_op(
                [{"path": "notes/data.json", "kind": "file"}], []),
            self.server_scope_op(
                [{"path": "notes/extra.txt", "kind": "file"}], []),
            # Malformed entries / added / removedDefaults.
            self.server_scope_op([], [], entries=[entry(kind="glob")]),
            self.server_scope_op([], [], entries=[entry(
                kind="pattern")]),  # pattern without wildcard
            self.server_scope_op([], [], entries=[entry(
                path="notes/*.md", source="custom", kind="pattern")]),
            self.server_scope_op([], [], entries=[entry(
                path="notes/*.md")]),  # wildcard in a file entry
            self.server_scope_op([], [], entries=[entry(source="x")]),
            self.server_scope_op([], [], entries=[entry(readonly=1)]),
            self.server_scope_op([], [], entries=[entry(label=3)]),
            self.server_scope_op([], [], entries=[good_entry,
                                                  good_entry]),
            self.server_scope_op([], [], entries="not-a-list"),
            self.server_scope_op(
                [{"path": "notes/extra.md", "kind": "pattern"}], []),
            self.server_scope_op([{"kind": "file"}], []),
            self.server_scope_op([], [42]),
            self.server_scope_op([], [""]),
            self.server_scope_op([], ["bad\nid"]),
        ]
        for op in bad_ops:
            code, r = self.run_ops([op])
            self.assertEqual(code, 1, (op["payloadJson"], r))
            self.assertFalse(r["results"][0]["ok"], op["payloadJson"])
        self.assertFalse(self.scope_file().exists())

    def test_scope_memory_md_removal_recorded_but_excepted(self):
        # The server may remove the MEMORY.md default (confirmed in
        # the UI); apply records it, but collection/writability
        # always except the routing index.
        code, r = self.run_ops(
            [self.server_scope_op([], ["MEMORY.md"])])
        self.assertEqual(code, 0, r)
        data = self.read_scope()
        self.assertEqual(data["removed"], ["MEMORY.md"])
        self.assertEqual(data["removedDefaults"], ["MEMORY.md"])
        self.assertIn("~/MEMORY.md", self.collected_paths())
        self.assertTrue(apply_queue.is_writable_rel(
            "MEMORY.md", self.home))

    def test_default_scope_map_aligns_with_path_policy(self):
        ts = (REPO / "space/server/src/pathPolicy.ts").read_text()
        script_extra = re.findall(
            r'"([^"]+)"',
            re.search(r"export const SCRIPT_EXTRA = \[(.*?)\];",
                      ts, re.S).group(1))
        body = re.search(
            r"DEFAULT_INVENTORY_SCOPE.*?\[([\s\S]*?)\n\];",
            ts).group(1)
        lits = re.findall(
            r'scopeEntry\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)"'
            r'(?:,\s*(true))?\)', body)
        idx = [i for i, e in enumerate(lits)
               if e[0].startswith("workspace/ts-spaces/")][0]
        ordered = (lits[:idx]
                   + [(p, "file", "脚本与守卫", "true")
                      for p in script_extra]
                   + lits[idx:])
        expected = [{"id": p, "path": p, "kind": k, "label": label,
                     "readonly": bool(ro)}
                    for p, k, label, ro in ordered]
        self.assertEqual(apply_queue.DEFAULT_INVENTORY_SCOPE, expected)
        self.assertEqual(
            apply_queue.DEFAULT_SCOPE_ID_TO_PATH,
            {e["id"]: e["path"] for e in expected})
        self.assertEqual(
            collector.DEFAULT_SCOPE_ID_TO_PATH,
            {e["id"]: e["path"] for e in expected})

    def test_scope_glob_matching(self):
        for mod in (apply_queue, collector):
            m = mod.scope_matches
            self.assertTrue(m("docs/a.md", ["docs/**/*.md"]))
            self.assertTrue(m("docs/x/y.md", ["docs/**/*.md"]))
            self.assertFalse(m("docs/x/y.txt", ["docs/**/*.md"]))
            self.assertTrue(m("memory/topics/a.md",
                              ["memory/topics/*.md"]))
            self.assertFalse(m("memory/topics/x/a.md",
                               ["memory/topics/*.md"]))
            self.assertTrue(m("memory/2026-12-26.md",
                              ["memory/????-??-??.md"]))
            self.assertTrue(m(
                "workspace/cron.d/minutely/heartbeat-x.md",
                ["workspace/cron.d/minutely/heartbeat*.md"]))
            self.assertTrue(m("projects/sub/a.md", ["projects"]))
            self.assertFalse(m("projects/sub/a.txt", ["projects"]))

    # --- collector honours the scope file ---
    def test_collector_scope_add_remove(self):
        (self.home / "memory/topics/keep.md").write_text("keep\n")
        (self.home / "memory/topics/drop.md").write_text("drop\n")
        (self.home / "notes").mkdir()
        (self.home / "notes/extra.md").write_text("extra\n")
        (self.home / "projects/sub").mkdir(parents=True)
        (self.home / "projects/a.md").write_text("a\n")
        (self.home / "projects/sub/b.md").write_text("b\n")
        (self.home / "projects/skip.txt").write_text("no\n")
        # No scope file: static default, metadata says so.
        paths = self.collected_paths()
        self.assertIn("~/memory/topics/drop.md", paths)
        self.assertNotIn("~/notes/extra.md", paths)
        self.assertEqual(collector.LAST_SCOPE["source"], "default")
        # Apply the scope through the queue op, then re-collect.
        code, r = self.run_ops([self.scope_op(
            ["notes/extra.md", "projects"],
            ["memory/topics/drop.md"])])
        self.assertEqual(code, 0, r)
        paths = self.collected_paths()
        self.assertIn("~/notes/extra.md", paths)
        self.assertIn("~/projects/a.md", paths)
        self.assertIn("~/projects/sub/b.md", paths)
        self.assertNotIn("~/projects/skip.txt", paths)
        self.assertNotIn("~/memory/topics/drop.md", paths)
        self.assertIn("~/memory/topics/keep.md", paths)
        self.assertIn("~/MEMORY.md", paths)
        self.assertEqual(collector.LAST_SCOPE["source"],
                         "inventory-scope.json")
        self.assertEqual(collector.LAST_SCOPE["added"],
                         ["notes/extra.md", "projects"])
        # Writability follows the same file: added is queue-writable,
        # removed is not, static paths are unchanged.
        self.assertTrue(apply_queue.is_writable_rel(
            "notes/extra.md", self.home))
        self.assertTrue(apply_queue.is_writable_rel(
            "projects/sub/b.md", self.home))
        self.assertFalse(apply_queue.is_writable_rel(
            "memory/topics/drop.md", self.home))
        self.assertTrue(apply_queue.is_writable_rel(
            "memory/topics/keep.md", self.home))
        self.assertTrue(apply_queue.is_writable_rel(
            "MEMORY.md", self.home))

    def test_collector_reads_new_scope_file_shape(self):
        # Hand-written new-shape file (as apply writes it): entries
        # and removedDefaults metadata alongside the authoritative
        # added/removed string arrays, removed holding a glob
        # pattern and a script default.
        (self.home / "memory/topics/topic.md").write_text("topic\n")
        (self.home / "notes").mkdir()
        (self.home / "notes/extra.md").write_text("extra\n")
        self.scope_file().write_text(json.dumps({
            "version": 1,
            "entries": [
                {"path": "MEMORY.md", "kind": "file",
                 "source": "default", "label": "路由索引",
                 "readonly": False},
                {"path": "notes/extra.md", "kind": "file",
                 "source": "custom", "label": "自定义",
                 "readonly": False},
            ],
            "added": ["notes/extra.md"],
            "removed": ["memory/topics/*.md",
                        "hooks/scripts/memory-architecture-audit.sh"],
            "removedDefaults": [
                "memory/topics/*.md",
                "hooks/scripts/memory-architecture-audit.sh",
                "no-such-default-entry"],
            "updatedAt": "2026-12-26T05:30:00.000Z",
        }))
        paths = self.collected_paths()
        self.assertIn("~/notes/extra.md", paths)
        self.assertNotIn("~/memory/topics/topic.md", paths)
        self.assertEqual(collector.LAST_SCOPE["source"],
                         "inventory-scope.json")
        self.assertEqual(
            apply_queue.load_inventory_scope(self.home)["removed"],
            collector.LAST_SCOPE["removed"])
        # Shape tolerance: added as {path,kind} objects and removed
        # derived from removedDefaults when removed is absent.
        self.scope_file().write_text(json.dumps({
            "version": 1,
            "entries": [],
            "added": [{"path": "notes/extra.md", "kind": "file"}],
            "removedDefaults": ["memory/topics/*.md",
                                "no-such-default-entry"],
            "updatedAt": "2026-12-26T05:30:00.000Z",
        }))
        paths = self.collected_paths()
        self.assertIn("~/notes/extra.md", paths)
        self.assertNotIn("~/memory/topics/topic.md", paths)
        self.assertEqual(collector.LAST_SCOPE["added"],
                         ["notes/extra.md"])
        self.assertEqual(collector.LAST_SCOPE["removed"],
                         ["memory/topics/*.md"])

    def test_collector_scope_corrupt_falls_back(self):
        (self.home / "memory/topics/keep.md").write_text("keep\n")
        scope_file = (self.home / "workspace/memory-tools"
                      / "inventory-scope.json")
        for content in ("{not json",
                        json.dumps({"version": 2, "added": [],
                                    "removed": []}),
                        json.dumps({"version": 1,
                                    "added": ["../evil.md"],
                                    "removed": []}),
                        json.dumps({"version": 1, "added": "x",
                                    "removed": []}),
                        # Illegal paths in the new shape still fall
                        # back whole, never a partial scope.
                        json.dumps({"version": 1, "entries": [],
                                    "added": ["notes/*.md"],
                                    "removed": [],
                                    "removedDefaults": []}),
                        json.dumps({"version": 1, "entries": [],
                                    "added": [],
                                    "removed": [
                                        "workspace/memory-tools/evil.py"],
                                    "removedDefaults": []}),
                        json.dumps({"version": 1, "entries": [],
                                    "added": [],
                                    "removed": [{"path": "x.md"}],
                                    "removedDefaults": []})):
            scope_file.write_text(content)
            paths = self.collected_paths()
            # Fail closed: corrupt scope must not silently widen
            # back to the static inventory the owner may have
            # narrowed — only MEMORY.md is collected.
            self.assertEqual(paths, {"~/MEMORY.md"}, content)
            self.assertEqual(collector.LAST_SCOPE["source"],
                             "fallback-invalid", content)
            self.assertTrue(collector.LAST_SCOPE["error"], content)
            # Apply side fails closed identically: only MEMORY.md
            # stays queue-writable until the scope is repaired.
            self.assertEqual(
                apply_queue.load_inventory_scope(self.home)["source"],
                "fallback-invalid", content)
            self.assertFalse(apply_queue.is_writable_rel(
                "memory/topics/keep.md", self.home))
            self.assertTrue(apply_queue.is_writable_rel(
                "MEMORY.md", self.home))

    def test_audit_warns_on_invalid_scope_and_evidence(self):
        audit = load("memory_audit", REPO / "tools" / "memory_audit.py")
        tools_dir = self.home / "workspace/memory-tools"
        (tools_dir / "inventory-scope.json").write_text("{broken")
        (tools_dir / "evidence-card.json").write_text(
            json.dumps({"version": 1, "enabled": 1}))
        warnings, _notes = audit.audit(self.home, None)
        self.assertTrue(any("inventory-scope.json" in w
                            for w in warnings), warnings)
        self.assertTrue(any("evidence-card.json" in w
                            for w in warnings), warnings)
        # Valid files: no such warnings; absent files: note only.
        # (New scope-file shape: entries/removedDefaults alongside
        # the added/removed string arrays the audit checks.)
        (tools_dir / "inventory-scope.json").write_text(json.dumps(
            {"version": 1, "entries": [], "added": [], "removed": [],
             "removedDefaults": [],
             "updatedAt": "2026-12-26T05:30:00.000Z"}))
        (tools_dir / "evidence-card.json").write_text(json.dumps(
            {"version": 1, "enabled": False}))
        warnings, _notes = audit.audit(self.home, None)
        self.assertFalse(any("inventory-scope" in w or
                             "evidence-card" in w for w in warnings),
                         warnings)


if __name__ == "__main__":
    unittest.main()
