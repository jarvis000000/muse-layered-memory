#!/usr/bin/env python3
"""检查 muse-layered-memory 仓库是否有新版本。纯脚本零 AI。

用法: check_update.py [本地克隆路径]
输出 JSON: {local, remote, update_available, diverged, clone_exists,
            needs_clone, inconclusive, error}
判定: fetch 后看远端 main 是否已是本地 HEAD 的祖先——是则无更新
(本地领先/已合并远端都不算更新, 避免连接器推送后本地克隆未同步的误报);
远端不是祖先才报 update_available。本地与远端互不为祖先时 diverged=true
(且 update_available=true, 由调用方唤醒确认, 绝不自动 pull)。
健壮性口径:
  - git 缺失/超时/任何子进程异常都不 traceback, 输出 inconclusive=true
    的 JSON 且 update_available=false;
  - fetch 失败时不读可能过期的 origin/main 误判: 只用 ls-remote 的
    新鲜远端 SHA 与本地比对, 相同才算无更新, 不同/拿不到都 inconclusive;
  - merge-base --is-ancestor 返回 1 才是"非祖先", 其它返回码/异常是
    检查错误 -> inconclusive, 不报 update;
  - 无克隆时 clone_exists=false、update_available=false、needs_clone=true
    (remote 仍尽量用 ls-remote 给出, 供调用方提示克隆)。
拉取更新不在本脚本内自动执行: 由 Muse 在用户确认后
git pull + 按 GUIDE 增量部署(备份本地改动, 不覆盖用户记忆数据)。
推送后必须同步本地克隆(fetch+merge origin/main)并复跑本脚本确认无误报。
"""
import json
import os
import pathlib
import subprocess
import sys

REPO = "https://github.com/jarvis000000/muse-layered-memory.git"
DEFAULT_CLONE = pathlib.Path.home() / "workspace/muse-layered-memory"


def git_run(args, cwd=None, timeout=60):
    """Run git, never raise. Returns (returncode|None, stdout, error).

    returncode is None when git could not run at all (missing binary,
    timeout, OS error); error then describes why. GIT_TERMINAL_PROMPT=0
    keeps a credential prompt from hanging the daily hook.
    """
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    try:
        proc = subprocess.run(
            ["git", *args], cwd=cwd, capture_output=True, text=True,
            timeout=timeout, env=env,
        )
    except FileNotFoundError:
        return None, "", "git executable not found"
    except subprocess.TimeoutExpired:
        return None, "", f"git {' '.join(args[:2])} timed out after {timeout}s"
    except OSError as exc:
        return None, "", f"git failed to run: {exc}"
    err = proc.stderr.strip().splitlines()
    return proc.returncode, proc.stdout.strip(), (err[-1] if err else "")


def ls_remote_main():
    """Fresh remote main SHA via ls-remote, or (None, error)."""
    rc, out, err = git_run(["ls-remote", REPO, "refs/heads/main"], timeout=60)
    if rc != 0 or not out:
        return None, err or "ls-remote returned no refs/heads/main"
    return out.split()[0], ""


def is_ancestor(a, b, cwd):
    """True/False for ancestor relation, None when the check itself
    failed (merge-base exit 1 = not an ancestor; anything else is an
    error, e.g. a missing object, and must not be read as a verdict)."""
    rc, _out, _err = git_run(
        ["merge-base", "--is-ancestor", a, b], cwd=cwd, timeout=30)
    if rc == 0:
        return True
    if rc == 1:
        return False
    return None


def check(clone):
    result = {
        "local": None,
        "remote": None,
        "update_available": False,
        "diverged": False,
        "clone_exists": False,
        "needs_clone": False,
        "inconclusive": False,
        "error": "",
    }
    if not (clone / ".git").exists():
        result["needs_clone"] = True
        remote, err = ls_remote_main()
        result["remote"] = remote
        if remote is None:
            result["inconclusive"] = True
            result["error"] = f"no local clone and ls-remote failed: {err}"
        return result

    result["clone_exists"] = True
    rc, local, err = git_run(["rev-parse", "HEAD"], cwd=clone, timeout=30)
    if rc != 0 or not local:
        result["inconclusive"] = True
        result["error"] = f"cannot read local HEAD: {err or 'empty rev-parse'}"
        return result
    result["local"] = local

    rc, _out, err = git_run(["fetch", "--quiet", "origin", "main"],
                            cwd=clone, timeout=60)
    if rc != 0:
        # Do not trust a stale origin/main after a failed fetch. The
        # only conclusive verdict available is a fresh ls-remote SHA
        # equal to local HEAD; anything else is inconclusive today.
        remote, ls_err = ls_remote_main()
        result["remote"] = remote
        if remote is not None and remote == local:
            return result
        result["inconclusive"] = True
        result["error"] = (
            f"git fetch failed ({err or 'unknown error'}); "
            + (f"ls-remote also failed ({ls_err})" if remote is None
               else "remote differs from local but ancestry is unverifiable")
        )
        return result

    rc, remote, err = git_run(["rev-parse", "origin/main"], cwd=clone,
                              timeout=30)
    if rc != 0 or not remote:
        result["inconclusive"] = True
        result["error"] = f"cannot read origin/main after fetch: {err}"
        return result
    result["remote"] = remote
    if local == remote:
        return result

    remote_is_ancestor = is_ancestor(remote, local, clone)
    if remote_is_ancestor is None:
        result["inconclusive"] = True
        result["error"] = "merge-base --is-ancestor (remote, local) failed"
        return result
    if remote_is_ancestor:
        return result  # local is ahead / already merged: no update

    local_is_ancestor = is_ancestor(local, remote, clone)
    if local_is_ancestor is None:
        result["inconclusive"] = True
        result["error"] = "merge-base --is-ancestor (local, remote) failed"
        return result
    result["update_available"] = True
    result["diverged"] = not local_is_ancestor
    return result


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    clone = pathlib.Path(argv[0]).expanduser() if argv else DEFAULT_CLONE
    try:
        result = check(clone)
    except Exception as exc:  # noqa: BLE001 - hook must always get JSON
        result = {
            "local": None, "remote": None, "update_available": False,
            "diverged": False, "clone_exists": (clone / ".git").exists(),
            "needs_clone": not (clone / ".git").exists(),
            "inconclusive": True, "error": f"unexpected failure: {exc}",
        }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
