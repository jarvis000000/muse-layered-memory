#!/usr/bin/env python3
"""检查 muse-layered-memory 仓库是否有新版本。纯脚本零 AI。

用法: check_update.py [本地克隆路径]
输出 JSON: {local, remote, update_available}
本地 HEAD 取克隆仓库当前提交; 无克隆时 local=null, 只报远端最新。
远端用 git ls-remote 查 main, 不下载内容。
拉取更新不在本脚本内自动执行: 由 Muse 在用户确认后
git pull + 按 GUIDE 增量部署(备份本地改动, 不覆盖用户记忆数据)。
"""
import json, pathlib, subprocess, sys

REPO = "https://github.com/jarvis000000/muse-layered-memory.git"
clone = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path.home() / "workspace/muse-layered-memory"

def git(*args, cwd=None):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=30)
    return r.stdout.strip() if r.returncode == 0 else None

remote = None
out = git("ls-remote", REPO, "refs/heads/main")
if out:
    remote = out.split()[0]
local = git("rev-parse", "HEAD", cwd=clone) if (clone / ".git").exists() else None
print(json.dumps({
    "local": local,
    "remote": remote,
    "update_available": bool(remote and local and remote != local),
    "clone_exists": bool(local),
}, ensure_ascii=False))
