#!/usr/bin/env python3
"""Memory architecture v3 audit (script-only, zero AI).

Canonical copy: repo tools/memory_audit.py, deployed to
~/workspace/memory-tools/memory_audit.py. Deploy direction is fixed
repo->deployed: drift is fixed by syncing repo source over the
deployed copy, never by restoring scripts from a space snapshot,
a ts-spaces space copy or a backup.

Checks:
- MEMORY.md is a routing index only: size, content-leakage lines,
  broken references, every topic file routed at least once,
  routed set == topics directory. Layered loading, no duplicate
  indexing: MEMORY.md routes only to topic/index files — detail-layer
  files (memory/materials/*.md, memory/people/<page>.md,
  memory/groups/<page>.md; INDEX.md excepted) must not be routed
  from MEMORY.md directly, and no file may be routed twice.
- Deployment health: the five hook definition files exist and parse as
  JSON objects (enabled=true, or enabled=false for an owner-disabled
  hook — a legitimate disable is a note, never a warning; a missing or
  non-boolean enabled still warns); the seven deployed tools, the skill
  and the five hook scripts exist whether or not a repo clone is
  present (ordinary/no-clone mode included); a deployed file that
  is itself a symlink, or sits under a symlinked parent directory
  (redirected deployment), warns. Deployed scripts match
  the repo copies by sha256 when a clone is available (repo path
  from $MEMORY_REPO_DIR, default ~/workspace/muse-layered-memory);
  with no clone the hash comparison is skipped and the conclusion is
  downgraded to an explicit DEGRADED status (existence-only, never a
  health pass; exit 2, see below), and a clone that is missing
  canonical files warns
  (exit 1) instead of silently skipping those comparisons;
  the ts-spaces fallback copies
  (~/workspace/ts-spaces/memory-manager/tools/*.py), when present,
  are hash-checked against the repo too and drift warns (absent =
  note only: memory-tools is the primary deployment); snapshot
  freshness (~/workspace/memory-tools/memory-snapshot.json
  capturedAt within 26 hours and not in the future) and permission
  bits (the snapshot holds full memory contents, so it must be 600;
  ~/workspace/memory-tools, its backups/ subdir and the side-chat
  guard dir, when present, must be 700 — group/other access
  warns); the deployed skill is compared with the repo copy after
  slug normalization (the repo skill carries the <your-space-slug>
  placeholder, the deployed copy the real slug — either form, used
  consistently, passes; any other drift still warns); restriction-whitelist.json parses
  when present (absent = note only, no whitelist synced yet is not
  a warning; present but unparseable still warns; count=0 while scan
  logs show excluded_whitelist>0 or a backup holds entries warns —
  an empty export may have wiped the confirmed whitelist);
  pending-push.json parses; inventory-scope.json /
  evidence-card.json parse with version=1 (and list/bool payloads)
  when present — absent is note only (static inventory / default
  evidence cards), present-but-invalid warns because the collector
  silently falls back to the static inventory over it. The audit's
  routing checks themselves do not consult the inventory scope:
  MEMORY.md routing vs memory/topics/ is checked regardless of what
  the owner added/removed from the盘点范围.
Exit 0 = verified clean (no warnings and no skipped verification),
1 = warnings found (one "- ..." line each), 2 = DEGRADED: no
warnings, but verification was incomplete (e.g. no repo clone, so
the deployed-vs-repo hash comparison was skipped) — explicitly not
a health pass, so no consumer may treat it as audit-clean. Warnings
take precedence over degraded (exit 1, with the WARNING notes still
printed). Any other exit is an execution failure.
Home override for tests: --home or $MEMORY_TOOLS_HOME.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

HOOK_IDS = [
    "side-chat-memory-daily-cleanup",
    "memory-architecture-audit",
    "memory-pending-push-watch",
    "memory-snapshot-daily",
    "memory-repo-update-check",
]
# (deployed path under home, repo-relative canonical path)
DEPLOYED_PAIRS = [
    ("workspace/memory-tools/memory_audit.py", "tools/memory_audit.py"),
    ("workspace/memory-tools/apply_write_queue.py", "space/tools/apply_write_queue.py"),
    ("workspace/memory-tools/collect_memory_snapshot.py", "space/tools/collect_memory_snapshot.py"),
    ("workspace/memory-tools/backup_retention.py", "space/tools/backup_retention.py"),
    ("workspace/memory-tools/find_duplicates.py", "tools/find_duplicates.py"),
    ("workspace/memory-tools/check_update.py", "tools/check_update.py"),
    ("workspace/memory-tools/evidence_log.py", "tools/evidence_log.py"),
    ("workspace/custom-skills/memory-management/SKILL.md",
     "skills/memory-management/SKILL.md"),
] + [(f"hooks/scripts/{h}.sh", f"space/hooks/{h}.sh") for h in HOOK_IDS]
# Fallback copies inside the space checkout. The snapshot hook now
# prefers ~/workspace/memory-tools and only falls back to these, so
# absence is fine (note only) — but a present copy that has drifted
# from the repo would silently run stale code on fallback, so drift
# warns exactly like a drifted primary deployment.
# Platform "-2" hook registration copies: absence fine, drift warns.
HOOK_VARIANT_PAIRS = [
    (f"hooks/scripts/{h}-2.sh", f"space/hooks/{h}.sh") for h in HOOK_IDS
]
# Deployed hook/tool scripts are chmod 444 (read-only file mode):
# the last hard seal against a dispatched agent bulk-rewriting old
# snapshot script contents over the deployment with file tools
# (observed: 660, same-second, drift returns after every fix).
# Hooks run via the platform bash and tools via python3 <path>, so
# no execute bit is needed. Deployment sync (repo->deployed) must
# chmod 644, copy, chmod 444; audit warns on any other mode.
READONLY_MODE = 0o444
READONLY_DEPLOYED = [rel for rel, _ in DEPLOYED_PAIRS
                     if rel.endswith((".py", ".sh"))]
# Canonical-slug pairs (kept for contract tests); audit() resolves
# the deployment's ACTUAL slug (e.g. ji-yi-guan-li) via
# ts_space_pairs(home) — hard-coding memory-manager audited
# nothing on existing deployments with a different slug.
TS_SPACE_PAIRS = [
    ("workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
     "space/tools/collect_memory_snapshot.py"),
    ("workspace/ts-spaces/memory-manager/tools/backup_retention.py",
     "space/tools/backup_retention.py"),
    ("workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
     "space/tools/apply_write_queue.py"),
]
TS_SPACE_TOOLS = ("collect_memory_snapshot", "backup_retention",
                  "apply_write_queue")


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

def ts_space_pairs(home):
    """(deployed, repo) pairs for the actual space slug:
    $MEMORY_SPACE_SLUG > canonical memory-manager (present) >
    every ts-spaces candidate carrying the collector (usually
    one; several are all checked, drift in any warns) >
    canonical (absent = note only)."""
    slug = os.environ.get("MEMORY_SPACE_SLUG") or ""
    if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", slug):
        slugs = [slug]
    else:
        base = home / "workspace/ts-spaces"
        if (base / "memory-manager/tools").is_dir():
            slugs = ["memory-manager"]
        else:
            try:
                slugs = sorted(
                    e.name for e in base.iterdir()
                    if re.fullmatch(r"[\w-]+", e.name)
                    and (e / "tools/collect_memory_snapshot.py")
                    .is_file())
            except OSError:
                slugs = []
            if not slugs:
                slugs = ["memory-manager"]
    return [(f"workspace/ts-spaces/{slug}/tools/{name}.py",
             f"space/tools/{name}.py")
            for slug in slugs for name in TS_SPACE_TOOLS]


# Exact hook registration contract (GUIDE registry): poll/timeout
# per hook and canonical prompt sha256 (zh + en guide prompts).
# A definition with a plausible-but-wrong interval/timeout, a
# missing id/script_path, an extra command/env key, a delivery
# elsewhere, or a drifted prompt runs something other than the
# scheme while looking healthy — all warn.
HOOK_EXPECTED = {
    "side-chat-memory-daily-cleanup": (3600, 300),
    "memory-architecture-audit": (3600, 300),
    "memory-pending-push-watch": (60, 120),
    "memory-snapshot-daily": (3600, 600),
    "memory-repo-update-check": (3600, 600),
}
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
HOOK_DEFINITION_KEYS = {
    "version", "id", "enabled", "script_path", "prompt",
    "poll_interval_secs", "script_timeout_secs", "delivery",
    "presentation_locale", "created_at_ms", "updated_at_ms",
    # Fencing stamp written by apply_write_queue hook-toggle;
    # without these the first UI toggle made every later audit
    # warn "unknown keys" on a legitimate definition.
    "settingId", "setAt",
}
SNAPSHOT_MAX_AGE_HOURS = 26
# Directories holding full memory contents / guard state: owner-only
# (700), matching the snapshot file's 600. Checked when present;
# absence is covered by the deployed-file/snapshot warnings.
PRIVATE_DIRS = [
    "workspace/memory-tools",
    "workspace/memory-tools/backups",
    "workspace/side-chat-memory-guard",
]


SHA256_MAX_BYTES = 8 * 1024 * 1024
# Deep-JSON guard (see collector): poisoned state/snapshot/log
# JSON nesting thousands deep must warn, not RecursionError.
MAX_JSON_DEPTH = 100
_JSON_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"', re.S)


def loads_json_safe(raw, **kwargs):
    """json.loads with a nesting-depth cap (ValueError on excess)."""
    text = raw.decode("utf8") if isinstance(raw, (bytes, bytearray)) \
        else raw
    if not isinstance(text, str):
        raise ValueError("JSON input is not text")
    stripped = _JSON_STRING_RE.sub('""', text)
    depth = 0
    for match in re.finditer(r"[\[\]{}]", stripped):
        if match.group() in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                raise ValueError(
                    f"JSON nesting deeper than {MAX_JSON_DEPTH}")
        else:
            depth -= 1
    try:
        return json.loads(text, **kwargs)
    except RecursionError:
        raise ValueError(
            f"JSON nesting deeper than {MAX_JSON_DEPTH}") from None


def _list_names_capped(directory, suffix, cap):
    """(sorted names with suffix, truncated): scanning at most
    cap+1 matching entries and a bounded number of total
    entries (glob+sort of a planted huge directory would
    materialize/sort unbounded names before slicing).
    Truncation is REPORTED to the caller, never silent: an
    audit over a truncated scan must not read as complete
    (entries past the cap were never examined)."""
    names = []
    truncated = False
    # Total-entry bound too: a directory of a million
    # non-matching names must not be scanned whole either.
    scan_cap = max(cap * 10, 10000)
    try:
        with os.scandir(directory) as it:
            for scanned, entry in enumerate(it, 1):
                if scanned > scan_cap:
                    truncated = True
                    break
                if entry.name.endswith(suffix):
                    names.append(entry.name)
                    if len(names) > cap:
                        truncated = True
                        break
    except OSError:
        return [], truncated
    return sorted(names)[:cap], truncated


def sha256_file(path):
    """Bounded no-follow hash: O_NOFOLLOW|O_NONBLOCK + fstat
    S_ISREG + 8 MiB cap. A planted symlink/FIFO/oversize file
    raises OSError/ValueError (callers warn and skip) instead
    of being followed, blocking the audit on a FIFO open, or
    being hashed unbounded."""
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not a regular file (symlink/FIFO/dir)")
        if st.st_size > SHA256_MAX_BYTES:
            raise ValueError(
                f"over size cap ({st.st_size} > {SHA256_MAX_BYTES})")
        h = hashlib.sha256()
        total = 0
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > SHA256_MAX_BYTES:
                raise ValueError("over size cap")
            h.update(chunk)
        return h.hexdigest()
    finally:
        os.close(fd)


def _canonical_problem(canonical, root):
    """None when canonical is a regular file (lstat, never a
    symlink) whose realpath stays inside root (the repo clone,
    or home for a deployed-file canonical); else a short reason.
    "absent" is returned verbatim for a missing canonical so
    callers keep their absent-specific wording/fallback."""
    try:
        lst = canonical.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return "absent"
    except OSError as e:
        return f"unreadable ({e})"
    if stat.S_ISLNK(lst.st_mode):
        return "is a symlink (canonical must be a real file)"
    if not stat.S_ISREG(lst.st_mode):
        return "is not a regular file (FIFO/dir/device)"
    root_real = Path(os.path.realpath(root))
    cand_real = Path(os.path.realpath(canonical))
    if cand_real != root_real and root_real not in cand_real.parents:
        return f"escapes {root} (realpath {cand_real})"
    return None


def read_bounded(path, max_bytes):
    """File bytes, refusing symlink/non-regular/oversize.

    Raises OSError/ValueError with a short reason; audit callers
    turn that into a warning instead of following a planted
    symlink or reading an unbounded poisoned state file.
    fd-based like sha256_file (O_NOFOLLOW|O_NONBLOCK + fstat on
    the opened descriptor): an lstat-then-open(path) sequence
    would let a swap to symlink/FIFO between the check and the
    open be followed (or block on a FIFO) — the check must bind
    to the inode actually read."""
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not a regular file (symlink/FIFO/dir)")
        if st.st_nlink > 1:
            raise ValueError("hardlinked file (other name unknown)")
        if st.st_size > max_bytes:
            raise ValueError(
                f"over size cap ({st.st_size} > {max_bytes})")
        chunks = []
        total = 0
        while total <= max_bytes:
            chunk = os.read(fd, min(1024 * 1024,
                                    max_bytes + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > max_bytes:
            raise ValueError("over size cap")
        return b"".join(chunks)
    finally:
        os.close(fd)


def read_json_bounded(path, max_bytes):
    def no_dupes(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                # Duplicate keys: parsers disagree on first-vs-last,
                # so a definition/state file could show the audit
                # one value and the platform another.
                raise ValueError(f"duplicate JSON key {key!r}")
            obj[key] = value
        return obj
    return loads_json_safe(read_bounded(path, max_bytes),
                           object_pairs_hook=no_dupes)


def read_stamp_bounded(home):
    """Deploy stamp dict via a parent-pinned, inode-rechecked read.

    read_bounded's O_NOFOLLOW covers only the final component: a
    symlinked ~/workspace/memory-tools parent (or a parent swap
    between check and open) would let an outside stamp decide
    the audit repo/version. Refuse a symlinked parent outright
    and re-lstat after the read, requiring the same dev/ino/
    size/mtime as the fd actually read. Raises like
    read_json_bounded (FileNotFoundError when absent)."""
    rel = "workspace/memory-tools/scheme-version.json"
    if _parent_symlink_rel(home, rel) is not None:
        raise ValueError("stamp parent directory is a symlink")
    path = home / rel
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            raise ValueError("not a regular single-link file")
        if st.st_size > 64 * 1024:
            raise ValueError("over size cap")
        chunks, total = [], 0
        while total <= 64 * 1024:
            chunk = os.read(fd, min(262144, 64 * 1024 + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > 64 * 1024:
            raise ValueError("over size cap")
        raw = b"".join(chunks)
    finally:
        os.close(fd)
    after = path.lstat()
    if (after.st_dev, after.st_ino, after.st_size,
            after.st_mtime_ns) != (st.st_dev, st.st_ino,
                                   st.st_size, st.st_mtime_ns) \
            or _parent_symlink_rel(home, rel) is not None:
        raise ValueError("stamp changed during read")
    def no_dupes(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError(f"duplicate JSON key {key!r}")
            obj[key] = value
        return obj
    return loads_json_safe(raw, object_pairs_hook=no_dupes)


def _parent_symlink_rel(home, deployed_rel):
    """First symlinked ancestor directory of home/deployed_rel
    (relative to home), or None. Checking only the deployed
    file's own lstat misses a redirected parent: with
    ~/workspace/memory-tools (or ~/hooks/scripts, the skill
    dir, ...) a symlink to elsewhere, the file inside is a
    regular 444 file with matching hash and the audit passed
    clean while the deployment actually lived outside home,
    unaudited. Any symlink ancestor warns, whatever it points
    at (same stance as the private-dir and scan-log parent
    checks). Ancestors above home are not judged: home itself
    may legitimately sit under a symlinked prefix."""
    current = home
    rel_parts = []
    for part in Path(deployed_rel).parts[:-1]:
        current = current / part
        rel_parts.append(part)
        try:
            lst = current.lstat()
        except OSError:
            return None  # missing parent: missing-file warns
        if stat.S_ISLNK(lst.st_mode):
            return "/".join(rel_parts)
    return None


def parse_iso(value):
    if not isinstance(value, str) or not value.strip() \
            or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(
            value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def stamp_problems(obj, label, now):
    """updatedAt/setAt/settingId shape + future-stamp check for
    state files (a future stamp makes stale state look fresh
    and can fence out legitimate updates)."""
    problems = []
    if not isinstance(obj, dict):
        return problems
    for key in ("updatedAt", "setAt"):
        if key in obj:
            parsed = parse_iso(obj.get(key))
            if parsed is None:
                problems.append(f"{label} {key} is not ISO8601")
            elif parsed > now + timedelta(minutes=5):
                problems.append(f"{label} {key} is in the future")
    if "settingId" in obj and (not isinstance(obj["settingId"], str)
                               or len(obj["settingId"]) > 200):
        problems.append(f"{label} settingId is not a short string")
    return problems


SKILL_PLACEHOLDER = "<your-space-slug>"


def skill_matches_repo(deployed_text, repo_text):
    """Deployed skill vs repo skill with slug normalization.

    The repo skill is generic: every space-slug mention is the
    <your-space-slug> placeholder. Deployment substitutes the real
    slug (or, harmlessly, leaves the placeholder). Normalize by
    matching the repo text with the placeholder as a slug-shaped
    capture that must be identical at every occurrence — so a real
    slug passes, a placeholder passes, but two different slugs or
    any other wording drift still fail."""
    if SKILL_PLACEHOLDER not in repo_text:
        return deployed_text == repo_text
    capture = r"(?P<slug><your-space-slug>|[\w-]+)"
    pattern = re.escape(repo_text).replace(
        re.escape(SKILL_PLACEHOLDER), capture)
    # Repeated placeholders must capture the same slug: turn every
    # capture after the first into a backreference.
    first = pattern.find(capture)
    head = pattern[:first + len(capture)]
    tail = pattern[first + len(capture):]
    pattern = head + tail.replace(capture, "(?P=slug)")
    return re.fullmatch(pattern, deployed_text, re.S) is not None



def _whitelist_problems(wl, now):
    """Whitelist self-consistency: legacy {count, hashes} and
    current {version, count, hashes, entries, updatedAt} shapes
    both pass; whatever fields are present must agree (a count
    that disagrees with entries/hashes means a partial/corrupt
    sync the scan would silently trust)."""
    if not isinstance(wl, dict):
        return ["is not a JSON object"]
    problems = []
    if "version" in wl and (wl.get("version") != 1
                            or isinstance(wl.get("version"), bool)):
        problems.append(f"version invalid ({wl.get('version')!r})")
    entries = wl.get("entries")
    hashes = wl.get("hashes")
    count = wl.get("count")
    entry_hashes = None
    if entries is not None:
        if not isinstance(entries, list) or not all(
                isinstance(e, dict)
                and isinstance(e.get("hash"), str) and e["hash"]
                for e in entries):
            problems.append("entries malformed (want [{hash,...}])")
        else:
            entry_hashes = [e["hash"] for e in entries]
            for e in entries:
                if "path" in e and not isinstance(e["path"], str):
                    problems.append("entry path is not a string")
                    break
                if "line" in e and (isinstance(e["line"], bool)
                                    or not isinstance(e["line"], int)
                                    or e["line"] < 0):
                    problems.append("entry line is not a non-negative int")
                    break
                if "snippet" in e and not isinstance(e["snippet"], str):
                    problems.append("entry snippet is not a string")
                    break
    if hashes is not None and (not isinstance(hashes, list)
                               or not all(isinstance(h, str) and h
                                          for h in hashes)):
        problems.append("hashes malformed (want [string])")
        hashes = None
    if count is not None and (isinstance(count, bool)
                              or not isinstance(count, int)
                              or count < 0):
        problems.append(f"count invalid ({count!r})")
        count = None
    lengths = {n for n in (count,
                           len(entry_hashes)
                           if entry_hashes is not None else None,
                           len(hashes) if hashes is not None else None)
               if n is not None}
    if len(lengths) > 1:
        problems.append(
            f"count/entries/hashes disagree (lengths {sorted(lengths)})")
    if entry_hashes is not None and hashes is not None \
            and entry_hashes != hashes:
        problems.append("hashes do not match entries hashes in order")
    seen = entry_hashes if entry_hashes is not None else hashes
    if seen is not None and len(set(seen)) != len(seen):
        problems.append("duplicate hashes")
    problems.extend(stamp_problems(
        wl, "restriction-whitelist.json", now))
    return problems


# --- inventory-scope semantic validation (collector parity) ---
# Shape-only checking let a scope file the collector fails closed
# over (fallback-invalid: only MEMORY.md collected) audit clean:
# illegal added/removed entries, added/removed overlap, over-cap
# lists, garbage entries metadata, secret entries. Mirror
# collect_memory_snapshot.load_inventory_scope /
# validate_scope_entries here so audit and collector agree on
# whether the scope file is usable.
_SCOPE_SECRET_RE = re.compile(
    r"(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password"
    r"|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)"
    r"|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)"
    r"|(^|[-_.])keys?($|[-_.]))", re.I)
_SCOPE_SECRET_SEGMENTS = {".ssh", ".aws", ".gnupg", ".netrc"}
_SCOPE_FORBIDDEN_DIRS = (
    "hooks/scripts", "workspace/side-chat-memory-guard",
    "workspace/memory-tools",
    "workspace/ts-spaces/memory-manager/tools")
_SCOPE_FILE_EXTS = {
    ".txt", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".sh",
    ".py", ".js", ".ts", ".tsx", ".html", ".css", ".bak", ".log",
    ".env", ".pem", ".key"}
_SCOPE_DEFAULT_COVERED_DIRS = (
    "docs", "dreams", "memory/topics", "memory/people",
    "memory/groups", "memory/materials")
_SCOPE_STATIC_EXACT = {
    "MEMORY.md", "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
    "HEARTBEAT.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md",
    "workspace/system/system_prompt.md",
    "assets/onboarding_tour/memory_import.md",
    "workspace/your_files/memory-system-reuse-guide.md",
    ".hermes/memories/MEMORY.md", ".hermes/memories/USER.md",
    ".hermes/SOUL.md", ".MEMORY.md.new"}
_SCOPE_STATIC_RES = [re.compile(p) for p in (
    r"^(docs|dreams)/([\w@.:-]+/)*[\w@.:-]+\.md$",
    r"^memory/(topics|people|groups|materials)/[\w.-]+\.md$",
    r"^memory/\d{4}-\d{2}-\d{2}\.md$",
    r"^workspace/self_improvement/[\w@.:-]+/NOTES\.md$",
    r"^workspace/custom-skills/[\w@.:-]+/SKILL\.md$",
    r"^workspace/goals/[\w@.:-]+/GOAL\.md$",
    r"^workspace/cron\.d/(minutely/(heartbeat|memory-pending-push-check)[\w@.:-]*|daily/memory-manager-[\w@.:-]*)\.md$",
)]
_SCOPE_DEFAULT_PATHS = frozenset(
    list(_SCOPE_STATIC_EXACT) + [
        "memory/topics/*.md", "memory/people/*.md",
        "memory/groups/*.md", "memory/materials/*.md",
        "memory/????-??-??.md", "memory/evidence-*.md",
        "docs/**/*.md", "dreams/**/*.md",
        "workspace/self_improvement/*/NOTES.md",
        "workspace/custom-skills/*/SKILL.md",
        "workspace/custom-skills/*/skill.yaml",
        "workspace/goals/*/GOAL.md",
        "config/skills.yaml", "config/home.yaml",
        "config/workspace-state.json", "user/voice_lifecycle.json",
        ".hermes/pending/memory/*.json",
        "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt",
        "hooks/state/candidates.json", "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "hooks/state/memory-architecture-audit-last-scan-date",
        "workspace/memory-tools/pending-push.json",
        "workspace/cron.d/minutely/heartbeat*.md",
        "workspace/cron.d/minutely/memory-pending-push-check*.md",
        "workspace/cron.d/daily/memory-manager-*.md",
        "workspace/side-chat-memory-guard/README.md",
        "workspace/side-chat-memory-guard/authorized-hashes.txt",
        "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
        "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
        "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
    ] + [f"hooks/definitions/{h}.json" for h in HOOK_IDS]
    + [f"hooks/logs/{h}.jsonl" for h in HOOK_IDS]
    + [f"hooks/scripts/{h}.sh" for h in HOOK_IDS]
    + [f"workspace/memory-tools/{t}" for t in (
        "memory_audit.py", "apply_write_queue.py",
        "check_update.py", "collect_memory_snapshot.py",
        "backup_retention.py", "find_duplicates.py",
        "evidence_log.py")])
_SCOPE_KEYS = {"version", "entries", "added", "removed",
               "removedDefaults", "updatedAt", "setAt", "settingId"}


def _scope_is_secret(rel):
    return any(seg in _SCOPE_SECRET_SEGMENTS
               or _SCOPE_SECRET_RE.search(seg)
               for seg in rel.split("/"))


def _scope_safe_rel(raw):
    if not isinstance(raw, str) or not raw:
        return None
    if any(ord(c) < 32 or ord(c) == 127 for c in raw):
        return None
    rel = raw[2:] if raw.startswith("~/") else raw
    if not rel or rel.startswith(("/", "~")) or "\\" in rel:
        return None
    if rel.endswith("/") or "//" in rel:
        return None
    if any(p in ("", ".", "..") for p in rel.split("/")):
        return None
    return rel


def _scope_is_evidence_rel(rel):
    """Collector is_evidence_rel parity: memory/evidence-<prefix>.md
    where prefix is letters/numbers/combining marks (Unicode
    categories L/N/M), "_" or "-". Evidence logs are script-written
    readonly流水, so the collector's validate_scope_entry rejects
    them as custom added/removed entries (fallback-invalid); the
    audit must flag the same entries instead of passing them."""
    if not isinstance(rel, str) \
            or not rel.startswith("memory/evidence-") \
            or not rel.endswith(".md"):
        return False
    prefix = rel[len("memory/evidence-"):-len(".md")]
    return bool(prefix) and all(
        c in "_-" or unicodedata.category(c)[0] in "LNM"
        for c in prefix)


def _scope_is_script(rel):
    if _scope_is_evidence_rel(rel):
        return True
    if rel.startswith("workspace/side-chat-memory-guard/"):
        return True
    if rel.startswith("hooks/scripts/") and rel.endswith(".sh"):
        return True
    return rel.endswith((".sh", ".py")) and (
        rel.startswith("workspace/memory-tools/")
        or "/tools/" in rel or rel.startswith("hooks/"))


def _scope_glob_re(pattern):
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?"); i += 3
        elif pattern.startswith("**", i):
            out.append(".*"); i += 2
        elif pattern[i] == "*":
            out.append("[^/]*"); i += 1
        elif pattern[i] == "?":
            out.append("[^/]"); i += 1
        else:
            out.append(re.escape(pattern[i])); i += 1
    return re.compile("^" + "".join(out) + "$")


def _scope_matches(rel, entries):
    for entry in entries:
        if rel == entry:
            return True
        if "*" in entry or "?" in entry:
            if _scope_glob_re(entry).match(rel):
                return True
            continue
        if rel.startswith(entry + "/") \
                and rel.lower().endswith(".md"):
            return True
    return False


def _scope_entry_problem(raw, for_removed=False):
    """None when a custom added/removed entry is legal (collector
    validate_scope_entry), else a short reason."""
    rel = _scope_safe_rel(raw)
    if rel is None or len(rel) > 300:
        return f"path not home-relative: {raw!r:.120}"
    if "*" in rel or "?" in rel:
        return f"wildcard in custom entry: ~/{rel}"
    if _scope_is_secret(rel):
        return f"secret-named entry: ~/{rel}"
    if any(seg.startswith(".") for seg in rel.split("/")):
        return f"hidden path entry: ~/{rel}"
    if _scope_is_script(rel) or rel.endswith((".sh", ".py")):
        return f"script/guard entry: ~/{rel}"
    for forbidden in _SCOPE_FORBIDDEN_DIRS:
        if rel == forbidden or rel.startswith(forbidden + "/") \
                or forbidden.startswith(rel + "/"):
            return f"script/guard zone entry: ~/{rel}"
    if re.fullmatch(r"workspace/ts-spaces(/[\w-]+(/tools(/.*)?)?)?",
                    rel):
        return f"script/guard zone entry: ~/{rel}"
    base = rel.rsplit("/", 1)[-1]
    if base.lower() == ".md" or ("." in base
            and not base.lower().endswith(".md")
            and "." + base.rsplit(".", 1)[-1].lower()
            in _SCOPE_FILE_EXTS):
        return f"entry is not a .md file or directory: ~/{rel}"
    if for_removed:
        return None
    if rel.lower().endswith(".md"):
        if rel in _SCOPE_STATIC_EXACT or any(
                p.match(rel) for p in _SCOPE_STATIC_RES):
            return f"already in default scope: ~/{rel}"
    elif any(rel == d or rel.startswith(d + "/")
             for d in _SCOPE_DEFAULT_COVERED_DIRS):
        return f"directory already in default scope: ~/{rel}"
    return None


def _scope_problems(scope, now):
    """inventory-scope.json problems (collector parity)."""
    if not isinstance(scope, dict):
        return ["inventory-scope.json is not a JSON object; "
                "collector fails closed (only MEMORY.md) over it"]
    problems = []
    if scope.get("version") != 1 \
            or isinstance(scope.get("version"), bool):
        problems.append("inventory-scope.json version is not 1; "
                        "collector fails closed over it")
    unknown = sorted(set(scope) - _SCOPE_KEYS)
    if unknown:
        problems.append(
            f"inventory-scope.json has unknown keys {unknown}")
    # added: strings or {path, kind} objects (collector tolerance)
    added = None
    added_raw = scope.get("added")
    if not isinstance(added_raw, list):
        problems.append("inventory-scope.json added is not an "
                        "array; collector fails closed over it")
    else:
        added = []
        for e in added_raw:
            if isinstance(e, str):
                added.append(e)
            elif isinstance(e, dict) \
                    and isinstance(e.get("path"), str) \
                    and e.get("kind", "file") in ("file", "dir"):
                added.append(e["path"])
            else:
                problems.append(
                    "inventory-scope.json added entry is not a "
                    "path string or {path, kind} object; "
                    "collector fails closed over it")
                added = None
                break
    removed = None
    if "removed" in scope:
        removed_raw = scope.get("removed")
        if not isinstance(removed_raw, list) or not all(
                isinstance(e, str) for e in removed_raw):
            problems.append(
                "inventory-scope.json removed is not a string "
                "array; collector fails closed over it")
        else:
            removed = list(removed_raw)
    elif "removedDefaults" in scope:
        ids = scope.get("removedDefaults")
        if isinstance(ids, list) and all(
                isinstance(e, str) for e in ids):
            removed = [i for i in ids if i in _SCOPE_DEFAULT_PATHS]
    else:
        problems.append(
            "inventory-scope.json has neither removed nor "
            "removedDefaults; collector fails closed over it")
    if "removedDefaults" in scope:
        ids = scope.get("removedDefaults")
        if not isinstance(ids, list) or len(ids) > 200 or not all(
                isinstance(e, str) and e and len(e) <= 300
                for e in ids):
            problems.append(
                "inventory-scope.json removedDefaults is not a "
                "bounded id string array; collector fails "
                "closed over it")
        else:
            unmappable = [i for i in ids
                          if i not in _SCOPE_DEFAULT_PATHS]
            if unmappable:
                problems.append(
                    "inventory-scope.json removedDefaults has "
                    f"unmappable ids {unmappable[:5]} (ignored "
                    "by collector; those defaults stay in scope)")
            if len(set(ids)) != len(ids):
                problems.append(
                    "inventory-scope.json removedDefaults has "
                    "duplicate ids")
    if "entries" in scope:
        entries = scope.get("entries")
        if not isinstance(entries, list) or len(entries) > 500:
            problems.append(
                "inventory-scope.json entries is not a bounded "
                "array; collector fails closed over it")
        else:
            seen_paths = set()
            for e in entries:
                if not isinstance(e, dict) \
                        or not isinstance(e.get("path"), str) \
                        or len(e.get("path", "")) > 300 \
                        or e.get("kind") not in (
                            "file", "dir", "pattern") \
                        or e.get("source") not in (
                            "default", "custom") \
                        or not isinstance(e.get("label"), str) \
                        or len(e.get("label", "")) > 100 \
                        or not isinstance(e.get("readonly"), bool) \
                        or _scope_is_secret(
                            e["path"].removeprefix("~/")):
                    problems.append(
                        "inventory-scope.json entries entry is "
                        "malformed; collector fails closed over it")
                    break
                if e["path"] in seen_paths:
                    problems.append(
                        "inventory-scope.json entries has "
                        f"duplicate path {e['path']!r:.120}")
                    break
                seen_paths.add(e["path"])
    for key in ("settingId", "setAt", "updatedAt"):
        if key in scope and (not isinstance(scope[key], str)
                             or len(scope[key]) > 200):
            problems.append(
                f"inventory-scope.json {key} is not a short "
                "string; collector fails closed over it")
    if added is not None and removed is not None:
        if len(added) > 200 or len(removed) > 200:
            problems.append(
                "inventory-scope.json added/removed over the "
                "200-entry cap; collector fails closed over it")
        # Secret entries are dropped by the collector loader (the
        # rest of the scope still applies) — warn, never silent.
        def _is_secret_entry(raw):
            rel = raw[2:] if raw.startswith("~/") else raw
            return _scope_is_secret(rel.rstrip("/"))
        dropped = [e for e in added + removed
                   if _is_secret_entry(e)]
        if dropped:
            problems.append(
                "inventory-scope.json has secret-named entries "
                f"dropped by collector: {dropped[:5]}")
            added = [e for e in added if not _is_secret_entry(e)]
            removed = [e for e in removed
                       if not _is_secret_entry(e)]
        for e in added:
            problem = _scope_entry_problem(e)
            if problem:
                problems.append(
                    f"inventory-scope.json added {problem}; "
                    "collector fails closed over it")
                break
        for e in removed:
            rel = _scope_safe_rel(e)
            if rel is not None and rel in _SCOPE_DEFAULT_PATHS \
                    and not _scope_is_secret(rel):
                continue
            problem = _scope_entry_problem(e, for_removed=True)
            if problem:
                problems.append(
                    f"inventory-scope.json removed {problem}; "
                    "collector fails closed over it")
                break
        added_set = {_scope_safe_rel(e) for e in added}
        removed_set = {_scope_safe_rel(e) for e in removed}
        added_set.discard(None); removed_set.discard(None)
        overlap = None
        for a in sorted(added_set):
            for r in sorted(removed_set):
                if _scope_matches(a, [r]) or _scope_matches(r, [a]):
                    overlap = (a, r)
                    break
            if overlap:
                break
        if overlap:
            problems.append(
                "inventory-scope.json added/removed overlap: "
                f"~/{overlap[0]} vs ~/{overlap[1]}; collector "
                "fails closed over it")
    problems.extend(stamp_problems(
        scope, "inventory-scope.json", now))
    return problems


def audit(home, repo_dir, now=None):
    warnings = []
    notes = []
    mem_path = home / "MEMORY.md"
    topics_dir = home / "memory" / "topics"
    if not mem_path.is_file() or mem_path.is_symlink():
        return [f"MEMORY.md missing or symlink: {mem_path}"], notes
    try:
        mem_raw = read_bounded(mem_path, 4_000_000)
    except (OSError, ValueError) as e:
        return [f"MEMORY.md unreadable/oversize: {e}"], notes
    try:
        mem = mem_raw.decode("utf8")
    except UnicodeDecodeError as e:
        # Illegal UTF-8 must be reported, not silently replaced
        # (a lossy index can hide routing) and not a traceback.
        # Continue on the replaced text so deployment checks
        # still run; the warning alone fails the audit.
        warnings.append(
            f"MEMORY.md is not valid UTF-8 ({e}); fix the "
            "encoding — routing checks ran on lossy text")
        mem = mem_raw.decode("utf8", errors="replace")
    lines = mem.splitlines()
    total = len(mem)
    notes.append(f"MEMORY.md: {total} chars, {len(lines)} lines "
                 "(index-only, target <4000)")
    if total > 4000:
        warnings.append(f"MEMORY.md over 4000 chars ({total}); content may "
                        "have leaked into the index")
    for i, line in enumerate(lines, 1):
        s = line.strip()
        if not s or s.startswith(("#", "|", "<!--")):
            continue
        if i <= 4:
            continue  # title + how-to-use intro
        if len(s) > 120:
            warnings.append(f"line {i}: non-routing prose {len(s)} chars in "
                            "index (move content to a topic file)")
    refs = re.findall(r"~/memory/topics/([\w.-]+\.md)", mem)
    for name in sorted(set(refs)):
        if not (topics_dir / name).exists():
            warnings.append(f"broken reference: ~/memory/topics/{name} "
                            "does not exist")
    if topics_dir.is_dir() and not topics_dir.is_symlink():
        topic_files, topics_truncated = _list_names_capped(
            topics_dir, ".md", 10000)
    else:
        topic_files, topics_truncated = [], False
    if topics_truncated:
        warnings.append(
            "memory/topics/ scan truncated at cap (10000 .md "
            "files / scan bound); topic routing audit is "
            "incomplete — entries past the cap were not examined")
    # One Counter over the refs already extracted above, instead
    # of mem.count(name) per topic file (O(topics x index size)
    # rescans of the whole MEMORY.md).
    from collections import Counter as _Counter
    ref_counts = _Counter(refs)
    for name in topic_files:
        count = ref_counts.get(name, 0)
        notes.append(f"topic {name}: routed {count}x in MEMORY.md")
        if count < 1:
            warnings.append(f"unrouted topic: {name} not in MEMORY.md "
                            "routing index")
    routed = sorted(set(refs))
    if routed != topic_files:
        warnings.append(f"routed topics {routed} != topics dir {topic_files}")
    for rel in ["IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
                "memory/people/INDEX.md", "memory/groups/INDEX.md"]:
        if rel in mem and not (home / rel).exists():
            warnings.append(f"broken reference: ~/{rel} does not exist")

    # --- layered loading: no duplicate indexing ---
    # MEMORY.md (L1) routes to topic/index files only. Detail-layer
    # files live one level deeper and are reached through their own
    # index (material library topic, people/groups INDEX.md) by
    # tag/entry; routing them from MEMORY.md too duplicates the
    # index and bloats the always-injected layer.
    route_lines = [ln for ln in mem.splitlines() if ln.lstrip().startswith("|")]
    all_refs = re.findall(r"~/([\w@.:/-]+\.md)", "\n".join(route_lines))
    for rel in sorted(set(all_refs)):
        m = re.match(r"memory/(materials|people|groups)/([^/]+\.md)$", rel)
        if m and m.group(2) != "INDEX.md":
            warnings.append(
                f"detail-layer file routed from MEMORY.md: ~/{rel} "
                "(route only via its index file by tag/entry; "
                "remove the MEMORY.md route)")
    from collections import Counter
    for rel, count in sorted(Counter(all_refs).items()):
        if count > 1:
            warnings.append(
                f"duplicate routing in MEMORY.md: ~/{rel} routed "
                f"{count}x (keep one route; detail entries belong "
                "in their index file, not MEMORY.md)")

    # --- deploy stamp (degraded, not warning) ---
    # A missing/corrupt/non-canonical stamp means the deployed
    # version is unprovable: verification is incomplete (exit 2
    # degraded), never clean. It is not a warnings-list item —
    # the update-check hook already wakes once for a missing
    # stamp, and an audit warning would double-wake daily.
    try:
        stamp = read_stamp_bounded(home)
        if not isinstance(stamp, dict):
            raise ValueError("stamp is not a JSON object")
        problems = []
        if type(stamp.get("version")) is not int \
                or stamp.get("version") != 1:
            problems.append("version is not int 1 (legacy stamps "
                            "must be rewritten canonical)")
        commit = stamp.get("commit")
        if not isinstance(commit, str) \
                or not re.fullmatch(r"[0-9a-fA-F]{7,64}", commit):
            problems.append("commit is not a valid SHA")
        deployed_at = stamp.get("deployedAt")
        if not isinstance(deployed_at, str) \
                or not _is_iso8601_stamp_time(deployed_at, False):
            problems.append("deployedAt is not timezone-bearing "
                            "ISO8601")
        source = stamp.get("source")
        if source not in ("archive", "clone"):
            problems.append('source is not "archive"/"clone"')
        repo_dir_value = stamp.get("repoDir")
        if source == "archive" and not (
                isinstance(repo_dir_value, str)
                and repo_dir_value.strip()):
            problems.append("archive stamp missing repoDir")
        if repo_dir_value is not None and not (
                isinstance(repo_dir_value, str)
                and repo_dir_value.strip()
                and len(repo_dir_value) <= 500):
            problems.append("repoDir is not a usable path string")
        if problems:
            notes.append(
                "WARNING: deploy stamp invalid ("
                + "; ".join(problems)
                + "); deployed version unprovable (degraded)")
    except FileNotFoundError:
        notes.append("WARNING: deploy stamp missing "
                     "(~/workspace/memory-tools/"
                     "scheme-version.json); deployed version "
                     "unprovable (degraded)")
    except (ValueError, OSError) as e:
        notes.append(f"WARNING: deploy stamp unreadable/invalid "
                     f"({e}); deployed version unprovable "
                     "(degraded)")

    # --- deployment health ---
    # Hook definitions must exist and parse as a JSON object with a
    # boolean enabled. enabled=false is a legitimate owner disable
    # (the space hook toggle writes exactly that) — note it, do not
    # warn, or every intentional disable trains the owner to ignore
    # the audit. Missing/non-boolean enabled or an unparseable
    # definition still warns: that state was never chosen.
    audit_now = now or datetime.now(timezone.utc)
    for hook_id in HOOK_IDS:
        definition = home / "hooks" / "definitions" / f"{hook_id}.json"
        if not definition.is_file() or definition.is_symlink():
            warnings.append(f"hook definition missing or symlink: "
                            f"~/hooks/definitions/{hook_id}.json")
            continue
        try:
            parsed = read_json_bounded(definition, 262144)
        except (ValueError, OSError) as e:
            warnings.append(f"hook definition unparseable: "
                            f"~/hooks/definitions/{hook_id}.json ({e})")
            continue
        if not isinstance(parsed, dict):
            warnings.append(f"hook definition is not a JSON object: "
                            f"~/hooks/definitions/{hook_id}.json")
            continue
        if parsed.get("enabled") is False:
            notes.append(f"hook definition disabled by owner: "
                         f"~/hooks/definitions/{hook_id}.json "
                         "(enabled=false; legitimate disable, "
                         "not a warning)")
        elif parsed.get("enabled") is not True:
            warnings.append(f"hook definition not enabled: "
                            f"~/hooks/definitions/{hook_id}.json "
                            f"(enabled={parsed.get('enabled')!r})")
        # Definition integrity beyond enabled: exact registration
        # contract. Missing id/script_path/poll/timeout/prompt,
        # wrong values, unknown keys (command/env/args...), a
        # non-main delivery, or a prompt whose sha256 matches
        # neither guide prompt all warn — each was a bypass that
        # left a repointed/drifted hook looking healthy.
        if _parent_symlink_rel(
                home, f"hooks/definitions/{hook_id}.json") is not None:
            warnings.append(
                f"hook definition under symlinked parent: "
                f"~/hooks/definitions/{hook_id}.json (unaudited)")
        unknown = sorted(set(parsed) - HOOK_DEFINITION_KEYS)
        if unknown:
            warnings.append(
                f"hook definition has unknown keys {unknown}: "
                f"~/hooks/definitions/{hook_id}.json "
                "(command/env/args-style keys can repoint the hook)")
        warnings.extend(
            f"hook definition {problem}: "
            f"~/hooks/definitions/{hook_id}.json"
            for problem in stamp_problems(
                parsed, "fencing stamp", audit_now))
        if parsed.get("id") != hook_id:
            warnings.append(
                f"hook definition id mismatch: "
                f"~/hooks/definitions/{hook_id}.json "
                f"(id={parsed.get('id')!r})")
        want_poll, want_timeout = HOOK_EXPECTED[hook_id]
        for key, want in (("poll_interval_secs", want_poll),
                          ("script_timeout_secs", want_timeout)):
            value = parsed.get(key)
            if isinstance(value, bool) or value != want:
                warnings.append(
                    f"hook definition {key} mismatch: "
                    f"~/hooks/definitions/{hook_id}.json "
                    f"({key}={value!r}, want {want})")
        own_scripts = {f"~/hooks/scripts/{hook_id}.sh",
                       f"~/hooks/scripts/{hook_id}-2.sh"}
        if parsed.get("script_path") not in own_scripts:
            warnings.append(
                f"hook definition script_path does not reference "
                f"its own script exactly: "
                f"~/hooks/definitions/{hook_id}.json "
                f"(script_path={parsed.get('script_path')!r:.200})")
        elif parsed["script_path"].endswith("-2.sh"):
            variant = (home / "hooks" / "scripts"
                       / f"{hook_id}-2.sh")
            if not variant.is_file() or variant.is_symlink():
                warnings.append(
                    f"hook definition references missing -2 "
                    f"script: ~/hooks/scripts/{hook_id}-2.sh")
        delivery = parsed.get("delivery")
        if delivery is not None and delivery != [{"surface": "main"}] \
                and delivery != {"surface": "main"}:
            warnings.append(
                f"hook definition delivery is not main chat: "
                f"~/hooks/definitions/{hook_id}.json "
                f"(delivery={delivery!r:.120})")
        prompt = parsed.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            warnings.append(
                f"hook definition prompt missing: "
                f"~/hooks/definitions/{hook_id}.json")
        elif hashlib.sha256(prompt.encode(
                "utf8", errors="backslashreplace")).hexdigest() \
                not in HOOK_PROMPT_SHA256[hook_id]:
            warnings.append(
                f"hook definition prompt drift: "
                f"~/hooks/definitions/{hook_id}.json "
                "(prompt sha256 matches neither GUIDE prompt; "
                "re-register script+prompt together from the "
                "GUIDE registry)")
        # Any other hooks/scripts/<x>.sh reference outside the
        # prompt pointing at a different script is a repointing
        # smell. Iterative scan: depth/list caps were bypasses.
        stack = [(k, v) for k, v in parsed.items() if k != "prompt"]
        seen_refs = set()
        while stack:
            _key, obj = stack.pop()
            if isinstance(obj, str):
                for ref in re.findall(
                        r"hooks/scripts/([\w-]+)\.sh", obj):
                    if ref not in (hook_id, f"{hook_id}-2") \
                            and ref not in seen_refs:
                        seen_refs.add(ref)
                        warnings.append(
                            f"hook definition references another "
                            f"script: ~/hooks/definitions/"
                            f"{hook_id}.json -> "
                            f"hooks/scripts/{ref}.sh")
            elif isinstance(obj, dict):
                stack.extend(obj.items())
            elif isinstance(obj, list):
                stack.extend((None, v) for v in obj)
    # Unknown scheme-shaped hook scripts: other products' hooks
    # legitimately share ~/hooks/scripts, but a memory-*/side-
    # chat-memory* script outside the known five (+ -2 copies)
    # is an unregistered scheme script nothing audits.
    scripts_dir = home / "hooks" / "scripts"
    if scripts_dir.is_dir() and not scripts_dir.is_symlink():
        known = {f"{h}.sh" for h in HOOK_IDS} \
            | {f"{h}-2.sh" for h in HOOK_IDS}
        script_names, scripts_truncated = _list_names_capped(
            scripts_dir, ".sh", 1000)
        if scripts_truncated:
            warnings.append(
                "hooks/scripts/ scan truncated at cap (1000 .sh "
                "files / scan bound); unknown-script audit is "
                "incomplete")
        for name in script_names:
            if name in known:
                continue
            if name.startswith(("memory-", "side-chat-memory")):
                warnings.append(
                    f"unknown scheme hook script: "
                    f"~/hooks/scripts/{name} "
                    "(not one of the five registered hooks or "
                    "their -2 copies; unaudited code)")
    # Existence of every deployed file (7 tools + skill + 5 hook
    # scripts) is checked in every mode, clone or not: ordinary
    # no-clone deployments must not pass clean with tools missing.
    # The sha256 comparison additionally runs when a clone is
    # present; without one it is skipped and the conclusion is
    # downgraded to DEGRADED (explicit WARNING note here, exit 2 in
    # main()) rather than reported as fully verified.
    # One symlinked-parent warning per (file, parent): the same
    # deployed script is visited by the existence/hash loop, the
    # read-only-mode loop and (ts-spaces copies) the fallback loop,
    # and each used to re-warn the identical redirect.
    _parent_link_warned = set()

    def warn_parent_link(deployed_rel, parent_link, message):
        key = (deployed_rel, parent_link)
        if key in _parent_link_warned:
            return
        _parent_link_warned.add(key)
        warnings.append(message)

    repo_present = repo_dir is not None and repo_dir.is_dir()
    if not repo_present:
        notes.append("WARNING: deployed-vs-repo hash check skipped: "
                     "repo clone not found (set MEMORY_REPO_DIR); "
                     "deployment verified for existence only, "
                     "not a health pass (degraded)")
    for deployed_rel, repo_rel in DEPLOYED_PAIRS:
        deployed = home / deployed_rel
        parent_link = _parent_symlink_rel(home, deployed_rel)
        if parent_link is not None:
            warn_parent_link(
                deployed_rel, parent_link,
                f"deployed file under symlinked parent: "
                f"~/{deployed_rel} (parent ~/{parent_link} "
                "is a symlink; the deployment is "
                "redirected elsewhere, unaudited)")
            continue
        if deployed.is_symlink():
            warnings.append(f"deployed file is a symlink: "
                            f"~/{deployed_rel} (repo: {repo_rel}; "
                            "a symlink deployment runs whatever it "
                            "points at, unaudited)")
            continue
        if not deployed.is_file():
            warnings.append(f"deployed file missing: ~/{deployed_rel} "
                            f"(repo: {repo_rel})")
            continue
        if not repo_present:
            continue
        canonical = repo_dir / repo_rel
        problem = _canonical_problem(canonical, repo_dir)
        if problem == "absent":
            # A clone missing a canonical file is itself broken;
            # skipping silently would fake a clean comparison.
            warnings.append(f"hash check skipped, repo file absent: "
                            f"{repo_rel} (clone incomplete; "
                            f"~/{deployed_rel} unverified)")
            continue
        if problem is not None:
            # Symlink/non-regular/escaping canonical: comparing
            # against it would audit whatever it points at.
            warnings.append(f"hash check skipped, repo canonical "
                            f"{problem}: {repo_rel} "
                            f"(~/{deployed_rel} unverified)")
            continue
        if repo_rel == "skills/memory-management/SKILL.md":
            # Read the two sides separately: one shared try
            # blamed every failure on the deployed skill, so an
            # oversize/unreadable repo canonical sent the owner
            # to fix the wrong file.
            try:
                deployed_text = read_bounded(
                    deployed, 2_000_000).decode(
                        "utf8", errors="replace")
            except (OSError, ValueError) as e:
                warnings.append(
                    f"deployed skill unreadable/oversize: "
                    f"~/{deployed_rel} ({e}; unverified)")
                continue
            try:
                canonical_text = read_bounded(
                    canonical, 2_000_000).decode(
                        "utf8", errors="replace")
            except (OSError, ValueError) as e:
                warnings.append(
                    f"repo skill unreadable/oversize: "
                    f"{repo_rel} ({e}; ~/{deployed_rel} "
                    "unverified)")
                continue
            matches = skill_matches_repo(deployed_text,
                                         canonical_text)
            if matches:
                notes.append("deployed skill matches repo "
                             "(slug-normalized)")
                continue
        try:
            differs = sha256_file(deployed) != sha256_file(canonical)
        except (OSError, ValueError) as e:
            warnings.append(f"hash check failed: ~/{deployed_rel} "
                            f"!= {repo_rel} ({e}; unverified)")
            continue
        if differs:
            warnings.append(f"deployed file differs from repo: "
                            f"~/{deployed_rel} != {repo_rel} "
                            "(fix repo->deployed: sync the repo source over the "
                            "deployed copy; never restore scripts from a "
                            "snapshot, ts-spaces copy or backup)")
    # Read-only file mode on deployed scripts (444): a writable
    # deployed script is how stale snapshot contents get bulk
    # written back over the deployment. Checked in every mode.
    for deployed_rel in READONLY_DEPLOYED + \
            [rel for rel, _ in HOOK_VARIANT_PAIRS] + \
            [rel for rel, _ in ts_space_pairs(home)]:
        deployed = home / deployed_rel
        parent_link = _parent_symlink_rel(home, deployed_rel)
        if parent_link is not None and os.path.lexists(deployed):
            # Also covers "-2" copies, whose hash loop below
            # only skips on a symlinked parent. Absent "-2"
            # copies stay fine even under a symlinked parent
            # (the present main scripts warn there).
            warn_parent_link(
                deployed_rel, parent_link,
                f"deployed script under symlinked parent: "
                f"~/{deployed_rel} (parent ~/{parent_link} is a "
                "symlink; deploy a real 444 file under a real "
                "directory)")
            continue
        if deployed.is_symlink():
            warnings.append(
                f"deployed script is a symlink: ~/{deployed_rel} "
                "(symlink deployment is unaudited; deploy a real "
                "444 file)")
            continue
        if not deployed.is_file():
            continue
        if deployed.lstat().st_nlink > 1:
            warnings.append(
                f"deployed script is hardlinked: ~/{deployed_rel} "
                "(other name unknown; deploy a real 444 file)")
            continue
        mode = deployed.lstat().st_mode & 0o7777
        if mode & 0o7000:
            warnings.append(
                f"deployed script has setuid/setgid/sticky bits: "
                f"~/{deployed_rel} mode {mode:04o}")
            mode &= 0o777
        if mode != READONLY_MODE:
            warnings.append(
                f"deployed script not read-only: ~/{deployed_rel} "
                f"mode {mode:03o} != 444 (chmod 444 it; deployment "
                "sync is chmod 644 -> copy repo source -> chmod 444; "
                "never restore scripts from a snapshot, ts-spaces "
                "copy or backup)")
    # Hook "-2" registration copies: absence fine, drift warns (a
    # stale copy is what the platform actually runs).
    for deployed_rel, repo_rel in HOOK_VARIANT_PAIRS:
        deployed = home / deployed_rel
        if deployed.is_symlink() or not deployed.is_file() \
                or _parent_symlink_rel(home, deployed_rel) is not None:
            # Absence is fine; a symlink -2 copy (or one under a
            # symlinked parent) already warned in the
            # read-only-mode loop above — never hash-compare
            # through the redirect.
            continue
        if repo_present:
            canonical = repo_dir / repo_rel
            canonical_root = repo_dir
        else:
            # No clone: the -2 copy must still match the main
            # deployed script (the platform may run either).
            canonical = home / deployed_rel.replace("-2.sh", ".sh")
            canonical_root = home
            repo_rel = f"~/{deployed_rel.replace('-2.sh', '.sh')}"
        problem = _canonical_problem(canonical, canonical_root)
        if problem is not None:
            # A present -2 copy with no trustworthy canonical is
            # unverified — warn, never silently skip (the
            # platform may be running exactly this copy).
            warnings.append(f"hash check skipped, canonical "
                            f"{problem}: {repo_rel} "
                            f"(~/{deployed_rel} unverified)")
            continue
        try:
            differs = sha256_file(deployed) != sha256_file(canonical)
        except (OSError, ValueError) as e:
            warnings.append(f"hash check failed: ~/{deployed_rel} "
                            f"!= {repo_rel} ({e}; unverified)")
            continue
        if differs:
            warnings.append(f"deployed file differs from repo: "
                            f"~/{deployed_rel} != {repo_rel} "
                            "(fix repo->deployed: sync the repo source over the "
                            "deployed copy; never restore scripts from a "
                            "snapshot, ts-spaces copy or backup)")
    # ts-spaces fallback copies: checked whenever present, against
    # the repo canonical when available, else against the primary
    # memory-tools deployment of the same tool.
    for deployed_rel, repo_rel in ts_space_pairs(home):
        deployed = home / deployed_rel
        parent_link = _parent_symlink_rel(home, deployed_rel)
        if parent_link is not None and os.path.lexists(deployed):
            # Present copy under a redirect warns; an absent
            # fallback stays note-only below.
            warn_parent_link(
                deployed_rel, parent_link,
                f"ts-spaces fallback copy under "
                f"symlinked parent: ~/{deployed_rel} "
                f"(parent ~/{parent_link} is a symlink; "
                "unaudited)")
            continue
        if deployed.is_symlink():
            warnings.append(f"ts-spaces fallback copy is a symlink: "
                            f"~/{deployed_rel} (unaudited)")
            continue
        if not deployed.is_file():
            notes.append(f"ts-spaces fallback copy absent (ok, "
                         f"memory-tools is primary): ~/{deployed_rel}")
            continue
        canonical = None
        canonical_desc = ""
        canonical_root = None
        if repo_dir is not None:
            repo_canonical = repo_dir / repo_rel
            if _canonical_problem(repo_canonical, repo_dir) != "absent":
                # Present (good or bad): a symlink/escaping repo
                # canonical warns below instead of silently
                # falling back to the primary deployment.
                canonical = repo_canonical
                canonical_desc = repo_rel
                canonical_root = repo_dir
        if canonical is None:
            primary = (home / "workspace/memory-tools"
                       / Path(deployed_rel).name)
            if _canonical_problem(primary, home) != "absent":
                canonical = primary
                canonical_desc = f"~/workspace/memory-tools/{primary.name}"
                canonical_root = home
        if canonical is None:
            # Present fallback copy with nothing to compare against
            # (no clone, primary deployment also missing): the copy
            # is unverified, so warn instead of noting a skip.
            warnings.append(f"ts-spaces hash check skipped, no "
                            f"canonical to compare: ~/{deployed_rel} "
                            "(fallback copy unverified)")
            continue
        problem = _canonical_problem(canonical, canonical_root)
        if problem is not None:
            warnings.append(f"ts-spaces hash check skipped, "
                            f"canonical {problem}: {canonical_desc} "
                            f"(~/{deployed_rel} unverified)")
            continue
        try:
            differs = sha256_file(deployed) != sha256_file(canonical)
        except (OSError, ValueError) as e:
            warnings.append(f"ts-spaces hash check failed: "
                            f"~/{deployed_rel} != {canonical_desc} "
                            f"({e}; unverified)")
            continue
        if differs:
            warnings.append(f"ts-spaces fallback copy differs from "
                            f"{canonical_desc}: ~/{deployed_rel} "
                            "(stale fallback would run old code; "
                            "fix repo->deployed or remove the copy; "
                            "never restore from snapshot/backup)")
    tools_dir = home / "workspace" / "memory-tools"
    # Private directories (exactly 700): they hold the snapshot,
    # backups and guard state with full memory contents, so any
    # group/other access is a leak even when the snapshot file
    # itself is 600, and a missing owner bit (500/600) breaks the
    # tools that must write there. Creators (hooks mkdir -m 700,
    # apply/evidence_log private-dir creation) make them 700 from
    # birth, so an exact-700 audit never false-alarms on a fresh
    # deployment.
    for rel in PRIVATE_DIRS:
        directory = home / rel
        if directory.is_symlink():
            warnings.append(
                f"private directory is a symlink: ~/{rel} "
                "(redirects memory contents elsewhere)")
            continue
        if not directory.is_dir():
            continue
        try:
            dir_mode = directory.lstat().st_mode & 0o777
        except OSError:
            continue
        if dir_mode != 0o700:
            warnings.append(
                f"directory permissions too open: ~/{rel} "
                f"is {dir_mode:03o}, must be 700 "
                "(it holds full memory contents; chmod 700 it)")
    snapshot = tools_dir / "memory-snapshot.json"
    if snapshot.is_symlink():
        warnings.append("snapshot is a symlink: "
                        "~/workspace/memory-tools/memory-snapshot.json")
    elif not snapshot.is_file():
        warnings.append("snapshot missing: "
                        "~/workspace/memory-tools/memory-snapshot.json")
    else:
        # The snapshot holds full memory contents: group/other access
        # is a leak, warn (the snapshot hook writes it chmod 600).
        try:
            snap_mode = snapshot.stat().st_mode & 0o777
            if snap_mode & 0o077:
                warnings.append(
                    f"snapshot permissions too open: "
                    f"~/workspace/memory-tools/memory-snapshot.json "
                    f"is {snap_mode:03o}, must be 600 "
                    "(it holds full memory contents; chmod 600 it)")
        except OSError:
            pass
        try:
            data = read_json_bounded(snapshot, 32 * 1024 * 1024)
            captured = data.get("capturedAt", "") \
                if isinstance(data, dict) else ""
            if not isinstance(captured, str) or not captured:
                raise ValueError(
                    f"capturedAt missing or not a string: {captured!r}")
            captured_dt = datetime.fromisoformat(
                captured.replace("Z", "+00:00"))
            if captured_dt.tzinfo is None:
                captured_dt = captured_dt.replace(tzinfo=timezone.utc)
            age_hours = ((now or datetime.now(timezone.utc))
                         - captured_dt).total_seconds() / 3600
            notes.append(f"snapshot capturedAt {captured} "
                         f"({age_hours:.1f}h old)")
            if age_hours < 0:
                # A future capturedAt (clock skew, forged or stale
                # copy from another machine) would otherwise look
                # fresh forever and mask a dead snapshot hook.
                warnings.append(f"snapshot capturedAt in the future: "
                                f"{captured} is {-age_hours:.1f}h "
                                "ahead of now (check clock / "
                                "snapshot source)")
            if age_hours > SNAPSHOT_MAX_AGE_HOURS:
                warnings.append(f"snapshot stale: capturedAt {captured} is "
                                f"{age_hours:.1f}h old "
                                f"(> {SNAPSHOT_MAX_AGE_HOURS}h)")
        except (ValueError, OSError, AttributeError, TypeError) as e:
            warnings.append(f"snapshot unparseable: {e}")
    whitelist = tools_dir / "restriction-whitelist.json"
    if whitelist.is_symlink():
        warnings.append("restriction-whitelist.json is a symlink")
    elif not whitelist.is_file():
        # No whitelist synced yet is a normal state (nothing was ever
        # confirmed in the UI / the queue has not flushed): note it,
        # do not warn — a permanent warning here trains the owner to
        # ignore the audit. Present-but-unparseable still warns below.
        notes.append("restriction-whitelist.json absent (no whitelist "
                     "synced yet; not a warning)")
    else:
        try:
            wl = read_json_bounded(whitelist, 8 * 1024 * 1024)
            # Shape self-consistency (legacy {count,hashes} and
            # current {version,count,hashes,entries} both pass;
            # present fields must agree with each other).
            for problem in _whitelist_problems(wl, audit_now):
                warnings.append(
                    f"restriction-whitelist.json {problem}")
            wl_count = None
            if isinstance(wl, dict):
                if isinstance(wl.get("entries"), list):
                    wl_count = len(wl["entries"])
                elif isinstance(wl.get("hashes"), list):
                    wl_count = len(wl["hashes"])
                elif isinstance(wl.get("count"), int):
                    wl_count = wl["count"]
            if wl_count == 0:
                # Mutation alarm: count=0 while scan history shows
                # whitelist exclusions (or a pre-wipe backup holds
                # entries) means an empty export likely overwrote the
                # user-confirmed whitelist — warn instead of passing.
                evidence = []
                log_file = (home / "hooks/logs"
                            / "side-chat-memory-daily-cleanup.jsonl")
                try:
                    # Bounded no-follow tail read with parent
                    # containment: a symlinked hooks/logs parent,
                    # a symlink/FIFO log, or an unreadable log
                    # must warn (wipe check incomplete) instead
                    # of being followed, blocking on a FIFO, or
                    # silently passing. A genuinely absent log
                    # (no scan yet) stays quiet.
                    _log_parent = log_file.parent
                    if os.path.lexists(_log_parent) and Path(
                            os.path.realpath(_log_parent)) != \
                            Path(os.path.realpath(home)) \
                            / "hooks" / "logs":
                        raise ValueError(
                            "hooks/logs parent is symlinked or "
                            "escapes home")
                    _fd = os.open(
                        log_file, os.O_RDONLY
                        | getattr(os, "O_NOFOLLOW", 0)
                        | getattr(os, "O_NONBLOCK", 0))
                    try:
                        _lst = os.fstat(_fd)
                        if not stat.S_ISREG(_lst.st_mode):
                            raise ValueError(
                                "not a regular file "
                                "(symlink/FIFO/dir)")
                        os.lseek(
                            _fd,
                            max(0, _lst.st_size - 2_000_000),
                            os.SEEK_SET)
                        _chunks, _total = [], 0
                        while _total <= 2_000_000:
                            _chunk = os.read(
                                _fd, min(1024 * 1024,
                                         2_000_001 - _total))
                            if not _chunk:
                                break
                            _chunks.append(_chunk)
                            _total += len(_chunk)
                        if _total > 2_000_000:
                            raise ValueError("over size cap")
                        _log_text = b"".join(_chunks).decode(
                            "utf8", errors="replace")
                    finally:
                        os.close(_fd)
                    for line in _log_text.splitlines()[-200:]:
                        if '"excluded_whitelist"' in line:
                            try:
                                rec = loads_json_safe(line)
                            except ValueError:
                                continue
                            payload = rec.get("payload") or rec
                            if isinstance(payload, str):
                                try:
                                    payload = loads_json_safe(payload)
                                except ValueError:
                                    payload = {}
                            n = payload.get("excluded_whitelist") \
                                if isinstance(payload, dict) else None
                            if isinstance(n, int) and n > 0:
                                evidence.append(
                                    f"scan log excluded_whitelist={n}")
                                break
                except (FileNotFoundError, NotADirectoryError):
                    pass  # no scan log yet: nothing to check
                except (OSError, ValueError) as e:
                    warnings.append(
                        "side-chat cleanup scan log unreadable/"
                        "untrusted: ~/hooks/logs/"
                        "side-chat-memory-daily-cleanup.jsonl "
                        f"({e}); whitelist wipe check incomplete")
                backup_dir = tools_dir / "backups"
                try:
                    _bak_names, _bak_truncated = \
                        _list_names_capped(backup_dir, ".bak", 1000)
                    if _bak_truncated:
                        warnings.append(
                            "backups/ scan truncated at cap (1000 "
                            ".bak files / scan bound); whitelist "
                            "wipe-evidence check is incomplete")
                    for bak_name in [
                            n for n in _bak_names
                            if "restriction-whitelist" in n][:200]:
                        bak = backup_dir / bak_name
                        try:
                            old = read_json_bounded(
                                bak, 8 * 1024 * 1024)
                        except (ValueError, OSError):
                            continue
                        n = len(old.get("entries") or old.get("hashes")
                                or []) if isinstance(old, dict) else 0
                        if n > 0:
                            evidence.append(
                                f"backup {bak.name} holds {n} entries")
                            break
                except OSError:
                    pass
                if evidence:
                    warnings.append(
                        "restriction-whitelist.json count=0 but "
                        + "; ".join(evidence)
                        + " — whitelist may have been wiped by an empty "
                        "export; re-scan and restore before the next "
                        "side-chat cleanup run")
        except (ValueError, OSError) as e:
            warnings.append(f"restriction-whitelist.json unparseable: {e}")
    pending = tools_dir / "pending-push.json"
    if pending.is_symlink():
        warnings.append("pending-push.json is a symlink")
    elif pending.is_file():
        try:
            mirror = read_json_bounded(pending, 1024 * 1024)
            if not isinstance(mirror, dict):
                warnings.append("pending-push.json is not an object")
            else:
                ids = mirror.get("ids")
                count = mirror.get("count")
                if not isinstance(ids, list) or len(ids) > 10000 \
                        or not all(
                        isinstance(i, int)
                        and not isinstance(i, bool)
                        and 0 < i <= 9007199254740991
                        for i in ids) or len(set(ids)) != len(ids):
                    warnings.append(
                        "pending-push.json ids invalid "
                        "(want unique positive ints)")
                elif not isinstance(count, int) \
                        or isinstance(count, bool) \
                        or count != len(ids):
                    warnings.append(
                        f"pending-push.json count/ids mismatch "
                        f"(count={count!r}, ids={len(ids)})")
                warnings.extend(stamp_problems(
                    mirror, "pending-push.json", audit_now))
        except (ValueError, OSError) as e:
            warnings.append(f"pending-push.json unparseable: {e}")
    else:
        notes.append("pending-push.json absent (no mirror yet)")
    scope_file = tools_dir / "inventory-scope.json"
    if scope_file.is_symlink():
        warnings.append("inventory-scope.json is a symlink "
                        "(collector fails closed over it)")
    elif not scope_file.is_file():
        notes.append("inventory-scope.json absent (static inventory "
                     "scope; not a warning)")
    else:
        try:
            scope = read_json_bounded(scope_file, 1024 * 1024)
            warnings.extend(_scope_problems(scope, audit_now))
        except (ValueError, OSError) as e:
            warnings.append(f"inventory-scope.json unparseable: {e} "
                            "(collector fails closed over it)")
    evidence_file = tools_dir / "evidence-card.json"
    if evidence_file.is_symlink():
        warnings.append("evidence-card.json is a symlink")
    elif not evidence_file.is_file():
        notes.append("evidence-card.json absent (default evidence "
                     "cards on; not a warning)")
    else:
        try:
            evidence = read_json_bounded(evidence_file, 65536)
            if not isinstance(evidence, dict) \
                    or evidence.get("version") != 1 \
                    or isinstance(evidence.get("version"), bool) \
                    or not isinstance(evidence.get("enabled"), bool):
                warnings.append(
                    "evidence-card.json invalid (need version=1 and "
                    "boolean enabled)")
            else:
                warnings.extend(stamp_problems(
                    evidence, "evidence-card.json", audit_now))
        except (ValueError, OSError) as e:
            warnings.append(f"evidence-card.json unparseable: {e}")
    praise_file = tools_dir / "praise-memory.json"
    if praise_file.is_symlink():
        warnings.append("praise-memory.json is a symlink")
    elif not praise_file.is_file():
        notes.append("praise-memory.json absent (praise memory off "
                     "by default; not a warning)")
    else:
        try:
            praise = read_json_bounded(praise_file, 65536)
            if not isinstance(praise, dict) \
                    or praise.get("version") != 1 \
                    or isinstance(praise.get("version"), bool) \
                    or not isinstance(praise.get("enabled"), bool):
                warnings.append(
                    "praise-memory.json invalid (need version=1 and "
                    "boolean enabled)")
            else:
                warnings.extend(stamp_problems(
                    praise, "praise-memory.json", audit_now))
        except (ValueError, OSError) as e:
            warnings.append(f"praise-memory.json unparseable: {e}")
    return warnings, notes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""))
    ap.add_argument(
        "--repo", default=os.environ.get("MEMORY_REPO_DIR", ""),
        help="repo source dir for deployed-vs-repo hash checks; "
             "relative paths (and ~/...) resolve under --home, "
             "NOT the current working directory; ~user is not "
             "expanded. Default: stamp repoDir, else "
             "<home>/workspace/muse-layered-memory")
    args = ap.parse_args(argv)
    home = Path(args.home).expanduser() if args.home else Path.home()

    def expand_under_home(value):
        # Canonical repo-path resolution, identical in TS
        # (serverLogic.resolveRepoDir) and Python: "~" means the
        # deployment home resolved above (--home /
        # $MEMORY_TOOLS_HOME), not the process $HOME; "~user/..."
        # is NOT expanded (plain relative path under home, so a
        # stamp/flag cannot redirect at another user's home);
        # other relative paths resolve under home, never the CWD.
        if value == "~":
            return home
        if value.startswith("~/"):
            return home / value[2:]
        path = Path(value)
        return path if path.is_absolute() else home / path

    stamp_warning = ""
    if args.repo:
        # Explicit --repo is the operator's choice and may live
        # outside home; only stamp repoDir is contained below.
        repo = expand_under_home(args.repo)
    else:
        # Archive deployments extract to muse-layered-memory-<sha12>
        # and record it as repoDir in the deploy stamp; without this
        # the audit would look at the default clone path, miss the
        # archive source, and degrade forever.
        repo = home / "workspace" / "muse-layered-memory"
        try:
            # Stamp acceptance unified with TS: regular file only,
            # no symlink, <= 64 KiB, JSON object; anything else is
            # no stamp (default clone path), never followed.
            # Parent-pinned, inode-rechecked stamp read
            # (symlink/FIFO/dir/oversize/symlinked-parent raise,
            # never followed, never block on a FIFO).
            stamp = read_stamp_bounded(home)
            repo_dir = stamp.get("repoDir") \
                if isinstance(stamp, dict) else None
            if isinstance(repo_dir, str) and repo_dir:
                candidate = expand_under_home(repo_dir)
                # Containment: a stamp pointing outside home
                # (~/.., /etc, symlink out) would hash-compare
                # deployed files against an attacker-chosen
                # "repo" and pass drift. Ignore it, fall back
                # to the default clone path, and degrade.
                home_real = Path(os.path.realpath(home))
                cand_real = Path(os.path.realpath(candidate))
                if cand_real == home_real \
                        or home_real in cand_real.parents:
                    repo = candidate
                else:
                    stamp_warning = (
                        "WARNING: stamp repoDir escapes home "
                        f"({repo_dir!r}); ignored, using "
                        "default repo path (degraded); a repo "
                        "outside home must be declared explicitly "
                        "via MEMORY_REPO_DIR (operator setting), "
                        "not via stamp repoDir")
        except (ValueError, OSError):
            pass
    warnings, notes = audit(home, repo)
    if stamp_warning:
        notes.insert(0, stamp_warning)

    def emit(text=""):
        # Safe output: a note/warning carrying a lone surrogate
        # (surrogateescape filename, "\ud800" in a definition)
        # must not crash print() and swallow the whole verdict.
        data = (str(text) + "\n").encode(
            "utf8", errors="backslashreplace")
        buffer = getattr(sys.stdout, "buffer", None)
        if buffer is not None:
            buffer.write(data)
        else:  # redirected StringIO in tests
            sys.stdout.write(data.decode("utf8"))

    for note in notes:
        emit(note)
    # Execution-integrity handshake: when the collector/applier
    # passes a per-run nonce, echo its sha256 so the caller can
    # prove this protocol-speaking audit ran for this invocation
    # (a static "print OK" script cannot pass). The token itself
    # is never printed. Absent token (hook/direct runs): no line.
    _token = os.environ.get("MEMORY_AUDIT_INTEGRITY_TOKEN", "")
    def _emit_token():
        if re.fullmatch(r"[0-9a-f]{32}", _token or ""):
            emit("AUDIT-INTEGRITY: " + hashlib.sha256(
                _token.encode()).hexdigest())
    if warnings:
        emit("\nWARNINGS:")
        for w in warnings:
            emit(" - " + str(w))
        _emit_token()
        return 1
    if any(note.startswith("WARNING:") for note in notes):
        # Degraded conclusion: some verification was skipped
        # (e.g. no clone for the hash comparison), so this is not
        # a clean health pass even though nothing warned. Exit 2
        # (non-zero, distinct from warnings=1 and from execution
        # failure) so every consumer — collector, apply receipt,
        # audit hook, privileged channel — records degraded
        # instead of audit-clean.
        emit("\nDEGRADED: no warnings, but verification was "
              "incomplete (see WARNING notes above); deployment "
              "health is NOT fully verified (degraded, "
              "not a health pass)")
        _emit_token()
        return 2
    emit("\nOK: memory structure conforms to architecture v3 "
          "(index-only MEMORY.md) and deployment health checks pass")
    _emit_token()
    return 0


if __name__ == "__main__":
    sys.exit(main())
