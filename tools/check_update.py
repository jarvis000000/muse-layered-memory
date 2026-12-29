#!/usr/bin/env python3
"""检查 muse-layered-memory 方案是否有新版本。纯脚本零 AI。

简化模型（唯一口径）：只比对「本地与远端是否不同」，不同 = 有更新。
  - 有本地克隆：本地 HEAD 与远端 main SHA 比对；
  - 无本地克隆（普通用户默认）：版本戳 commit 与远端 main SHA 比对。
  - .git 存在但坏了（空/损坏/HEAD 读不到）：不劫持模式，回退到
    版本戳比对（有效版本戳不闲置），error 字段说明已忽略坏 .git；
    无有效版本戳时仍是 needs_deploy_stamp/inconclusive 并说明两因。
本地领先、已合并、分叉都不再单独判定——只要不同就报有更新，由用户
在空间「关于」卡片点「复制更新提示词」粘贴到主聊天，把预填提示词转交主聊天，由
Muse 在主聊天拉取/合并并增量部署（备份本地改动、保证本地修改
不变地引入新内容、不覆盖记忆数据）。本脚本绝不拉取/部署。

版本戳（跨端唯一 schema，脚本/空间派发/指南同字段）：
~/workspace/memory-tools/scheme-version.json
  {"version": 1, "commit": "<部署来源的远端 main SHA>",
   "deployedAt": "<ISO8601 时间>", "source": "archive" | "clone"}
version 必须是整数 1（布尔 true 不是 1，严格拒绝）。旧格式兼容读取：
{"version": "<SHA>", "deployedAt": ..., "mode": "maintainer"|"normal"}
与 {"repo": ..., "version": ..., "commitSha": "<SHA>", ...} 都会被
归一化为上表（mode=maintainer -> source="clone"，其余 "archive"）；
下一次部署/更新时按新 schema 原子重写即完成迁移，无需手动改。
无版本戳且无克隆：needs_deploy_stamp=true 的明确状态（部署漏写戳），
不误报更新、也不要求克隆。远端 SHA 用 git ls-remote 查；无 git 时
退到 GitHub API https 只读查询（公开仓库无需账号）。

用法: check_update.py [本地克隆路径]
未给路径时默认克隆路径读环境变量 MEMORY_REPO_DIR,
未设置则 ~/workspace/muse-layered-memory（不存在即无克隆模式）。
版本戳路径默认 ~/workspace/memory-tools/scheme-version.json,
可用环境变量 MEMORY_SCHEME_VERSION_FILE 覆盖（测试/特殊部署）。
输出单行 JSON: {local, remote, update_available, diverged,
  clone_exists, needs_clone, needs_deploy_stamp, inconclusive,
  mode, status, stamp, error}
  mode: "archive"（无克隆，版本戳比对）| "clone"（有克隆，HEAD 比对）
  status: "up_to_date" | "update_available" |
          "needs_deploy_stamp" | "inconclusive"
  stamp: 归一化版本戳 {version,commit,deployedAt,source} 或 null
  diverged / needs_clone: 兼容旧调用方保留，恒 false。
健壮性: git 缺失/超时/网络失败/任何异常都不 traceback，输出
inconclusive=true 的 JSON 且 update_available=false。
"""
import json
from datetime import datetime
import os
import pathlib
import re
import select
import stat
import subprocess
import time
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
def _canonical_expand(value):
    """Canonical repo/stamp path expansion (audit/collector/TS
    parity): only "~" and "~/" expand, against the process home;
    "~user/..." is a plain relative path under home, never
    another user's home (expanduser would expand it), and other
    relative paths resolve under home, never the CWD."""
    home = pathlib.Path.home()
    if value == "~":
        return home
    if value.startswith("~/"):
        return home / value[2:]
    path = pathlib.Path(value)
    return path if path.is_absolute() else home / path


DEFAULT_CLONE = _canonical_expand(
    os.environ.get("MEMORY_REPO_DIR")
    or "workspace/muse-layered-memory")
# Deploy stamp written next to the deployed tools. Env override exists
# for tests and non-standard layouts; read at import time like
# DEFAULT_CLONE, and check(stamp_path=...) wins over both.
DEFAULT_STAMP = _canonical_expand(
    os.environ.get("MEMORY_SCHEME_VERSION_FILE")
    or "workspace/memory-tools/scheme-version.json")

GIT_MISSING = "git executable not found"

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


def _read_open_fd_bounded(fd, max_bytes):
    """Bytes from an already-open fd: regular single-link only,
    size cap enforced before/during reading. Does not close fd."""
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


def _read_fd_bounded(path, max_bytes):
    """Bytes of a regular single-link file via O_NOFOLLOW fd
    (check binds to inode read; hardlink/symlink/FIFO refused),
    size cap enforced before reading. Raises OSError/ValueError."""
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        return _read_open_fd_bounded(fd, max_bytes)
    finally:
        os.close(fd)


def _read_stamp_bounded(stamp_path, max_bytes):
    """Stamp bytes with parent-directory symlink refusal.

    O_NOFOLLOW on the final component alone follows a symlinked
    parent: ~/workspace/memory-tools -> elsewhere would let an
    outside stamp decide the update verdict (audit/bootstrap
    already refuse this). Walk each component below the base
    with O_NOFOLLOW dir fds, so there is no check-then-open
    window either. The base itself may be a symlink (home often
    is): for a stamp under home the base is home; for the
    standard workspace/memory-tools/scheme-version.json layout
    anywhere (tests, special deployments) the base is the
    directory above workspace/. A non-standard path outside
    home fd-walks its parent directory the same way (base =
    grandparent): the parent symlink is refused there too,
    while ancestors above the base remain the operator/system
    declaration (e.g. a symlinked home or /var). A ".."
    component anywhere is refused outright — it would let the
    walked chain escape the base it was checked against."""
    path = pathlib.Path(stamp_path)
    if not path.is_absolute():
        path = _canonical_expand(str(path))
    if ".." in path.parts:
        raise ValueError("stamp path contains '..' component")
    home = pathlib.Path.home()
    try:
        parts = path.relative_to(home).parts
        base = home
    except ValueError:
        if path.parts[-3:] == ("workspace", "memory-tools",
                                "scheme-version.json"):
            parts = path.parts[-3:]
            base = pathlib.Path(*path.parts[:-3])
        elif len(path.parts) > 2:
            # Non-standard location: walk the parent directory
            # (refuse a symlinked parent) from the grandparent
            # base, same O_NOFOLLOW chain as the standard path.
            parts = path.parts[-2:]
            base = pathlib.Path(*path.parts[:-2])
        else:
            parts = path.parts[1:]
            base = pathlib.Path(path.anchor)
    if not parts:
        raise ValueError("stamp path has no file component")
    fd = os.open(base, os.O_RDONLY
                 | getattr(os, "O_DIRECTORY", 0))
    try:
        for part in parts[:-1]:
            try:
                nxt = os.open(part, os.O_RDONLY
                              | getattr(os, "O_DIRECTORY", 0)
                              | getattr(os, "O_NOFOLLOW", 0)
                              | getattr(os, "O_NONBLOCK", 0),
                              dir_fd=fd)
            except OSError as exc:
                # O_NOFOLLOW|O_DIRECTORY on a symlinked dir is
                # ELOOP on some systems, ENOTDIR on Linux; lstat
                # the component (pinned by dir_fd) to tell a
                # redirect from a plain non-directory.
                try:
                    lst = os.stat(part, dir_fd=fd,
                                  follow_symlinks=False)
                except OSError:
                    lst = None
                if lst is not None and stat.S_ISLNK(lst.st_mode):
                    raise ValueError(
                        "stamp parent directory is a symlink") \
                        from None
                raise
            os.close(fd)
            fd = nxt
        file_fd = os.open(parts[-1], os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0),
                          dir_fd=fd)
    finally:
        os.close(fd)
    try:
        return _read_open_fd_bounded(file_fd, max_bytes)
    finally:
        os.close(file_fd)


# fullmatch only: $ + match would accept a trailing
# newline the TS/hooks grammars reject.
_SHA_RE = re.compile(r"[0-9a-fA-F]{7,64}")


def git_run(args, cwd=None, timeout=60):
    """Run git, never raise. Returns (returncode|None, stdout, error).

    returncode is None when git could not run at all (missing binary,
    timeout, OS error); error then describes why. GIT_TERMINAL_PROMPT=0
    keeps a credential prompt from hanging the daily hook.
    """
    # Sanitized environment: inherited GIT_* (GIT_DIR,
    # GIT_CONFIG_*, GIT_SSH_COMMAND, GIT_ASKPASS, ...) can
    # redirect the repo or execute helpers; proxy/SSL overrides
    # can reroute ls-remote. Drop them all, pin config files to
    # /dev/null so no local insteadOf/credential helper applies,
    # and allow only https transport for the remote query.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("GIT_", "LD_", "DYLD_"))
           and k not in ("http_proxy", "https_proxy", "HTTP_PROXY",
                         "HTTPS_PROXY", "ALL_PROXY", "all_proxy",
                         "SSL_CERT_FILE", "SSL_CERT_DIR")}
    env.update(GIT_TERMINAL_PROMPT="0",
               GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull,
               GIT_CONFIG_SYSTEM=os.devnull,
               GIT_PROTOCOL_FROM_USER="0")
    # Bounded capture: capture_output would buffer unbounded
    # stdout/stderr from a poisoned git/repo into memory.
    try:
        proc = subprocess.Popen(
            ["git", *args], cwd=cwd, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env=env)
    except FileNotFoundError:
        return None, "", GIT_MISSING
    except OSError as exc:
        return None, "", f"git failed to run: {exc}"
    cap = 1_000_000
    chunks = {proc.stdout: [], proc.stderr: []}
    sizes = {proc.stdout: 0, proc.stderr: 0}
    deadline = time.monotonic() + timeout
    overflow = False
    try:
        open_streams = list(chunks)
        while open_streams:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                proc.wait()
                return None, "", (
                    f"git {' '.join(args[:2])} timed out "
                    f"after {timeout}s")
            ready, _, _ = select.select(
                open_streams, [], [], min(remaining, 1.0))
            for stream in ready:
                data = os.read(stream.fileno(), 65536)
                if not data:
                    open_streams.remove(stream)
                    continue
                sizes[stream] += len(data)
                if sizes[stream] > cap:
                    overflow = True
                    proc.kill()
                    open_streams = []
                    break
                chunks[stream].append(data)
        proc.wait(timeout=max(0.1, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        return None, "", (
            f"git {' '.join(args[:2])} timed out after {timeout}s")
    finally:
        for stream in chunks:
            try:
                stream.close()
            except OSError:
                pass
    if overflow:
        return None, "", "git output over size cap"
    out = b"".join(chunks[proc.stdout]).decode(
        "utf8", errors="replace").strip()
    err_lines = b"".join(chunks[proc.stderr]).decode(
        "utf8", errors="replace").strip().splitlines()
    return proc.returncode, out, (err_lines[-1] if err_lines else "")


def ls_remote_main():
    """Fresh remote main SHA via ls-remote, or (None, error)."""
    # Neutral cwd: running inside some other repo would let its
    # local config (insteadOf, credential helpers) steer the
    # query even with a sanitized environment.
    rc, out, err = git_run(["ls-remote", REPO, "refs/heads/main"],
                           cwd="/", timeout=60)
    if rc != 0 or not out:
        return None, err or "ls-remote returned no refs/heads/main"
    sha = out.split()[0]
    if not _SHA_RE.fullmatch(sha):
        return None, "ls-remote returned no valid main SHA"
    return sha, ""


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
            raw = resp.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                return None, "GitHub API response over size cap"
            data = loads_json_safe(raw)
    except Exception as exc:  # noqa: BLE001 - any failure is inconclusive
        return None, f"GitHub API query failed: {exc}"
    sha = ""
    if isinstance(data, dict):
        obj = data.get("object")
        if isinstance(obj, dict):
            sha = obj.get("sha") or ""
    if not isinstance(sha, str) or not _SHA_RE.fullmatch(sha):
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


# [0-9] + fullmatch, never \d / $ + match: Python \d accepts
# non-ASCII digits and $ matches before a trailing newline,
# both of which the TS grammar rejects.
_STAMP_TIME_RE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})"
    r"(?:[T ]([0-9]{2}):([0-9]{2})"
    r"(?::([0-9]{2})(?:\.[0-9]+)?)?"
    r"[ \t]*(Z|[+-][0-9]{2}"
    r"(?::[0-9]{2}(?::[0-9]{2})?|[0-9]{2})?)?)?")


def _is_iso8601_stamp_time(value, allow_naive):
    """Strict stamp-time grammar, identical in check_update.py,
    bootstrap.py, memory_audit.py and serverLogic.ts
    isIso8601StampTime: extended ISO date, optional T/space
    time, optional Z / ±HH / ±HHMM / ±HH:MM[:SS] offset whose
    total magnitude is < 24h. Surrounding whitespace, basic
    format (20260101), week dates and arbitrary separators —
    all accepted by datetime.fromisoformat — are rejected, so
    the About page and the update check cannot disagree on a
    malformed stamp. Naive values only for legacy stamps."""
    m = _STAMP_TIME_RE.fullmatch(value)
    if not m:
        return False
    year, month, day, hour, minute, second, tz = m.groups()
    if not tz and not allow_naive:
        return False
    try:
        datetime(int(year), int(month), int(day),
                 int(hour or 0), int(minute or 0),
                 int(second or 0))
    except ValueError:
        return False
    if tz and tz != "Z":
        digits = tz[1:].replace(":", "")
        digits = digits.ljust(6, "0")
        offset = (int(digits[0:2]) * 3600
                  + int(digits[2:4]) * 60 + int(digits[4:6]))
        if offset >= 24 * 3600:
            return False
    return True


def normalize_stamp(stamp):
    """Canonical stamp {version:1, commit, deployedAt, source} from a
    parsed stamp dict, or (None, error). Legacy shapes are read
    compatibly and normalized (the next deploy rewrites the file in
    canonical form — that rewrite is the migration):
      {"version": "<SHA>", "deployedAt": ..., "mode": "maintainer"}
      {"repo": ..., "version": ..., "commitSha": "<SHA>", ...}
    Canonical version must be the JSON number 1 (1.0 accepted:
    JS cannot tell it from 1): bool True == 1 in Python, so a
    plain != check would wave {"version": true} through."""
    if not isinstance(stamp, dict):
        return None, "deploy stamp is not a JSON object"
    version = stamp.get("version")
    # A numeric/bool version other than int 1 is rejected even on
    # the legacy commitSha path below (which otherwise normalizes
    # version to 1): {"version": 2, "commitSha": ...} and
    # {"version": true, ...} are not legacy stamps. Legacy string
    # versions ("1" or the SHA itself) still normalize. Mirrors
    # tools/bootstrap.py normalize_stamp exactly.
    # JSON 1.0 parses to float here but to the number 1 in JS,
    # so the About page cannot reject it; accept exactly 1.0
    # (canonical writers emit int 1; audit still flags float
    # as non-canonical). Bool/other numbers still rejected.
    if isinstance(version, bool) \
            or (isinstance(version, float) and version != 1.0) \
            or (isinstance(version, int) and version != 1):
        return None, "deploy stamp version is not 1"
    # Legacy shape = any field needed normalizing (commit from
    # commitSha/version, source from mode). Tracked for deployedAt:
    # legacy writers stamped naive local ISO8601, and rejecting it
    # stranded those deployments at needs_deploy_stamp forever —
    # the compatible read must accept it (preserved verbatim; the
    # next deploy rewrites canonical). A canonical stamp still
    # must carry a timezone.
    legacy = False
    commit = stamp.get("commit")
    if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
        legacy = True
        # Legacy: commitSha field, or the SHA carried in version.
        commit = stamp.get("commitSha")
        if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
            commit = version if isinstance(version, str) else None
        if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
            return None, "deploy stamp commit is not a valid SHA"
        # Legacy stamps carry no schema version; canonical ones must
        # be exactly int 1 (checked below when commit came from the
        # canonical field).
        version = 1
    if version == 1.0 and not isinstance(version, bool):
        version = 1
    if type(version) is not int or version != 1:
        return None, "deploy stamp version is not 1"
    source = stamp.get("source")
    if source not in ("archive", "clone"):
        legacy = True
        mode = stamp.get("mode")
        if mode == "maintainer":
            source = "clone"
        elif mode in ("normal", "archive") or "commitSha" in stamp \
                or isinstance(stamp.get("version"), str):
            source = "archive"
        else:
            return None, 'deploy stamp source is not "archive"/"clone"'
    deployed_at = stamp.get("deployedAt")
    if not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, "deploy stamp deployedAt is missing"
    if not _is_iso8601_stamp_time(deployed_at, legacy):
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


def read_stamp(stamp_path):
    """Normalized deploy stamp dict, or (None, error). Fd-pinned
    regular single-link <=64KiB read (symlink — final component
    or parent directory — hardlink/FIFO/oversize/deep-JSON never
    followed or crashed on)."""
    try:
        raw = _read_stamp_bounded(stamp_path, 64 * 1024)
    except FileNotFoundError:
        return None, f"deploy stamp missing: {stamp_path}"
    except (OSError, ValueError) as exc:
        return None, (f"deploy stamp is not a regular single-link "
                      f"file <=64KiB: {stamp_path} ({exc})")
    try:
        stamp = loads_json_safe(raw)
    except ValueError:
        return None, f"deploy stamp is not valid JSON: {stamp_path}"
    return normalize_stamp(stamp)


def sha_equal(a, b):
    """Exact match, or one a >=7-char prefix of the other (a stamp
    written with an abbreviated SHA must not false-alarm daily)."""
    a, b = a.lower(), b.lower()
    if a == b:
        return True
    short, long = (a, b) if len(a) < len(b) else (b, a)
    return len(short) >= 7 and long.startswith(short)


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
        "stamp": None,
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
    result["stamp"] = stamp
    if remote is None:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = f"cannot reach remote main: {remote_err}"
        return result
    if sha_equal(result["local"], remote):
        return result
    result["update_available"] = True
    result["status"] = "update_available"
    # diverged stays False: difference is the only verdict.
    return result


def _check_clone(clone, stamp_path=None, local=None):
    """Clone mode: local HEAD vs fresh remote main SHA. Different
    means update available — local ahead / diverged included; the
    main-chat update flow merges and preserves local changes."""
    result = _base_result("clone")
    if stamp_path is not None:
        stamp, _err = read_stamp(stamp_path)
        result["stamp"] = stamp
    if local is None:
        rc, local, err = git_run(["rev-parse", "HEAD"], cwd=clone,
                                 timeout=30)
        if rc != 0 or not _SHA_RE.fullmatch(local or ""):
            result["inconclusive"] = True
            result["status"] = "inconclusive"
            result["error"] = (f"cannot read local HEAD: "
                               f"{err or 'empty/invalid rev-parse'}")
            return result
    result["local"] = local
    remote, remote_err = remote_main()
    result["remote"] = remote
    if remote is None:
        result["inconclusive"] = True
        result["status"] = "inconclusive"
        result["error"] = f"cannot reach remote main: {remote_err}"
        return result
    if sha_equal(local, remote):
        return result
    result["update_available"] = True
    result["status"] = "update_available"
    return result


def _plain_dir(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except OSError:
        return False


def _git_dir_ok(clone):
    """True when clone/.git is a real directory, or a gitdir
    pointer file (linked worktree / separate-git-dir) naming a
    structurally valid gitdir. The target legitimately lives
    OUTSIDE the clone for worktrees, so containment is not
    required; instead HEAD must be sane, the common dir
    (commondir file when present, else the target itself) must
    hold objects/ + refs/, and a gitdir backlink file, when
    present, must point back at this clone's .git file. A
    symlink .git or a pointer to a non-gitdir is treated as
    broken (stamp fallback), never followed blindly. Same
    rule as the hooks' deployed-script verifier."""
    git_path = clone / ".git"
    try:
        lst = git_path.lstat()
    except OSError:
        return False
    if stat.S_ISDIR(lst.st_mode):
        return True
    if not stat.S_ISREG(lst.st_mode) or lst.st_size > 4096:
        return False
    try:
        text = _read_fd_bounded(git_path, 4096).decode(
            "utf8").strip()
    except (OSError, ValueError, UnicodeDecodeError):
        return False
    lines = text.splitlines()
    if len(lines) != 1 or not lines[0].startswith("gitdir:"):
        return False
    target_text = lines[0][len("gitdir:"):].strip()
    if not target_text or any(ord(c) < 32 or ord(c) == 127
                              for c in target_text):
        return False
    target = pathlib.Path(target_text)
    if not target.is_absolute():
        target = pathlib.Path(os.path.normpath(clone / target))
    if not _plain_dir(target):
        return False
    try:
        head = _read_fd_bounded(target / "HEAD", 4096).decode(
            "utf8").strip()
        if not (re.fullmatch(r"ref: refs/[^\s]+", head)
                or re.fullmatch(r"[0-9a-fA-F]{7,64}", head)):
            return False
        common = target
        if (target / "commondir").exists() \
                or (target / "commondir").is_symlink():
            rel = _read_fd_bounded(
                target / "commondir", 4096).decode("utf8").strip()
            if not rel or any(ord(c) < 32 or ord(c) == 127
                              for c in rel):
                return False
            common = pathlib.Path(rel)
            if not common.is_absolute():
                common = pathlib.Path(
                    os.path.normpath(target / common))
        if not _plain_dir(common) \
                or not _plain_dir(common / "objects") \
                or not _plain_dir(common / "refs"):
            return False
        if (target / "gitdir").exists() \
                or (target / "gitdir").is_symlink():
            back = _read_fd_bounded(
                target / "gitdir", 4096).decode("utf8").strip()
            if not back or os.path.realpath(back) != \
                    os.path.realpath(git_path):
                return False
    except (OSError, ValueError, UnicodeDecodeError):
        return False
    return True


def check(clone, stamp_path=None):
    stamp_path = DEFAULT_STAMP if stamp_path is None else stamp_path
    if (clone / ".git").exists() or (clone / ".git").is_symlink():
        if not _git_dir_ok(clone):
            result = _check_archive(stamp_path)
            note = (f"ignored broken .git at {clone} (symlink or "
                    "invalid gitdir pointer); "
                    "fell back to deploy stamp")
            result["error"] = note + (
                f"; {result['error']}" if result["error"] else "")
            return result
        rc, local, err = git_run(["rev-parse", "HEAD"], cwd=clone,
                                 timeout=30)
        if rc == 0 and _SHA_RE.fullmatch(local or ""):
            return _check_clone(clone, stamp_path, local=local)
        # A broken .git (empty/corrupt dir, garbage file, unborn
        # HEAD, git missing) must not hijack the mode: a valid
        # deploy stamp still decides, exactly as in no-clone mode.
        # The fallback is explained in error (also on success, so
        # the broken clone is visible instead of silently ignored);
        # with no valid stamp the archive result already says
        # needs_deploy_stamp/inconclusive, now with both causes.
        result = _check_archive(stamp_path)
        note = (f"ignored broken .git at {clone} (cannot read "
                f"HEAD: {err or 'empty/invalid rev-parse'}); "
                "fell back to deploy stamp")
        result["error"] = note + (
            f"; {result['error']}" if result["error"] else "")
        return result
    return _check_archive(stamp_path)


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    clone = _canonical_expand(argv[0]) if argv else DEFAULT_CLONE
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
