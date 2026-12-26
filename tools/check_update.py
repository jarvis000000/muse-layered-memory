#!/usr/bin/env python3
"""检查 muse-layered-memory 方案是否有新版本。纯脚本零 AI。

普通用户默认无本地克隆（archive 模式）：部署时在
~/workspace/memory-tools/scheme-version.json 写版本戳
  {"version": 1, "commit": "<部署来源的远端 main SHA>",
   "deployedAt": "<ISO8601 时间>", "source": "archive" | "clone"}
本脚本读版本戳 commit 与远端 main SHA 比对：相等无更新、不等
update_available（普通模式永不 diverged——没有本地历史可分叉，
不等一律按「有新版可部署」处理，由调用方唤醒用户确认后按 GUIDE
增量部署，绝不自动覆盖）。远端 SHA 用 git ls-remote 查；无 git 时
退到 GitHub API https 只读查询（公开仓库无需账号）。
无版本戳且无克隆：inconclusive=true + needs_deploy_stamp=true 的
明确状态（部署时漏写版本戳），不误报 update、也不要求克隆。

维护者模式（clone）：本地克隆存在时走 git 祖先判定——fetch 后看
远端 main 是否已是本地 HEAD 的祖先，是则无更新（本地领先/已合并
远端都不算更新，避免连接器推送后本地克隆未同步的误报）；远端
不是祖先才报 update_available。本地与远端互不为祖先时
diverged=true（且 update_available=true，由调用方唤醒确认，绝不
自动 pull）。推送后必须同步本地克隆（fetch+merge origin/main）
并复跑本脚本确认无误报。

用法: check_update.py [本地克隆路径]
未给路径时默认克隆路径读环境变量 MEMORY_REPO_DIR,
未设置则 ~/workspace/muse-layered-memory（不存在即 archive 模式）。
版本戳路径默认 ~/workspace/memory-tools/scheme-version.json,
可用环境变量 MEMORY_SCHEME_VERSION_FILE 覆盖（测试/特殊部署）。
输出单行 JSON: {local, remote, update_available, diverged,
  clone_exists, needs_clone, needs_deploy_stamp, inconclusive,
  mode, status, error}
  mode: "archive"（无克隆，版本戳比对）| "clone"（维护者）
  status: "up_to_date" | "update_available" | "diverged" |
          "needs_deploy_stamp" | "inconclusive"
  needs_clone: 兼容旧调用方保留，恒 false（普通用户无需克隆）。
健壮性口径:
  - git 缺失/超时/网络失败/任何异常都不 traceback, 输出
    inconclusive=true 的 JSON 且 update_available=false;
  - clone 模式 fetch 失败时不读可能过期的 origin/main 误判: 只用
    ls-remote 的新鲜远端 SHA 与本地比对, 相同才算无更新,
    不同/拿不到都 inconclusive;
  - merge-base --is-ancestor 返回 1 才是"非祖先", 其它返回码/异常是
    检查错误 -> inconclusive, 不报 update;
  - 版本戳缺失/损坏/字段不合格式 -> needs_deploy_stamp, 不猜版本。
拉取/部署更新不在本脚本内自动执行: 由 Muse 在用户确认后按 GUIDE
增量部署(备份本地改动, 不覆盖用户记忆数据), 部署完成更新版本戳。
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import urllib.error
import urllib.request

REPO = "https://github.com/jarvis000000/muse-layered-memory.git"
GITHUB_API_MAIN = (
    "https://api.github.com/repos/jarvis000000/"
    "muse-layered-memory/git/ref/heads/main"
)
# Default clone location: $MEMORY_REPO_DIR when set (same variable
# memory_audit.py uses for its repo path), else the standard clone
# under ~/workspace. Read at import time; an explicit argv path in
# main() still wins over both. A missing clone is the normal-user
# default, not an error: check() then runs in archive mode.
DEFAULT_CLONE = pathlib.Path(
    os.environ.get("MEMORY_REPO_DIR")
    or pathlib.Path.home() / "workspace/muse-layered-memory"
).expanduser()
# Deploy stamp written next to the deployed tools. Env override exists
# for tests and non-standard layouts; read at import time like
# DEFAULT_CLONE, and check(stamp_path=...) wins over both.
DEFAULT_STAMP = pathlib.Path(
    os.environ.get("MEMORY_SCHEME_VERSION_FILE")
    or pathlib.Path.home() / "workspace/memory-tools/scheme-version.json"
).expanduser()

GIT_MISSING = "git executable not found"
_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")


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
        return None, "", GIT_MISSING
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


def github_api_main(timeout=30):
    """Remote main SHA via the GitHub API (https, read-only, no
    account needed for a public repo), or (None, error). Fallback
    for machines without git; never raises."""
    req = urllib.request.Request(
        GITHUB_API_MAIN,
        headers={"Accept": "application/vnd.github+json",
                 "User-Agent": "muse-layered-memory-check-update"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except Exception as exc:  # noqa: BLE001 - any failure is inconclusive
        return None, f"GitHub API query failed: {exc}"
    sha = ""
    if isinstance(data, dict):
        obj = data.get("object")
        if isinstance(obj, dict):
            sha = obj.get("sha") or ""
    if not isinstance(sha, str) or not _SHA_RE.match(sha):
        return None, "GitHub API returned no valid main SHA"
    return sha, ""


def remote_main():
    """Fresh remote main SHA, or (None, error).

    git ls-remote first; only when git itself is missing fall back
    to the GitHub API. A present-but-failing git (no network, DNS,
    timeout) stays inconclusive rather than silently switching
    transports."""
    remote, err = ls_remote_main()
    if remote is not None:
        return remote, ""
    if err == GIT_MISSING:
        api_remote, api_err = github_api_main()
        if api_remote is not None:
            return api_remote, ""
        return None, f"{err}; {api_err}"
    return None, err


def read_stamp(stamp_path):
    """Parsed deploy stamp dict, or (None, error) when missing or
    not in the documented format. Extra fields are tolerated."""
    try:
        text = stamp_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, f"deploy stamp missing: {stamp_path}"
    except OSError as exc:
        return None, f"deploy stamp unreadable: {exc}"
    try:
        stamp = json.loads(text)
    except ValueError:
        return None, f"deploy stamp is not valid JSON: {stamp_path}"
    if not isinstance(stamp, dict):
        return None, "deploy stamp is not a JSON object"
    if stamp.get("version") != 1:
        return None, "deploy stamp version is not 1"
    commit = stamp.get("commit")
    if not isinstance(commit, str) or not _SHA_RE.match(commit):
        return None, "deploy stamp commit is not a valid SHA"
    if stamp.get("source") not in ("archive", "clone"):
        return None, 'deploy stamp source is not "archive"/"clone"'
    deployed_at = stamp.get("deployedAt")
    if not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, "deploy stamp deployedAt is missing"
    return stamp, ""


def sha_equal(a, b):
    """Exact match, or one a >=7-char prefix of the other (a stamp
    written with an abbreviated SHA must not false-alarm daily)."""
    a, b = a.lower(), b.lower()
    if a == b:
        return True
    short, long = (a, b) if len(a) < len(b) else (b, a)
    return len(short) >= 7 and long.startswith(short)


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


def _base_result(mode):
    return {
        "local": None,
        "remote": None,
        "update_available": False,
        "diverged": False,
        "clone_exists": mode == "clone",
        # Kept for old callers; a clone is never required any more.
        "needs_clone": False,
        "needs_deploy_stamp": False,
        "inconclusive": False,
        "mode": mode,
        "status": "up_to_date",
        "error": "",
    }


def _check_archive(stamp_path):
    """Normal-user mode: deploy-stamp commit vs remote main SHA."""
    result = _base_result("archive")
    stamp, stamp_err = read_stamp(stamp_path)
    remote, remote_err = remote_main()
    result["remote"] = remote
    if stamp is None:
        # Unknown deployed version: explicit state, never an update
        # verdict. Remote is still reported when reachable so the
        # caller can show what main currently is.
        result["needs_deploy_stamp"] = True
        result["inconclusive"] = True
        result["status"] = "needs_deploy_stamp"
        result["error"] = stamp_err + (
            f"; remote check also failed: {remote_err}"
            if remote is None else
            "; write the stamp at deploy time "
            "(see check_update.py docstring)")
        return result
    result["local"] = stamp["commit"]
    if remote is None:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = f"cannot reach remote main: {remote_err}"
        return result
    if sha_equal(result["local"], remote):
        return result
    result["update_available"] = True
    result["status"] = "update_available"
    # diverged stays False: no local history in archive mode.
    return result


def _check_clone(clone):
    """Maintainer mode: existing git ancestry verdict."""
    result = _base_result("clone")
    rc, local, err = git_run(["rev-parse", "HEAD"], cwd=clone, timeout=30)
    if rc != 0 or not local:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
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
        result["status"] = "inconclusive"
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
        result["status"] = "inconclusive"
        result["error"] = f"cannot read origin/main after fetch: {err}"
        return result
    result["remote"] = remote
    if local == remote:
        return result

    remote_is_ancestor = is_ancestor(remote, local, clone)
    if remote_is_ancestor is None:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = "merge-base --is-ancestor (remote, local) failed"
        return result
    if remote_is_ancestor:
        return result  # local is ahead / already merged: no update

    local_is_ancestor = is_ancestor(local, remote, clone)
    if local_is_ancestor is None:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = "merge-base --is-ancestor (local, remote) failed"
        return result
    result["update_available"] = True
    result["diverged"] = not local_is_ancestor
    result["status"] = "diverged" if result["diverged"] \
        else "update_available"
    return result


def check(clone, stamp_path=None):
    if (clone / ".git").exists():
        return _check_clone(clone)
    return _check_archive(
        DEFAULT_STAMP if stamp_path is None else stamp_path)


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    clone = pathlib.Path(argv[0]).expanduser() if argv else DEFAULT_CLONE
    try:
        result = check(clone)
    except Exception as exc:  # noqa: BLE001 - hook must always get JSON
        clone_exists = (clone / ".git").exists()
        result = _base_result("clone" if clone_exists else "archive")
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = f"unexpected failure: {exc}"
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
