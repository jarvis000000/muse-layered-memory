#!/usr/bin/env python3
"""Read-only deployment inventory for a fresh Muse (zero AI).

Prints what of the layered-memory scheme is already in place and the
remaining to-do list. NEVER modifies any file: deployment steps that
change the user's home (installing the skill, registering hooks,
deploying scripts, writing AGENTS.md rules, building the space) are
performed by the agent with the owner's consent, per GUIDE §5/§6.

Usage: python3 tools/bootstrap.py [--home DIR] [--repo DIR]
Exit 0 always (inventory only); missing items are listed, not errors.
"""
import argparse
import json
import os
from pathlib import Path

HOOK_IDS = [
    "side-chat-memory-daily-cleanup",
    "memory-architecture-audit",
    "memory-pending-push-watch",
    "memory-snapshot-daily",
    "memory-repo-update-check",
]
TOOLS = ["memory_audit.py", "collect_memory_snapshot.py",
         "backup_retention.py", "apply_write_queue.py",
         "find_duplicates.py", "check_update.py"]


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
    check("仓库克隆存在（更新检查可用）",
          repo is not None and (repo / ".git").exists(),
          "克隆方案仓库到 ~/workspace/muse-layered-memory"
          "（或设 MEMORY_REPO_DIR）")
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
              "关于卡片与本地克隆一致、用户亲自点空间验手感。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
