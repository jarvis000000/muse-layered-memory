#!/usr/bin/env python3
"""Batch-3 contract tests: consistency + P1 hardening + evidence scan
exclusion. Temp homes only; no network, no real memory files."""
import hashlib
from source_text import read_source_concat
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, REPO / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


apply_mod = load("apply_b3", "space/tools/apply_write_queue.py")
audit_mod = load("audit_b3", "tools/memory_audit.py")
bootstrap = load("bootstrap_b3", "tools/bootstrap.py")
evidence = load("evidence_b3", "tools/evidence_log.py")

GUIDE_ZH = (REPO / "GUIDE.zh-CN.md").read_text(encoding="utf8")
GUIDE_EN = (REPO / "GUIDE.en.md").read_text(encoding="utf8")
README = (REPO / "README.md").read_text(encoding="utf8")
SKILL = (REPO / "skills/memory-management/SKILL.md").read_text(encoding="utf8")
ACTIONS = read_source_concat(REPO / "space/server/src/actions.ts", REPO / "space/server/src/actions", REPO / "space/server/src/domain")


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


class AgentsTemplateAlignmentTest(unittest.TestCase):
    """Item 1: GUIDE §2.2 template carries layered loading, evidence
    rule and navigation card; bootstrap reports each by name."""

    def test_guide_template_has_all_three(self):
        template = GUIDE_ZH.split("### 2.2")[1].split("### 2.3")[0]
        for marker in ["Layered loading, no duplicate indexing",
                       "never inline the evidence list",
                       "HARD RULE — load the skill first",
                       "navigation card",
                       "evidence_log.py append",
                       "evidence-card.json"]:
            self.assertIn(marker, template)

    def test_bootstrap_reports_missing_navigation_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "AGENTS.md").write_text(
                "layered memory\nLayered loading\n"
                "reports must give evidence 记好了\n"
                "side-chat-no-memory:v1\n", encoding="utf8")
            done, todo = bootstrap.inventory(home, None)
            self.assertTrue(any("逐层加载" in d for d in done), done)
            self.assertTrue(any("证据规则" in d for d in done), done)
            self.assertTrue(any("导航卡片" in t for t in todo), todo)
            # Adding the card rule clears exactly that to-do.
            (home / "AGENTS.md").write_text(
                (home / "AGENTS.md").read_text()
                + "attach a navigation card\n", encoding="utf8")
            done, todo = bootstrap.inventory(home, None)
            self.assertTrue(any("导航卡片" in d for d in done), done)
            self.assertFalse(any("导航卡片" in t for t in todo), todo)


class SlugNormalizationTest(unittest.TestCase):
    """Item 2: audit compares deployed skill slug-normalized."""

    REPO_TEXT = "space `<your-space-slug>` again <your-space-slug> end"

    def test_real_slug_and_placeholder_pass(self):
        self.assertTrue(audit_mod.skill_matches_repo(
            "space `ji-yi-guan-li` again ji-yi-guan-li end",
            self.REPO_TEXT))
        self.assertTrue(audit_mod.skill_matches_repo(
            self.REPO_TEXT, self.REPO_TEXT))

    def test_mixed_slugs_and_drift_fail(self):
        self.assertFalse(audit_mod.skill_matches_repo(
            "space `aaa` again bbb end", self.REPO_TEXT))
        self.assertFalse(audit_mod.skill_matches_repo(
            "space `ji-yi-guan-li` again ji-yi-guan-li changed",
            self.REPO_TEXT))


class DocsWordingTest(unittest.TestCase):
    """Item 3: unimplemented promises reworded to reality."""

    def test_no_three_way_merge_promise(self):
        self.assertNotIn("落盘冲突三方合并：不重叠自动合并", GUIDE_ZH)
        self.assertIn("冲突不覆盖、保留队列", GUIDE_ZH)
        self.assertIn("never three-way-merge", GUIDE_EN)

    def test_large_file_offset_limit_not_pagination(self):
        self.assertNotIn("大文件分页懒加载", GUIDE_ZH)
        self.assertIn("offset/limit", GUIDE_ZH)
        self.assertIn("offset/limit", ACTIONS)

    def test_refresh_auto_caller_explained(self):
        for text in (GUIDE_ZH, GUIDE_EN, README, SKILL, ACTIONS):
            self.assertNotIn("daily auto refresh force-flush", text)
            self.assertNotIn("每日 auto 强制落盘", text)
            self.assertNotIn("每日自动刷新强制落盘", text)
        self.assertIn("外部定时调用", GUIDE_ZH)
        self.assertIn("external scheduled caller", GUIDE_EN)


class ReceiptEvidenceTest(unittest.TestCase):
    """Item 4: whitelist/pending/hook receipts carry verifiable
    evidence; server validators reject forged bare ok."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        (self.home / "hooks/definitions").mkdir(parents=True)
        self.applier = apply_mod.Applier(self.home, False)

    def tearDown(self):
        self.tmp.cleanup()

    def test_apply_notes_carry_evidence(self):
        note = self.applier.apply({"kind": "whitelist-sync",
                                   "payloadJson": {"entries": [
                                       {"hash": "h1"}, {"hash": "h2"}]}})
        self.assertIn("restriction-whitelist.json", note)
        self.assertIn("entries=2", note)
        self.assertIn("新建", note)  # no old file existed
        note = self.applier.apply({"kind": "whitelist-sync",
                                   "payloadJson": {"entries": [
                                       {"hash": "h1"}]}})
        self.assertIn("entries=1", note)
        self.assertRegex(note, r"backups/[\w.-]+\.bak")
        note = self.applier.apply({"kind": "pending-mirror",
                                   "payloadJson": {"count": 2,
                                                   "ids": [3, 4]}})
        self.assertIn("pending-push.json", note)
        self.assertIn("count=2", note)
        self.assertIn("ids=2", note)
        hook = self.home / "hooks/definitions/memory-architecture-audit.json"
        hook.write_text(json.dumps(
            {"id": "memory-architecture-audit", "enabled": True}))
        note = self.applier.apply({"kind": "hook-toggle", "payloadJson": {
            "hookId": "memory-architecture-audit", "enabled": False}})
        self.assertIn(
            "hooks/definitions/memory-architecture-audit.json", note)
        self.assertIn("enabled=false", note)

    def test_server_validators_exist_and_reject_bare_ok(self):
        for marker in ["whitelistNoteOk", "pendingMirrorNoteOk",
                       "hookToggleNoteOk",
                       "restriction-whitelist.json",
                       "pending-push.json",
                       "hooks/definitions/${hookId}.json"]:
            self.assertIn(marker, ACTIONS)
        # Each validator requires payload cross-check + dry-run refusal.
        for fn in ["whitelistNoteOk", "pendingMirrorNoteOk",
                   "hookToggleNoteOk"]:
            body = ACTIONS.split(f"const {fn}")[1].split("};")[0]
            self.assertIn("dry-?run", body, fn)
            self.assertIn("payloadJson", body, fn)


class TokenAndThreatModelTest(unittest.TestCase):
    """Item 5: token via environment only, ops file mktemp 600,
    threat model documented."""

    def run_apply(self, argv, env_extra=None):
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_WRITE_QUEUE_TOKEN"}
        env.update(env_extra or {})
        return subprocess.run(
            [sys.executable,
             str(REPO / "space/tools/apply_write_queue.py"), *argv],
            input="[]", capture_output=True, text=True, env=env)

    def test_token_argv_rejected_env_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = self.run_apply(
                ["--batch", "t", "--token", "sekret", "--home", tmp])
            self.assertEqual(proc.returncode, 2)
            self.assertNotIn("sekret", proc.stdout)
            proc = self.run_apply(["--batch", "t", "--home", tmp])
            self.assertEqual(proc.returncode, 2)
            self.assertIn("MEMORY_WRITE_QUEUE_TOKEN", proc.stdout)
            proc = self.run_apply(
                ["--batch", "t", "--home", tmp],
                {"MEMORY_WRITE_QUEUE_TOKEN": "sekret"})
            self.assertEqual(proc.returncode, 0, proc.stdout)

    def test_dispatch_and_docs_pin_mktemp_600_and_threat_model(self):
        for text in (ACTIONS, GUIDE_ZH, GUIDE_EN):
            self.assertIn("mktemp", text)
            self.assertIn("chmod 600", text)
            self.assertIn("MEMORY_WRITE_QUEUE_TOKEN", text)
            self.assertNotIn("--token <token>", text)
        self.assertIn("信任边界", GUIDE_ZH)
        self.assertIn("trust boundary", GUIDE_EN)
        self.assertIn("trust boundary", SKILL)


class BaseHashGuardTest(unittest.TestCase):
    """Item 6: save/delete version checks."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "memory/topics").mkdir(parents=True)
        (self.home / "workspace/memory-tools").mkdir(parents=True)
        self.target = self.home / "memory/topics/a.md"
        self.target.write_text("old\n", encoding="utf8")
        self.applier = apply_mod.Applier(self.home, False)

    def tearDown(self):
        self.tmp.cleanup()

    def test_save_without_base_hash_refused_over_existing(self):
        for payload in [
                {"path": "~/memory/topics/a.md", "content": "new\n"},
                {"path": "~/memory/topics/a.md", "content": "new\n",
                 "baseHash": ""},
                {"path": "~/memory/topics/a.md", "content": "new\n",
                 "baseHash": "not-a-hash"}]:
            with self.assertRaises(apply_mod.OpError) as ctx:
                self.applier.apply({"kind": "save-file",
                                    "payloadJson": payload})
            self.assertEqual(ctx.exception.code, "conflict")
            self.assertEqual(self.target.read_text(), "old\n")

    def test_delete_version_check(self):
        for payload in [
                {"path": "~/memory/topics/a.md"},
                {"path": "~/memory/topics/a.md",
                 "baseHash": sha("other\n")}]:
            with self.assertRaises(apply_mod.OpError) as ctx:
                self.applier.apply({"kind": "delete-file",
                                    "payloadJson": payload})
            self.assertEqual(ctx.exception.code, "conflict")
            self.assertTrue(self.target.exists())
        note = self.applier.apply({"kind": "delete-file", "payloadJson": {
            "path": "~/memory/topics/a.md", "baseHash": sha("old\n")}})
        self.assertIn("backups/", note)
        self.assertFalse(self.target.exists())
        # Server enqueues the version it showed the owner, plus
        # any proven alt states inherited from a cancelled save,
        # via buildDeleteFileOp (payload shape incl. omitting
        # empty altBaseHashes is behavior-tested in the TS suite,
        # audit-round4-ts); here only the wiring is pinned.
        # Scoped to the deleteFile action body: an import-only
        # mention must not satisfy the wiring pin.
        start = ACTIONS.index("deleteFile: defineAction({")
        end = ACTIONS.index("defineAction({",
                             start + len("deleteFile: defineAction({"))
        self.assertIn("buildDeleteFileOp(", ACTIONS[start:end])
        # altBaseHashes are proven states only: a matching alt
        # deletes, a non-matching alt still conflicts and keeps
        # the file (never a third, unproven version).
        self.target.write_text("old\n")
        with self.assertRaises(apply_mod.OpError) as ctx:
            self.applier.apply({"kind": "delete-file", "payloadJson": {
                "path": "~/memory/topics/a.md",
                "baseHash": sha("other\n"),
                "altBaseHashes": [sha("third\n")]}})
        self.assertEqual(ctx.exception.code, "conflict")
        self.assertTrue(self.target.exists())
        note = self.applier.apply({"kind": "delete-file", "payloadJson": {
            "path": "~/memory/topics/a.md",
            "baseHash": sha("other\n"),
            "altBaseHashes": [sha("old\n")]}})
        self.assertIn("backups/", note)
        self.assertFalse(self.target.exists())


class AtomicWriteModeTest(unittest.TestCase):
    """Item 7: atomic writes preserve mode; new files are 600."""

    def test_apply_preserves_600_and_644(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "memory/topics").mkdir(parents=True)
            (home / "workspace/memory-tools").mkdir(parents=True)
            applier = apply_mod.Applier(home, False)
            for mode in (0o600, 0o644, 0o640):
                target = home / "memory/topics/a.md"
                target.write_text("old\n")
                target.chmod(mode)
                applier.apply({"kind": "save-file", "payloadJson": {
                    "path": "~/memory/topics/a.md", "content": "new\n",
                    "baseHash": sha("old\n")}})
                self.assertEqual(
                    stat.S_IMODE(target.stat().st_mode), mode)
                target.write_text("old\n")
                target.chmod(mode)
            applier.apply({"kind": "save-file", "payloadJson": {
                "path": "~/memory/topics/fresh.md", "content": "x\n",
                "baseHash": ""}})
            fresh = home / "memory/topics/fresh.md"
            self.assertEqual(stat.S_IMODE(fresh.stat().st_mode), 0o600)

    def test_evidence_append_preserves_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            evidence.append_evidence(home, "chat1234", "req", ["e1"])
            path = home / "memory/evidence-chat1234.md"
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            path.chmod(0o644)
            evidence.append_evidence(home, "chat1234", "req2", ["e2"])
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)


class SnapshotPermissionTest(unittest.TestCase):
    """Item 8: snapshot chmod 600 + audit check + gitignore guards."""

    def test_hook_chmods_and_audit_warns(self):
        hook = (REPO / "space/hooks/memory-snapshot-daily.sh") \
            .read_text(encoding="utf8")
        self.assertIn('chmod 600 "$TMP_SNAP"', hook)
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / "memory/topics").mkdir(parents=True)
            (home / "MEMORY.md").write_text("# index\n")
            tools = home / "workspace/memory-tools"
            tools.mkdir(parents=True)
            snap = tools / "memory-snapshot.json"
            snap.write_text(json.dumps(
                {"capturedAt": "2999-01-01T00:00:00Z"}))
            snap.chmod(0o644)
            warnings, _ = audit_mod.audit(home, None)
            self.assertTrue(
                any("snapshot permissions" in w for w in warnings),
                warnings)
            snap.chmod(0o600)
            warnings, _ = audit_mod.audit(home, None)
            self.assertFalse(
                any("snapshot permissions" in w for w in warnings),
                warnings)

    def test_gitignore_covers_runtime_state(self):
        ignore = (REPO / ".gitignore").read_text(encoding="utf8")
        for entry in ["memory-snapshot.json", "pending-push.json",
                      "restriction-whitelist.json", "backups/",
                      "*.bak"]:
            self.assertIn(entry, ignore)


class RetentionFloorTest(unittest.TestCase):
    """Item 9: keep/maxAgeDays floors + --dir confinement."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.dir = self.home / "workspace/memory-tools/backups"
        self.dir.mkdir(parents=True)
        for i in range(3):
            p = self.dir / f"a.md.2026122{i}-000000-00000{i}.pre-edit.bak"
            p.write_text("x")
            t = time.time() - i * 86400
            os.utime(p, (t, t))

    def tearDown(self):
        self.tmp.cleanup()

    def run_retention(self, *extra, config=None):
        if config is not None:
            cfg = self.home / "workspace/memory-tools/retention-config.json"
            cfg.write_text(json.dumps(config))
        env = {k: v for k, v in os.environ.items()
               if k != "MEMORY_RETENTION_ENABLED"}
        return subprocess.run(
            [sys.executable,
             str(REPO / "space/tools/backup_retention.py"),
             "--home", str(self.home), *extra],
            capture_output=True, text=True, env=env)

    def test_cli_floors_refuse_and_delete_nothing(self):
        for extra in [("--enable", "--keep", "-1"),
                      ("--enable", "--max-age-days", "0.5"),
                      ("--enable", "--max-age-days", "-3")]:
            proc = self.run_retention(*extra)
            self.assertEqual(proc.returncode, 2, proc.stdout)
            self.assertIn("error", json.loads(proc.stdout))
            self.assertEqual(len(list(self.dir.iterdir())), 3)

    def test_cli_explicit_zero_refuses_not_fallback(self):
        # Absent flags fall back to config/defaults and run fine...
        config = {"enabled": True, "keep": 5, "maxAgeDays": 30}
        proc = self.run_retention(config=config)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        # ...but an explicit --keep 0 / --max-age-days 0 is below the
        # floor: exit 2 per contract, never a silent fallback to the
        # valid config values, and nothing is deleted.
        for extra in [("--enable", "--keep", "0"),
                      ("--enable", "--max-age-days", "0"),
                      ("--enable", "--max-age-days", "0.0")]:
            proc = self.run_retention(*extra, config=config)
            self.assertEqual(proc.returncode, 2, (extra, proc.stdout))
            self.assertIn("error", json.loads(proc.stdout))
            self.assertEqual(len(list(self.dir.iterdir())), 3)
        # Explicit zero also refuses with no config at all (it must
        # not fall back to the keep=5 / maxAgeDays=30 defaults).
        (self.home / "workspace/memory-tools/retention-config.json") \
            .unlink()
        for extra in [("--enable", "--keep", "0"),
                      ("--enable", "--max-age-days", "0")]:
            proc = self.run_retention(*extra)
            self.assertEqual(proc.returncode, 2, (extra, proc.stdout))
            self.assertEqual(len(list(self.dir.iterdir())), 3)

    def test_config_floors_refuse(self):
        for config in [{"enabled": True, "keep": 0, "maxAgeDays": 30},
                       {"enabled": True, "keep": 5, "maxAgeDays": 0},
                       {"enabled": True, "keep": True, "maxAgeDays": 30},
                       {"enabled": True, "keep": 5,
                        "maxAgeDays": False}]:
            proc = self.run_retention(config=config)
            self.assertEqual(proc.returncode, 2, (config, proc.stdout))
            self.assertEqual(len(list(self.dir.iterdir())), 3)

    def test_dir_outside_backups_refused(self):
        outside = Path(self.tmp.name) / "elsewhere"
        outside.mkdir()
        victim = outside / "a.md.20200101-000000.pre-edit.bak"
        victim.write_text("x")
        proc = self.run_retention("--enable", "--dir", str(outside))
        self.assertEqual(proc.returncode, 2, proc.stdout)
        self.assertTrue(victim.exists())
        # Subdirectory of backups is allowed.
        sub = self.dir / "sub"
        sub.mkdir()
        proc = self.run_retention("--dry-run", "--dir", str(sub))
        self.assertEqual(proc.returncode, 0, proc.stdout)


class EvidenceScanExclusionTest(unittest.TestCase):
    """Item 10: evidence logs excluded from both scans; stale locks
    cleaned by evidence cleanup."""

    def test_source_pins(self):
        hook = (REPO / "space/hooks/side-chat-memory-daily-cleanup.sh") \
            .read_text(encoding="utf8")
        self.assertIn("is_evidence_rel", hook)
        # JS side is the Unicode twin of Python [\w-]:
        # [\p{L}\p{N}\p{M}_-] with the u flag (evidence-中文.md
        # excluded from the restriction scan too).
        path_policy=(REPO/"space/server/src/pathPolicy.ts").read_text(encoding="utf8")
        self.assertIn(r"evidence-[\p{L}\p{N}\p{M}_-]+\.md$/u", path_policy)

    def test_cleanup_removes_stale_locks_keeps_live(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            mem = home / "memory"
            mem.mkdir()
            # Orphan lock (no evidence file): removed.
            (mem / ".evidence-gone1234.lock").write_text("")
            # Fresh lock of a live evidence file: kept.
            (mem / "evidence-live1234.md").write_text("# 记忆证据\n")
            (mem / ".evidence-live1234.lock").write_text("")
            # Old lock of a live file: removed by age.
            (mem / "evidence-old12345.md").write_text("# 记忆证据\n")
            old_lock = mem / ".evidence-old12345.lock"
            old_lock.write_text("")
            t = time.time() - 30 * 86400
            os.utime(old_lock, (t, t))
            out = evidence.cleanup_evidence(home, days=7)
            self.assertIn("~/memory/.evidence-gone1234.lock",
                          out["locksDeleted"])
            self.assertIn("~/memory/.evidence-old12345.lock",
                          out["locksDeleted"])
            self.assertTrue((mem / ".evidence-live1234.lock").exists())
            self.assertFalse((mem / ".evidence-gone1234.lock").exists())
            # Dry-run reports but deletes nothing.
            (mem / ".evidence-gone5678.lock").write_text("")
            out = evidence.cleanup_evidence(home, days=7, dry_run=True)
            self.assertIn("~/memory/.evidence-gone5678.lock",
                          out["locksDeleted"])
            self.assertTrue((mem / ".evidence-gone5678.lock").exists())


if __name__ == "__main__":
    unittest.main()
