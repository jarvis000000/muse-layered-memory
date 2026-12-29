#!/usr/bin/env python3
"""apply_write_queue tests — temp home only, never real memory files."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "tools" / "apply_write_queue.py"


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def context_hash(prev_line, target, next_line):
    """Independent reimplementation of the delete-lines context
    framing (length-prefixed parts, -1: for null)."""
    framed = b""
    for part in (prev_line, target, next_line):
        if part is None:
            framed += b"-1:"
        else:
            raw = part.encode()
            framed += str(len(raw)).encode() + b":" + raw
    return hashlib.sha256(framed).hexdigest()


def delete_stage(path, before, after, occurrences):
    """One guarded stage; occurrences = [(line_no, text)] naming the
    exact occurrence in `before` (context derived from its
    neighbours, skipping subordinate quote/claim/sources lines)."""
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
            "contextHash": context_hash(prev_line, text.strip(), next_line),
        })
    return {"path": path, "baseHash": sha(before),
            "afterHash": sha(after), "items": items}


def delete_lines_op(stages, op_id=1):
    items = [it for s in stages for it in s["items"]]
    return {"opId": op_id, "kind": "delete-lines",
            "payloadJson": {"version": 2, "items": items,
                            "stages": stages}}


class ApplyWriteQueueTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "MEMORY.md").write_text("# index\n", encoding="utf8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_ops(self, ops, dry_run=False, extra_env=None):
        cmd = [sys.executable, str(SCRIPT), "--batch", "t1",
               "--home", str(self.home)]
        if dry_run:
            cmd.append("--dry-run")
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_REPO_DIR"}
        env["MEMORY_WRITE_QUEUE_TOKEN"] = "tok"
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(cmd, input=json.dumps(ops), capture_output=True,
                              text=True, timeout=30, env=env)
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

    def test_save_alt_base_hashes_landed_and_not_landed(self):
        # Chained-sibling repair payload: baseHash = flushing
        # base, altBaseHashes = [flushing result]. Both on-disk
        # states land; a third state still conflicts.
        target = self.home / "memory/topics/a.md"
        def alt_op():
            return {"opId": 1, "kind": "save-file", "summary": "s",
                    "payloadJson": json.dumps({
                        "path": "~/memory/topics/a.md",
                        "content": "v2\n",
                        "baseHash": sha("v0\n"),
                        "altBaseHashes": [sha("v1\n")],
                        "newHash": sha("v2\n")})}
        for disk in ("v0\n", "v1\n"):
            target.write_text(disk, encoding="utf8")
            code, r = self.run_ops([alt_op()])
            self.assertEqual(code, 0, (disk, r))
            self.assertEqual(target.read_text(), "v2\n")
        target.write_text("external\n", encoding="utf8")
        code, r = self.run_ops([alt_op()])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), "external\n")
        # Empty base (recreate) + alt: landed flushing save
        # recreated the file, sibling overwrites it; missing
        # file recreates.
        def recreate_op():
            return {"opId": 1, "kind": "save-file", "summary": "s",
                    "payloadJson": json.dumps({
                        "path": "~/memory/topics/a.md",
                        "content": "v2\n", "baseHash": "",
                        "baseMissing": True, "createIfMissing": True,
                        "altBaseHashes": [sha("v1\n")],
                        "newHash": sha("v2\n")})}
        target.write_text("v1\n", encoding="utf8")
        code, r = self.run_ops([recreate_op()])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), "v2\n")
        target.unlink()
        code, r = self.run_ops([recreate_op()])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), "v2\n")

    def test_delete_file_alt_base_hashes_landed_and_not_landed(self):
        # Cross-kind repair (save/delete-lines -> delete-file):
        # baseHash = flushing base, altBaseHashes = [flushing
        # result]. Either proven on-disk state deletes; a third
        # state conflicts and is kept; malformed alt never widens.
        target = self.home / "memory/topics/a.md"
        def alt_op(alt=None):
            return {"opId": 1, "kind": "delete-file", "summary": "s",
                    "payloadJson": json.dumps({
                        "path": "~/memory/topics/a.md",
                        "baseHash": sha("v0\n"),
                        "altBaseHashes": (
                            [sha("v1\n")] if alt is None else alt)})}
        for disk in ("v0\n", "v1\n"):
            target.write_text(disk, encoding="utf8")
            code, r = self.run_ops([alt_op()])
            self.assertEqual(code, 0, (disk, r))
            self.assertFalse(target.exists(), disk)
        target.write_text("external\n", encoding="utf8")
        code, r = self.run_ops([alt_op()])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), "external\n")
        # Malformed alt entries do not accept the result state.
        target.write_text("v1\n", encoding="utf8")
        code, r = self.run_ops([alt_op(alt=["nope", 42, None])])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), "v1\n")

    def test_delete_lines_stage_alt_base_hashes(self):
        # Cross-kind repair (save -> delete-lines): stage
        # re-based onto the flushing base, altBaseHashes =
        # [flushing result]; items/afterHash were selected
        # against the result content. Landed (disk = result)
        # deletes normally; not landed (disk = base) deletes
        # when the same deletion verifies against the base
        # (here the save only changed the deleted entry's
        # subordinate quote line, so context + afterHash hold
        # for both); a third state conflicts untouched.
        target = self.home / "memory/topics/a.md"
        base = "keep\ntarget\n quote: old\nend\n"
        result = "keep\ntarget\n quote: new\nend\n"
        after = "keep\nend\n"
        stage = delete_stage(
            "~/memory/topics/a.md", result, after, [(2, "target")])
        stage["baseHash"] = sha(base)
        stage["altBaseHashes"] = [sha(result)]
        for disk in (result, base):
            target.write_text(disk, encoding="utf8")
            code, r = self.run_ops([delete_lines_op([stage])])
            self.assertEqual(code, 0, (disk, r))
            self.assertEqual(target.read_text(), after, disk)
        target.write_text("external\n", encoding="utf8")
        code, r = self.run_ops([delete_lines_op([stage])])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), "external\n")
        # Malformed alt: the result state is not accepted.
        bad = dict(stage, altBaseHashes=["nope"])
        target.write_text(result, encoding="utf8")
        code, r = self.run_ops([delete_lines_op([bad])])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), result)

    def test_delete_lines_many_duplicate_occurrences(self):
        # 300 identical target lines with identical context:
        # candidate assignment must stay near-linear (BIT over
        # the shared candidate list), not rescan per item.
        import time as _time
        target = self.home / "memory/topics/a.md"
        before = "keep\ntarget\nend\n" * 300
        after = "keep\nend\n" * 300
        target.write_text(before, encoding="utf8")
        occurrences = [(3 * i + 2, "target") for i in range(300)]
        stage = delete_stage(
            "~/memory/topics/a.md", before, after, occurrences)
        started = _time.monotonic()
        code, r = self.run_ops([delete_lines_op([stage])])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)
        self.assertLess(_time.monotonic() - started, 20)

    def test_audit_env_repo_dir_wins_over_escaping_stamp(self):
        # The stamp-escape warning says declare via
        # MEMORY_REPO_DIR; the applier audit path must read it:
        # env repo wins, no stamp warning, audit ok.
        tools = self.home / "workspace/memory-tools"
        (tools / "scheme-version.json").write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "deployedAt": "2026-12-28T00:00:00Z", "source": "archive",
            "repoDir": "/etc/evil-repo"}))
        outside = Path(self.tmp.name) / "outside-repo"
        outside.mkdir()
        (tools / "memory_audit.py").write_text(
            "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
            f"repo = {str(outside)!r}\n"
            "ok = (sys.argv[3:] == ['--repo', repo]\n"
            "      and os.environ.get('MEMORY_REPO_DIR') == repo)\n"
            "print('\\nOK: env repo' if ok else 'wrong repo ' + repr(sys.argv))\n"
            "sys.exit(0 if ok else 3)\n")
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        code, r = self.run_ops(
            [self.save_op("~/memory/topics/a.md", "new\n",
                          sha("old\n"))],
            extra_env={"MEMORY_REPO_DIR": str(outside)})
        self.assertEqual(code, 0, r)
        self.assertTrue(r["audit"]["ok"], r)
        self.assertFalse(any("escapes home" in w
                             for w in r["audit"]["warnings"]), r)

    def test_audit_stamp_repo_dir_tilde_follows_home(self):
        # Stamp repoDir "~/..." expands against --home, not the
        # residual process $HOME inherited by the applier.
        from unittest import mock
        tools = self.home / "workspace/memory-tools"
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
            "print('\\nOK: repoDir' if ok else 'wrong repo')\n"
            "sys.exit(0 if ok else 3)\n")
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n", encoding="utf8")
        with mock.patch.dict(os.environ,
                             {"HOME": "/nonexistent/residual"}):
            code, r = self.run_ops(
                [self.save_op("~/memory/topics/a.md", "new\n",
                              sha("old\n"))])
        self.assertEqual(code, 0, r)
        self.assertTrue(r["audit"]["ran"], r)
        self.assertTrue(r["audit"]["ok"], r)

    def test_audit_stamp_acceptance_symlink_tilde_user_nonregular(self):
        # Stamp acceptance in apply's audit repo resolution:
        # symlink/FIFO/directory stamps are never followed/opened
        # (S_ISREG on the lstat; a FIFO open would block the
        # flush — run_ops timeout turns that regression into a
        # failure) and fall back to the default clone path;
        # repoDir "~root/..." is literal under --home, never
        # expanduser. The fake audit only passes on the exact
        # expected --repo, so following a symlink stamp or
        # expanding ~user fails the case.
        tools = self.home / "workspace/memory-tools"
        stamp = tools / "scheme-version.json"
        target = self.home / "memory/topics/a.md"
        home = str(self.home)
        cases = []
        real = tools / "real-stamp.json"
        real.write_text(json.dumps({
            "version": 1, "commit": "a" * 40,
            "repoDir": "~/workspace/muse-layered-memory-aaaaaaaaaaaa"}))
        cases.append(("symlink", home + "/workspace/muse-layered-memory",
                      lambda: stamp.symlink_to(real), stamp.unlink))
        cases.append(("tilde-user", home + "/~root/workspace/archive-repo",
                      lambda: stamp.write_text(json.dumps({
                          "version": 1, "commit": "a" * 40,
                          "repoDir": "~root/workspace/archive-repo"})),
                      stamp.unlink))
        cases.append(("fifo", home + "/workspace/muse-layered-memory",
                      lambda: os.mkfifo(stamp), stamp.unlink))
        cases.append(("dir", home + "/workspace/muse-layered-memory",
                      stamp.mkdir, stamp.rmdir))
        current = "old\n"
        target.write_text(current, encoding="utf8")
        for name, repo, setup, teardown in cases:
            (tools / "memory_audit.py").write_text(
                "import os, sys\n"
            "import hashlib as _h, os as _o\n"
            "print('AUDIT-INTEGRITY: ' + _h.sha256(_o.environ.get('MEMORY_AUDIT_INTEGRITY_TOKEN','').encode()).hexdigest())\n"
                f"home = {home!r}\n"
                f"repo = {repo!r}\n"
                "ok = (sys.argv[1:] == ['--home', home, '--repo', repo]\n"
                "      and os.environ.get('MEMORY_REPO_DIR') == repo)\n"
                "print('\\nOK: repo' if ok else 'wrong repo ' + repr(sys.argv))\n"
                "sys.exit(0 if ok else 3)\n")
            setup()
            try:
                nxt = "new\n" if current == "old\n" else "old\n"
                code, r = self.run_ops(
                    [self.save_op("~/memory/topics/a.md", nxt,
                                  sha(current))])
                current = nxt
            finally:
                teardown()
            self.assertEqual(code, 0, f"{name}: {r}")
            self.assertTrue(r["audit"]["ok"], f"{name}: {r}")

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
                                 "payloadJson": {
                                     "path": "~/memory/topics/a.md",
                                     "baseHash": sha("old\n")}}])
        self.assertEqual(code, 1, r)
        self.assertTrue(target.exists())

    def test_delete_lines_exact_duplicate_and_sub_lines(self):
        target = self.home / "memory/topics/a.md"
        before = ("keep1\n- dup line\n  quote: first\nkeep2\n"
                  "- dup line\n  claim: second\n  sources: x\nkeep3\n")
        after = "keep1\n- dup line\n  quote: first\nkeep2\nkeep3\n"
        target.write_text(before, encoding="utf8")
        # Guarded payload: baseHash/afterHash + context of the line-5
        # occurrence (prev keep2, next keep3 after subordinate lines).
        op = delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, after, [(5, "- dup line")])])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)
        self.assertEqual(len(self.backups()), 1)
        # Retry of the same op: already-deleted evidence (afterHash /
        # keep2-keep3 adjacency) -> success, the remaining identical
        # line is NOT deleted, no second backup.
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertIn("已删除过", r["results"][0]["note"])
        self.assertEqual(target.read_text(), after)
        self.assertEqual(len(self.backups()), 1)
        # Retry after an unrelated later edit: deleted-state context
        # still adjacent, target occurrence context gone -> still
        # already-deleted success, duplicate still untouched.
        target.write_text(after + "later\n", encoding="utf8")
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after + "later\n")

    def test_delete_lines_adjacent_duplicates_same_batch_retry(self):
        target = self.home / "memory/topics/a.md"
        before = "keep1\n- dup line\n- dup line\nkeep2\n"
        after = "keep1\nkeep2\n"
        target.write_text(before, encoding="utf8")
        # Both adjacent duplicates go in ONE stage. Each item's
        # context names the other duplicate (prev/next), so after
        # the delete neither item's prev/next pair sits adjacent in
        # `after` — per-item context re-framing can never prove the
        # deleted state. The retry must succeed on the exact
        # afterHash match alone.
        op = delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, after,
            [(2, "- dup line"), (3, "- dup line")])])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)
        self.assertEqual(len(self.backups()), 1)
        # Retry (e.g. receipt lost): current == afterHash -> already
        # deleted success, file untouched, no second backup.
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertIn("已删除过 2 条", r["results"][0]["note"])
        self.assertEqual(target.read_text(), after)
        self.assertEqual(len(self.backups()), 1)

    def test_delete_lines_changed_file_conflict_untouched(self):
        target = self.home / "memory/topics/a.md"
        before = "keep1\n- dup line\nkeep2\n- dup line\nkeep3\n"
        after = "keep1\n- dup line\nkeep2\nkeep3\n"
        op = delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, after, [(4, "- dup line")])])
        # File changed after enqueue (baseHash mismatch, target still
        # present with its context): conflict, nothing deleted.
        changed = "keep1\n- dup line\nkeep2\n- dup line\nkeep3\nextra\n"
        target.write_text(changed, encoding="utf8")
        code, r = self.run_ops([op])
        self.assertEqual(code, 1, r)
        self.assertFalse(r["results"][0]["ok"])
        self.assertEqual(r["results"][0].get("errorCode"), "conflict")
        self.assertEqual(target.read_text(), changed)
        self.assertEqual(self.backups(), [])

    def test_delete_lines_unguarded_and_bad_context_rejected(self):
        target = self.home / "memory/topics/a.md"
        before = "keep\n- remove me\n"
        target.write_text(before, encoding="utf8")
        # Legacy payload without baseHash/contextHash: refused.
        code, r = self.run_ops([{"opId": 1, "kind": "delete-lines",
                                 "payloadJson": {"items": [{
                                     "path": "~/memory/topics/a.md",
                                     "line": 2, "text": "- remove me"}]}}])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), before)
        # Guarded hashes but wrong context hash: refused.
        stage = delete_stage("~/memory/topics/a.md", before, "keep\n",
                             [(2, "- remove me")])
        stage["items"][0]["contextHash"] = "0" * 64
        code, r = self.run_ops([delete_lines_op([stage])])
        self.assertEqual(code, 1, r)
        self.assertEqual(target.read_text(), before)
        self.assertEqual(self.backups(), [])

    def test_delete_lines_long_line_prefix_not_short_circuited(self):
        # Target is the 2000-char prefix of a longer line; an
        # exact-length line with the same text elsewhere must not
        # short-circuit the prefix pool and hide the longer line
        # the context hash names.
        target = self.home / "memory/topics/a.md"
        long_text = "x" * 2000
        before = ("prev\n" + long_text + "\nmid\n"
                  + long_text + "extra\nnext\n")
        after = "prev\n" + long_text + "\nmid\nnext\n"
        target.write_text(before, encoding="utf8")
        op = delete_lines_op([delete_stage(
            "~/memory/topics/a.md", before, after,
            [(4, long_text)])])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), after)

    def test_delete_lines_multi_stage_chain_and_retry(self):
        target = self.home / "memory/topics/a.md"
        v0 = "a\n- first\nb\n- second\nc\n"
        v1 = "a\nb\n- second\nc\n"
        v2 = "a\nb\nc\n"
        target.write_text(v0, encoding="utf8")
        # Second stage was selected against v1 (optimistic content
        # after stage 1): baseHash chains onto stage 1 afterHash.
        op = delete_lines_op([
            delete_stage("~/memory/topics/a.md", v0, v1,
                         [(2, "- first")]),
            delete_stage("~/memory/topics/a.md", v1, v2,
                         [(3, "- second")]),
        ])
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), v2)
        self.assertEqual(len(self.backups()), 1)  # one backup per file
        code, r = self.run_ops([op])
        self.assertEqual(code, 0, r)
        self.assertEqual(target.read_text(), v2)
        self.assertEqual(len(self.backups()), 1)

    def test_delete_lines_multi_file_conflict_no_partial(self):
        a = self.home / "memory/topics/a.md"
        b = self.home / "memory/topics/b.md"
        a.write_text("keep\n- gone a\n", encoding="utf8")
        b.write_text("keep\n- gone b\nchanged\n", encoding="utf8")
        op = delete_lines_op([
            delete_stage("~/memory/topics/a.md", "keep\n- gone a\n",
                         "keep\n", [(2, "- gone a")]),
            delete_stage("~/memory/topics/b.md", "keep\n- gone b\n",
                         "keep\n", [(2, "- gone b")]),
        ])
        code, r = self.run_ops([op])
        self.assertEqual(code, 1, r)
        # Planned-then-committed: the valid file was not written
        # either, and no backup was taken.
        self.assertEqual(a.read_text(), "keep\n- gone a\n")
        self.assertEqual(b.read_text(), "keep\n- gone b\nchanged\n")
        self.assertEqual(self.backups(), [])

    def test_path_whitelist_rejects(self):
        for bad in ["../etc/passwd", "~/../etc/passwd", "~/.ssh/id_ed25519",
                    ".ssh/config", "/etc/passwd", "~/memory/topics/../topics/a.md",
                    "~/memory//topics/a.md", "~/./MEMORY.md", "~/workspace/.env",
                    "~/hooks/scripts/memory-architecture-audit.sh",
                    "~/hooks/scripts/memory-snapshot-daily-2.sh",
                    "~/hooks/scripts/memory-pending-push-watch-2.sh",
                    "~/workspace/memory-tools/memory_audit.py",
                    "~/not-inventoried.txt"]:
            code, r = self.run_ops([self.save_op(bad, "x\n")])
            self.assertEqual(code, 1, (bad, r))
            self.assertFalse(r["results"][0]["ok"], bad)
        self.assertFalse((self.home / ".ssh").exists())

    def test_readonly_scripts_reject_save_delete_delete_lines(self):
        # Every deployed executable: the five scheme hooks, their
        # platform "-2" registration copies, the seven memory-tools,
        # plus guard/evidence/ts-spaces-copy representatives. Save,
        # delete and delete-lines must ALL refuse (readonly, never
        # errorCode=permission — that would invite the file-tool
        # fallback), leave the file byte-identical and make no backup.
        hooks = ["side-chat-memory-daily-cleanup",
                 "memory-architecture-audit",
                 "memory-pending-push-watch",
                 "memory-snapshot-daily",
                 "memory-repo-update-check"]
        tools = ["memory_audit.py", "apply_write_queue.py",
                 "collect_memory_snapshot.py", "backup_retention.py",
                 "find_duplicates.py", "check_update.py",
                 "evidence_log.py"]
        rels = ([f"hooks/scripts/{h}.sh" for h in hooks]
                + [f"hooks/scripts/{h}-2.sh" for h in hooks]
                + [f"workspace/memory-tools/{t}" for t in tools]
                + ["hooks/scripts/other-hook.sh",
                   "workspace/memory-tools/bootstrap.py",
                   "workspace/ts-spaces/memory-manager/tools/"
                   "apply_write_queue.py",
                   "workspace/side-chat-memory-guard/README.md",
                   "workspace/side-chat-memory-guard/authorized-hashes.txt",
                   "workspace/side-chat-memory-guard/extra.md",
                   "memory/evidence-abcdef12.md"])
        before = "old line\nkeep\n"
        after = "keep\n"
        for rel in rels:
            path = self.home / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(before, encoding="utf8")
        batches = {
            "save-file": [
                {"opId": i + 1, "kind": "save-file", "summary": "s",
                 "payloadJson": json.dumps(
                     {"path": f"~/{rel}", "content": "stale snapshot\n",
                      "baseHash": sha(before),
                      "newHash": sha("stale snapshot\n")})}
                for i, rel in enumerate(rels)],
            "delete-file": [
                {"opId": i + 1, "kind": "delete-file", "summary": "s",
                 "payloadJson": {"path": f"~/{rel}",
                                 "baseHash": sha(before)}}
                for i, rel in enumerate(rels)],
            "delete-lines": [
                delete_lines_op(
                    [delete_stage(f"~/{rel}", before, after,
                                  [(1, "old line")])], op_id=i + 1)
                for i, rel in enumerate(rels)],
        }
        for kind, ops in batches.items():
            code, r = self.run_ops(ops)
            self.assertEqual(code, 1, (kind, r))
            self.assertEqual(len(r["results"]), len(rels), kind)
            for rel, result in zip(rels, r["results"]):
                self.assertFalse(result["ok"], (kind, rel, result))
                self.assertIn("只读", result["error"], (kind, rel, result))
                self.assertNotEqual(result.get("errorCode"), "permission",
                                    (kind, rel, result))
            for rel in rels:
                self.assertEqual((self.home / rel).read_text(
                    encoding="utf8"), before, (kind, rel))
            self.assertEqual(self.backups(), [], kind)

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
             "payloadJson": {"count": 2, "ids": [7, 8],
                             "setAt": "2026-01-01T00:00:00Z"}},
        ]
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)
        wl = json.loads((self.home / "workspace/memory-tools/restriction-whitelist.json").read_text())
        self.assertEqual(wl["count"], 1)
        self.assertEqual(wl["hashes"], ["h1"])
        self.assertTrue(wl["updatedAt"].endswith("Z"))
        pm = json.loads((self.home / "workspace/memory-tools/pending-push.json").read_text())
        # setAt stored alongside count/ids; updatedAt is the
        # landing time, not the payload setAt.
        self.assertEqual(set(pm), {"count", "ids", "updatedAt", "setAt"})
        self.assertEqual((pm["count"], pm["ids"]), (2, [7, 8]))
        self.assertEqual(pm["setAt"], "2026-01-01T00:00:00Z")
        self.assertTrue(pm["updatedAt"].endswith("Z"))
        self.assertNotEqual(pm["updatedAt"], pm["setAt"])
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
        # force=false / a truthy non-boolean is not the deliberate-
        # deletion marker: still refused, old file intact
        for marker in (False, "true", 1):
            code, r = self.run_ops([{"opId": 3, "kind": "whitelist-sync",
                                     "payloadJson": {"entries": few,
                                                     "force": marker}}])
            self.assertEqual(code, 1, (marker, r))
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

    def test_whitelist_force_drop_allowed_and_backup(self):
        # Deliberate user deletion (single/multi-select removal or
        # stale prune) carries force=true: a drop past half — even
        # to empty — lands, with the old file backed up first.
        target = self._seed_whitelist(78)
        few = [{"hash": f"h{i}"} for i in range(10)]
        code, r = self.run_ops([{"opId": 1, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": few,
                                                 "force": True}}])
        self.assertEqual(code, 0, r)
        self.assertEqual(json.loads(target.read_text())["count"], 10)
        wl_backups = [b for b in self.backups()
                      if "restriction-whitelist" in b]
        self.assertEqual(len(wl_backups), 1)
        bak = json.loads((self.home / "workspace/memory-tools/backups"
                          / wl_backups[0]).read_text())
        self.assertEqual(bak["count"], 78)
        # force=true down to zero (prune removed every stale entry)
        self._seed_whitelist(78)
        code, r = self.run_ops([{"opId": 2, "kind": "whitelist-sync",
                                 "payloadJson": {"entries": [],
                                                 "force": True}}])
        self.assertEqual(code, 0, r)
        self.assertEqual(json.loads(target.read_text())["count"], 0)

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
        older = "memory__topics__a.md.20260101-000000-000001.pre-edit.bak"
        unicode_name = "中文主题.md.20260101-000000-000002.pre-edit.bak"
        # Created after the delete was enqueued (not in names):
        # all=true must not sweep it.
        late = "memory__topics__b.md.20260102-000000-000003.pre-edit.bak"
        for name in (older, unicode_name, late):
            (backup_dir / name).write_text("x")
        ops = [self.save_op("~/memory/topics/a.md", "new\n", sha("old\n")),
               {"opId": 2, "kind": "delete-backups",
                "payloadJson": {"all": True,
                                "names": [older, unicode_name]}}]
        code, r = self.run_ops(ops)
        self.assertEqual(code, 0, r)
        remaining = self.backups()
        # Late backup + this batch's new backup survive; only the
        # expanded names list was deleted.
        self.assertIn(late, remaining)
        self.assertEqual(len(remaining), 2)

    def test_delete_backups_preflight_no_partial(self):
        backup_dir = self.home / "workspace/memory-tools/backups"
        backup_dir.mkdir(parents=True)
        valid = "a.md.20260101-000000-000001.pre-edit.bak"
        (backup_dir / valid).write_text("x")
        (backup_dir / "subdir.pre-edit.bak").mkdir()
        missing = "gone.md.20260101-000000-000002.pre-edit.bak"
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": [
                                     valid, missing,
                                     "subdir.pre-edit.bak",
                                     "../MEMORY.md"]}}])
        self.assertEqual(code, 1, r)
        error = r["results"][0]["error"]
        # Every real problem named, valid file NOT partially
        # deleted. The missing name is NOT a problem (already
        # deleted counts as success once problems are gone).
        self.assertIn("子目录", error)
        self.assertIn("../MEMORY.md", error)
        self.assertTrue((backup_dir / valid).is_file())
        self.assertTrue((backup_dir / "subdir.pre-edit.bak").is_dir())
        # Without the illegal/dir names, valid + missing succeeds:
        # present deletes, missing counts 已不存在, no wedge.
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"names": [
                                     valid, missing]}}])
        self.assertEqual(code, 0, r)
        self.assertFalse((backup_dir / valid).exists())
        self.assertIn("已删备份 1 个", r["results"][0]["note"])
        self.assertIn("已不存在 1 个", r["results"][0]["note"])

    def test_delete_backups_all_without_names_rejected(self):
        backup_dir = self.home / "workspace/memory-tools/backups"
        backup_dir.mkdir(parents=True)
        name = "a.md.20260101-000000-000001.pre-edit.bak"
        (backup_dir / name).write_text("x")
        # all=true with no expanded names list: never list the dir.
        code, r = self.run_ops([{"opId": 1, "kind": "delete-backups",
                                 "payloadJson": {"all": True}}])
        self.assertEqual(code, 1, r)
        self.assertTrue((backup_dir / name).is_file())
        # Empty expanded list is an honest no-op.
        code, r = self.run_ops([{"opId": 2, "kind": "delete-backups",
                                 "payloadJson": {"all": True,
                                                 "names": []}}])
        self.assertEqual(code, 0, r)
        self.assertTrue((backup_dir / name).is_file())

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
            [sys.executable, str(SCRIPT), "--batch", "t",
             "--home", str(self.home)],
            input="not json", capture_output=True, text=True,
            env={**os.environ, "MEMORY_WRITE_QUEUE_TOKEN": "x"})
        self.assertEqual(proc.returncode, 2)


if __name__ == "__main__":
    unittest.main()
