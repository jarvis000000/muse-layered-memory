#!/usr/bin/env python3
"""Read-only deployment inventory for a fresh Muse (zero AI).

Prints what of the layered-memory scheme is already in place and the
remaining to-do list. NEVER modifies any file: deployment steps that
change the user's home (installing the skill, registering hooks,
deploying scripts, writing AGENTS.md rules, building the space) are
performed by the agent with the owner's consent, per GUIDE §5/§6.

Usage: python3 tools/bootstrap.py [--home DIR] [--repo DIR]
Exit 0 only when the inventory is complete, 1 when to-dos
remain, 2 when --home is not an existing directory
(fail-closed: an incomplete deployment never exits clean).

Update model (simplified): only "local differs from remote" is
checked — clone HEAD vs remote main, or (no clone, the ordinary
default) deploy-stamp commit vs remote main. The stamp is
~/workspace/memory-tools/scheme-version.json, canonical schema
  {"version": 1, "commit": "<remote main SHA deployed from>",
   "deployedAt": "<ISO8601 time>", "source": "archive" | "clone",
   "repoDir": "~/workspace/muse-layered-memory-<SHA前12位>"}
(repoDir is the archive extraction dir for source="archive";
a clone deployment points it at the clone or omits it.)
(version is the JSON number 1 — 1.0 is the same number to
JS and accepted, canonical writers emit int 1; bool true
is rejected). Legacy stamps
({"version": "<SHA>", "mode": "maintainer"|"normal", ...} or
{"commitSha": "<SHA>", ...}) are read compatibly and normalized;
the next deploy/update rewrites the file canonically — that
rewrite is the migration. A clone is optional and its absence is
never a to-do. Updating happens in the main chat (space About
card hands over a prefilled prompt), never inside the space.
"""
import argparse
import hashlib
import json
from datetime import datetime, timedelta, timezone
import os
import re
import stat
import sys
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


def _read_open_fd_bounded(fd, max_bytes):
    """(bytes, fstat) from an open fd: regular single-link only,
    size cap enforced before/during reading. Does not close fd.
    The stat returned is the inode the bytes came from, so mode/
    size checks bind to the content actually inspected."""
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
    return b"".join(chunks), st


def _open_dir_fd(base, rel_dir):
    """Pinned fd for base/rel_dir, walking each component with
    O_NOFOLLOW. Bootstrap inventories a possibly-poisoned home:
    a static is_symlink() check followed by a path-based read
    left a swap window where a parent directory replaced by a
    symlink redirected the read outside home. Walking dir fds
    binds every component to the inode actually traversed; a
    symlinked component raises ValueError("parent directory is
    a symlink"). Base itself may be a symlink (home/repo often
    is); components below it may not."""
    fd = os.open(base, os.O_RDONLY
                 | getattr(os, "O_DIRECTORY", 0))
    try:
        for part in Path(rel_dir).parts if rel_dir else ():
            if part in ("", ".", ".."):
                raise ValueError(f"unsafe path component: {part!r}")
            try:
                nxt = os.open(part, os.O_RDONLY
                              | getattr(os, "O_DIRECTORY", 0)
                              | getattr(os, "O_NOFOLLOW", 0)
                              | getattr(os, "O_NONBLOCK", 0),
                              dir_fd=fd)
            except OSError:
                # O_NOFOLLOW|O_DIRECTORY on a symlinked dir is
                # ELOOP or ENOTDIR (Linux); lstat in the pinned
                # parent tells a redirect from a non-directory.
                try:
                    lst = os.stat(part, dir_fd=fd,
                                  follow_symlinks=False)
                except OSError:
                    lst = None
                if lst is not None and stat.S_ISLNK(lst.st_mode):
                    raise ValueError(
                        "parent directory is a symlink") from None
                raise
            os.close(fd)
            fd = nxt
    except BaseException:
        os.close(fd)
        raise
    return fd


def _read_rel_bounded(base, rel, max_bytes):
    """(bytes, fstat) of base/rel via pinned parent dir fd +
    O_NOFOLLOW final component: symlink (parent or final),
    hardlink, FIFO and oversize are refused, and no static
    check-then-path-read window remains. Raises OSError/
    ValueError; FileNotFoundError when absent."""
    rel = Path(rel)
    dir_fd = _open_dir_fd(base, rel.parent)
    try:
        try:
            fd = os.open(rel.name, os.O_RDONLY
                         | getattr(os, "O_NOFOLLOW", 0)
                         | getattr(os, "O_NONBLOCK", 0),
                         dir_fd=dir_fd)
        except OSError:
            try:
                lst = os.stat(rel.name, dir_fd=dir_fd,
                              follow_symlinks=False)
            except OSError:
                lst = None
            if lst is not None and stat.S_ISLNK(lst.st_mode):
                raise ValueError("file is a symlink") from None
            raise
    finally:
        os.close(dir_fd)
    try:
        return _read_open_fd_bounded(fd, max_bytes)
    finally:
        os.close(fd)


def _rel_text(base, rel, max_bytes):
    """Text of base/rel (pinned read), else None."""
    try:
        data, _st = _read_rel_bounded(base, rel, max_bytes)
    except (OSError, ValueError):
        return None
    return data.decode("utf8", errors="replace")


def _rel_lstat(base, rel):
    """lstat of base/rel through a pinned parent, else None."""
    rel = Path(rel)
    try:
        dir_fd = _open_dir_fd(base, rel.parent)
    except (OSError, ValueError):
        return None
    try:
        return os.stat(rel.name, dir_fd=dir_fd,
                       follow_symlinks=False)
    except OSError:
        return None
    finally:
        os.close(dir_fd)


# fullmatch only: $ + match would accept a trailing
# newline the TS/hooks grammars reject.
_SHA_RE = re.compile(r"[0-9a-fA-F]{7,64}")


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
    # JSON 1.0 parses to float here but to the number 1 in JS,
    # so the About page cannot reject it; accept exactly 1.0
    # (canonical writers emit int 1; audit still flags float
    # as non-canonical). Bool/other numbers still rejected.
    if isinstance(version, bool) \
            or (isinstance(version, float) and version != 1.0) \
            or (isinstance(version, int) and version != 1):
        return None, "version is not 1"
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
        commit = stamp.get("commitSha")
        if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
            commit = version if isinstance(version, str) else None
        if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
            return None, "commit is not a valid SHA"
        version = 1
    if version == 1.0 and not isinstance(version, bool):
        version = 1
    if type(version) is not int or version != 1:
        return None, "version is not 1"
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
            return None, 'source is not "archive"/"clone"'
    deployed_at = stamp.get("deployedAt")
    if not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, "deployedAt is missing"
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


def read_stamp(home):
    """(normalized stamp dict, "") when home's deploy stamp is
    present and in a known format, else (None, why-not).
    Stamp acceptance unified everywhere: regular file only, no
    symlink, <=64 KiB — symlink/FIFO/directory/oversize is never
    opened or followed (a FIFO open would block bootstrap)."""
    # Parent containment via pinned dir-fd walk (no static
    # is_symlink check then path read): a symlinked
    # workspace/memory-tools parent — or one swapped in
    # mid-check — would let an outside stamp pass inventory
    # as deployed.
    try:
        raw, _st = _read_rel_bounded(home, STAMP_REL, 64 * 1024)
    except FileNotFoundError:
        return None, "missing"
    except ValueError as exc:
        if "parent directory is a symlink" in str(exc):
            return None, "stamp parent directory is a symlink"
        return None, f"not a regular single-link file <=64KiB ({exc})"
    except OSError as exc:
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

# Repo canonical for each deployed tool (hash-checked when a repo
# is present: a drifted-but-parseable 444 script is a to-do, not
# done — existence/syntax/mode alone was fail-open).
TOOL_CANONICAL = {
    "memory_audit.py": "tools/memory_audit.py",
    "collect_memory_snapshot.py":
        "space/tools/collect_memory_snapshot.py",
    "backup_retention.py": "space/tools/backup_retention.py",
    "apply_write_queue.py": "space/tools/apply_write_queue.py",
    "find_duplicates.py": "tools/find_duplicates.py",
    "check_update.py": "tools/check_update.py",
    "evidence_log.py": "tools/evidence_log.py",
}
# GUIDE registry prompt hashes (mirror memory_audit).
HOOK_PROMPT_SHA256 = {
    "side-chat-memory-daily-cleanup": {
        "824cd4a79f45738fa3832f968ed759218936b9a1b242a911f93a1296b15a162f",
        "0b7e06ba3daf6e22deb3a3c870ac297685c06d15c674f31f45e5871adc757ec2"},
    "memory-architecture-audit": {
        "51f77edd7a8ea5f82d6e23a2065e5e97a43e9e5012e6fe5eb4fb13027d65826e",
        "b0eebde392fce4fcefc83c8d1ca3b238f08bfb52ab4d21972ea197d732d8efd8"},
    "memory-pending-push-watch": {
        "c863d849f4c5773dbf0b10a650f262990c4539653fac1d7113a41f00adc36e62",
        "ee552a384713782394f84bf3b2c8d04c23c25108367695cb17ae5045454f3fac"},
    "memory-snapshot-daily": {
        "d2f3a717c9ca997ecc16949e6cb22c7e1e8390fc4aabcd89f0f42ddc56dd4766",
        "a2c153bd0c990e1cc7c1011665382086bb7dd69434019d17789a4141abc9fa74"},
    "memory-repo-update-check": {
        "df5f13b29f65e284a538445b13ccfcfb58c1b4c7cd3b27b7c013eaebacf0164d",
        "8a53732f7d3bf528ea55eba113b85fdc280fa01492eb2fcfd6a97ae61054fa8d"},
}


def _hash_drift(repo, repo_rel, deployed_bytes):
    """True/False when a repo canonical exists to compare,
    None when there is no canonical (no clone: unverifiable
    here, audit reports degraded). A present-but-unreadable or
    symlinked canonical (parent or final) counts as drift
    (unproven source). Pinned rel read: no exists/is_symlink
    static check followed by a path read."""
    if repo is None:
        return None
    try:
        data, _st = _read_rel_bounded(repo, repo_rel,
                                      8 * 1024 * 1024)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except (OSError, ValueError):
        return True
    return hashlib.sha256(data).digest() != \
        hashlib.sha256(deployed_bytes).digest()


def _open_pinned_dir(path):
    """Dir fd for path with the final component O_NOFOLLOW
    (parent chain is the operator/system declaration, as with
    _open_dir_fd's base). Raises OSError/ValueError."""
    path = Path(path)
    if path.name in ("", ".", ".."):
        raise ValueError("unsafe directory path")
    return _open_dir_fd(path.parent, path.name)


def _dir_file_text(dir_fd, name, max_bytes=4096):
    """Text of name inside a pinned dir fd: O_NOFOLLOW +
    O_NONBLOCK final component (a FIFO HEAD/commondir/gitdir
    must refuse, never block the inventory on open)."""
    fd = os.open(name, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0),
                 dir_fd=dir_fd)
    try:
        data, _st = _read_open_fd_bounded(fd, max_bytes)
    finally:
        os.close(fd)
    return data.decode("utf8")


def _dir_entry_is_dir(dir_fd, name):
    try:
        return stat.S_ISDIR(os.stat(
            name, dir_fd=dir_fd, follow_symlinks=False).st_mode)
    except OSError:
        return False


def _git_dir_ok(repo):
    """Same structural rule as check_update._git_dir_ok and the
    hooks' verifier: .git dir, or a gitdir pointer file
    (worktree / separate-git-dir, target legitimately outside
    the clone) with sane HEAD, commondir holding objects/ +
    refs/, and a backlink pointing at this .git when present.
    Inventory only — misjudging here reports a to-do, it never
    gates execution. Reads are pinned: .git via the repo dir
    fd, gitdir files via the target dir fd (final component
    O_NOFOLLOW + O_NONBLOCK), so a FIFO or a swapped symlink
    cannot hang or redirect the inventory."""
    git_lst = _rel_lstat(repo, ".git")
    if git_lst is None:
        return False
    if stat.S_ISDIR(git_lst.st_mode):
        return True
    if not stat.S_ISREG(git_lst.st_mode) or git_lst.st_size > 4096:
        return False
    target_fd = common_fd = None
    try:
        data, _st = _read_rel_bounded(repo, ".git", 4096)
        lines = data.decode("utf8").strip().splitlines()
        if len(lines) != 1 or not lines[0].startswith("gitdir:"):
            return False
        target_text = lines[0][len("gitdir:"):].strip()
        if not target_text or any(
                ord(c) < 32 or ord(c) == 127 for c in target_text):
            return False
        target = Path(target_text)
        if not target.is_absolute():
            target = Path(os.path.normpath(Path(repo) / target))
        target_fd = _open_pinned_dir(target)
        head = _dir_file_text(target_fd, "HEAD").strip()
        if not (re.fullmatch(r"ref: refs/[^\s]+", head)
                or re.fullmatch(r"[0-9a-fA-F]{7,64}", head)):
            return False
        common = target
        try:
            os.stat("commondir", dir_fd=target_fd,
                    follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            rel = _dir_file_text(target_fd, "commondir").strip()
            if not rel or any(ord(c) < 32 or ord(c) == 127
                              for c in rel):
                return False
            common = Path(rel)
            if not common.is_absolute():
                common = Path(os.path.normpath(target / common))
        common_fd = target_fd if common == target else \
            _open_pinned_dir(common)
        if not (_dir_entry_is_dir(common_fd, "objects")
                and _dir_entry_is_dir(common_fd, "refs")):
            return False
        try:
            os.stat("gitdir", dir_fd=target_fd,
                    follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            back = _dir_file_text(target_fd, "gitdir").strip()
            if not back or os.path.realpath(back) != \
                    os.path.realpath(Path(repo) / ".git"):
                return False
    except (OSError, ValueError, UnicodeDecodeError):
        return False
    finally:
        if common_fd is not None and common_fd != target_fd:
            os.close(common_fd)
        if target_fd is not None:
            os.close(target_fd)
    return True

def inventory(home, repo):
    done, todo = [], []
    def check(label, ok, fix):
        (done if ok else todo).append(label if ok else f"{label} — {fix}")
    # Every home/repo read below is a pinned rel read (dir-fd
    # walk + O_NOFOLLOW): no is_symlink/is_file/static check
    # followed by a path-based read a parent swap could redirect.
    # The one outside-repo read (a worktree gitdir target) is
    # likewise pinned by its dir fd in _git_dir_ok.
    _mem_lst = _rel_lstat(home, "MEMORY.md")
    check("MEMORY.md 路由索引存在",
          _mem_lst is not None
          and stat.S_ISREG(_mem_lst.st_mode),
          "按 GUIDE §1.3/§2.1 建纯索引（正文迁主题文件）")
    try:
        _topics_fd = _open_dir_fd(home, "memory/topics")
    except (OSError, ValueError):
        _topics_ok = False
    else:
        os.close(_topics_fd)
        _topics_ok = True
    check("memory/topics/ 主题目录存在", _topics_ok,
          "按用户实际主题建主题文件并在 MEMORY.md 路由")
    agents_text = _rel_text(home, "AGENTS.md", 1_000_000) or ""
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
    # Pinned read: a symlinked parent/final component yields ""
    # (to-do), never redirected content.
    skill_text = _rel_text(
        home,
        "workspace/custom-skills/memory-management/SKILL.md",
        1_000_000) or ""
    # Substantive check, not existence only: an installed skill that
    # still carries the <your-space-slug> placeholder points at no
    # real space, so it is a to-do, not done.
    skill_drift = False
    if repo is not None and skill_text:
        canonical_skill = _rel_text(
            repo, "skills/memory-management/SKILL.md", 1_000_000)
        if canonical_skill is not None:
            placeholder = "<your-space-slug>"
            if placeholder in canonical_skill:
                capture = r"(?P<slug><your-space-slug>|[\w-]+)"
                pattern = re.escape(canonical_skill).replace(
                    re.escape(placeholder), capture)
                first = pattern.find(capture)
                pattern = pattern[:first + len(capture)] + pattern[
                    first + len(capture):].replace(
                        capture, "(?P=slug)")
                skill_drift = re.fullmatch(
                    pattern, skill_text, re.S) is None
            else:
                skill_drift = skill_text != canonical_skill
    check("memory-management skill 已安装",
          bool(skill_text.strip())
          and "<your-space-slug>" not in skill_text
          and not skill_drift,
          "复制 skills/memory-management/SKILL.md 到 "
          "~/workspace/custom-skills/memory-management/ 并把 "
          "<your-space-slug> 占位替换为真实空间 slug"
          + ("（当前文件仍含未替换占位）"
             if "<your-space-slug>" in skill_text else ""))
    for tool in TOOLS:
        # Substantive check: present, non-empty, syntactically
        # valid Python, hash/mode bound to the same pinned inode
        # the bytes came from — an empty/truncated/syntax-broken
        # or parent-redirected deployment must not inventory as
        # done. compile() only parses; nothing is executed.
        problem = ""
        deployed_raw, tool_st = b"", None
        try:
            deployed_raw, tool_st = _read_rel_bounded(
                home, f"workspace/memory-tools/{tool}",
                8 * 1024 * 1024)
        except FileNotFoundError:
            problem = "文件不存在"
        except ValueError as exc:
            if "parent directory is a symlink" in str(exc):
                problem = "部署目录经符号链接指向别处"
            elif "file is a symlink" in str(exc):
                problem = "部署文件是符号链接（须为真实 444 文件）"
            elif "over size cap" in str(exc):
                problem = "读不到或超过大小上限"
            else:
                problem = "部署脚本不是普通单链接文件"
        except OSError:
            problem = "读不到或超过大小上限"
        source = ""
        if not problem:
            if len(deployed_raw) > 2_000_000:
                problem = "读不到或超过大小上限"
            else:
                source = deployed_raw.decode(
                    "utf8", errors="replace")
        if not problem and not source.strip():
            problem = "文件为空"
        if not problem:
            try:
                compile(source,
                        f"~/workspace/memory-tools/{tool}", "exec")
            except (SyntaxError, ValueError) as exc:
                problem = f"语法错误（{exc}）"
        if not problem and _hash_drift(
                repo, TOOL_CANONICAL[tool], deployed_raw):
            problem = "部署脚本与仓库 canonical 哈希不一致（漂移）"
        if not problem and \
                (tool_st.st_mode & 0o777) != 0o444:
            problem = ("部署脚本须 chmod 444 只读"
                       f"（当前 {tool_st.st_mode & 0o777:03o}；"
                       "以 python3 <路径> 运行、不需执行位）")
        check(f"工具脚本 {tool} 已部署", not problem,
              f"从仓库部署到 ~/workspace/memory-tools/{tool}、"
              "chmod 444 只读并实测可运行"
              + (f"（当前：{problem}）" if problem else ""))
    for hook_id in HOOK_IDS:
        enabled = False
        problem = ""
        parsed = None
        raw_def = None
        try:
            raw_bytes, _def_st = _read_rel_bounded(
                home, f"hooks/definitions/{hook_id}.json", 262144)
            raw_def = raw_bytes.decode("utf8", errors="replace")
        except FileNotFoundError:
            problem = "定义文件不存在"
        except ValueError as exc:
            if "parent directory is a symlink" in str(exc):
                problem = "定义目录经符号链接指向别处"
            elif "file is a symlink" in str(exc):
                problem = "定义文件是符号链接"
            else:
                problem = "定义读不到或超过大小上限"
        except OSError:
            problem = "定义读不到或超过大小上限"
        if not problem:
            try:
                parsed = loads_json_safe(raw_def)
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
                    "updated_at_ms",
                    # hook-toggle fencing stamp (apply writes it;
                    # rejecting it made every toggled hook a
                    # permanent bootstrap to-do).
                    "settingId", "setAt"}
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
                elif hashlib.sha256(
                        parsed["prompt"].encode(
                            "utf8", errors="backslashreplace")
                        ).hexdigest() not in \
                        HOOK_PROMPT_SHA256[hook_id]:
                    enabled = False
                    problem = "定义 prompt 与 GUIDE 注册表哈希不一致（漂移）"
                elif parsed.get("delivery") is not None and \
                        parsed.get("delivery") not in (
                            [{"surface": "main"}],
                            {"surface": "main"}):
                    enabled = False
                    problem = "定义 delivery 不是 main chat"
                elif "settingId" in parsed and (
                        not isinstance(parsed["settingId"], str)
                        or len(parsed["settingId"]) > 200):
                    enabled = False
                    problem = "定义 settingId fencing 字段不合法"
                elif "setAt" in parsed and (
                        not isinstance(parsed["setAt"], str)
                        or len(parsed["setAt"]) > 64):
                    enabled = False
                    problem = "定义 setAt fencing 字段不合法"
        script_name = f"{hook_id}.sh"
        if isinstance(parsed, dict) and str(
                parsed.get("script_path", "")).endswith("-2.sh"):
            script_name = f"{hook_id}-2.sh"
        if enabled:
            # One pinned read: content, size and mode all bind to
            # the same inode (no stat-then-read path race).
            try:
                script_raw, script_st = _read_rel_bounded(
                    home, f"hooks/scripts/{script_name}",
                    8 * 1024 * 1024)
            except ValueError as exc:
                enabled = False
                problem = ("钩子脚本目录经符号链接指向别处"
                           if "parent directory is a symlink"
                           in str(exc) else "钩子脚本不存在")
            except OSError:
                enabled = False
                problem = "钩子脚本不存在"
            else:
                if script_st.st_size <= 0:
                    enabled = False
                    problem = "钩子脚本为空"
                elif _hash_drift(repo, f"space/hooks/{hook_id}.sh",
                                 script_raw):
                    enabled = False
                    problem = "钩子脚本与仓库 canonical 哈希不一致（漂移）"
                elif (script_st.st_mode & 0o777) != 0o444:
                    enabled = False
                    problem = ("钩子脚本须 chmod 444 只读"
                               f"（当前 {script_st.st_mode & 0o777:03o}；"
                               "平台以 bash 运行、不需执行位）")
        check(f"钩子 {hook_id} 已注册启用", enabled,
              f"复制 space/hooks/{hook_id}.sh 到 ~/hooks/scripts/、"
              "chmod 444 只读、注册启用并 dry-run 验证"
              + (f"（当前：{problem}）" if problem else ""))
    # Low-cost existence inventory (documented deployment pieces
    # bootstrap used not to look at): the actual ts-spaces slug
    # dir + its tools copies, the side-chat guard files, the two
    # scheme topic files, and praise-memory.json shape. All via
    # _rel_lstat (pinned parent, no symlink following).
    def _is_reg(rel):
        lst = _rel_lstat(home, rel)
        return lst is not None and stat.S_ISREG(lst.st_mode)

    def _is_dir(rel):
        lst = _rel_lstat(home, rel)
        return lst is not None and stat.S_ISDIR(lst.st_mode)

    _slug_env = os.environ.get("MEMORY_SPACE_SLUG") or ""
    if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", _slug_env):
        _slugs = [_slug_env]
    else:
        _slugs = []
        try:
            _ts_fd = _open_dir_fd(home, "workspace/ts-spaces")
        except (OSError, ValueError):
            _ts_fd = None
        if _ts_fd is not None:
            try:
                with os.scandir(_ts_fd) as _it:
                    for _scanned, _entry in enumerate(_it, 1):
                        if _scanned > 200:
                            break
                        if re.fullmatch(r"[\w-]+", _entry.name) \
                                and _is_reg(
                                    "workspace/ts-spaces/"
                                    f"{_entry.name}/tools/"
                                    "collect_memory_snapshot.py"):
                            _slugs.append(_entry.name)
            except OSError:
                _slugs = []
            finally:
                os.close(_ts_fd)
        _slugs.sort()
        if "memory-manager" in _slugs:
            _slugs = ["memory-manager"]
    _slug_ok = False
    _slug_label = "ts-spaces 空间目录与 tools 副本存在"
    for _slug in _slugs:
        if _is_dir(f"workspace/ts-spaces/{_slug}") and all(
                _is_reg(f"workspace/ts-spaces/{_slug}/tools/{_tool}")
                for _tool in ("collect_memory_snapshot.py",
                              "backup_retention.py",
                              "apply_write_queue.py")):
            _slug_ok = True
            _slug_label = (f"ts-spaces 空间目录与 tools 副本存在"
                           f"（slug={_slug}）")
            break
    check(_slug_label, _slug_ok,
          "按 GUIDE 建空间（实际 slug 目录 "
          "~/workspace/ts-spaces/<slug>/ 须含 tools/ 三副本："
          "collect_memory_snapshot.py、backup_retention.py、"
          "apply_write_queue.py）")
    check("守卫文件存在（side-chat-memory-guard README + "
          "authorized-hashes）",
          _is_reg("workspace/side-chat-memory-guard/README.md")
          and _is_reg(
              "workspace/side-chat-memory-guard/"
              "authorized-hashes.txt"),
          "按 GUIDE 部署 ~/workspace/side-chat-memory-guard/"
          "README.md 与 authorized-hashes.txt（旁聊守卫）")
    check("方案主题文件存在（memory-architecture + "
          "side-chat-no-memory）",
          _is_reg("memory/topics/memory-architecture.md")
          and _is_reg("memory/topics/side-chat-no-memory.md"),
          "建 ~/memory/topics/memory-architecture.md 与 "
          "side-chat-no-memory.md 并在 MEMORY.md 路由")
    _praise_lst = _rel_lstat(
        home, "workspace/memory-tools/praise-memory.json")
    if _praise_lst is None:
        # Absent is the correct default: deployment must not
        # pre-create it (praise memory is opt-in, default off).
        check("praise-memory.json 未预建（夸奖记忆默认关）",
              True, "")
    else:
        _praise_ok = False
        if stat.S_ISREG(_praise_lst.st_mode):
            try:
                _praise = loads_json_safe(_read_rel_bounded(
                    home,
                    "workspace/memory-tools/praise-memory.json",
                    65536)[0])
                _praise_ok = isinstance(_praise, dict) and \
                    isinstance(_praise.get("enabled"), bool)
            except (OSError, ValueError):
                _praise_ok = False
        check("praise-memory.json 存在且 enabled 为布尔值",
              _praise_ok,
              "praise-memory.json 不应预建；已存在时 enabled "
              "须为布尔值（true/false），修复或删除该文件")
    snapshot_problem = ""
    try:
        snapshot_bytes, snapshot_st = _read_rel_bounded(
            home, "workspace/memory-tools/memory-snapshot.json",
            64 * 1024 * 1024)
    except (OSError, ValueError):
        snapshot_bytes, snapshot_st = None, None
        snapshot_problem = "快照缺失或经符号链接指向别处"
    if snapshot_st is not None and \
            (snapshot_st.st_mode & 0o777) != 0o600:
        snapshot_problem = "快照权限须为 600（含全部记忆正文）"
    elif snapshot_bytes is not None:
        try:
            snapshot_obj = loads_json_safe(snapshot_bytes)
        except ValueError:
            snapshot_obj = None
        if not isinstance(snapshot_obj, dict) \
                or not isinstance(snapshot_obj.get("files"), list) \
                or not snapshot_obj["files"] \
                or not isinstance(
                    snapshot_obj.get("memoryChars"), int) \
                or snapshot_obj["memoryChars"] <= 0:
            snapshot_problem = "快照为空/不可解析（files/memoryChars 不合法）"
        else:
            captured = snapshot_obj.get("capturedAt")
            try:
                captured_dt = datetime.fromisoformat(
                    str(captured).replace("Z", "+00:00"))
                if captured_dt.tzinfo is None:
                    captured_dt = captured_dt.replace(
                        tzinfo=timezone.utc)
            except ValueError:
                captured_dt = None
            now = datetime.now(timezone.utc)
            if captured_dt is None:
                snapshot_problem = "快照 capturedAt 缺失/不合法"
            elif captured_dt > now + timedelta(minutes=5):
                snapshot_problem = "快照 capturedAt 在未来"
            elif now - captured_dt > timedelta(hours=26):
                snapshot_problem = "快照已过期（capturedAt 超 26 小时）"
    check("快照文件存在（首次手动同步已做）",
          not snapshot_problem,
          "空间建好后首次手动同步快照：空间隔离读不到本机文件，"
          "auto 导入会唤醒 Muse 采集推送兜底，确认空间显示真实文件数"
          + (f"（当前：{snapshot_problem}）"
             if snapshot_problem else ""))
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
            '"deployedAt":"<ISO8601 时间>","source":"archive",'
            '"repoDir":"~/workspace/muse-layered-memory-'
            '<SHA前12位>"}'
            "（从克隆部署则 source 为 \"clone\"）；"
            "无版本戳时更新检查只能报 needs_deploy_stamp")
    git_lst = _rel_lstat(repo, ".git") if repo is not None else None
    git_ok = repo is not None and _git_dir_ok(repo)
    if git_ok:
        done.append("仓库克隆存在（可选：更新检查比对本地 HEAD 与远端，不同即有更新）")
    elif git_lst is not None:
        todo.append("仓库 .git 损坏/经符号链接指向别处 — "
                    "修复克隆或删除残留 .git（无克隆是默认常态，"
                    "更新检查回退版本戳比对）")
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
    def emit(text="", stream=None):
        # Safe output: inventory items can carry lone surrogates
        # (definition values, surrogateescape paths); print()
        # would crash and swallow the whole inventory.
        data = (str(text) + "\n").encode(
            "utf8", errors="backslashreplace")
        buffer = getattr(stream or sys.stdout, "buffer", None)
        if buffer is not None:
            buffer.write(data)
        else:  # redirected StringIO in tests
            (stream or sys.stdout).write(data.decode("utf8"))

    if not home.is_dir():
        emit(f"错误: home 不存在或不是目录：{home}",
             stream=sys.stderr)
        return 2
    done, todo = inventory(home, repo)
    emit("已就位：")
    for item in done:
        emit(f"  [x] {item}")
    emit("待办（本脚本只盘点、不自动改任何文件；按 GUIDE §5 逐步执行，"
         "改用户文件前先备份并取得同意）：")
    for item in todo:
        emit(f"  [ ] {item}")
    if not todo:
        emit("  （无）部署清单齐全；仍需按 GUIDE §6 验收：审计退出码 0"
              "（或无克隆降级 2 且仅哈希比对跳过、不得报干净）、"
              "落盘链实测一笔（含 L0 文件走文件工具兜底）、"
              "关于卡片与版本戳一致、用户亲自点空间验手感。")
    return 1 if todo else 0


if __name__ == "__main__":
    raise SystemExit(main())
