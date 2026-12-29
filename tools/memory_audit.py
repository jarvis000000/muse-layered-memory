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
TS_SPACE_PAIRS = [
    ("workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
     "space/tools/collect_memory_snapshot.py"),
    ("workspace/ts-spaces/memory-manager/tools/backup_retention.py",
     "space/tools/backup_retention.py"),
    ("workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
     "space/tools/apply_write_queue.py"),
]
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
    return json.loads(read_bounded(path, max_bytes).decode("utf8"))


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


def audit(home, repo_dir, now=None):
    warnings = []
    notes = []
    mem_path = home / "MEMORY.md"
    topics_dir = home / "memory" / "topics"
    if not mem_path.is_file() or mem_path.is_symlink():
        return [f"MEMORY.md missing or symlink: {mem_path}"], notes
    try:
        mem = read_bounded(mem_path, 4_000_000).decode(
            "utf8", errors="replace")
    except (OSError, ValueError) as e:
        return [f"MEMORY.md unreadable/oversize: {e}"], notes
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
    topic_files = sorted(
        p.name for p in list(topics_dir.glob("*.md"))[:10000]) \
        if topics_dir.is_dir() and not topics_dir.is_symlink() else []
    for name in topic_files:
        count = mem.count(name)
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
        # Definition integrity beyond enabled: a definition whose
        # id/command was repointed runs something else on the
        # hook's schedule while looking healthy.
        if "id" in parsed and parsed.get("id") != hook_id:
            warnings.append(
                f"hook definition id mismatch: "
                f"~/hooks/definitions/{hook_id}.json "
                f"(id={parsed.get('id')!r})")
        for key, lo, hi in (("poll_interval_secs", 60, 86400),
                            ("script_timeout_secs", 1, 3600)):
            if key in parsed:
                value = parsed.get(key)
                if isinstance(value, bool) \
                        or not isinstance(value, int) \
                        or not lo <= value <= hi:
                    warnings.append(
                        f"hook definition {key} invalid: "
                        f"~/hooks/definitions/{hook_id}.json "
                        f"({key}={value!r}, want int {lo}-{hi})")
        own_scripts = {f"hooks/scripts/{hook_id}.sh",
                       f"hooks/scripts/{hook_id}-2.sh"}
        for key in ("command", "script", "script_path",
                    "scriptPath", "path", "executable", "cmd",
                    "argv", "args"):
            if key not in parsed:
                continue
            value = parsed[key]
            texts = value if isinstance(value, list) else [value]
            joined = " ".join(t for t in texts
                              if isinstance(t, str))
            if not any(own in joined for own in own_scripts):
                warnings.append(
                    f"hook definition {key} does not reference its "
                    f"own script: ~/hooks/definitions/{hook_id}.json "
                    f"({key}={value!r:.200})")
            elif f"hooks/scripts/{hook_id}-2.sh" in joined:
                # Referenced "-2" copy must actually exist: the
                # platform runs it, absence = dead hook.
                variant = (home / "hooks" / "scripts"
                           / f"{hook_id}-2.sh")
                if not variant.is_file() or variant.is_symlink():
                    warnings.append(
                        f"hook definition references missing -2 "
                        f"script: ~/hooks/scripts/{hook_id}-2.sh "
                        f"(referenced by {hook_id}.json {key})")
        # Any other hooks/scripts/<x>.sh reference outside the
        # prompt (command/env/args...) pointing at a different
        # script is a repointing smell.
        def _scan_strings(obj, depth=0):
            if depth > 6:
                return
            if isinstance(obj, str):
                for ref in re.findall(
                        r"hooks/scripts/([\w-]+)\.sh", obj):
                    if ref not in (hook_id, f"{hook_id}-2"):
                        warnings.append(
                            f"hook definition references another "
                            f"script: ~/hooks/definitions/"
                            f"{hook_id}.json -> "
                            f"hooks/scripts/{ref}.sh")
            elif isinstance(obj, dict):
                for k, v in obj.items():
                    if k != "prompt":
                        _scan_strings(v, depth + 1)
            elif isinstance(obj, list):
                for v in obj[:50]:
                    _scan_strings(v, depth + 1)
        _scan_strings(parsed)
        env = parsed.get("env")
        if isinstance(env, dict):
            for key in env:
                if isinstance(key, str) and key.startswith(
                        ("LD_", "DYLD_", "PYTHON", "GIT_")) \
                        or key == "HATCH_HOOK_RUNTIME":
                    warnings.append(
                        f"hook definition env has dangerous key "
                        f"{key!r}: ~/hooks/definitions/{hook_id}.json")
    # Unknown scheme-shaped hook scripts: other products' hooks
    # legitimately share ~/hooks/scripts, but a memory-*/side-
    # chat-memory* script outside the known five (+ -2 copies)
    # is an unregistered scheme script nothing audits.
    scripts_dir = home / "hooks" / "scripts"
    if scripts_dir.is_dir() and not scripts_dir.is_symlink():
        known = {f"{h}.sh" for h in HOOK_IDS} \
            | {f"{h}-2.sh" for h in HOOK_IDS}
        for entry in sorted(scripts_dir.glob("*.sh"))[:1000]:
            if entry.name in known:
                continue
            if entry.name.startswith(("memory-", "side-chat-memory")):
                warnings.append(
                    f"unknown scheme hook script: "
                    f"~/hooks/scripts/{entry.name} "
                    "(not one of the five registered hooks or "
                    "their -2 copies; unaudited code)")
    # Existence of every deployed file (7 tools + skill + 5 hook
    # scripts) is checked in every mode, clone or not: ordinary
    # no-clone deployments must not pass clean with tools missing.
    # The sha256 comparison additionally runs when a clone is
    # present; without one it is skipped and the conclusion is
    # downgraded to DEGRADED (explicit WARNING note here, exit 2 in
    # main()) rather than reported as fully verified.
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
            warnings.append(f"deployed file under symlinked parent: "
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
            [rel for rel, _ in HOOK_VARIANT_PAIRS]:
        deployed = home / deployed_rel
        parent_link = _parent_symlink_rel(home, deployed_rel)
        if parent_link is not None and os.path.lexists(deployed):
            # Also covers "-2" copies, whose hash loop below
            # only skips on a symlinked parent. Absent "-2"
            # copies stay fine even under a symlinked parent
            # (the present main scripts warn there).
            warnings.append(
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
    for deployed_rel, repo_rel in TS_SPACE_PAIRS:
        deployed = home / deployed_rel
        parent_link = _parent_symlink_rel(home, deployed_rel)
        if parent_link is not None and os.path.lexists(deployed):
            # Present copy under a redirect warns; an absent
            # fallback stays note-only below.
            warnings.append(f"ts-spaces fallback copy under "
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
                                rec = json.loads(line)
                            except ValueError:
                                continue
                            payload = rec.get("payload") or rec
                            if isinstance(payload, str):
                                try:
                                    payload = json.loads(payload)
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
                    for bak in sorted(backup_dir.glob(
                            "*restriction-whitelist*.bak"))[:200]:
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
                if not isinstance(ids, list) or not all(
                        isinstance(i, int)
                        and not isinstance(i, bool) and i > 0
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
            scope_bad = not isinstance(scope, dict) \
                or scope.get("version") != 1 \
                or isinstance(scope.get("version"), bool) \
                or not isinstance(scope.get("added"), list) \
                or not isinstance(scope.get("removed"), list)
            if not scope_bad:
                scope_bad = not all(
                    isinstance(x, str)
                    for x in scope["added"] + scope["removed"])
            if not scope_bad and "entries" in scope:
                entries = scope.get("entries")
                scope_bad = not isinstance(entries, list) or not all(
                    isinstance(e, dict)
                    and isinstance(e.get("path"), str)
                    and e.get("kind") in ("file", "dir", "pattern")
                    and e.get("source") in ("default", "custom")
                    and isinstance(e.get("readonly"), bool)
                    for e in entries)
            if not scope_bad and "removedDefaults" in scope:
                scope_bad = not isinstance(
                    scope.get("removedDefaults"), list) or not all(
                    isinstance(x, str)
                    for x in scope["removedDefaults"])
            if scope_bad:
                warnings.append(
                    "inventory-scope.json invalid (need version=1, "
                    "added/removed string arrays, well-formed "
                    "entries/removedDefaults); collector fails "
                    "closed (only MEMORY.md) over it")
            else:
                warnings.extend(stamp_problems(
                    scope, "inventory-scope.json", audit_now))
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
            stamp_path = (home / "workspace/memory-tools"
                          / "scheme-version.json")
            # fd-based bounded read (symlink/FIFO/dir/oversize
            # raise, never followed, never block on a FIFO);
            # an lstat-then-read_text sequence would race a
            # swap to symlink between check and open.
            stamp = read_json_bounded(stamp_path, 64 * 1024)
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
    for note in notes:
        print(note)
    if warnings:
        print("\nWARNINGS:")
        for w in warnings:
            print(" -", w)
        return 1
    if any(note.startswith("WARNING:") for note in notes):
        # Degraded conclusion: some verification was skipped
        # (e.g. no clone for the hash comparison), so this is not
        # a clean health pass even though nothing warned. Exit 2
        # (non-zero, distinct from warnings=1 and from execution
        # failure) so every consumer — collector, apply receipt,
        # audit hook, privileged channel — records degraded
        # instead of audit-clean.
        print("\nDEGRADED: no warnings, but verification was "
              "incomplete (see WARNING notes above); deployment "
              "health is NOT fully verified (degraded, "
              "not a health pass)")
        return 2
    print("\nOK: memory structure conforms to architecture v3 "
          "(index-only MEMORY.md) and deployment health checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
