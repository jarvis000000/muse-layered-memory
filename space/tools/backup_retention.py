#!/usr/bin/env python3
"""Backup retention for ~/workspace/memory-tools/backups/.

OPT-IN: automatic deletion is OFF by default. The daily hook runs this
script, but it only reports (dry-run semantics, "enabled": false)
unless the owner explicitly enables it via
~/workspace/memory-tools/retention-config.json
({"enabled": true, "keep": 5, "maxAgeDays": 30}) or the environment
variable MEMORY_RETENTION_ENABLED=1. --enable on the command line is
the same explicit opt-in for a manual run. Deleting the owner's
backups is never a silent default.

Policy when enabled:
  - Group backups by guessed source file (same naming rules the space
    uses to recognize a backup's origin).
  - Always keep the newest backup of each source (one recovery point
    never disappears).
  - Delete a backup when it is beyond the newest `keep` (default 5)
    of its source, or older than `maxAgeDays` (default 30, and not
    the newest).
  - Only files inside the backups directory with backup-shaped names
    are touched; anything else is left alone. Memory files themselves
    are never touched.

Usage: backup_retention.py [--dry-run] [--enable] [--keep N]
       [--max-age-days D] [--dir DIR]
Floors are validated, never silently clamped: keep >= 1 and
maxAgeDays >= 1 (CLI and config alike; booleans are not numbers) —
an invalid value refuses the run with a JSON error and deletes
nothing, instead of a keep=0/maxAgeDays=0 quietly sweeping every
non-newest backup. A retention-config.json that is present but
unparseable / not a JSON object / oversize / a link likewise
refuses the run: falling back to the default keep/maxAgeDays
would delete on parameters the owner never confirmed. Only an
absent config means "defaults, disabled". --dir, when given, must resolve inside
~/workspace/memory-tools/backups/ (the backup directory itself or a
subdirectory); pointing retention at any other directory is refused
so a stray flag can never delete files elsewhere.
Prints one JSON line: {"kept":N,"deleted":M,"deletedNames":[...],
"dryRun":bool,"enabled":bool}. When disabled, "deleted" counts what
WOULD be deleted and nothing is removed. Exit non-zero only on
unexpected errors.
"""
import argparse
import json
import math
import stat
import os
import re
import secrets
import sys
import time

HOME = os.environ.get("MEMORY_TOOLS_HOME") or os.path.expanduser("~")
BACKUP_DIR = os.path.join(HOME, "workspace/memory-tools/backups")
# Unicode letters/digits allowed; ".." and separators rejected below.
NAME_RE = re.compile(r"^\.?[\w][\w.-]*$")


def is_backup_name(name):
    # A name with illegal UTF-8 bytes arrives via scandir as
    # surrogateescape code points; encoding it strict raised
    # UnicodeEncodeError and crashed the whole retention run.
    # Such a name is simply not a backup name: skip it, never
    # delete it, never crash on it.
    if not isinstance(name, str) or not name:
        return False
    try:
        encoded_len = len(name.encode("utf8"))
    except UnicodeEncodeError:
        return False
    return (encoded_len <= 255 and ".." not in name
            and "/" not in name and "\\" not in name
            and not any(ord(c) < 32 or ord(c) == 127 for c in name)
            and bool(NAME_RE.match(name)))


def _decode_backup_source(encoded):
    """Decode a v2/v2t backup-source encoding (see
    apply_write_queue.encode_backup_source for the producer).
    Grammar (the contract every parser, TS included, must
    implement to read Python-produced backup names):
      legacy: <rel with "/"->"__">, only when rel has no "__",
        no "v2-"/"v2t-" prefix, and the result is a plain
        backup-name-safe string (<=160 utf8 bytes).
      v2: "v2-" + escaped rel utf8 bytes, where [A-Za-z0-9.-]
        stay literal, "_"->"__", "/"->"_-", and every other
        byte -> "_xHH" (lowercase hex). Decoding is the exact
        inverse and returns the original rel.
      v2t: "v2t-" + first 117 chars of the v2 body + "-h" +
        sha256(rel utf8)[:24], used when the v2 form would
        exceed 170 chars. Not invertible by design.
    Full form returns the exact rel; truncated form returns a
    stable "v2hash:<sha256-prefix>" grouping token (never a
    real path, so content stays metadata-only and sourcePath
    stays empty, while retention still groups per source).
    Malformed -> ""."""
    if encoded.startswith("v2t-"):
        m = re.fullmatch(r"v2t-.*-h([0-9a-f]{24})", encoded)
        return f"v2hash:{m.group(1)}" if m else ""
    if not encoded.startswith("v2-"):
        return None
    body = encoded[3:]
    out = bytearray()
    i = 0
    while i < len(body):
        ch = body[i]
        if ch == "_":
            nxt = body[i + 1:i + 2]
            if nxt == "_":
                out += b"_"; i += 2
            elif nxt == "-":
                out += b"/"; i += 2
            elif nxt == "x" and re.fullmatch(
                    r"[0-9a-f]{2}", body[i + 2:i + 4]):
                out.append(int(body[i + 2:i + 4], 16)); i += 4
            else:
                return ""
        else:
            try:
                out += ch.encode("utf8")
            except UnicodeEncodeError:
                return ""  # surrogateescape byte: malformed
            i += 1
    try:
        return out.decode("utf8")
    except UnicodeDecodeError:
        return ""


def guess_source_name(name):
    """Mirror of guess_source_name in collect_memory_snapshot.py."""
    # New: <source-encoded>.<YYYYMMDD-HHMMSS-ffffff>.<kind>.bak
    # Collision retry (apply_write_queue.backup): the stamp gains
    # a "-<attempt>" suffix, YYYYMMDD-HHMMSS-ffffff-1 — parsers
    # must accept it or a retried backup groups as unknown.
    # Old: <source-encoded>.<YYYYMMDD-HHMMSS>.<kind>.bak (compatible)
    if not isinstance(name, str):
        return ""
    m = re.match(
        r"^(.+)\.\d{8}-\d{6}(?:-\d{6}(?:-\d+)?|-[\w]+)?\..+$", name)
    if m and m.group(1).startswith(("v2-", "v2t-")):
        return _decode_backup_source(m.group(1)) or ""
    if m:
        return m.group(1).replace("__", "/")
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}(?:-\d{2}-\d{2}-\d{2})?-page-edit\.md$", name)
    if m:
        return m.group(1) + ".md"
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}-.+\.md$", name)
    if m:
        return m.group(1) + ".md"
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}\.md$", name)
    if m:
        return m.group(1) + ".md"
    return ""


MAX_JSON_DEPTH = 100
_JSON_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"', re.S)


def loads_json_safe(raw):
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


def _open_dir_fd(home, rel_dir):
    """Pinned fd for home/rel_dir, O_NOFOLLOW per component: a
    symlinked workspace/memory-tools/backups (or subdir) can
    never redirect retention deletion outside the lexical
    backup tree. Home itself may be a symlink."""
    fd = os.open(home, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        for part in rel_dir.split("/") if rel_dir else []:
            if part in ("", ".", ".."):
                raise OSError(f"unsafe component {part!r}")
            nxt = os.open(part, os.O_RDONLY
                          | getattr(os, "O_DIRECTORY", 0)
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0), dir_fd=fd)
            os.close(fd)
            fd = nxt
    except BaseException:
        os.close(fd)
        raise
    return fd


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--enable", action="store_true",
                    help="explicit opt-in to actually delete (manual run)")
    # default=None distinguishes "flag absent" (fall back to config /
    # documented defaults) from an explicit --keep 0 /
    # --max-age-days 0, which is below the floor and must refuse
    # with exit 2 instead of silently falling back.
    ap.add_argument("--keep", type=int, default=None)
    ap.add_argument("--max-age-days", type=float, default=None)
    ap.add_argument("--dir", default="")
    ap.add_argument("--home", default="")
    args = ap.parse_args()
    home = os.path.expanduser(args.home) if args.home else HOME
    backup_root = os.path.join(
        home, "workspace/memory-tools/backups")
    # --dir must be lexically the backup root or a subdir of it;
    # realpath resolution would happily follow a symlinked
    # backups dir (or subdir) and delete in the target tree.
    sub_rel = ""
    if args.dir:
        # "~/..." expands against --home (the deployment home
        # this run targets), not the process $HOME: with --home
        # pointing elsewhere, expanduser resolved the backup
        # dir under the wrong home and refused/mis-targeted.
        _given = args.dir
        if _given == "~":
            _given = home
        elif _given.startswith("~/"):
            _given = os.path.join(home, _given[2:])
        given = os.path.normpath(_given)
        root_norm = os.path.normpath(backup_root)
        if given == root_norm:
            sub_rel = ""
        elif given.startswith(root_norm + os.sep):
            sub_rel = given[len(root_norm) + 1:].replace(os.sep, "/")
            if any(part in ("", ".", "..")
                   for part in sub_rel.split("/")):
                sub_rel = None
        else:
            sub_rel = None
        if sub_rel is None:
            print(json.dumps(
                {"kept": 0, "deleted": 0, "deletedNames": [],
                 "dryRun": True, "enabled": False,
                 "error": "--dir 必须在备份目录 "
                          "~/workspace/memory-tools/backups/ 内，"
                          f"拒绝在 {args.dir} 上运行保留清理"},
                ensure_ascii=True))
            return 2
    dir_rel = "workspace/memory-tools/backups" + (
        "/" + sub_rel if sub_rel else "")

    def refuse(msg):
        print(json.dumps(
            {"kept": 0, "deleted": 0, "deletedNames": [],
             "dryRun": True, "enabled": False, "error": msg},
            ensure_ascii=True))
        return 2

    # Opt-in resolution: CLI --enable > env > config file > disabled.
    # A present-but-corrupt config refuses the run (same stance as
    # an illegal keep type below): silently falling back to the
    # default keep=5/maxAgeDays=30 while env/CLI enabled deletion
    # deleted backups on parameters nobody confirmed. Only a
    # genuinely absent config (or absent memory-tools dir) means
    # defaults.
    config = {}
    try:
        # Fd-pinned bounded config read: symlink/hardlink/
        # oversize/deep-JSON config must not steer deletion.
        try:
            _dir_fd = _open_dir_fd(home, "workspace/memory-tools")
        except FileNotFoundError:
            _dir_fd = None
        if _dir_fd is not None:
            try:
                _cfd = os.open("retention-config.json", os.O_RDONLY
                               | getattr(os, "O_NOFOLLOW", 0)
                               | getattr(os, "O_NONBLOCK", 0),
                               dir_fd=_dir_fd)
            except FileNotFoundError:
                _cfd = None
            finally:
                os.close(_dir_fd)
            if _cfd is not None:
                try:
                    _lst = os.fstat(_cfd)
                    if not stat.S_ISREG(_lst.st_mode) \
                            or _lst.st_nlink != 1 \
                            or _lst.st_size > 65536:
                        return refuse(
                            "retention-config.json 不合法"
                            "（链接/非普通文件/超过 65536 字节），"
                            "拒绝运行（未删除任何备份）")
                    _chunks, _total = [], 0
                    while _total <= 65536:
                        _chunk = os.read(_cfd, 65537 - _total)
                        if not _chunk:
                            break
                        _chunks.append(_chunk)
                        _total += len(_chunk)
                    _raw = b"".join(_chunks)
                    if len(_raw) > 65536:
                        return refuse(
                            "retention-config.json 超过 65536 "
                            "字节，拒绝运行（未删除任何备份）")
                    loaded = loads_json_safe(_raw)
                    if not isinstance(loaded, dict):
                        return refuse(
                            "retention-config.json 须为 JSON 对象，"
                            f"收到 {type(loaded).__name__}，拒绝运行"
                            "（未删除任何备份）")
                    config = loaded
                finally:
                    os.close(_cfd)
    except (OSError, ValueError) as e:
        return refuse(
            f"retention-config.json 解析失败（{e}），拒绝运行"
            "（未删除任何备份；修复或删除该配置后再跑）")
    if "enabled" in config \
            and not isinstance(config.get("enabled"), bool):
        return refuse(
            "retention-config.json enabled 须为布尔值，收到 "
            f"{config.get('enabled')!r}，拒绝运行"
            "（未删除任何备份）")
    enabled = bool(args.enable
                   or os.environ.get("MEMORY_RETENTION_ENABLED") == "1"
                   or config.get("enabled") is True)
    # Floors: explicit CLI/config values below the floor (or of the
    # wrong type, bool included) refuse the run — silently clamping
    # keep=0 to 1 or treating maxAgeDays=0 as "everything is old"
    # would delete backups the owner never agreed to lose. Absent
    # values keep the documented defaults (keep 5, maxAgeDays 30).
    if args.keep is not None:
        keep = args.keep
    elif "keep" in config:
        keep = config.get("keep")
        if not isinstance(keep, int) or isinstance(keep, bool):
            return refuse("retention-config.json keep 须为整数 ≥1，"
                          f"收到 {keep!r}，拒绝运行（未删除任何备份）")
    else:
        keep = 5
    if keep < 1 or keep > 10000:
        return refuse(f"keep 须在 1-10000，收到 {keep}，拒绝运行"
                      "（未删除任何备份）")
    args.keep = keep
    if args.max_age_days is not None:
        max_age_days = args.max_age_days
    elif "maxAgeDays" in config:
        max_age_days = config.get("maxAgeDays")
        if not isinstance(max_age_days, (int, float)) \
                or isinstance(max_age_days, bool):
            return refuse("retention-config.json maxAgeDays 须为数字 "
                          f"≥1，收到 {max_age_days!r}，拒绝运行"
                          "（未删除任何备份）")
    else:
        max_age_days = 30
    if not math.isfinite(max_age_days) or max_age_days < 1 \
            or max_age_days > 36500:
        return refuse(f"maxAgeDays 须为有限数 1-36500，收到 "
                      f"{max_age_days}，拒绝运行（未删除任何备份）")
    args.max_age_days = max_age_days
    effective_dry_run = args.dry_run or not enabled

    try:
        dir_fd = _open_dir_fd(home, dir_rel)
    except FileNotFoundError:
        print(json.dumps({"kept": 0, "deleted": 0, "deletedNames": [],
                          "dryRun": effective_dry_run, "enabled": enabled}))
        return 0
    except OSError as e:
        # Symlinked component etc.: refuse, delete nothing.
        print(json.dumps(
            {"kept": 0, "deleted": 0, "deletedNames": [],
             "dryRun": True, "enabled": False,
             "error": f"备份目录不合法（符号链接组件/非目录），"
                      f"拒绝运行保留清理：{e}"},
            ensure_ascii=True))
        return 2
    try:
        names = []
        with os.scandir(dir_fd) as it:
            for entry in it:
                names.append(entry.name)
                if len(names) > 50000:
                    # Newest-per-source protection cannot be
                    # proven over a partial scan: refuse.
                    print(json.dumps(
                        {"kept": 0, "deleted": 0,
                         "deletedNames": [], "dryRun": True,
                         "enabled": False,
                         "error": "备份目录条目超过 50000，"
                                  "无法证明每源最新一份受保护，"
                                  "拒绝运行保留清理"},
                        ensure_ascii=True))
                    return 2
        groups = {}
        for name in names:
            if not is_backup_name(name):
                continue
            try:
                st = os.stat(name, dir_fd=dir_fd,
                             follow_symlinks=False)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
                continue  # symlink/FIFO/dir/hardlink: never delete
            source = guess_source_name(name)
            if not source:
                stem = re.sub(
                    r"(\.\d{8}.*|-\d{4}-\d{2}-\d{2}.*|\.bak)$",
                    "", name) or name
                source = f"__unrecognized__/{stem}"
            # Future mtime is poison for ranking: it would make
            # a planted backup the protected "newest" and expose
            # the real newest to deletion. Clamp to now (the
            # quarantine re-check still compares the raw mtime
            # via the stored value below).
            groups.setdefault(source, []).append(
                (min(st.st_mtime, time.time()), name, st.st_ino,
                 st.st_mtime))
        now = time.time()
        max_age = args.max_age_days * 86400
        kept = 0
        deleted = []
        for entries in groups.values():
            entries.sort(key=lambda e: (e[0], e[1]), reverse=True)
            for rank, (mtime, name, inode, raw_mtime) \
                    in enumerate(entries):
                beyond_keep = rank >= args.keep
                too_old = (now - mtime) > max_age
                if rank > 0 and (beyond_keep or too_old):
                    if not effective_dry_run:
                        # Quarantine-rename in the pinned dir,
                        # verify inode+mtime, then unlink: a
                        # swapped-in file is restored, never
                        # deleted (check-then-unlink TOCTOU).
                        qname = (f".{name}.del-{os.getpid()}-"
                                 f"{secrets.token_hex(6)}")
                        try:
                            os.rename(name, qname,
                                      src_dir_fd=dir_fd,
                                      dst_dir_fd=dir_fd)
                        except OSError:
                            kept += 1
                            continue
                        try:
                            lst = os.stat(
                                qname, dir_fd=dir_fd,
                                follow_symlinks=False)
                        except OSError:
                            lst = None
                        if lst is None or lst.st_ino != inode \
                                or lst.st_mtime != raw_mtime \
                                or not stat.S_ISREG(lst.st_mode) \
                                or lst.st_nlink > 1:
                            try:
                                os.link(qname, name,
                                        src_dir_fd=dir_fd,
                                        dst_dir_fd=dir_fd)
                                os.unlink(qname, dir_fd=dir_fd)
                            except OSError:
                                pass
                            kept += 1
                            continue
                        try:
                            os.unlink(qname, dir_fd=dir_fd)
                            os.fsync(dir_fd)
                        except OSError as e:
                            sys.stderr.buffer.write(
                                f"删除备份失败 {name}: {e}\n".encode(
                                    "utf8", errors="backslashreplace"))
                            return 1
                    deleted.append(name)
                else:
                    kept += 1
    finally:
        os.close(dir_fd)

    # deletedNames is capped (count stays exact): a 50000-entry
    # sweep must not emit an unbounded JSON line into hook logs.
    _names = sorted(deleted)
    print(json.dumps({"kept": kept, "deleted": len(deleted),
                      "deletedNames": _names[:500],
                      "deletedNamesTruncated": len(_names) > 500,
                      "dryRun": effective_dry_run, "enabled": enabled},
                     ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
