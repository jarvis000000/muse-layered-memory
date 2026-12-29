#!/usr/bin/env python3
"""Archive-mode update model tests: deploy stamp vs remote main.

Ordinary users have no local clone; check_update.py compares the
scheme-version.json deploy stamp against remote main (git
ls-remote, GitHub API when git is missing), and bootstrap treats
the stamp as the version record with the clone optional.
Temp dirs only; subprocess and urlopen are mocked, no network.
"""
import importlib.util
import os
import json
import re
from datetime import datetime, timezone
import tempfile
import unittest
import subprocess
import sys
import urllib.error
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
REPO = TESTS.parent.parent

LOCAL_SHA = "a" * 40
REMOTE_SHA = "b" * 40


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


check_update = load("check_update_archive", REPO / "tools" / "check_update.py")
bootstrap = load("bootstrap_archive", REPO / "tools" / "bootstrap.py")


def write_stamp(path, commit=LOCAL_SHA, **overrides):
    stamp = {"version": 1, "commit": commit,
             "deployedAt": "2026-12-26T00:00:00+08:00",
             "source": "archive"}
    stamp.update(overrides)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(stamp), encoding="utf-8")
    return stamp


class FakeProc:
    """subprocess.Popen stand-in with real pipes (git_run now
    captures bounded output via select on the pipe fds)."""

    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = self._pipe(stdout)
        self.stderr = self._pipe(stderr)

    @staticmethod
    def _pipe(text):
        read_fd, write_fd = os.pipe()
        os.write(write_fd, text.encode("utf8"))
        os.close(write_fd)
        return os.fdopen(read_fd, "rb")

    def kill(self):
        pass

    def wait(self, timeout=None):
        return self.returncode


def ls_remote_run(remote=REMOTE_SHA):
    """subprocess.Popen stand-in answering only git ls-remote."""
    def run(cmd, **kwargs):
        assert cmd[0] == "git" and cmd[1] == "ls-remote", cmd
        # The hook must never hang on a credential prompt.
        assert kwargs["env"]["GIT_TERMINAL_PROMPT"] == "0"
        return FakeProc(0, f"{remote}\trefs/heads/main\n")
    return run


class ArchiveCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.absent_clone = root / "no-clone"
        self.stamp = root / "memory-tools" / "scheme-version.json"

    def tearDown(self):
        self.tmp.cleanup()

    def check(self, run):
        with mock.patch.object(check_update.subprocess, "Popen", run):
            return check_update.check(self.absent_clone,
                                      stamp_path=self.stamp)

    def test_stamp_equal_remote_no_update(self):
        write_stamp(self.stamp, commit=REMOTE_SHA)
        out = self.check(ls_remote_run())
        self.assertEqual(out["mode"], "archive")
        self.assertEqual(out["status"], "up_to_date")
        self.assertEqual(out["local"], REMOTE_SHA)
        self.assertEqual(out["remote"], REMOTE_SHA)
        self.assertFalse(out["update_available"])
        self.assertFalse(out["diverged"])
        self.assertFalse(out["clone_exists"])
        self.assertFalse(out["needs_clone"])
        self.assertFalse(out["needs_deploy_stamp"])
        self.assertFalse(out["inconclusive"])

    def test_stamp_differs_remote_update_never_diverged(self):
        write_stamp(self.stamp, commit=LOCAL_SHA)
        out = self.check(ls_remote_run())
        self.assertEqual(out["mode"], "archive")
        self.assertEqual(out["status"], "update_available")
        self.assertTrue(out["update_available"])
        self.assertFalse(out["diverged"])
        self.assertEqual(out["local"], LOCAL_SHA)
        self.assertEqual(out["remote"], REMOTE_SHA)
        self.assertFalse(out["inconclusive"])

    def test_stamp_abbreviated_sha_still_matches(self):
        write_stamp(self.stamp, commit=REMOTE_SHA[:12])
        out = self.check(ls_remote_run())
        self.assertFalse(out["update_available"])
        self.assertEqual(out["status"], "up_to_date")

    def test_missing_stamp_needs_deploy_stamp_not_update(self):
        out = self.check(ls_remote_run())
        self.assertEqual(out["mode"], "archive")
        self.assertEqual(out["status"], "needs_deploy_stamp")
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertFalse(out["needs_clone"])
        self.assertIsNone(out["local"])
        # Remote still reported for the caller's message.
        self.assertEqual(out["remote"], REMOTE_SHA)

    def test_invalid_stamp_needs_deploy_stamp(self):
        self.stamp.parent.mkdir(parents=True)
        self.stamp.write_text('{"version": 1, "commit": "nope"}',
                              encoding="utf-8")
        out = self.check(ls_remote_run())
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertFalse(out["update_available"])

    def test_no_network_inconclusive_no_update(self):
        write_stamp(self.stamp)
        def run(cmd, **kwargs):
            return FakeProc(128, "", "fatal: unable to access: "
                                     "Could not resolve host")
        # git present but failing: no silent API transport switch.
        with mock.patch.object(check_update, "github_api_main",
                               side_effect=AssertionError("API used")):
            out = self.check(run)
        self.assertTrue(out["inconclusive"])
        self.assertEqual(out["status"], "inconclusive")
        self.assertFalse(out["update_available"])
        self.assertFalse(out["needs_deploy_stamp"])
        self.assertEqual(out["local"], LOCAL_SHA)
        self.assertIsNone(out["remote"])

    def test_missing_stamp_and_no_network_still_needs_stamp(self):
        def run(cmd, **kwargs):
            return FakeProc(128, "", "fatal: network unreachable")
        out = self.check(run)
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertIsNone(out["remote"])

    def test_no_git_falls_back_to_github_api(self):
        write_stamp(self.stamp, commit=LOCAL_SHA)
        def run(cmd, **kwargs):
            raise FileNotFoundError("git")
        body = json.dumps(
            {"object": {"sha": REMOTE_SHA}}).encode("utf-8")

        class Resp:
            def __enter__(self):
                return self
            def __exit__(self, *exc):
                return False
            def read(self, size=-1):
                return body if size < 0 else body[:size]

        seen = {}
        def urlopen(req, timeout=None):
            seen["url"] = req.full_url
            seen["auth"] = req.get_header("Authorization")
            return Resp()

        with mock.patch.object(check_update.urllib.request,
                               "urlopen", urlopen):
            out = self.check(run)
        self.assertTrue(out["update_available"])
        self.assertEqual(out["remote"], REMOTE_SHA)
        self.assertIn("api.github.com", seen["url"])
        self.assertIsNone(seen["auth"])  # public repo, no account

    def test_no_git_and_api_down_inconclusive(self):
        write_stamp(self.stamp)
        def run(cmd, **kwargs):
            raise FileNotFoundError("git")
        def urlopen(req, timeout=None):
            raise urllib.error.URLError("no network")
        with mock.patch.object(check_update.urllib.request,
                               "urlopen", urlopen):
            out = self.check(run)
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertIn("git executable not found", out["error"])

    def test_clone_present_reports_clone_mode(self):
        clone = Path(self.tmp.name) / "clone"
        (clone / ".git").mkdir(parents=True)
        def run(cmd, **kwargs):
            # Simplified model: HEAD vs fresh ls-remote, no fetch,
            # no ancestry check.
            if cmd[1:3] == ["rev-parse", "HEAD"]:
                return FakeProc(0, LOCAL_SHA + "\n")
            if cmd[1] == "ls-remote":
                return FakeProc(0, LOCAL_SHA + "\trefs/heads/main\n")
            raise AssertionError(cmd)
        with mock.patch.object(check_update.subprocess, "Popen", run):
            out = check_update.check(clone, stamp_path=self.stamp)
        self.assertEqual(out["mode"], "clone")
        self.assertTrue(out["clone_exists"])
        self.assertFalse(out["needs_deploy_stamp"])
        self.assertEqual(out["status"], "up_to_date")


class BrokenGitFallbackTest(unittest.TestCase):
    """A broken .git must not hijack the mode or idle a valid stamp."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.clone = root / "clone"
        (self.clone / ".git").mkdir(parents=True)  # empty, corrupt
        self.stamp = root / "memory-tools" / "scheme-version.json"

    def tearDown(self):
        self.tmp.cleanup()

    def run_check(self, remote=REMOTE_SHA):
        def run(cmd, **kwargs):
            if cmd[1:3] == ["rev-parse", "HEAD"]:
                return FakeProc(128, "", "fatal: not a git repository")
            if cmd[1] == "ls-remote":
                return FakeProc(0, f"{remote}\trefs/heads/main\n")
            raise AssertionError(cmd)
        with mock.patch.object(check_update.subprocess, "Popen", run):
            return check_update.check(self.clone, stamp_path=self.stamp)

    def test_broken_git_falls_back_to_stamp_up_to_date(self):
        write_stamp(self.stamp, commit=REMOTE_SHA)
        out = self.run_check()
        self.assertEqual(out["mode"], "archive")
        self.assertEqual(out["status"], "up_to_date")
        self.assertFalse(out["update_available"])
        self.assertFalse(out["inconclusive"])
        self.assertEqual(out["local"], REMOTE_SHA)
        self.assertIn("broken .git", out["error"])
        self.assertIn("fell back to deploy stamp", out["error"])

    def test_broken_git_falls_back_to_stamp_update(self):
        write_stamp(self.stamp, commit=LOCAL_SHA)
        out = self.run_check()
        self.assertEqual(out["mode"], "archive")
        self.assertTrue(out["update_available"])
        self.assertEqual(out["local"], LOCAL_SHA)
        self.assertIn("broken .git", out["error"])

    def test_broken_git_without_stamp_needs_stamp_explained(self):
        out = self.run_check()
        self.assertEqual(out["mode"], "archive")
        self.assertTrue(out["needs_deploy_stamp"])
        self.assertTrue(out["inconclusive"])
        self.assertFalse(out["update_available"])
        self.assertIn("broken .git", out["error"])
        self.assertIn("deploy stamp missing", out["error"])

    def test_garbage_head_output_falls_back(self):
        write_stamp(self.stamp, commit=REMOTE_SHA)
        def run(cmd, **kwargs):
            if cmd[1:3] == ["rev-parse", "HEAD"]:
                return FakeProc(0, "HEAD\n")  # unborn/garbage
            return FakeProc(0, f"{REMOTE_SHA}\trefs/heads/main\n")
        with mock.patch.object(check_update.subprocess, "Popen", run):
            out = check_update.check(self.clone, stamp_path=self.stamp)
        self.assertEqual(out["mode"], "archive")
        self.assertEqual(out["status"], "up_to_date")

    def test_version_not_1_rejected_even_legacy_commit_sha(self):
        for version in (2, 0, True, False, 1.5, 2.0):
            for stamp in (
                    {"version": version, "commit": LOCAL_SHA,
                     "deployedAt": "2026-12-26T00:00:00+08:00",
                     "source": "archive"},
                    {"version": version, "commitSha": LOCAL_SHA,
                     "deployedAt": "2026-12-26T00:00:00+08:00"}):
                for mod in (check_update, bootstrap):
                    normalized, _err = mod.normalize_stamp(dict(stamp))
                    self.assertIsNone(normalized, (version, stamp, mod))



class StampParityAndBootstrapGitdirTest(unittest.TestCase):
    """Round: TS/Python stamp verdicts must not drift, and
    bootstrap must inventory worktree/separate-git-dir repos
    (the _bounded_text tuple crash) without hanging on FIFOs."""

    def _stamp(self, **over):
        stamp = {"version": 1, "commit": LOCAL_SHA,
                 "deployedAt": "2026-12-26T00:00:00+08:00",
                 "source": "archive"}
        stamp.update(over)
        return stamp

    def test_version_1_0_is_json_number_1(self):
        # JS JSON.parse cannot tell 1.0 from 1; Python accepts
        # exactly 1.0 so About and update check agree.
        for mod in (check_update, bootstrap):
            normalized, _err = mod.normalize_stamp(
                self._stamp(version=1.0))
            self.assertIsNotNone(normalized, mod)
            self.assertEqual(normalized["version"], 1)

    def test_deployed_at_strict_grammar_both_modules(self):
        bad = [" 2026-12-26T00:00:00+08:00",
               "2026-12-26T00:00:00+08:00 ",
               "2026-12-26T00:00:00+99:99",
               "2026-12-26T00:00:00+24:00",
               "2026-12-26T00:00:00+23:59:60",
               "20261226T000000+08:00",
               "2026-12-26X00:00:00+08:00",
               "2026-W52-6T00:00:00+08:00",
               "2026-12-26T00:00:00+0800:00",
               "2026-02-30T00:00:00+08:00",
               # Trailing newline ($ + match accepted it),
               # non-ASCII digits (\d accepted them), year 0.
               "2026-12-26T00:00:00Z\n",
               "\u0662\u0660\u0662\u0666-\u0661\u0662-"
               "\u0662\u0666T\u0660\u0660:\u0660\u0660:"
               "\u0660\u0660Z",
               "0000-01-01T00:00:00Z"]
        good = ["2026-12-26T00:00:00+08:00",
                "2026-12-26 00:00+0800",
                "2026-12-26T00:00:00.123456789Z",
                "2026-12-26T00:00:00+23:59",
                "2026-12-26T00:00:00 +08:00",
                # Years < 100 are literal (TS Date.UTC used to
                # map them to 19xx and reject).
                "0099-01-01T00:00:00Z",
                "0001-01-01T00:00:00Z"]
        for mod in (check_update, bootstrap):
            for deployed_at in bad:
                normalized, _err = mod.normalize_stamp(
                    self._stamp(deployedAt=deployed_at))
                self.assertIsNone(normalized, (mod, deployed_at))
            for deployed_at in good:
                normalized, _err = mod.normalize_stamp(
                    self._stamp(deployedAt=deployed_at))
                self.assertIsNotNone(normalized, (mod, deployed_at))

    def test_commit_trailing_newline_rejected(self):
        # SHA grammar is fullmatch on both sides: a trailing
        # newline commit falls back to commitSha/version and,
        # with neither present, is rejected — never accepted
        # as the SHA itself.
        for mod in (check_update, bootstrap):
            normalized, _err = mod.normalize_stamp(
                self._stamp(commit=LOCAL_SHA + "\n"))
            self.assertIsNone(normalized, mod)
            normalized, _err = mod.normalize_stamp(self._stamp(
                commit=LOCAL_SHA + "\n", commitSha=LOCAL_SHA))
            self.assertIsNotNone(normalized, mod)
            self.assertEqual(normalized["commit"], LOCAL_SHA)

    def test_repo_dir_empty_rejected(self):
        for mod in (check_update, bootstrap):
            for repo_dir in ("", "   "):
                normalized, _err = mod.normalize_stamp(
                    self._stamp(repoDir=repo_dir))
                self.assertIsNone(normalized, (mod, repo_dir))

    def _gitdir(self, root, head="ref: refs/heads/main\n",
                objects=True, refs=True, backlink=None,
                commondir=None):
        target = root / "real.git"
        target.mkdir(parents=True)
        if head is not None:
            (target / "HEAD").write_text(head)
        if objects:
            (target / "objects").mkdir()
        if refs:
            (target / "refs").mkdir()
        if backlink is not None:
            (target / "gitdir").write_text(backlink)
        if commondir is not None:
            (target / "commondir").write_text(commondir)
        repo = root / "repo"
        repo.mkdir()
        (repo / ".git").write_text(f"gitdir: {target}\n")
        return repo, target

    def test_bootstrap_worktree_gitdir_ok(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            repo, target = self._gitdir(
                root, backlink=str(root / "repo/.git") + "\n")
            self.assertTrue(bootstrap._git_dir_ok(repo))
            # inventory() must not crash on the .git file either.
            home = root / "home"
            home.mkdir()
            done, todo = bootstrap.inventory(home, repo)
            self.assertTrue(any("仓库克隆存在" in d for d in done),
                            (done, todo))

    def test_bootstrap_gitdir_structural_rejects(self):
        cases = [
            {"head": None},
            {"head": "garbage\n"},
            {"objects": False},
            {"refs": False},
            {"backlink": "/somewhere/else/.git\n"},
            {"commondir": "../missing-common\n"},
        ]
        for kwargs in cases:
            with tempfile.TemporaryDirectory() as td:
                repo, _target = self._gitdir(Path(td), **kwargs)
                self.assertFalse(bootstrap._git_dir_ok(repo), kwargs)

    def test_bootstrap_gitdir_fifo_head_no_hang(self):
        if not hasattr(os, "mkfifo"):
            self.skipTest("no mkfifo")
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            repo, target = self._gitdir(root, head=None)
            os.mkfifo(target / "HEAD")
            # O_NONBLOCK: returns False instead of blocking.
            self.assertFalse(bootstrap._git_dir_ok(repo))

    def test_bootstrap_commondir_layout_ok(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            common = root / "common.git"
            (common / "objects").mkdir(parents=True)
            (common / "refs").mkdir()
            repo, _target = self._gitdir(
                root, objects=False, refs=False,
                commondir=str(common) + "\n")
            self.assertTrue(bootstrap._git_dir_ok(repo))

class BootstrapStampTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        home = self.home
        (home / "memory" / "topics").mkdir(parents=True)
        (home / "MEMORY.md").write_text("# index\n", encoding="utf-8")
        (home / "AGENTS.md").write_text(
            "layered memory 分层记忆\nLayered loading\n"
            "reports must give evidence 记好了\n"
            "attach a navigation card\n"
            "HARD RULE load the skill first\n"
            "praise memory\n" "side-chat-no-memory:v1\n",
            encoding="utf-8")
        skill = home / "workspace/custom-skills/memory-management"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("# skill\n", encoding="utf-8")
        tools = home / "workspace/memory-tools"
        tools.mkdir(parents=True)
        for tool in bootstrap.TOOLS:
            (tools / tool).write_text("# tool\n", encoding="utf-8")
            (tools / tool).chmod(0o444)
        (tools / "memory-snapshot.json").write_text(json.dumps({
            "files": [{"path": "~/MEMORY.md"}], "memoryChars": 10,
            "capturedAt": datetime.now(timezone.utc).isoformat(),
        }), encoding="utf-8")
        (tools / "memory-snapshot.json").chmod(0o600)
        definitions = home / "hooks" / "definitions"
        definitions.mkdir(parents=True)
        expected = {
            "side-chat-memory-daily-cleanup": (3600, 300),
            "memory-architecture-audit": (3600, 300),
            "memory-pending-push-watch": (60, 120),
            "memory-snapshot-daily": (3600, 600),
            "memory-repo-update-check": (3600, 600)}
        guide = (REPO / "GUIDE.zh-CN.md").read_text(encoding="utf8")
        for hook_id in bootstrap.HOOK_IDS:
            poll, timeout = expected[hook_id]
            prompt = re.search(
                rf"`{hook_id}`：\n\n```text\n(.*?)\n```",
                guide, re.S).group(1)
            (definitions / f"{hook_id}.json").write_text(
                json.dumps({
                    "id": hook_id, "enabled": True,
                    "script_path": f"~/hooks/scripts/{hook_id}.sh",
                    "prompt": prompt,
                    "poll_interval_secs": poll,
                    "script_timeout_secs": timeout,
                    "delivery": [{"surface": "main"}]}),
                encoding="utf-8")
        scripts = home / "hooks" / "scripts"
        scripts.mkdir(parents=True)
        for hook_id in bootstrap.HOOK_IDS:
            (scripts / f"{hook_id}.sh").write_text(
                "#!/bin/sh\n", encoding="utf-8")
            (scripts / f"{hook_id}.sh").chmod(0o444)
        # Bootstrap inventory additions: actual slug dir + tools
        # copies, guard files, scheme topic files (praise-memory
        # absent is the correct default).
        slug_tools = home / "workspace/ts-spaces/memory-manager/tools"
        slug_tools.mkdir(parents=True)
        for tool in ("collect_memory_snapshot.py",
                     "backup_retention.py", "apply_write_queue.py"):
            (slug_tools / tool).write_text("# copy\n", encoding="utf-8")
        guard = home / "workspace/side-chat-memory-guard"
        guard.mkdir(parents=True)
        (guard / "README.md").write_text("# guard\n", encoding="utf-8")
        (guard / "authorized-hashes.txt").write_text(
            "abc\n", encoding="utf-8")
        for topic in ("memory-architecture.md",
                      "side-chat-no-memory.md"):
            (home / "memory/topics" / topic).write_text(
                "# topic\n", encoding="utf-8")
        self.absent_repo = Path(self.tmp.name) / "no-clone"

    def tearDown(self):
        self.tmp.cleanup()

    def test_no_clone_with_stamp_all_green(self):
        write_stamp(self.home / bootstrap.STAMP_REL)
        done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertEqual(todo, [])
        self.assertTrue(any("版本戳" in item for item in done), done)
        self.assertTrue(any("无本地克隆" in item for item in done), done)

    def test_no_stamp_todo_is_stamp_not_clone(self):
        done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertEqual(len(todo), 1, todo)
        self.assertIn("scheme-version.json", todo[0])
        self.assertIn("needs_deploy_stamp", todo[0])
        self.assertFalse(any("克隆方案仓库" in item for item in todo))

    def test_non_object_hook_definition_todo_not_crash(self):
        write_stamp(self.home / bootstrap.STAMP_REL)
        definition = (self.home
                      / "hooks/definitions/memory-snapshot-daily.json")
        for payload in ('["enabled"]', '"enabled"', "42", "null",
                        "{broken"):
            definition.write_text(payload, encoding="utf-8")
            _done, todo = bootstrap.inventory(self.home,
                                              self.absent_repo)
            self.assertTrue(
                any("memory-snapshot-daily" in item for item in todo),
                (payload, todo))

    def test_disabled_hook_and_missing_script_todo(self):
        write_stamp(self.home / bootstrap.STAMP_REL)
        definition = (self.home
                      / "hooks/definitions/memory-snapshot-daily.json")
        definition.write_text(json.dumps({"enabled": False}),
                              encoding="utf-8")
        _done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertTrue(any("memory-snapshot-daily" in item
                            and "未启用" in item for item in todo), todo)
        definition.write_text(json.dumps({
            "id": "memory-snapshot-daily", "enabled": True,
            "script_path": "~/hooks/scripts/memory-snapshot-daily.sh",
            "prompt": re.search(r"`memory-snapshot-daily`：\n\n```text\n(.*?)\n```", (REPO / "GUIDE.zh-CN.md").read_text(encoding="utf8"), re.S).group(1),
            "poll_interval_secs": 3600, "script_timeout_secs": 600,
            "delivery": [{"surface": "main"}]}), encoding="utf-8")
        (self.home / "hooks/scripts/memory-snapshot-daily.sh").unlink()
        _done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertTrue(any("memory-snapshot-daily" in item
                            for item in todo), todo)

    def test_tool_syntax_empty_and_writable_todo(self):
        write_stamp(self.home / bootstrap.STAMP_REL)
        tool = self.home / "workspace/memory-tools/evidence_log.py"
        for content, mode, needle in (
                ("def broken(:\n", 0o444, "语法错误"),
                ("", 0o444, "为空"),
                ("# tool\n", 0o644, "chmod 444")):
            tool.chmod(0o644)
            tool.write_text(content, encoding="utf-8")
            tool.chmod(mode)
            _done, todo = bootstrap.inventory(self.home,
                                              self.absent_repo)
            self.assertTrue(
                any("evidence_log.py" in item and needle in item
                    for item in todo), (content, mode, todo))

    def test_skill_slug_placeholder_unreplaced_todo(self):
        write_stamp(self.home / bootstrap.STAMP_REL)
        skill = (self.home
                 / "workspace/custom-skills/memory-management/SKILL.md")
        skill.write_text("space `<your-space-slug>`\n", encoding="utf-8")
        _done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertTrue(any("skill" in item and "占位" in item
                            for item in todo), todo)

    def test_missing_praise_rule_is_todo(self):
        # Negative assertion: without the praise-memory rule in
        # AGENTS.md bootstrap must report it, not all-green.
        write_stamp(self.home / bootstrap.STAMP_REL)
        agents = self.home / "AGENTS.md"
        agents.write_text(
            agents.read_text(encoding="utf-8").replace(
                "praise memory\n", ""),
            encoding="utf-8")
        _done, todo = bootstrap.inventory(self.home, self.absent_repo)
        self.assertTrue(any("夸奖记忆" in item for item in todo), todo)

    def test_symlinked_memory_tools_parent_is_todo_not_done(self):
        # Pinned reads: tools/snapshot/stamp under a symlinked
        # memory-tools parent inventory as to-dos even when the
        # outside copies are perfect (no static-check-then-read
        # window for a parent swap to redirect).
        write_stamp(self.home / bootstrap.STAMP_REL)
        tools = self.home / "workspace/memory-tools"
        outside = Path(self.tmp.name) / "outside-tools"
        tools.rename(outside)
        tools.symlink_to(outside, target_is_directory=True)
        done, todo = bootstrap.inventory(self.home,
                                         self.absent_repo)
        self.assertTrue(
            any("evidence_log.py" in item
                and "符号链接" in item for item in todo), todo)
        self.assertTrue(any("快照" in item for item in todo),
                        todo)
        self.assertTrue(
            any("scheme-version.json" in item for item in todo),
            todo)
        self.assertFalse(
            any("工具脚本" in item for item in done), done)

    def test_clone_present_still_needs_stamp(self):
        repo = Path(self.tmp.name) / "clone"
        (repo / ".git").mkdir(parents=True)
        done, todo = bootstrap.inventory(self.home, repo)
        self.assertEqual(len(todo), 1, todo)
        self.assertIn("scheme-version.json", todo[0])
        self.assertTrue(any("仓库克隆存在" in item for item in done), done)


class StampAcceptanceTest(unittest.TestCase):
    """check_update/bootstrap read_stamp: regular file only,
    no symlink, <=64KiB — FIFO/symlink/oversize never opened."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.stamp = self.home / bootstrap.STAMP_REL
        self.stamp.parent.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def read_both(self):
        cu, cu_err = check_update.read_stamp(self.stamp)
        bs, bs_err = bootstrap.read_stamp(self.home)
        return (cu, cu_err), (bs, bs_err)

    def test_regular_stamp_reads(self):
        write_stamp(self.stamp)
        (cu, _), (bs, _) = self.read_both()
        self.assertEqual(cu["commit"], LOCAL_SHA)
        self.assertEqual(bs["commit"], LOCAL_SHA)

    def test_symlink_stamp_rejected_not_followed(self):
        target = Path(self.tmp.name) / "elsewhere.json"
        write_stamp(target)
        self.stamp.symlink_to(target)
        (cu, cu_err), (bs, bs_err) = self.read_both()
        self.assertIsNone(cu, cu_err)
        self.assertIsNone(bs, bs_err)
        self.assertIn("regular single-link file", cu_err)
        self.assertIn("regular single-link file", bs_err)

    def test_parent_symlink_stamp_rejected_both(self):
        # A symlinked workspace/memory-tools parent must not let
        # an outside stamp pass: check_update used to follow it
        # (final-component O_NOFOLLOW only), bootstrap refused.
        outside = Path(self.tmp.name) / "outside-tools"
        outside.mkdir()
        write_stamp(outside / "scheme-version.json")
        self.stamp.parent.rmdir()
        self.stamp.parent.symlink_to(outside,
                                     target_is_directory=True)
        (cu, cu_err), (bs, bs_err) = self.read_both()
        self.assertIsNone(cu, cu_err)
        self.assertIn("parent directory is a symlink", cu_err)
        self.assertIsNone(bs, bs_err)
        self.assertIn("parent directory is a symlink", bs_err)

    def test_fifo_stamp_rejected_without_blocking(self):
        # Subprocess with timeout: a regression that open()s the
        # FIFO must fail this test, not hang the whole suite.
        os.mkfifo(self.stamp)
        code = "\n".join([
            "import importlib.util",
            "from pathlib import Path",
            "def load(n, p):",
            "    s = importlib.util.spec_from_file_location(n, p)",
            "    m = importlib.util.module_from_spec(s)",
            "    s.loader.exec_module(m)",
            "    return m",
            f"cu = load('cu', {str(REPO / 'tools' / 'check_update.py')!r})",
            f"bs = load('bs', {str(REPO / 'tools' / 'bootstrap.py')!r})",
            f"print(cu.read_stamp(Path({str(self.stamp)!r}))[0],"
            f" bs.read_stamp(Path({str(self.home)!r}))[0])",
        ])
        out = subprocess.run([sys.executable, "-c", code],
                             capture_output=True, text=True, timeout=10)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout.strip(), "None None")

    def test_invalid_utf8_stamp_rejected_not_raised(self):
        self.stamp.write_bytes(b"{\xff\xfe invalid utf-8")
        (cu, cu_err), (bs, bs_err) = self.read_both()
        self.assertIsNone(cu)
        self.assertIsNone(bs)
        self.assertIn("not valid JSON", cu_err)
        self.assertIn("not valid JSON", bs_err)
        # check_update must surface needs_deploy_stamp, not silent
        # inconclusive; bootstrap inventory must not traceback.
        with mock.patch.object(check_update, "remote_main",
                               return_value=(REMOTE_SHA, "")):
            result = check_update._check_archive(self.stamp)
        self.assertTrue(result["needs_deploy_stamp"], result)

    def test_oversize_and_directory_stamp_rejected(self):
        write_stamp(self.stamp, padding="x" * (70 * 1024))
        (cu, _), (bs, _) = self.read_both()
        self.assertIsNone(cu)
        self.assertIsNone(bs)
        self.stamp.unlink()
        self.stamp.mkdir()
        (cu, _), (bs, _) = self.read_both()
        self.assertIsNone(cu)
        self.assertIsNone(bs)

    def test_dotdot_stamp_path_rejected(self):
        # A ".." component would let the fd-walked chain escape
        # the base it was checked against; refused outright,
        # in home-relative and standard-layout spellings alike.
        write_stamp(self.stamp)
        for bad in (
                self.home / "workspace" / ".." / "workspace"
                / "memory-tools" / "scheme-version.json",
                Path(self.tmp.name) / "x" / ".." / "home"
                / "workspace" / "memory-tools"
                / "scheme-version.json"):
            cu, cu_err = check_update.read_stamp(bad)
            self.assertIsNone(cu, bad)
            self.assertIn("..", cu_err)

    def test_nonstandard_parent_symlink_rejected(self):
        # Non-standard stamp location outside home: the parent
        # directory is fd-walked too — a symlinked parent must
        # not redirect the stamp read (previously only the
        # final component was O_NOFOLLOW).
        real = Path(self.tmp.name) / "real-dir"
        real.mkdir()
        write_stamp(real / "stamp.json")
        link = Path(self.tmp.name) / "link-dir"
        link.symlink_to(real, target_is_directory=True)
        cu, cu_err = check_update.read_stamp(link / "stamp.json")
        self.assertIsNone(cu)
        self.assertIn("parent directory is a symlink", cu_err)
        # The same stamp through a real parent reads fine.
        cu, cu_err = check_update.read_stamp(real / "stamp.json")
        self.assertEqual(cu["commit"], LOCAL_SHA, cu_err)

    def test_worktree_clone_is_clone_mode(self):
        # Linked worktree (.git file pointing outside the
        # clone) is a legitimate clone, not a broken .git:
        # HEAD decides, no stamp fallback.
        import shutil as _shutil
        if not _shutil.which("git"):
            self.skipTest("git unavailable")
        main = Path(self.tmp.name) / "main-clone"
        main.mkdir()
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("GIT_")}
        env.update({"GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_SYSTEM": os.devnull,
                    "HOME": str(self.home)})
        def git(*args):
            proc = subprocess.run(["git", *args],
                                  capture_output=True, text=True,
                                  env=env, timeout=30)
            self.assertEqual(proc.returncode, 0,
                             f"git {args}: {proc.stderr}")
            return proc.stdout.strip()
        git("-C", str(main), "init", "-q")
        git("-C", str(main), "config", "user.email", "t@e.com")
        git("-C", str(main), "config", "user.name", "t")
        (main / "f.txt").write_text("x\n")
        git("-C", str(main), "add", "f.txt")
        git("-C", str(main), "commit", "-q", "-m", "init")
        head = git("-C", str(main), "rev-parse", "HEAD")
        wt = Path(self.tmp.name) / "wt-clone"
        git("-C", str(main), "worktree", "add", "--detach",
            "-q", str(wt), "HEAD")
        self.assertTrue((wt / ".git").is_file())
        write_stamp(self.stamp, commit="c" * 40)
        with mock.patch.object(check_update, "remote_main",
                               return_value=(head, "")):
            result = check_update.check(wt, self.stamp)
        self.assertEqual(result["mode"], "clone", result)
        self.assertEqual(result["local"], head)
        self.assertFalse(result["update_available"], result)


if __name__ == "__main__":
    unittest.main()
