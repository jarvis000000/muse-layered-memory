#!/usr/bin/env python3
"""Read-only deployment inventory for a fresh Muse (zero AI).

Prints what of the layered-memory scheme is already in place and the
remaining to-do list. NEVER modifies any file: deployment steps that
change the user's home (installing the skill, registering hooks,
deploying scripts, writing AGENTS.md rules, building the space) are
performed by the agent with the owner's consent, per GUIDE §5/§6.

Usage: python3 tools/bootstrap.py [--home DIR] [--repo DIR]
Exit 0 always (inventory only); missing items are listed, not errors.

Update model (simplified): only "local differs from remote" is
checked — clone HEAD vs remote main, or (no clone, the ordinary
default) deploy-stamp commit vs remote main. The stamp is
~/workspace/memory-tools/scheme-version.json, canonical schema
  {"version": 1, "commit": "<remote main SHA deployed from>",
   "deployedAt": "<ISO8601 time>", "source": "archive" | "clone"}
(version is the int 1; bool true is rejected). Legacy stamps
({"version": "<SHA>", "mode": "maintainer"|"normal", ...} or
{"commitSha": "<SHA>", ...}) are read compatibly and normalized;
the next deploy/update rewrites the file canonically — that
rewrite is the migration. A clone is optional and its absence is
never a to-do. Updating happens in the main chat (space About
card hands over a prefilled prompt), never inside the space.
"""
import argparse
import json
from datetime import datetime
import os
import re
import stat
from pathlib import Path

STAMP_REL = Path("workspace/memory-tools/scheme-version.json")

MAX_JSON_DEPTH = 100
_JSON_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"', re.S)


def loads_json_safe(raw):
    """json.loads with nesting-depth cap (ValueError on excess;
    deep JSON must not RecursionError-crash the tool)."""
    text = raw.decode("utf8") if isinstance(raw, (bytes, bytearray)) \
        else raw
    stripped = _JSON_STRING_RE.sub('""', text)
    depth = 0
    for match in re.finditer(r"[\[\]{}]", stripped):
        if match.group() in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                raise ValueError("JSON nesting too deep")
        else:
            depth -= 1
    try:
        return json.loads(text)
    except RecursionError:
        raise ValueError("JSON nesting too deep") from None


def _read_fd_bounded(path, max_bytes):
    """Bytes of a regular single-link file via O_NOFOLLOW fd
    (check binds to inode read; hardlink/symlink/FIFO refused),
    size cap enforced before reading. Raises OSError/ValueError."""
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            raise ValueError("not a regular single-link file")
        if st.st_size > max_bytes:
            raise ValueError("file over size cap")
        chunks, total = [], 0
        while total <= max_bytes:
            chunk = os.read(fd, min(262144, max_bytes + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > max_bytes:
            raise ValueError("file over size cap")
        return b"".join(chunks)
    finally:
        os.close(fd)



def read_bounded_text(path, max_bytes):
    """Text of a regular non-symlink file up to max_bytes, else
    None. Bootstrap inventories a possibly-poisoned home: a
    symlink/FIFO/oversize AGENTS/skill/tool/definition must be
    a to-do, never an unbounded or redirected read."""
    try:
        data = _read_fd_bounded(path, max_bytes)
    except (OSError, ValueError):
        return None
    return data.decode("utf8", errors="replace")
_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")


def normalize_stamp(stamp):
    """Canonical {version:1, commit, deployedAt, source} or
    (None, why-not). Mirrors tools/check_update.py normalize_stamp
    exactly — keep the two in sync (contract test pins both)."""
    if not isinstance(stamp, dict):
        return None, "not a JSON object"
    version = stamp.get("version")
    # A numeric/bool version other than int 1 is rejected even on
    # the legacy commitSha path below (which otherwise normalizes
    # version to 1): {"version": 2, "commitSha": ...} and
    # {"version": true, ...} are not legacy stamps. Legacy string
    # versions ("1" or the SHA itself) still normalize.
    if isinstance(version, bool) or isinstance(version, float) \
            or (isinstance(version, int) and version != 1):
        return None, "version is not 1"
    commit = stamp.get("commit")
    if not isinstance(commit, str) or not _SHA_RE.match(commit):
        commit = stamp.get("commitSha")
        if not isinstance(commit, str) or not _SHA_RE.match(commit):
            commit = version if isinstance(version, str) else None
        if not isinstance(commit, str) or not _SHA_RE.match(commit):
            return None, "commit is not a valid SHA"
        version = 1
    if type(version) is not int or version != 1:
        return None, "version is not 1"
    source = stamp.get("source")
    if source not in ("archive", "clone"):
        mode = stamp.get("mode")
        if mode == "maintainer":
            source = "clone"
        elif mode in ("normal", "archive") or "commitSha" in stamp \
                or isinstance(stamp.get("version"), str):
            source = "archive"
        else:
            return None, 'source is not "archive"/"clone"'
    deployed_at = stamp.get("deployedAt")
    if not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, "deployedAt is missing"
    try:
        parsed_at = datetime.fromisoformat(
            deployed_at.replace("Z", "+00:00"))
        if parsed_at.tzinfo is None:
            raise ValueError("no timezone")
    except ValueError:
        return None, ("deploy stamp deployedAt is not "
                      "timezone-bearing ISO8601")
    repo_dir = stamp.get("repoDir")
    if repo_dir is not None and not (
            isinstance(repo_dir, str) and repo_dir.strip()
            and len(repo_dir) <= 500
            and not any(ord(c) < 32 or ord(c) == 127
                        for c in repo_dir)):
        return None, "deploy stamp repoDir is not a usable path"
    # Archive stamps should carry repoDir (audit flags its
    # absence as degraded); accepting here keeps update checks
    # working on legacy archive deployments until rewritten.
    normalized = {"version": 1, "commit": commit,
                  "deployedAt": deployed_at, "source": source}
    if repo_dir:
        normalized["repoDir"] = repo_dir
    return normalized, ""


def read_stamp(home):
    """(normalized stamp dict, "") when home's deploy stamp is
    present and in a known format, else (None, why-not).
    Stamp acceptance unified everywhere: regular file only, no
    symlink, <=64 KiB — symlink/FIFO/directory/oversize is never
    opened or followed (a FIFO open would block bootstrap)."""
    path = home / STAMP_REL
    # Parent containment: O_NOFOLLOW covers only the final
    # component; a symlinked workspace/memory-tools parent
    # would let an outside stamp pass inventory as deployed.
    _cur = home
    for _part in STAMP_REL.parts[:-1]:
        _cur = _cur / _part
        if _cur.is_symlink():
            return None, "stamp parent directory is a symlink"
    try:
        raw = _read_fd_bounded(path, 64 * 1024)
    except FileNotFoundError:
        return None, "missing"
    except (OSError, ValueError) as exc:
        return None, f"not a regular single-link file <=64KiB ({exc})"
    try:
        stamp = loads_json_safe(raw)
    except ValueError:
        return None, "not valid JSON"
    return normalize_stamp(stamp)


HOOK_IDS = [
    "side-chat-memory-daily-cleanup",
    "memory-architecture-audit",
    "memory-pending-push-watch",
    "memory-snapshot-daily",
    "memory-repo-update-check",
]
TOOLS = ["memory_audit.py", "collect_memory_snapshot.py",
         "backup_retention.py", "apply_write_queue.py",
         "find_duplicates.py", "check_update.py", "evidence_log.py"]


def inventory(home, repo):
    done, todo = [], []
    def check(label, ok, fix):
        (done if ok else todo).append(label if ok else f"{label} — {fix}")
    check("MEMORY.md 路由索引存在",
          (home / "MEMORY.md").is_file()
          and not (home / "MEMORY.md").is_symlink(),
          "按 GUIDE §1.3/§2.1 建纯索引（正文迁主题文件）")
    check("memory/topics/ 主题目录存在",
          (home / "memory" / "topics").is_dir(),
          "按用户实际主题建主题文件并在 MEMORY.md 路由")
    agents = home / "AGENTS.md"
    agents_text = read_bounded_text(agents, 1_000_000) or ""
    check("AGENTS.md 分层记忆核心规则",
          "layered memory" in agents_text.lower()
          or "分层记忆" in agents_text,
          "按 GUIDE §2.2 粘贴核心规则（改前备份）")
    # Template/deployment alignment (GUIDE §2.2): the three rules a
    # deployed AGENTS.md most often misses are checked by name —
    # layered loading, the evidence rule, and the navigation-card
    # presentation. Missing = reported as a to-do, never auto-edited
    # (AGENTS.md is the owner's file; merge with consent + backup).
    agents_lower = agents_text.lower()
    check("AGENTS.md 逐层加载规则 (layered loading)",
          "layered loading" in agents_lower
          or "逐层加载" in agents_text,
          "按 GUIDE §2.2 补逐层加载/不重复索引条目（改前备份、经同意合并）")
    check("AGENTS.md 证据规则 (evidence rule)",
          "evidence" in agents_lower and "记好了" in agents_text
          or "证据规矩" in agents_text or "证据规则" in agents_text,
          "按 GUIDE §2.2 补证据规则（路径+行号+关键原句，删除给复查）")
    check("AGENTS.md 证据导航卡片 (navigation card)",
          "navigation card" in agents_lower
          or "导航卡片" in agents_text,
          "按 GUIDE §2.2 补证据流水+原生导航卡片条目"
          "（evidence_log.py append + memory.item 卡片，开关读 "
          "evidence-card.json）")
    check("AGENTS.md 先加载 skill 硬规则 (load skill first)",
          "load the skill first" in agents_lower
          or "先加载" in agents_text,
          "按 GUIDE §2.2 补硬规则（记忆工作动手前必须先加载 "
          "memory-management skill，未加载不得动手）")
    check("AGENTS.md 夸奖记忆规则 (praise memory)",
          "praise memory" in agents_lower
          or "夸奖记忆" in agents_text,
          "按 GUIDE §2.2 补夸奖记忆默认关规则（状态文件 "
          "praise-memory.json 为唯一生效源，落盘才生效）")
    check("AGENTS.md 旁聊不记忆规则 (side-chat-no-memory:v1)",
          "side-chat-no-memory:v1" in agents_text,
          "按 GUIDE §2.3 粘贴规则节（改前备份）")
    skill_path = (home / "workspace/custom-skills/memory-management"
                  / "SKILL.md")
    skill_text = read_bounded_text(skill_path, 1_000_000) or ""
    # Substantive check, not existence only: an installed skill that
    # still carries the <your-space-slug> placeholder points at no
    # real space, so it is a to-do, not done.
    check("memory-management skill 已安装",
          bool(skill_text.strip())
          and "<your-space-slug>" not in skill_text,
          "复制 skills/memory-management/SKILL.md 到 "
          "~/workspace/custom-skills/memory-management/ 并把 "
          "<your-space-slug> 占位替换为真实空间 slug"
          + ("（当前文件仍含未替换占位）"
             if "<your-space-slug>" in skill_text else ""))
    for tool in TOOLS:
        tool_path = home / "workspace/memory-tools" / tool
        # Substantive check: present, non-empty, executable and
        # syntactically valid Python — an empty/truncated/syntax-
        # broken deployment must not inventory as done. compile()
        # only parses; nothing is executed or written (no pycache).
        problem = ""
        if tool_path.is_symlink():
            problem = "部署文件是符号链接（须为真实 444 文件）"
        elif not tool_path.is_file():
            problem = "文件不存在"
        else:
            source = read_bounded_text(tool_path, 2_000_000)
            if source is None:
                source = ""
                problem = "读不到或超过大小上限"
            if not problem and not source.strip():
                problem = "文件为空"
            if not problem:
                try:
                    compile(source, str(tool_path), "exec")
                except (SyntaxError, ValueError) as exc:
                    problem = f"语法错误（{exc}）"
            if not problem and \
                    (tool_path.stat().st_mode & 0o777) != 0o444:
                problem = ("部署脚本须 chmod 444 只读"
                           f"（当前 {tool_path.stat().st_mode & 0o777:03o}；"
                           "以 python3 <路径> 运行、不需执行位）")
        check(f"工具脚本 {tool} 已部署", not problem,
              f"从仓库部署到 ~/workspace/memory-tools/{tool}、"
              "chmod 444 只读并实测可运行"
              + (f"（当前：{problem}）" if problem else ""))
    for hook_id in HOOK_IDS:
        definition = home / "hooks" / "definitions" / f"{hook_id}.json"
        enabled = False
        problem = ""
        if definition.is_symlink():
            problem = "定义文件是符号链接"
        elif not definition.is_file():
            problem = "定义文件不存在"
        else:
            raw_def = read_bounded_text(definition, 262144)
            try:
                parsed = loads_json_safe(raw_def) \
                    if raw_def is not None else None
                if raw_def is None:
                    problem = "定义读不到或超过大小上限"
            except ValueError as exc:
                parsed = None
                problem = f"定义不可解析（{exc}）"
            if not problem and not isinstance(parsed, dict):
                # Valid JSON but not an object (list/str/number):
                # report as a to-do, never crash on .get().
                problem = "定义不是 JSON 对象"
            elif not problem:
                enabled = parsed.get("enabled") is True
                # Exact registration contract, mirroring
                # memory_audit: id/script_path/poll/timeout must
                # match the GUIDE registry exactly and no unknown
                # keys (command/env/args...) may repoint the hook.
                expected = {
                    "side-chat-memory-daily-cleanup": (3600, 300),
                    "memory-architecture-audit": (3600, 300),
                    "memory-pending-push-watch": (60, 120),
                    "memory-snapshot-daily": (3600, 600),
                    "memory-repo-update-check": (3600, 600),
                }[hook_id]
                allowed_keys = {
                    "version", "id", "enabled", "script_path",
                    "prompt", "poll_interval_secs",
                    "script_timeout_secs", "delivery",
                    "presentation_locale", "created_at_ms",
                    "updated_at_ms"}
                if not enabled:
                    problem = f"未启用（enabled={parsed.get('enabled')!r}）"
                elif parsed.get("id") != hook_id:
                    enabled = False
                    problem = f"定义 id 不匹配（{parsed.get('id')!r}）"
                elif set(parsed) - allowed_keys:
                    enabled = False
                    problem = ("定义含未知键 "
                               f"{sorted(set(parsed) - allowed_keys)}"
                               "（command/env 等可改道钩子）")
                elif parsed.get("script_path") not in (
                        f"~/hooks/scripts/{hook_id}.sh",
                        f"~/hooks/scripts/{hook_id}-2.sh"):
                    enabled = False
                    problem = ("定义 script_path 未精确指向自身脚本"
                               f"（{parsed.get('script_path')!r:.120}）")
                elif (parsed.get("poll_interval_secs"),
                      parsed.get("script_timeout_secs")) != expected:
                    enabled = False
                    problem = ("定义 poll/timeout 与注册表不符"
                               f"（poll={parsed.get('poll_interval_secs')!r}, "
                               f"timeout={parsed.get('script_timeout_secs')!r}, "
                               f"应为 {expected}）")
                elif not isinstance(parsed.get("prompt"), str) \
                        or not parsed["prompt"].strip():
                    enabled = False
                    problem = "定义 prompt 缺失（须与 GUIDE 注册表一致）"
        script = home / "hooks" / "scripts" / f"{hook_id}.sh"
        if enabled and (script.is_symlink() or not script.is_file()):
            enabled = False
            problem = "钩子脚本不存在"
        elif enabled and (script.stat().st_mode & 0o777) != 0o444:
            enabled = False
            problem = ("钩子脚本须 chmod 444 只读"
                       f"（当前 {script.stat().st_mode & 0o777:03o}；"
                       "平台以 bash 运行、不需执行位）")
        check(f"钩子 {hook_id} 已注册启用", enabled,
              f"复制 space/hooks/{hook_id}.sh 到 ~/hooks/scripts/、"
              "chmod 444 只读、注册启用并 dry-run 验证"
              + (f"（当前：{problem}）" if problem else ""))
    check("快照文件存在（首次手动同步已做）",
          (home / "workspace/memory-tools/memory-snapshot.json").is_file()
          and not (home / "workspace/memory-tools"
                   / "memory-snapshot.json").is_symlink(),
          "空间建好后首次手动同步快照：空间隔离读不到本机文件，"
          "auto 导入会唤醒 Muse 采集推送兜底，确认空间显示真实文件数")
    # Version tracking is by deploy stamp; a clone is optional
    # (maintainer mode) and never a to-do when absent.
    stamp, stamp_err = read_stamp(home)
    if stamp is not None:
        done.append(
            f"版本戳 scheme-version.json 已写入"
            f"（commit {stamp['commit'][:12]}…, "
            f"source={stamp['source']}，更新检查以此为准）")
    else:
        todo.append(
            f"版本戳 scheme-version.json 缺失/不合格式（{stamp_err}） — "
            "部署时写入 ~/workspace/memory-tools/scheme-version.json："
            '{"version":1,"commit":"<部署来源的远端 main SHA>",'
            '"deployedAt":"<ISO8601 时间>","source":"archive"}'
            "（从克隆部署则 source 为 \"clone\"）；"
            "无版本戳时更新检查只能报 needs_deploy_stamp")
    if repo is not None and (repo / ".git").exists():
        done.append("仓库克隆存在（可选：更新检查比对本地 HEAD 与远端，不同即有更新）")
    else:
        done.append("无本地克隆（普通用户默认：更新检查比对版本戳 commit 与远端，不同即有更新，不算待办）")
    return done, todo


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""))
    ap.add_argument("--repo", default=os.environ.get("MEMORY_REPO_DIR", ""))
    args = ap.parse_args(argv)
    home = Path(args.home).expanduser() if args.home else Path.home()
    # Canonical repo expansion (audit parity): only "~"/"~/"
    # expand, against --home; "~user/..." is relative under
    # home, never another user's home; relative under home.
    if not args.repo:
        repo = home / "workspace" / "muse-layered-memory"
    elif args.repo == "~":
        repo = home
    elif args.repo.startswith("~/"):
        repo = home / args.repo[2:]
    elif Path(args.repo).is_absolute():
        repo = Path(args.repo)
    else:
        repo = home / args.repo
    done, todo = inventory(home, repo)
    print("已就位：")
    for item in done:
        print("  [x]", item)
    print("待办（本脚本只盘点、不自动改任何文件；按 GUIDE §5 逐步执行，"
          "改用户文件前先备份并取得同意）：")
    for item in todo:
        print("  [ ]", item)
    if not todo:
        print("  （无）部署清单齐全；仍需按 GUIDE §6 验收：审计退出码 0"
              "（或无克隆降级 2 且仅哈希比对跳过、不得报干净）、"
              "落盘链实测一笔（含 L0 文件走文件工具兜底）、"
              "关于卡片与版本戳一致、用户亲自点空间验手感。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
