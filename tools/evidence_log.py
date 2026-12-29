#!/usr/bin/env python3
"""Per-chat memory-evidence log (script-only, zero AI).

Canonical copy: repo tools/evidence_log.py, deployed to
~/workspace/memory-tools/evidence_log.py.

Evidence for memory write/edit/delete reports is appended here
instead of being hand-formatted by the agent: one file per chat,
~/memory/evidence-<chat-id first 8 chars>.md, newest section on
top (the client has no anchor/line jump into a memory file, so
opening the file must show the latest evidence first). Each section
title is "## YYYY-MM-DD HH:MM <first sentence of the user's request,
first 20 chars>" (Asia/Shanghai). Two-level titles: the file's top
heading is "# 记忆证据 · <chat title>" when --chat-title is passed
(updated on every append that passes it, so a renamed chat syncs;
without it the existing heading is kept, defaulting to
"# 记忆证据（本对话）"). The report then attaches ONE
native navigation card (memory.item -> this file, title
「记忆证据（N 条）」, subtitle = section title); the toggle in the
space About card (evidence-card.json) controls whether the card is
attached at all.

Subcommands (all print one JSON object):
  append --chat-id <id> [--chat-title "<chat title>"]
         --request "<user request>"
         --evidence "<path:line — key sentence>" [--evidence ...]
      -> {"file": "~/memory/evidence-xxxxxxxx.md",
          "title": "YYYY-MM-DD HH:MM <...>", "count": N}
  cleanup [--days 7] [--keep-chat-ids id1,id2] [--dry-run]
      Delete evidence-*.md whose mtime is older than --days, plus
      (when --keep-chat-ids is given) orphans whose chat prefix is
      not in the keep list — the daily cleanup hook runs the expiry
      half script-only; chat-existence comparison is done by Muse
      passing the live chat ids. Safety rails (delete-data P0):
      --days must be >= 1; an explicitly empty --keep-chat-ids is
      refused (it would orphan everything); orphan deletion needs
      an mtime at least 1 day old (grace period, so a just-deleted
      or just-created chat's log is never swept in the same run);
      at most 50 files are deleted per run, oldest first, the rest
      reported as remaining/deferred; a filename prefix that only
      partially overlaps a keep id's normalized prefix (prefix
      collision, e.g. a short/legacy prefix) is conservatively
      kept and reported in collisions instead of orphan-deleted.
      Expiry (--days) is unaffected by keep/grace/collision.
      -> {"deleted": [...], "kept": N, "days": D, "dryRun": bool,
          "remaining": N, "deferred": [...], "graceKept": [...],
          "collisionKept": [...], "collisions": [...],
          "maxDeletions": 50, "locksDeleted": [...]}
  list -> {"files": [{"file", "chatPrefix", "sizeBytes",
                      "modifiedAt"}...]}

Writes are atomic (tmp + rename + fsync, preserving the original
file's permission bits; new files are 600) under a per-file flock so
concurrent appends cannot interleave; a file over 200KB drops its
oldest sections. A single append whose own section cannot fit in
200KB is refused outright (nothing written, split the append) —
it is never silently truncated while "count" reports every line. Cleanup also removes stale per-file lock files
(.evidence-<prefix>.lock) whose evidence file is gone or whose mtime
is older than the expiry window — a lock held by a live append is
never touched (non-blocking flock probe first). Home override for tests: --home or
$MEMORY_TOOLS_HOME; a nonexistent home is an error (exit 1),
never a successful empty result or a silently created tree.
"""
import argparse
import bisect
import fcntl
import json
import os
import re
import secrets
import stat
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
    SHANGHAI = ZoneInfo("Asia/Shanghai")
except Exception:  # pragma: no cover - zoneinfo data missing
    SHANGHAI = timezone(timedelta(hours=8))

HEADER = "# 记忆证据（本对话）\n\n"
_HEADER_RE = re.compile(r"^# 记忆证据(?:（本对话）| · .*)\n\n?")
MAX_BYTES = 200 * 1024
# Evidence filename charset, matching the JS side exactly
# (pathPolicy/actions [\p{L}\p{N}\p{M}_-]): letters, numbers and
# combining marks (Unicode category M: Mn/Mc/Me), plus "_" and "-".
# Python [\w-] is NOT the same set — \w excludes every combining
# mark, so evidence-e\u0301.md (decomposed é) or a Devanagari name
# with vowel signs would be an evidence file in JS but invisible
# here. Category checks give exact parity. Generated names stay
# ASCII (chat_prefix cleans to [A-Za-z0-9_-]).
def evidence_prefix(name):
    """Chat prefix of an evidence-<prefix>.md filename, else None."""
    if not isinstance(name, str) or not name.startswith("evidence-") \
            or not name.endswith(".md"):
        return None
    prefix = name[len("evidence-"):-len(".md")]
    if not prefix or not all(
            c in "_-" or unicodedata.category(c)[0] in "LNM"
            for c in prefix):
        return None
    return prefix


def lock_prefix(name):
    """Chat prefix of a .evidence-<prefix>.lock filename, else None."""
    if not isinstance(name, str) or not name.startswith(".evidence-") \
            or not name.endswith(".lock"):
        return None
    return evidence_prefix("evidence-" + name[len(".evidence-"):-len(".lock")]
                           + ".md")
_SENTENCE_END = re.compile(r"[。！？.!?\n]")
# Orphan (chat gone) deletion grace: mtime must be at least this old.
ORPHAN_GRACE_SECONDS = 86400
# Hard cap on files deleted by one cleanup run (oldest first).
MAX_CLEANUP_DELETIONS = 50
# Complexity bounds enforced before work: evidence lines, keep
# list, directory scans and lock waits are all capped so a
# poisoned invocation/directory cannot hang or quadratically
# blow up the daily cleanup / append path.
MAX_EVIDENCE_LINES = 1000
MAX_EVIDENCE_LINE_CHARS = 10000
MAX_EVIDENCE_TOTAL_CHARS = 100000
MAX_KEEP_IDS = 10000
MAX_SCAN_ENTRIES = 10000
LOCK_TIMEOUT_SECONDS = 30.0


def home_dir(args_home=None):
    if args_home:
        return Path(args_home)
    env = os.environ.get("MEMORY_TOOLS_HOME")
    return Path(env) if env else Path.home()


def require_home(home):
    """Existing home directory or raise.

    A nonexistent home (typo'd --home, stale MEMORY_TOOLS_HOME,
    unmounted volume) must not report success: append would
    silently create a fake home tree, list/cleanup would return a
    clean empty result for a home that was never read. An existing
    home without memory/ yet is fine (first append creates it)."""
    home = Path(home)
    if not home.is_dir():
        raise ValueError(
            f"home 不存在或不是目录：{home}，拒绝执行"
            "（检查 --home / MEMORY_TOOLS_HOME）")
    return home


def clean_chat_id(chat_id):
    """Full chat id normalized the same way append derives the file
    prefix: strip every char outside [A-Za-z0-9_-]."""
    return re.sub(r"[^A-Za-z0-9_-]", "", str(chat_id or ""))


def chat_prefix(chat_id):
    cleaned = clean_chat_id(chat_id)
    if not cleaned:
        raise ValueError("chat-id 为空或不合法")
    return cleaned[:8]


_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


def _clean_surrogates(text):
    """Lone surrogates (argv surrogateescape / JSON escapes)
    become U+FFFD: encoding them strict crashed the append and
    then the error receipt print."""
    return _SURROGATE_RE.sub("\ufffd", str(text or ""))


def section_title(request, now=None):
    """'YYYY-MM-DD HH:MM <first sentence, first 20 chars>'."""
    text = str(request or "").strip()
    first = _SENTENCE_END.split(text, maxsplit=1)[0].strip() if text else ""
    first = re.sub(r"\s+", " ", first)[:20] or "记忆证据"
    stamp = (now or datetime.now(SHANGHAI)).strftime("%Y-%m-%d %H:%M")
    return f"{stamp} {first}"


def header_for(chat_title=None, existing=""):
    """Top heading: chat title wins, else keep existing, else default."""
    title = re.sub(r"\s+", " ",
                   _clean_surrogates(chat_title)[:500]
                   ).strip().lstrip("#").strip()[:200]
    if title:
        return f"# 记忆证据 · {title}\n\n"
    m = _HEADER_RE.match(existing or "")
    return (m.group(0).rstrip("\n") + "\n\n") if m else HEADER


def _sections(body):
    """Split an evidence file body into sections (newest first)."""
    body = _HEADER_RE.sub("", body, count=1)
    parts = re.split(r"(?m)^(?=## )", body.strip("\n"))
    return [p.rstrip("\n") for p in parts if p.strip()]


def _render(sections, header=HEADER):
    # Linear: encode each section once, drop oldest (tail) by
    # cumulative size instead of re-encoding the whole file per
    # dropped section (quadratic on many-section files).
    header_bytes = len(header.encode("utf8"))
    sizes = [len(sec.encode("utf8")) + 2 for sec in sections]
    total = header_bytes + sum(sizes)
    keep = len(sections)
    while total > MAX_BYTES and keep > 1:
        keep -= 1
        total -= sizes[keep]
    sections = sections[:keep]
    text = header + "\n\n".join(sections) + "\n"
    if len(text.encode("utf8")) > MAX_BYTES:
        # Single oversized section: byte-truncate at a line
        # boundary in one pass.
        raw = text.encode("utf8")[:MAX_BYTES]
        cut = raw.rfind(b"\n")
        text = raw[:cut + 1].decode("utf8", errors="ignore") \
            if cut > 0 else ""
    return text


def _ensure_private_dir(path):
    """Create `path`/missing ancestors owner-only (700), matching
    the audit's private-directory rule from birth; existing
    directories are never silently re-moded."""
    missing = []
    cursor = path
    while not cursor.exists():
        missing.append(cursor)
        if cursor.parent == cursor:
            break
        cursor = cursor.parent
    for directory in reversed(missing):
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            continue
        lst = directory.lstat()
        if not stat.S_ISDIR(lst.st_mode):
            raise ValueError(
                f"目录组件是符号链接/非目录，拒绝：{directory}")
        os.chmod(directory, 0o700)


def _mem_dir(home, create=False):
    """~/memory with symlink containment: the directory itself
    must not redirect elsewhere (home may be a symlink, e.g. a
    temp dir, but memory/ under it may not)."""
    mem = Path(home) / "memory"
    if create:
        _ensure_private_dir(mem)
    if mem.exists() or mem.is_symlink():
        expected = Path(os.path.realpath(home)) / "memory"
        if mem.is_symlink() or Path(os.path.realpath(mem)) != expected:
            raise ValueError(
                "~/memory 经符号链接指向别处，拒绝操作")
    return mem


def _acquire_lock(lock_path, timeout=None, create=True):
    """Per-file append lock with lock-file generation safety.

    Cleanup unlinks stale lock files; a waiter that opened the
    old inode would then hold a lock nobody else contends (the
    classic split-lock race: new appends create a fresh lock
    file and both proceed). So after flock, verify the path
    still names the locked inode; on mismatch, release and
    retry against the new generation. Symlink lock files are
    refused (O_NOFOLLOW).

    timeout=None blocks (append path); a numeric timeout bounds
    the wait and returns None on expiry (cleanup path: defer,
    never wedge the daily hook behind a stuck append).
    Returns an open fd, or None when create=False and the lock
    file does not exist / the wait timed out.
    """
    # Never wait unbounded: a stuck holder must fail the append
    # (caller retries) instead of wedging it forever.
    if timeout is None:
        timeout = LOCK_TIMEOUT_SECONDS
    deadline = time.monotonic() + timeout
    while True:
        flags = os.O_RDWR | (os.O_CREAT if create else 0) \
            | getattr(os, "O_NONBLOCK", 0)
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(lock_path, flags, 0o600)
        except FileNotFoundError:
            return None
        except OSError as e:
            raise ValueError(f"锁文件不合法或不可打开：{lock_path}（{e}）")
        try:
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode) or fst.st_nlink > 1:
                os.close(fd)
                raise ValueError(
                    f"锁文件不合法（硬链接/非普通文件）：{lock_path}")
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        os.close(fd)
                        return None
                    time.sleep(0.02)
            try:
                path_ino = lock_path.lstat().st_ino
            except OSError:
                path_ino = None
            if path_ino == fst.st_ino:
                return fd
            # Lock file was unlinked/replaced while we waited:
            # our lock is on a dead generation. Retry.
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            if time.monotonic() >= deadline:
                return None
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise


def _atomic_write(path, text):
    """Tmp+rename through a pinned parent dir fd: parent must be
    a real directory (no symlink component at the final level),
    target absent or regular single-link. A swap to symlink/
    hardlink after the check is re-verified in the pinned dir
    immediately before rename."""
    _ensure_private_dir(path.parent)
    dir_fd = os.open(path.parent, os.O_RDONLY
                     | getattr(os, "O_DIRECTORY", 0)
                     | getattr(os, "O_NOFOLLOW", 0))
    tmp_name = f".{path.name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
    try:
        try:
            lst = os.stat(path.name, dir_fd=dir_fd,
                          follow_symlinks=False)
            if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1:
                raise ValueError(
                    f"目标是符号链接/硬链接/非普通文件，拒绝写入：{path}")
            mode = lst.st_mode & 0o755
        except FileNotFoundError:
            mode = 0o600
        fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                     0o600, dir_fd=dir_fd)
        try:
            with os.fdopen(fd, "w", encoding="utf8") as f:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode, dir_fd=dir_fd)
            try:
                lst = os.stat(path.name, dir_fd=dir_fd,
                              follow_symlinks=False)
                if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1:
                    raise ValueError(
                        f"目标已被替换为链接/非普通文件，拒绝写入：{path}")
            except FileNotFoundError:
                pass
            os.rename(tmp_name, path.name, src_dir_fd=dir_fd,
                      dst_dir_fd=dir_fd)
            os.fsync(dir_fd)
        finally:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass
    finally:
        os.close(dir_fd)


def append_evidence(home, chat_id, request, evidence, now=None,
                    chat_title=None):
    home = require_home(home)
    prefix = chat_prefix(chat_id)
    items = list(evidence or [])
    if len(items) > MAX_EVIDENCE_LINES:
        raise ValueError(
            f"--evidence 条数超过上限（{MAX_EVIDENCE_LINES}）")
    lines = []
    total_chars = 0
    for item in items:
        line = re.sub(r"\s*\n\s*", " ",
                      _clean_surrogates(item)
                      [:MAX_EVIDENCE_LINE_CHARS + 1]).strip()
        if len(line) > MAX_EVIDENCE_LINE_CHARS:
            raise ValueError(
                f"单条 --evidence 超过上限"
                f"（{MAX_EVIDENCE_LINE_CHARS} 字符）")
        if not line:
            continue
        total_chars += len(line)
        if total_chars > MAX_EVIDENCE_TOTAL_CHARS:
            raise ValueError(
                f"--evidence 总长超过上限"
                f"（{MAX_EVIDENCE_TOTAL_CHARS} 字符）")
        lines.append(line if line.startswith("- ") else f"- {line}")
    if not lines:
        raise ValueError("至少需要一条 --evidence")
    title = section_title(
        _clean_surrogates(request)[:1000], now)
    section = f"## {title}\n" + "\n".join(lines)
    # The new section alone must fit the file cap (plus a header
    # allowance): _render byte-truncates a single oversized
    # section at a line boundary, which silently dropped the
    # tail of a 1000-line append while count reported all 1000.
    # Refuse instead, before creating anything, so the caller
    # splits the append and every counted line really lands.
    section_bytes = len(section.encode("utf8")) + 2
    if section_bytes + 1024 > MAX_BYTES:
        raise ValueError(
            f"单次 --evidence 节过大（{section_bytes} 字节，"
            f"文件上限 {MAX_BYTES} 字节），拒绝追加以免静默截断；"
            "请拆成多次 append")
    mem_dir = _mem_dir(home, create=True)
    path = mem_dir / f"evidence-{prefix}.md"
    lock_path = mem_dir / f".evidence-{prefix}.lock"
    fd = _acquire_lock(lock_path)
    if fd is None:
        raise ValueError("证据锁等待超时，请稍后重试")
    try:
        existing = ""
        # Fd-pinned bounded read: O_NOFOLLOW + regular +
        # single-link on the inode actually read (a hardlinked
        # evidence file could otherwise copy secret content
        # into the new evidence file).
        dir_fd = os.open(mem_dir, os.O_RDONLY
                         | getattr(os, "O_DIRECTORY", 0)
                         | getattr(os, "O_NOFOLLOW", 0))
        try:
            try:
                efd = os.open(path.name, os.O_RDONLY
                              | getattr(os, "O_NOFOLLOW", 0)
                              | getattr(os, "O_NONBLOCK", 0),
                              dir_fd=dir_fd)
            except FileNotFoundError:
                efd = None
            if efd is not None:
                try:
                    lst = os.fstat(efd)
                    if not stat.S_ISREG(lst.st_mode) \
                            or lst.st_nlink > 1:
                        raise ValueError(
                            "证据文件不是普通单链接文件"
                            "（符号链接/硬链接/FIFO/目录），"
                            f"拒绝追加：{path}")
                    chunks, total = [], 0
                    while total <= MAX_BYTES * 2:
                        chunk = os.read(
                            efd, min(262144,
                                     MAX_BYTES * 2 + 1 - total))
                        if not chunk:
                            break
                        chunks.append(chunk)
                        total += len(chunk)
                    existing = b"".join(chunks).decode(
                        "utf8", errors="replace")
                finally:
                    os.close(efd)
        finally:
            os.close(dir_fd)
        header = header_for(chat_title, existing)
        if len(header.encode("utf8")) + section_bytes > MAX_BYTES:
            raise ValueError(
                "单次 --evidence 节加文件头超过上限"
                f"（{MAX_BYTES} 字节），拒绝追加以免静默截断；"
                "请拆成多次 append")
        _atomic_write(path, _render(
            [section] + _sections(existing), header))
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
    return {"file": f"~/memory/evidence-{prefix}.md",
            "title": title, "count": len(lines)}


def _scan_mem_names(mem_dir, want):
    names, _truncated = _scan_mem_names_truncated(mem_dir, want)
    return names


def _scan_mem_names_truncated(mem_dir, want):
    """(sorted names, scan_truncated): scanning at most
    MAX_SCAN_ENTRIES entries through a pinned dir fd
    (glob+sort would materialize a planted huge directory).
    Truncation is REPORTED, never silent: a cleanup/list over a
    truncated scan must not read as complete (files past the
    scan cap were never examined)."""
    names = []
    truncated = False
    try:
        dir_fd = os.open(mem_dir, os.O_RDONLY
                         | getattr(os, "O_DIRECTORY", 0)
                         | getattr(os, "O_NOFOLLOW", 0))
    except OSError:
        return [], False
    try:
        scanned = 0
        with os.scandir(dir_fd) as it:
            for entry in it:
                scanned += 1
                if scanned > MAX_SCAN_ENTRIES:
                    truncated = True
                    break
                if want(entry.name):
                    names.append(entry.name)
    except OSError:
        return [], truncated
    finally:
        os.close(dir_fd)
    return sorted(names), truncated

def list_evidence(home):
    home = require_home(home)
    mem_dir = _mem_dir(home)
    files = []
    scan_truncated = False
    if mem_dir.is_dir():
        names, scan_truncated = _scan_mem_names_truncated(
            mem_dir, lambda n: evidence_prefix(n) is not None)
        for name in names:
            path = mem_dir / name
            prefix = evidence_prefix(name)
            try:
                st = path.lstat()
            except OSError:
                continue
            if prefix is None or not stat.S_ISREG(st.st_mode) \
                    or st.st_nlink > 1:
                continue
            files.append({
                "file": f"~/memory/{path.name}",
                "chatPrefix": prefix,
                "sizeBytes": st.st_size,
                "modifiedAt": datetime.fromtimestamp(
                    st.st_mtime, timezone.utc).isoformat()
                .replace("+00:00", "Z"),
            })
    return {"files": files, "scanTruncated": scan_truncated}


def _normalize_keep(keep_chat_ids):
    """Keep list -> [(raw, cleaned_full_id, canonical_prefix)].

    None means "no keep list" (expiry only). Anything else must be a
    non-empty list of non-empty, valid chat ids: an empty string /
    empty list / blank entry is refused outright, because treating
    it as "keep nothing" would orphan-delete every evidence file.
    """
    if keep_chat_ids is None:
        return None
    if isinstance(keep_chat_ids, str):
        keep_chat_ids = [keep_chat_ids]
    entries = list(keep_chat_ids)
    if len(entries) > MAX_KEEP_IDS:
        raise ValueError(
            f"--keep-chat-ids 条数超过上限（{MAX_KEEP_IDS}），"
            "拒绝执行 cleanup")
    if not entries:
        raise ValueError(
            "--keep-chat-ids 为空，拒绝执行 cleanup"
            "（空 keep 列表会把全部证据文件当孤儿删除；"
            "只做过期清理时不要传 --keep-chat-ids）")
    keep = []
    for raw in entries:
        text = str(raw).strip()
        if len(text) > 200:
            raise ValueError(
                "--keep-chat-ids 含过长的 chat-id，拒绝执行 cleanup")
        cleaned = clean_chat_id(text)
        if not text or not cleaned:
            raise ValueError(
                f"--keep-chat-ids 含空或不合法的 chat-id：{raw!r}，"
                "拒绝执行 cleanup")
        keep.append((text, cleaned, cleaned[:8]))
    return keep


def cleanup_evidence(home, days=7, keep_chat_ids=None, dry_run=False,
                     now_ts=None, max_deletions=MAX_CLEANUP_DELETIONS):
    if isinstance(days, bool) or not isinstance(days, int) or days < 1:
        raise ValueError(
            f"--days 必须 ≥1（收到 {days!r}），拒绝执行 cleanup")
    if isinstance(max_deletions, bool) \
            or not isinstance(max_deletions, int) \
            or not 1 <= max_deletions <= 1000:
        raise ValueError(f"单次删除上限必须 ≥1（收到 {max_deletions!r}）")
    home = require_home(home)
    keep = _normalize_keep(keep_chat_ids)
    keep_prefixes = {prefix for _, _, prefix in keep} if keep else set()
    # Collision lookup structures (bisect, not O(files x keep)):
    _cleaned_sorted = sorted(c for _, c, _ in keep) if keep else []
    _canon_sorted = sorted(keep_prefixes)
    _cleaned_set = set(_cleaned_sorted)
    _by_cleaned = {}
    _by_canon = {}
    for _raw, _cleaned, _canon in keep or []:
        _by_cleaned.setdefault(_cleaned, []).append(
            (_raw, _cleaned, _canon))
        _by_canon.setdefault(_canon, []).append(
            (_raw, _cleaned, _canon))
    now = now_ts if now_ts is not None else time.time()
    cutoff = now - days * 86400
    grace_cutoff = now - ORPHAN_GRACE_SECONDS
    mem_dir = _mem_dir(home)
    candidates = []  # (mtime, name, path, inode) eligible
    grace_kept, collision_kept, collisions = [], [], []
    total = 0
    scan_truncated = False
    if mem_dir.is_dir():
        names, scan_truncated = _scan_mem_names_truncated(
            mem_dir, lambda n: evidence_prefix(n) is not None)
        for name in names:
            path = mem_dir / name
            prefix = evidence_prefix(name)
            try:
                lst = path.lstat()
            except OSError:
                continue
            # Symlink/non-regular/hardlink evidence is never
            # followed or deleted here.
            if prefix is None or not stat.S_ISREG(lst.st_mode) \
                    or lst.st_nlink > 1:
                continue
            total += 1
            mtime = lst.st_mtime
            if mtime < cutoff:
                # Expiry is independent of keep/grace/collision.
                candidates.append((mtime, path.name, path, lst.st_ino))
                continue
            if keep is None or prefix in keep_prefixes:
                continue
            # Orphan candidate. Prefix-collision guard: the filename
            # prefix is not the canonical 8-char prefix of any keep
            # id, but partially overlaps one (short/legacy filename
            # prefix inside a keep id, or an over-long filename
            # prefix starting with a keep prefix). Ownership is
            # ambiguous, so keep the file and report it instead of
            # orphan-deleting a possibly-live chat's evidence.
            colliding = []
            # prefix starts with a canonical prefix (over-long):
            if prefix[:8] in keep_prefixes and len(prefix) != 8:
                colliding += _by_canon.get(prefix[:8], [])
            # a cleaned/canon id starts with prefix (short/legacy):
            for _sorted, _is_canon in (
                    (_cleaned_sorted, False), (_canon_sorted, True)):
                _i = bisect.bisect_left(_sorted, prefix)
                while _i < len(_sorted) and \
                        _sorted[_i].startswith(prefix):
                    if _is_canon:
                        colliding += _by_canon.get(_sorted[_i], [])
                    else:
                        colliding += _by_cleaned.get(
                            _sorted[_i], [])
                    _i += 1
                    if len(colliding) > 20:
                        break
            # prefix starts with a full cleaned id:
            for _cut in range(1, len(prefix)):
                if prefix[:_cut] in _cleaned_set:
                    colliding += _by_cleaned.get(prefix[:_cut], [])
            # Dedupe, cap report size.
            _seen = set()
            colliding = [e for e in colliding
                         if not (e in _seen or _seen.add(e))][:20]
            if colliding:
                collision_kept.append(f"~/memory/{path.name}")
                collisions.append({
                    "file": f"~/memory/{path.name}",
                    "chatPrefix": prefix,
                    "keepChatIds": [raw for raw, _, _ in colliding],
                    "keepPrefixes": sorted(
                        {canon for _, _, canon in colliding}),
                })
                continue
            if mtime > grace_cutoff:
                # Grace period: orphan mtime must be >= 1 day old.
                grace_kept.append(f"~/memory/{path.name}")
                continue
            candidates.append((mtime, path.name, path, lst.st_ino))
    # Single-run cap: oldest first; the rest stay for the next run.
    candidates.sort(key=lambda c: (c[0], c[1]))
    to_delete = candidates[:max_deletions]
    deferred = candidates[max_deletions:]
    deleted = []
    lock_deferred = []
    for _mtime, name, path, inode in to_delete:
        if dry_run:
            deleted.append(f"~/memory/{name}")
            continue
        # Serialize with append on the same per-file lock: an
        # append racing cleanup must neither resurrect a deleted
        # file with stale content nor lose its fresh section to
        # the unlink. Bounded wait: a stuck append defers this
        # file to the next run instead of wedging cleanup.
        prefix = evidence_prefix(name)
        fd = _acquire_lock(
            mem_dir / f".evidence-{prefix}.lock", timeout=2.0)
        if fd is None:
            lock_deferred.append(name)
            continue
        try:
            # Re-verify under the lock: same inode, still a
            # regular file, still old enough (an append that
            # landed before we took the lock refreshed mtime).
            try:
                lst = path.lstat()
            except OSError:
                continue  # already gone; nothing to delete
            still_eligible = lst.st_mtime < cutoff or (
                keep is not None and prefix not in keep_prefixes
                and lst.st_mtime <= grace_cutoff)
            if lst.st_ino != inode \
                    or not stat.S_ISREG(lst.st_mode) \
                    or lst.st_nlink > 1 \
                    or not still_eligible:
                lock_deferred.append(name)
                continue
            # Quarantine-rename in the pinned dir, verify inode,
            # then unlink: a swapped-in file is restored, never
            # deleted (check-then-unlink TOCTOU).
            dir_fd = os.open(mem_dir, os.O_RDONLY
                             | getattr(os, "O_DIRECTORY", 0)
                             | getattr(os, "O_NOFOLLOW", 0))
            qname = (f".{name}.del-{os.getpid()}-"
                     f"{secrets.token_hex(6)}")
            try:
                os.rename(name, qname, src_dir_fd=dir_fd,
                          dst_dir_fd=dir_fd)
                qst = os.stat(qname, dir_fd=dir_fd,
                              follow_symlinks=False)
                if qst.st_ino != inode \
                        or not stat.S_ISREG(qst.st_mode) \
                        or qst.st_nlink > 1:
                    try:
                        os.link(qname, name, src_dir_fd=dir_fd,
                                dst_dir_fd=dir_fd)
                        os.unlink(qname, dir_fd=dir_fd)
                    except OSError:
                        pass
                    lock_deferred.append(name)
                    continue
                os.unlink(qname, dir_fd=dir_fd)
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
            deleted.append(f"~/memory/{name}")
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
    # Stale lock files: .evidence-<prefix>.lock left behind by every
    # append. Remove one only when its evidence file is gone (or was
    # just deleted above / would be in dry-run) or the lock itself is
    # older than the expiry window, and only when no live append
    # holds it (non-blocking flock probe). Fresh locks of live
    # evidence files stay.
    locks_deleted = []
    locks_deferred = 0
    if mem_dir.is_dir():
        deleted_names = {Path(d).name for d in deleted}
        lock_names, lock_scan_truncated = \
            _scan_mem_names_truncated(
                mem_dir, lambda n: lock_prefix(n) is not None)
        scan_truncated = scan_truncated or lock_scan_truncated
        for lock_name in lock_names:
            lock = mem_dir / lock_name
            prefix = lock_prefix(lock_name)
            try:
                _llst = lock.lstat()
            except OSError:
                continue
            if prefix is None or not stat.S_ISREG(_llst.st_mode) \
                    or _llst.st_nlink > 1:
                continue
            evidence_name = f"evidence-{prefix}.md"
            evidence_gone = evidence_name in deleted_names or not (
                mem_dir / evidence_name).is_file()
            lock_old = _llst.st_mtime < cutoff
            if not (evidence_gone or lock_old):
                continue
            if len(deleted) + len(locks_deleted) >= max_deletions:
                # Lock deletions share the single-run cap with the
                # evidence deletions above (one budget, not one
                # each): an unbounded stale-lock sweep is still a
                # mass deletion in one run.
                locks_deferred += 1
                continue
            if dry_run:
                locks_deleted.append(f"~/memory/{lock.name}")
                continue
            # Non-blocking probe via the generation-safe lock:
            # unlink only while holding the lock on the inode
            # the path still names; waiters on the old inode
            # detect the generation change and retry.
            try:
                fd = _acquire_lock(lock, timeout=0, create=False)
            except ValueError:
                continue
            if fd is None:
                continue  # a live append holds it; keep
            try:
                lock.unlink()
            except OSError:
                continue
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
                os.close(fd)
            locks_deleted.append(f"~/memory/{lock.name}")
    # Report lists are capped (counts stay exact): a poisoned
    # directory must not turn the JSON receipt into megabytes.
    report_cap = 100
    deferred_names = [f"~/memory/{name}"
                      for _, name, _, _ in deferred] \
        + [f"~/memory/{name}" for name in lock_deferred]
    return {
        "deleted": deleted[:report_cap],
        "deletedCount": len(deleted),
        "kept": total - len(deleted),
        "days": days,
        "dryRun": bool(dry_run),
        "remaining": len(deferred) + len(lock_deferred)
        + locks_deferred,
        "deferred": deferred_names[:report_cap],
        "deferredCount": len(deferred_names),
        "graceKept": grace_kept[:report_cap],
        "graceKeptCount": len(grace_kept),
        "collisionKept": collision_kept[:report_cap],
        "collisionKeptCount": len(collision_kept),
        "collisions": collisions[:report_cap],
        "collisionsCount": len(collisions),
        "maxDeletions": max_deletions,
        "locksDeleted": locks_deleted[:report_cap],
        "locksDeletedCount": len(locks_deleted),
        "locksDeferred": locks_deferred,
        "scanTruncated": scan_truncated,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=None,
                        help="home override (tests)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_append = sub.add_parser("append")
    p_append.add_argument("--chat-id", required=True)
    p_append.add_argument("--chat-title", default=None,
                          help="chat title for the file's top heading "
                               "(updated on every append that passes it)")
    p_append.add_argument("--request", required=True)
    p_append.add_argument("--evidence", action="append", required=True)
    p_cleanup = sub.add_parser("cleanup")
    p_cleanup.add_argument("--days", type=int, default=7,
                           help="expiry age in days, must be >= 1")
    p_cleanup.add_argument("--keep-chat-ids", default=None,
                           help="comma-separated live chat ids; orphan "
                                "evidence files outside this list are "
                                "deleted after a 1-day grace period "
                                "(empty value is refused)")
    p_cleanup.add_argument("--dry-run", action="store_true")
    sub.add_parser("list")
    args = parser.parse_args(argv)
    home = home_dir(args.home)
    try:
        if args.cmd == "append":
            result = append_evidence(home, args.chat_id, args.request,
                                     args.evidence,
                                     chat_title=args.chat_title)
        elif args.cmd == "cleanup":
            keep = args.keep_chat_ids.split(",") \
                if args.keep_chat_ids is not None else None
            result = cleanup_evidence(home, days=args.days,
                                      keep_chat_ids=keep,
                                      dry_run=args.dry_run)
        else:
            result = list_evidence(home)
    except (ValueError, OSError) as e:
        print(json.dumps({"ok": False, "error": str(e)},
                         ensure_ascii=True))
        return 1
    print(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
