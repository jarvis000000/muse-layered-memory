#!/usr/bin/env python3
"""Backup retention for ~/workspace/memory-tools/backups/ ( owner
approved "全部优化都执行", including this policy).

Policy (written here, in the space UI and in DATA-PLAN.md; runs
automatically from the memory-snapshot-daily hook, no per-run confirm):
  - Group backups by guessed source file (same naming rules the space
    uses to recognize a backup's origin).
  - Always keep the newest backup of each source (one recovery point
    never disappears).
  - Delete a backup when it is beyond the newest 5 of its source, or
    older than 30 days (and not the newest).
  - Only files inside the backups directory with backup-shaped names
    are touched; anything else is left alone. Memory files themselves
    are never touched.

Usage: backup_retention.py [--dry-run] [--keep N] [--max-age-days D]
Prints one JSON line: {"kept":N,"deleted":M,"deletedNames":[...],
"dryRun":bool}. Exit non-zero only on unexpected errors.
"""
import argparse
import json
import os
import re
import sys
import time

HOME = os.path.expanduser("~")
BACKUP_DIR = os.path.join(HOME, "workspace/memory-tools/backups")
NAME_RE = re.compile(r"^\.?[\w][\w.-]*$")


def guess_source_name(name):
    """Mirror of guess_source_name in collect_memory_snapshot.py."""
    m = re.match(r"^(.+)\.\d{8}-\d{6}\..+$", name)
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
    ap.add_argument("--keep", type=int, default=5)
    ap.add_argument("--max-age-days", type=float, default=30)
    ap.add_argument("--dir", default=BACKUP_DIR)
    args = ap.parse_args()

    try:
        names = os.listdir(args.dir)
    except OSError:
        print(json.dumps({"kept": 0, "deleted": 0, "deletedNames": [],
                          "dryRun": args.dry_run}))
        return 0

    groups = {}
    for name in names:
        if not NAME_RE.match(name) or ".." in name:
            continue
        abs_path = os.path.join(args.dir, name)
        try:
            st = os.stat(abs_path)
        except OSError:
            continue
        if not os.path.isfile(abs_path):
            continue
        # Unrecognized names group under themselves: only the age rule
        # can ever remove them, and never their newest (only) copy.
        source = guess_source_name(name) or f"__unrecognized__/{name}"
        groups.setdefault(source, []).append((st.st_mtime, name))

    now = time.time()
    max_age = args.max_age_days * 86400
    kept = 0
    deleted = []
    for entries in groups.values():
        entries.sort(reverse=True)  # newest first
        for rank, (mtime, name) in enumerate(entries):
            beyond_keep = rank >= args.keep
            too_old = (now - mtime) > max_age
            if rank > 0 and (beyond_keep or too_old):
                deleted.append(name)
                if not args.dry_run:
                    try:
                        os.unlink(os.path.join(args.dir, name))
                    except OSError as e:
                        print(f"删除备份失败 {name}: {e}", file=sys.stderr)
                        return 1
            else:
                kept += 1

    print(json.dumps({"kept": kept, "deleted": len(deleted),
                      "deletedNames": sorted(deleted),
                      "dryRun": args.dry_run}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
