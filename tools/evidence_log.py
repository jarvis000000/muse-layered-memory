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
oldest sections. Cleanup also removes stale per-file lock files
(.evidence-<prefix>.lock) whose evidence file is gone or whose mtime
is older than the expiry window — a lock held by a live append is
never touched (non-blocking flock probe first). Home override for tests: --home or
$MEMORY_TOOLS_HOME; a nonexistent home is an error (exit 1),
never a successful empty result or a silently created tree.
"""
import argparse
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


def section_title(request, now=None):
    """'YYYY-MM-DD HH:MM <first sentence, first 20 chars>'."""
    text = str(request or "").strip()
    first = _SENTENCE_END.split(text, maxsplit=1)[0].strip() if text else ""
    first = re.sub(r"\s+", " ", first)[:20] or "记忆证据"
    stamp = (now or datetime.now(SHANGHAI)).strftime("%Y-%m-%d %H:%M")
    return f"{stamp} {first}"


def header_for(chat_title=None, existing=""):
    """Top heading: chat title wins, else keep existing, else default."""
    title = re.sub(r"\s+", " ", str(chat_title or "")).strip().lstrip("#").strip()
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
    text = header + "\n\n".join(sections) + "\n"
    # Over the cap: drop oldest sections (tail) until it fits; a
    # single oversized section is truncated line-wise from the end.
    while len(text.encode("utf8")) > MAX_BYTES and len(sections) > 1:
        sections = sections[:-1]
        text = header + "\n\n".join(sections) + "\n"
    if len(text.encode("utf8")) > MAX_BYTES:
        lines = text.splitlines()
        while lines and len(("\n".join(lines) + "\n").encode("utf8")) > MAX_BYTES:
            lines.pop()
        text = "\n".join(lines) + "\n"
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
        try:
            if stat.S_ISDIR(directory.lstat().st_mode):
                os.chmod(directory, 0o700)
        except OSError:
            pass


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
    deadline = None if timeout is None \
        else time.monotonic() + timeout
    while True:
        flags = os.O_RDWR | (os.O_CREAT if create else 0)
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(lock_path, flags, 0o600)
        except FileNotFoundError:
            return None
        except OSError as e:
            raise ValueError(f"锁文件不合法或不可打开：{lock_path}（{e}）")
        try:
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if deadline is not None \
                            and time.monotonic() >= deadline:
                        os.close(fd)
                        return None
                    time.sleep(0.02)
            try:
                path_ino = lock_path.lstat().st_ino
            except OSError:
                path_ino = None
            if path_ino == os.fstat(fd).st_ino:
                return fd
            # Lock file was unlinked/replaced while we waited:
            # our lock is on a dead generation. Retry.
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            if deadline is not None and time.monotonic() >= deadline:
                return None
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise


def _atomic_write(path, text):
    _ensure_private_dir(path.parent)
    if path.is_symlink():
        raise ValueError(f"目标是符号链接，拒绝写入：{path}")
    tmp = path.parent / f".{path.name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
    # Preserve permission bits except setuid/setgid/sticky and
    # group/other write (777 -> 755, 600 stays 600); new = 600.
    try:
        mode = path.lstat().st_mode & 0o755
    except OSError:
        mode = 0o600
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.rename(tmp, path)
        dir_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if tmp.exists():
            tmp.unlink()


def append_evidence(home, chat_id, request, evidence, now=None,
                    chat_title=None):
    home = require_home(home)
    prefix = chat_prefix(chat_id)
    lines = []
    for item in evidence or []:
        line = re.sub(r"\s*\n\s*", " ", str(item)).strip()
        if not line:
            continue
        lines.append(line if line.startswith("- ") else f"- {line}")
    if not lines:
        raise ValueError("至少需要一条 --evidence")
    title = section_title(request, now)
    section = f"## {title}\n" + "\n".join(lines)
    mem_dir = _mem_dir(home, create=True)
    path = mem_dir / f"evidence-{prefix}.md"
    lock_path = mem_dir / f".evidence-{prefix}.lock"
    fd = _acquire_lock(lock_path)
    try:
        existing = ""
        try:
            lst = path.lstat()
        except FileNotFoundError:
            lst = None
        if lst is not None:
            if not stat.S_ISREG(lst.st_mode):
                raise ValueError(
                    f"证据文件不是普通文件（符号链接/FIFO/目录），"
                    f"拒绝追加：{path}")
            # Bounded read: sections are newest-first, so the
            # head holds header + newest sections; a poisoned
            # multi-MB file is truncated by _render anyway.
            with open(path, "rb") as fh:
                existing = fh.read(MAX_BYTES * 2).decode(
                    "utf8", errors="replace")
        _atomic_write(path, _render(
            [section] + _sections(existing),
            header_for(chat_title, existing)))
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
    return {"file": f"~/memory/evidence-{prefix}.md",
            "title": title, "count": len(lines)}


def list_evidence(home):
    home = require_home(home)
    mem_dir = _mem_dir(home)
    files = []
    if mem_dir.is_dir():
        for path in sorted(mem_dir.glob("evidence-*.md"))[:10000]:
            prefix = evidence_prefix(path.name)
            try:
                st = path.lstat()
            except OSError:
                continue
            if prefix is None or not stat.S_ISREG(st.st_mode):
                continue
            files.append({
                "file": f"~/memory/{path.name}",
                "chatPrefix": prefix,
                "sizeBytes": st.st_size,
                "modifiedAt": datetime.fromtimestamp(
                    st.st_mtime, timezone.utc).isoformat()
                .replace("+00:00", "Z"),
            })
    return {"files": files}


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
    if not entries:
        raise ValueError(
            "--keep-chat-ids 为空，拒绝执行 cleanup"
            "（空 keep 列表会把全部证据文件当孤儿删除；"
            "只做过期清理时不要传 --keep-chat-ids）")
    keep = []
    for raw in entries:
        text = str(raw).strip()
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
            or not isinstance(max_deletions, int) or max_deletions < 1:
        raise ValueError(f"单次删除上限必须 ≥1（收到 {max_deletions!r}）")
    home = require_home(home)
    keep = _normalize_keep(keep_chat_ids)
    keep_prefixes = {prefix for _, _, prefix in keep} if keep else set()
    now = now_ts if now_ts is not None else time.time()
    cutoff = now - days * 86400
    grace_cutoff = now - ORPHAN_GRACE_SECONDS
    mem_dir = _mem_dir(home)
    candidates = []  # (mtime, name, path, inode) eligible
    grace_kept, collision_kept, collisions = [], [], []
    total = 0
    if mem_dir.is_dir():
        for path in sorted(mem_dir.glob("evidence-*.md"))[:10000]:
            prefix = evidence_prefix(path.name)
            try:
                lst = path.lstat()
            except OSError:
                continue
            # Symlink/non-regular evidence is never followed or
            # deleted here (its target is not ours to remove).
            if prefix is None or not stat.S_ISREG(lst.st_mode):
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
            colliding = [
                (raw, cleaned, canon) for raw, cleaned, canon in keep
                if prefix.startswith(canon) or canon.startswith(prefix)
                or cleaned.startswith(prefix) or prefix.startswith(cleaned)
            ]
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
                    or not still_eligible:
                # Replaced, or refreshed by an append that landed
                # before we took the lock: keep for the next run.
                lock_deferred.append(name)
                continue
            path.unlink()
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
    if mem_dir.is_dir():
        deleted_names = {Path(d).name for d in deleted}
        for lock in sorted(mem_dir.glob(".evidence-*.lock")):
            prefix = lock_prefix(lock.name)
            if prefix is None or not lock.is_file() or lock.is_symlink():
                continue
            evidence_name = f"evidence-{prefix}.md"
            evidence_gone = evidence_name in deleted_names or not (
                mem_dir / evidence_name).is_file()
            try:
                lock_old = lock.stat().st_mtime < cutoff
            except OSError:
                continue
            if not (evidence_gone or lock_old):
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
    return {
        "deleted": deleted,
        "kept": total - len(deleted),
        "days": days,
        "dryRun": bool(dry_run),
        "remaining": len(deferred) + len(lock_deferred),
        "deferred": [f"~/memory/{name}"
                     for _, name, _, _ in deferred]
        + [f"~/memory/{name}" for name in lock_deferred],
        "graceKept": grace_kept,
        "collisionKept": collision_kept,
        "collisions": collisions,
        "maxDeletions": max_deletions,
        "locksDeleted": locks_deleted,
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
                         ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
