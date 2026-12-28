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
non-newest backup. --dir, when given, must resolve inside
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
import sys
import time

HOME = os.environ.get("MEMORY_TOOLS_HOME") or os.path.expanduser("~")
BACKUP_DIR = os.path.join(HOME, "workspace/memory-tools/backups")
# Unicode letters/digits allowed; ".." and separators rejected below.
NAME_RE = re.compile(r"^\.?[\w][\w.-]*$")


def is_backup_name(name):
    return (isinstance(name, str) and bool(name) and ".." not in name
            and "/" not in name and "\\" not in name
            and not any(ord(c) < 32 or ord(c) == 127 for c in name)
            and bool(NAME_RE.match(name)))


def guess_source_name(name):
    """Mirror of guess_source_name in collect_memory_snapshot.py."""
    # New: <rel__encoded>.<YYYYMMDD-HHMMSS-ffffff>.<kind>.bak
    # Old: <rel__encoded>.<YYYYMMDD-HHMMSS>.<kind>.bak (compatible)
    m = re.match(r"^(.+)\.\d{8}-\d{6}(?:-\d{6}|-[\w]+)?\..+$", name)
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
    backup_root = os.path.realpath(
        os.path.join(home, "workspace/memory-tools/backups"))
    if not args.dir:
        args.dir = backup_root
    else:
        resolved = os.path.realpath(os.path.expanduser(args.dir))
        if resolved != backup_root and not resolved.startswith(
                backup_root + os.sep):
            print(json.dumps(
                {"kept": 0, "deleted": 0, "deletedNames": [],
                 "dryRun": True, "enabled": False,
                 "error": "--dir 必须在备份目录 "
                          "~/workspace/memory-tools/backups/ 内，"
                          f"拒绝在 {args.dir} 上运行保留清理"},
                ensure_ascii=False))
            return 2
        args.dir = resolved
    # Opt-in resolution: CLI --enable > env > config file > disabled.
    config = {}
    config_path = os.path.join(
        home, "workspace/memory-tools/retention-config.json")
    try:
        # Bounded, symlink-refusing config read: a planted
        # symlink/oversize config must not steer deletion.
        _lst = os.lstat(config_path)
        if stat.S_ISREG(_lst.st_mode) and _lst.st_size <= 65536:
            with open(config_path, encoding="utf8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                config = loaded
    except (OSError, ValueError):
        config = {}
    enabled = bool(args.enable
                   or os.environ.get("MEMORY_RETENTION_ENABLED") == "1"
                   or config.get("enabled") is True)
    # Floors: explicit CLI/config values below the floor (or of the
    # wrong type, bool included) refuse the run — silently clamping
    # keep=0 to 1 or treating maxAgeDays=0 as "everything is old"
    # would delete backups the owner never agreed to lose. Absent
    # values keep the documented defaults (keep 5, maxAgeDays 30).
    def refuse(msg):
        print(json.dumps(
            {"kept": 0, "deleted": 0, "deletedNames": [],
             "dryRun": True, "enabled": False, "error": msg},
            ensure_ascii=False))
        return 2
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
        names = os.listdir(args.dir)
    except OSError:
        print(json.dumps({"kept": 0, "deleted": 0, "deletedNames": [],
                          "dryRun": effective_dry_run, "enabled": enabled}))
        return 0

    groups = {}
    for name in names[:50000]:
        if not is_backup_name(name):
            continue
        abs_path = os.path.join(args.dir, name)
        try:
            st = os.lstat(abs_path)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue  # symlink/FIFO/dir: never follow or delete
        # Unrecognized names group by stem (name minus timestamp/
        # extension tail): grouping each under itself made every
        # unknown backup its own newest copy, so ancient unknown
        # backups accumulated forever despite opt-in retention.
        source = guess_source_name(name)
        if not source:
            stem = re.sub(
                r"(\.\d{8}.*|-\d{4}-\d{2}-\d{2}.*|\.bak)$",
                "", name) or name
            source = f"__unrecognized__/{stem}"
        groups.setdefault(source, []).append(
            (st.st_mtime, name, st.st_ino))

    now = time.time()
    max_age = args.max_age_days * 86400
    kept = 0
    deleted = []
    for entries in groups.values():
        entries.sort(key=lambda e: (e[0], e[1]), reverse=True)  # newest first
        for rank, (mtime, name, inode) in enumerate(entries):
            beyond_keep = rank >= args.keep
            too_old = (now - mtime) > max_age
            if rank > 0 and (beyond_keep or too_old):
                if not effective_dry_run:
                    # Re-verify identity immediately before
                    # unlink: a file replaced since the scan is
                    # not the backup retention decided on.
                    target = os.path.join(args.dir, name)
                    try:
                        lst = os.lstat(target)
                    except OSError:
                        kept += 1
                        continue
                    if lst.st_ino != inode \
                            or lst.st_mtime != mtime \
                            or not stat.S_ISREG(lst.st_mode):
                        kept += 1
                        continue
                    try:
                        os.unlink(target)
                    except OSError as e:
                        print(f"删除备份失败 {name}: {e}", file=sys.stderr)
                        return 1
                deleted.append(name)
            else:
                kept += 1

    print(json.dumps({"kept": kept, "deleted": len(deleted),
                      "deletedNames": sorted(deleted),
                      "dryRun": effective_dry_run, "enabled": enabled},
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
