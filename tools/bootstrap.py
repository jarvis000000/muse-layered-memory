#!/usr/bin/env python3
"""Read-only deployment inventory for a fresh Muse (zero AI).

Prints what of the layered-memory scheme is already in place and the
remaining to-do list. NEVER modifies any file: deployment steps that
change the user's home (installing the skill, registering hooks,
deploying scripts, writing AGENTS.md rules, building the space) are
performed by the agent with the owner's consent, per GUIDE §5/§6.

Usage: python3 tools/bootstrap.py [--home DIR] [--repo DIR]
Exit 0 always (inventory only); missing items are listed, not errors.

Update model: ordinary users have NO local clone by default. The
deployed version is tracked by the deploy stamp
~/workspace/memory-tools/scheme-version.json
  {"version": 1, "commit": "<remote main SHA deployed from>",
   "deployedAt": "<ISO8601 time>", "source": "archive" | "clone"}
written at deploy time (and refreshed on every update deploy);
check_update.py compares it against remote main. A clone is
optional (maintainer mode) and its absence is never a to-do.
"""
import argparse
import json
import os
import re
from pathlib import Path

STAMP_REL = Path("workspace/memory-tools/scheme-version.json")
_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")


def read_stamp(home):
    """(stamp dict, "") when home's deploy stamp is present and in
    the documented format, else (None, why-not). Extra fields are
    tolerated; mirrors tools/check_update.py read_stamp."""
    path = home / STAMP_REL
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, "missing"
    except OSError as exc:
        return None, f"unreadable: {exc}"
    try:
        stamp = json.loads(text)
    except ValueError:
        return None, "not valid JSON"
    if not isinstance(stamp, dict) or stamp.get("version") != 1:
        return None, "version is not 1"
    commit = stamp.get("commit")
    if not isinstance(commit, str) or not _SHA_RE.match(commit):
        return None, "commit is not a valid SHA"
    if stamp.get("source") not in ("archive", "clone"):
        return None, 'source is not "archive"/"clone"'
    deployed_at = stamp.get("deployedAt")
    if not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, "deployedAt is missing"
    return stamp, ""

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
    check("MEMORY.md 路由索引存在", (home / "MEMORY.md").is_file(),
          "按 GUIDE §1.3/§2.1 建纯索引（正文迁主题文件）")
    check("memory/topics/ 主题目录存在",
          (home / "memory" / "topics").is_dir(),
          "按用户实际主题建主题文件并在 MEMORY.md 路由")
    agents = home / "AGENTS.md"
    agents_text = agents.read_text(encoding="utf8", errors="replace") \
        if agents.is_file() else ""
    check("AGENTS.md 分层记忆核心规则",
          "layered memory" in agents_text.lower()
          or "分层记忆" in agents_text,
          "按 GUIDE §2.2 粘贴核心规则（改前备份）")
    check("AGENTS.md 旁聊不记忆规则 (side-chat-no-memory:v1)",
          "side-chat-no-memory:v1" in agents_text,
          "按 GUIDE §2.3 粘贴规则节（改前备份）")
    check("memory-management skill 已安装",
          (home / "workspace/custom-skills/memory-management/SKILL.md")
          .is_file(),
          "复制 skills/memory-management/SKILL.md 到 "
          "~/workspace/custom-skills/memory-management/（替换 slug 占位）")
    for tool in TOOLS:
        check(f"工具脚本 {tool} 已部署",
              (home / "workspace/memory-tools" / tool).is_file(),
              f"从仓库部署到 ~/workspace/memory-tools/{tool} 并实测可运行")
    for hook_id in HOOK_IDS:
        definition = home / "hooks" / "definitions" / f"{hook_id}.json"
        enabled = False
        if definition.is_file():
            try:
                enabled = json.loads(
                    definition.read_text(encoding="utf8")).get(
                        "enabled") is True
            except ValueError:
                enabled = False
        check(f"钩子 {hook_id} 已注册启用", enabled,
              f"复制 space/hooks/{hook_id}.sh 注册启用并 dry-run 验证")
    check("快照文件存在（首次手动同步已做）",
          (home / "workspace/memory-tools/memory-snapshot.json").is_file(),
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
        done.append("仓库克隆存在（可选，维护者模式：更新检查走 git 祖先判定）")
    else:
        done.append("无本地克隆（普通用户默认：更新检查走版本戳比对，不算待办）")
    return done, todo


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""))
    ap.add_argument("--repo", default=os.environ.get("MEMORY_REPO_DIR", ""))
    args = ap.parse_args(argv)
    home = Path(args.home).expanduser() if args.home else Path.home()
    repo = Path(args.repo).expanduser() if args.repo \
        else home / "workspace" / "muse-layered-memory"
    done, todo = inventory(home, repo)
    print("已就位：")
    for item in done:
        print("  [x]", item)
    print("待办（本脚本只盘点、不自动改任何文件；按 GUIDE §5 逐步执行，"
          "改用户文件前先备份并取得同意）：")
    for item in todo:
        print("  [ ]", item)
    if not todo:
        print("  （无）部署清单齐全；仍需按 GUIDE §6 验收：审计退出码 0、"
              "落盘链实测一笔（含 L0 文件走文件工具兜底）、"
              "关于卡片与版本戳一致、用户亲自点空间验手感。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
