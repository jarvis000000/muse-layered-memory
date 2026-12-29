#!/usr/bin/env python3
"""Round-5 Python-tools regressions: delete-lines planning
complexity, retention corrupt-config refusal, lone-surrogate /
illegal-UTF-8 robustness across tools, evidence oversize append,
backup retry-suffix parsing, audit scan truncation, bootstrap
inventory additions, find_duplicates --help. Temp homes only."""
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SPACE_TOOLS = REPO / "space/tools"
TOOLS = REPO / "tools"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


apply_mod = load("apply_write_queue_r5",
                 SPACE_TOOLS / "apply_write_queue.py")
collector = load("collect_memory_snapshot_r5",
                 SPACE_TOOLS / "collect_memory_snapshot.py")
retention = load("backup_retention_r5",
                 SPACE_TOOLS / "backup_retention.py")
audit_mod = load("memory_audit_r5", TOOLS / "memory_audit.py")
bootstrap = load("bootstrap_r5", TOOLS / "bootstrap.py")
evidence_log = load("evidence_log_r5", TOOLS / "evidence_log.py")


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def context_hash(prev_line, target, next_line):
    framed = b""
    for part in (prev_line, target, next_line):
        if part is None:
            framed += b"-1:"
        else:
            raw = part.encode()
            framed += str(len(raw)).encode() + b":" + raw
    return hashlib.sha256(framed).hexdigest()


class ApplyHarness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "MEMORY.md").write_text("# index\n")

    def tearDown(self):
        self.tmp.cleanup()

    def run_ops(self, ops, timeout=30):
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_REPO_DIR"}
        env["MEMORY_WRITE_QUEUE_TOKEN"] = "tok"
        started = time.monotonic()
        proc = subprocess.run(
            [sys.executable, str(SPACE_TOOLS / "apply_write_queue.py"),
             "--batch", "t1", "--home", str(self.home)],
            input=json.dumps(ops), capture_output=True, text=True,
            timeout=timeout, env=env)
        elapsed = time.monotonic() - started
        receipt = json.loads(proc.stdout.strip().splitlines()[-1])
        return proc.returncode, receipt, elapsed

    def stage(self, path, before, after, occurrences):
        lines = before.split("\n")
        items = []
        for line_no, text in occurrences:
            idx = line_no - 1
            prev_line = lines[idx - 1] if idx > 0 else None
            next_line = lines[idx + 1] \
                if idx + 1 < len(lines) else None
            items.append({
                "path": path, "line": line_no, "text": text,
                "contextHash": context_hash(
                    prev_line, text.strip(), next_line)})
        return {"path": path, "baseHash": sha(before),
                "afterHash": sha(after), "items": items}

    def delete_op(self, stage):
        return {"opId": 1, "kind": "delete-lines",
                "payloadJson": {"version": 2,
                                "items": stage["items"],
                                "stages": [stage]}}


class DeleteLinesComplexityTest(ApplyHarness):
    def test_pristine_many_items_sharing_one_text_is_fast(self):
        # 200 items, one shared text, 10000 occurrences in a
        # 20000-line file: candidate building must be one pass
        # per target, not one pool scan per item.
        lines = []
        for i in range(10000):
            lines.append(f"context line {i}")
            lines.append("TARGET-LINE")
        before = "\n".join(lines) + "\n"
        chosen = [2 * i + 2 for i in range(0, 10000, 50)]
        self.assertEqual(len(chosen), 200)
        after_lines = [ln for n, ln in enumerate(lines, 1)
                       if n not in set(chosen)]
        after = "\n".join(after_lines) + "\n"
        target = self.home / "memory/topics/big.md"
        target.write_text(before)
        stage = self.stage("~/memory/topics/big.md", before, after,
                           [(n, "TARGET-LINE") for n in chosen])
        code, receipt, elapsed = self.run_ops(
            [self.delete_op(stage)])
        self.assertEqual(code, 0, receipt)
        self.assertEqual(target.read_text(), after)
        self.assertLess(elapsed, 3.0, f"planning took {elapsed:.2f}s")

    def test_adjacency_unprovable_is_bounded_not_quadratic(self):
        # 200 distinct absent targets x 20000 lines, base/after
        # hashes both mismatched: the old proof hashed every
        # pair for every target (~6.8s under the global lock).
        lines = [f"line {i} of the file" for i in range(20000)]
        current = "\n".join(lines) + "\n"
        target = self.home / "memory/topics/big.md"
        target.write_text(current)
        items = [{
            "path": "~/memory/topics/big.md", "line": i * 100 + 1,
            "text": f"absent target {i}",
            "contextHash": sha(f"fake-{i}"),
        } for i in range(200)]
        stage = {"path": "~/memory/topics/big.md",
                 "baseHash": sha("some other base"),
                 "afterHash": sha("some other after"),
                 "items": items}
        code, receipt, elapsed = self.run_ops(
            [self.delete_op(stage)])
        self.assertEqual(code, 1, receipt)
        self.assertFalse(receipt["results"][0]["ok"])
        self.assertEqual(target.read_text(), current)
        self.assertLess(elapsed, 3.0, f"proof took {elapsed:.2f}s")

    def test_adjacency_proof_after_unrelated_edit_still_works(self):
        # Deleted, then an unrelated line appended (hash moved
        # past afterHash): proximity proof must still recognise
        # the already-deleted state as a success no-op.
        lines = []
        for i in range(10000):
            lines.append(f"context line {i}")
            lines.append(f"target line {i}")
        before = "\n".join(lines) + "\n"
        chosen = [2 * i + 2 for i in range(0, 10000, 50)]
        after_lines = [ln for n, ln in enumerate(lines, 1)
                       if n not in set(chosen)]
        after = "\n".join(after_lines) + "\n"
        current = after + "unrelated later edit\n"
        target = self.home / "memory/topics/big.md"
        target.write_text(current)
        occurrences = [(n, lines[n - 1]) for n in chosen]
        stage = self.stage("~/memory/topics/big.md", before, after,
                           occurrences)
        code, receipt, elapsed = self.run_ops(
            [self.delete_op(stage)])
        self.assertEqual(code, 0, receipt)
        self.assertEqual(target.read_text(), current)
        self.assertLess(elapsed, 3.0, f"proof took {elapsed:.2f}s")


class SurrogateReceiptTest(ApplyHarness):
    def test_save_with_surrogate_op_id_lands_and_receipts(self):
        target = self.home / "memory/topics/a.md"
        target.write_text("old\n")
        op = {"opId": "op-\ud800x", "kind": "save-file",
              "summary": "s",
              "payloadJson": json.dumps({
                  "path": "~/memory/topics/a.md",
                  "content": "new\n", "baseHash": sha("old\n"),
                  "newHash": sha("new\n")})}
        code, receipt, _ = self.run_ops([op])
        self.assertEqual(code, 0, receipt)
        self.assertEqual(receipt["results"][0]["opId"], "op-\ud800x")
        self.assertEqual(target.read_text(), "new\n")

    def test_is_backup_name_surrogate_safe(self):
        self.assertFalse(apply_mod.is_backup_name("bad-\ud800.bak"))
        self.assertFalse(retention.is_backup_name("bad-\udcff.bak"))
        self.assertTrue(apply_mod.is_backup_name("a.md.20260101.bak"))


class RetentionConfigTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.dir = self.home / "workspace/memory-tools/backups"
        self.dir.mkdir(parents=True)
        self.old = self.dir / "a.md.20200101-000000.pre-edit.bak"
        self.old.write_text("x")
        t = time.time() - 400 * 86400
        os.utime(self.old, (t, t))
        new = self.dir / "a.md.20261226-000000-000001.pre-edit.bak"
        new.write_text("x")

    def tearDown(self):
        self.tmp.cleanup()

    def run_retention(self, *extra, env_extra=None):
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_RETENTION_ENABLED"}
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [sys.executable, str(SPACE_TOOLS / "backup_retention.py"),
             "--home", str(self.home), *extra],
            capture_output=True, text=True, env=env, timeout=30)
        return proc.returncode, json.loads(proc.stdout)

    def write_config(self, text):
        (self.home / "workspace/memory-tools/retention-config.json") \
            .write_text(text)

    def test_corrupt_config_refuses_even_when_env_enabled(self):
        for text in ("{not json", "[1,2]", '"str"',
                     '{"enabled": "yes", "keep": 5}',
                     '{"enabled": true, "keep": "5"}'):
            self.write_config(text)
            code, out = self.run_retention(
                env_extra={"MEMORY_RETENTION_ENABLED": "1"})
            self.assertEqual(code, 2, (text, out))
            self.assertIn("error", out)
            self.assertTrue(self.old.exists(), text)

    def test_absent_config_env_enable_still_deletes(self):
        code, out = self.run_retention(
            env_extra={"MEMORY_RETENTION_ENABLED": "1"})
        self.assertEqual(code, 0, out)
        self.assertFalse(self.old.exists())

    def test_illegal_utf8_backup_name_skipped_not_crash(self):
        bad = os.path.join(os.fsencode(self.dir),
                           b"bad-\xff.md.20200101-000000.pre-edit.bak")
        fd = os.open(bad, os.O_WRONLY | os.O_CREAT, 0o600)
        os.write(fd, b"x")
        os.close(fd)
        t = time.time() - 400 * 86400
        os.utime(bad, (t, t))
        code, out = self.run_retention("--enable")
        self.assertEqual(code, 0, out)
        self.assertTrue(os.path.exists(bad))
        self.assertFalse(self.old.exists())


class BackupNameRoundTripTest(unittest.TestCase):
    def test_retry_suffix_and_v2_round_trip(self):
        rels = ["memory/topics/a.md", "a__b/c.md", "a/b__c.md",
                "memory/topics/中文 主题.md", "v2-lookalike/x.md"]
        for rel in rels:
            encoded = apply_mod.encode_backup_source(rel)
            for stamp in ("20260101-120000-123456",
                          "20260101-120000-123456-1",
                          "20260101-120000-123456-9"):
                name = f"{encoded}.{stamp}.pre-edit.bak"
                self.assertEqual(
                    collector.guess_source_name(name), rel, name)
                self.assertEqual(
                    retention.guess_source_name(name), rel, name)

    def test_v2t_retry_suffix_groups_by_hash(self):
        rel = "memory/topics/" + "x" * 300 + ".md"
        encoded = apply_mod.encode_backup_source(rel)
        self.assertTrue(encoded.startswith("v2t-"))
        name = f"{encoded}.20260101-120000-123456-2.pre-edit.bak"
        guessed = collector.guess_source_name(name)
        self.assertTrue(guessed.startswith("v2hash:"), guessed)
        self.assertEqual(retention.guess_source_name(name), guessed)


class CollectorSurrogateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        collector.HOME = str(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def test_hook_log_surrogate_line_does_not_crash_collect(self):
        logs = self.home / "hooks/logs"
        logs.mkdir(parents=True)
        row = {"outcome": "silent", "dry_run": False,
               "payload": {"message": "bad \ud800 line"},
               "script_logs": [{"message": "x\ud800y"}]}
        # Written as a JSON escape, exactly as a poisoned log has it.
        (logs / "memory-architecture-audit.jsonl").write_text(
            json.dumps(row) + "\n")
        defn = next(h for h in collector.HOOKS
                    if h["id"] == "memory-architecture-audit")
        result = collector.collect_hook(defn)
        # Must be strict-UTF-8 encodable JSON (no lone surrogates).
        json.dumps(result, ensure_ascii=False).encode("utf8")

    def test_fingerprint_surrogate_warning_safe(self):
        fp = collector.snapshot_fingerprint(
            [], [], audit_warnings=["warn \ud800 123"])
        self.assertEqual(len(fp), 64)

    def test_memory_illegal_utf8_explicit_error_no_traceback(self):
        (self.home / "MEMORY.md").write_bytes(b"# index \xff\xfe\n")
        proc = subprocess.run(
            [sys.executable,
             str(SPACE_TOOLS / "collect_memory_snapshot.py"),
             "--home", str(self.home)],
            capture_output=True, timeout=30)
        self.assertEqual(proc.returncode, 1)
        stderr = proc.stderr.decode("utf8", errors="replace")
        self.assertIn("不是合法 UTF-8", stderr)
        self.assertNotIn("Traceback", stderr)


class AuditRobustnessTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "memory/topics/a.md").write_text("# a\n")
        (self.home / "MEMORY.md").write_text(
            "# MEMORY.md\nintro\nmore\nmore\n"
            "| scene | ~/memory/topics/a.md |\n")

    def tearDown(self):
        self.tmp.cleanup()

    def test_prompt_surrogate_warns_not_crashes(self):
        definitions = self.home / "hooks/definitions"
        definitions.mkdir(parents=True)
        (definitions / "memory-architecture-audit.json").write_text(
            json.dumps({
                "id": "memory-architecture-audit", "enabled": True,
                "script_path":
                    "~/hooks/scripts/memory-architecture-audit.sh",
                "prompt": "drifted \ud800 prompt",
                "poll_interval_secs": 3600,
                "script_timeout_secs": 300,
                "delivery": [{"surface": "main"}]}))
        warnings, _notes = audit_mod.audit(
            self.home, self.home / "no-repo")
        self.assertTrue(any("prompt drift" in w for w in warnings),
                        warnings)

    def test_memory_illegal_utf8_warned(self):
        (self.home / "MEMORY.md").write_bytes(
            b"# MEMORY.md\nintro\nmore\nmore\n"
            b"| scene | ~/memory/topics/a.md |\n\xff\n")
        warnings, _notes = audit_mod.audit(
            self.home, self.home / "no-repo")
        self.assertTrue(
            any("not valid UTF-8" in w for w in warnings), warnings)

    def test_list_names_capped_reports_truncation(self):
        d = self.home / "many"
        d.mkdir()
        for i in range(5):
            (d / f"f{i}.md").write_text("x")
        names, truncated = audit_mod._list_names_capped(d, ".md", 2)
        self.assertTrue(truncated)
        self.assertEqual(len(names), 2)
        names, truncated = audit_mod._list_names_capped(d, ".md", 10)
        self.assertFalse(truncated)
        self.assertEqual(len(names), 5)

    def test_scripts_scan_truncation_warned(self):
        scripts = self.home / "hooks/scripts"
        scripts.mkdir(parents=True)
        for i in range(1001):
            (scripts / f"s{i}.sh").write_text("x")
        warnings, _notes = audit_mod.audit(
            self.home, self.home / "no-repo")
        self.assertTrue(
            any("hooks/scripts/ scan truncated" in w
                for w in warnings), warnings[:5])

    def test_routing_count_from_refs(self):
        (self.home / "memory/topics/b.md").write_text("# b\n")
        (self.home / "MEMORY.md").write_text(
            "# MEMORY.md\nintro mentions b.md in prose\nmore\nmore\n"
            "| scene | ~/memory/topics/a.md |\n")
        warnings, notes = audit_mod.audit(
            self.home, self.home / "no-repo")
        self.assertIn("topic a.md: routed 1x in MEMORY.md", notes)
        self.assertTrue(any("unrouted topic: b.md" in w
                            for w in warnings), warnings)


class BootstrapInventoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def inventory(self):
        return bootstrap.inventory(
            self.home, self.home / "no-repo")

    def test_four_added_items_done_when_present(self):
        slug_dir = self.home / "workspace/ts-spaces/ji-yi-guan-li"
        (slug_dir / "tools").mkdir(parents=True)
        for tool in ("collect_memory_snapshot.py",
                     "backup_retention.py", "apply_write_queue.py"):
            (slug_dir / "tools" / tool).write_text("# copy\n")
        guard = self.home / "workspace/side-chat-memory-guard"
        guard.mkdir(parents=True)
        (guard / "README.md").write_text("# guard\n")
        (guard / "authorized-hashes.txt").write_text("abc\n")
        topics = self.home / "memory/topics"
        topics.mkdir(parents=True)
        (topics / "memory-architecture.md").write_text("# a\n")
        (topics / "side-chat-no-memory.md").write_text("# s\n")
        done, todo = self.inventory()
        joined_done = "\n".join(done)
        self.assertIn("slug=ji-yi-guan-li", joined_done)
        self.assertIn("守卫文件存在", joined_done)
        self.assertIn("方案主题文件存在", joined_done)
        # Absent praise file is the correct default, not a todo.
        self.assertIn("praise-memory.json 未预建", joined_done)
        self.assertNotIn("praise-memory.json 未预建", "\n".join(todo))
        self.assertNotIn("enabled 为布尔值", "\n".join(todo))

    def test_four_added_items_todo_when_missing_or_bad(self):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        (tools / "praise-memory.json").write_text(
            json.dumps({"version": 1, "enabled": "yes"}))
        _done, todo = self.inventory()
        joined = "\n".join(todo)
        self.assertIn("ts-spaces 空间目录", joined)
        self.assertIn("守卫文件存在", joined)
        self.assertIn("方案主题文件存在", joined)
        self.assertIn("praise-memory.json", joined)

    def test_praise_bool_enabled_is_done(self):
        tools = self.home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        (tools / "praise-memory.json").write_text(
            json.dumps({"version": 1, "enabled": False}))
        done, todo = self.inventory()
        self.assertIn("enabled 为布尔值", "\n".join(done))
        self.assertNotIn("enabled 为布尔值", "\n".join(todo))

    def test_stamp_example_carries_repo_dir(self):
        self.assertIn(
            '"repoDir": "~/workspace/muse-layered-memory-'
            '<SHA前12位>"', bootstrap.__doc__)
        _done, todo = self.inventory()
        self.assertIn(
            '"repoDir":"~/workspace/muse-layered-memory-'
            '<SHA前12位>"', "\n".join(todo))

    def test_prompt_surrogate_todo_not_crash(self):
        definitions = self.home / "hooks/definitions"
        definitions.mkdir(parents=True)
        (definitions / "memory-architecture-audit.json").write_text(
            json.dumps({
                "id": "memory-architecture-audit", "enabled": True,
                "script_path":
                    "~/hooks/scripts/memory-architecture-audit.sh",
                "prompt": "drifted \ud800 prompt",
                "poll_interval_secs": 3600,
                "script_timeout_secs": 300,
                "delivery": [{"surface": "main"}]}))
        _done, todo = self.inventory()
        self.assertTrue(any("memory-architecture-audit" in item
                            for item in todo), todo)


class EvidenceOversizeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_oversize_single_append_refused_not_truncated(self):
        lines = [f"~/memory/topics/x.md:{i} — " + "证" * 65
                 for i in range(1000)]
        with self.assertRaises(ValueError) as ctx:
            evidence_log.append_evidence(
                self.home, "abcd1234-x", "大批证据", lines)
        self.assertIn("拒绝追加", str(ctx.exception))
        self.assertFalse(
            (self.home / "memory/evidence-abcd1234.md").exists())

    def test_count_matches_landed_lines(self):
        result = evidence_log.append_evidence(
            self.home, "abcd1234-x", "正常证据",
            [f"~/MEMORY.md:{i} — 路由" for i in range(50)])
        text = (self.home / "memory/evidence-abcd1234.md") \
            .read_text(encoding="utf8")
        self.assertEqual(result["count"], 50)
        self.assertEqual(text.count("- ~/MEMORY.md:"), 50)

    def test_surrogate_evidence_cleaned(self):
        result = evidence_log.append_evidence(
            self.home, "abcd1234-x", "请求\ud800",
            ["~/MEMORY.md:1 — 证据\ud800"])
        self.assertEqual(result["count"], 1)
        text = (self.home / "memory/evidence-abcd1234.md") \
            .read_text(encoding="utf8")
        self.assertIn("�", text)


class FindDuplicatesHelpTest(unittest.TestCase):
    def test_help_exits_without_scanning(self):
        proc = subprocess.run(
            [sys.executable, str(TOOLS / "find_duplicates.py"),
             "--help", "--home", "/nonexistent-home-xyz"],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--help", proc.stdout)
        self.assertIn("不扫描", proc.stdout)


if __name__ == "__main__":
    unittest.main()
