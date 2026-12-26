#!/usr/bin/env python3
"""检查 muse-layered-memory 仓库是否有新版本。纯脚本零 AI。

用法: check_update.py [本地克隆路径]
输出 JSON: {local, remote, update_available, diverged, clone_exists}
判定: fetch 后看远端 main 是否已是本地 HEAD 的祖先——是则无更新
(本地领先/已合并远端都不算更新, 避免连接器推送后本地克隆未同步的误报);
远端不是祖先才报 update_available。本地与远端互不为祖先时 diverged=true。
拉取更新不在本脚本内自动执行: 由 Muse 在用户确认后
git pull + 按 GUIDE 增量部署(备份本地改动, 不覆盖用户记忆数据)。
推送后必须同步本地克隆(fetch+merge origin/main)并复跑本脚本确认无误报。
"""
import json, pathlib, subprocess, sys

REPO = "https://github.com/jarvis000000/muse-layered-memory.git"
clone = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path.home() / "workspace/muse-layered-memory"

def git(*args, cwd=None):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=60)
    return r.stdout.strip() if r.returncode == 0 else None

def is_ancestor(a, b, cwd):
    r = subprocess.run(["git", "merge-base", "--is-ancestor", a, b],
                       cwd=cwd, capture_output=True, timeout=30)
    return r.returncode == 0

local = remote = None
update = diverged = False
if (clone / ".git").exists():
    local = git("rev-parse", "HEAD", cwd=clone)
    git("fetch", "--quiet", "origin", "main", cwd=clone)
    remote = git("rev-parse", "origin/main", cwd=clone)
if not remote:
    out = git("ls-remote", REPO, "refs/heads/main")
    remote = out.split()[0] if out else None
if local and remote and local != remote:
    if is_ancestor(remote, local, clone):
        update = False
    elif is_ancestor(local, remote, clone):
        update = True
    else:
        update = True
        diverged = True
print(json.dumps({
    "local": local,
    "remote": remote,
    "update_available": update,
    "diverged": diverged,
    "clone_exists": bool(local),
}, ensure_ascii=False))
