#!/usr/bin/env python3
"""Memory architecture v3 audit (script-only, zero AI).

Canonical copy: repo tools/memory_audit.py, deployed to
~/workspace/memory-tools/memory_audit.py.

Checks:
- MEMORY.md is a routing index only: size, content-leakage lines,
  broken references, every topic file routed at least once,
  routed set == topics directory.
- Deployment health: the five hook definition files exist
  (~/hooks/definitions/<id>.json); deployed scripts match the repo
  copies by sha256 (repo path from $MEMORY_REPO_DIR, default
  ~/workspace/muse-layered-memory; absent repo = skipped with a note,
  never a false pass/fail); snapshot freshness
  (~/workspace/memory-tools/memory-snapshot.json capturedAt within
  26 hours); restriction-whitelist.json exists and parses;
  pending-push.json parses.
Exit 0 = clean, 1 = warnings found (one "- ..." line each).
Home override for tests: --home or $MEMORY_TOOLS_HOME.
"""
import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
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
    ("workspace/custom-skills/memory-management/SKILL.md",
     "skills/memory-management/SKILL.md"),
] + [(f"hooks/scripts/{h}.sh", f"space/hooks/{h}.sh") for h in HOOK_IDS]
SNAPSHOT_MAX_AGE_HOURS = 26


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def audit(home, repo_dir, now=None):
    warnings = []
    notes = []
    mem_path = home / "MEMORY.md"
    topics_dir = home / "memory" / "topics"
    if not mem_path.is_file():
        return [f"MEMORY.md missing: {mem_path}"], notes
    mem = mem_path.read_text(encoding="utf8", errors="replace")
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
    topic_files = sorted(p.name for p in topics_dir.glob("*.md")) \
        if topics_dir.is_dir() else []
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

    # --- deployment health ---
    for hook_id in HOOK_IDS:
        definition = home / "hooks" / "definitions" / f"{hook_id}.json"
        if not definition.is_file():
            warnings.append(f"hook definition missing: "
                            f"~/hooks/definitions/{hook_id}.json")
    if repo_dir is None or not repo_dir.is_dir():
        notes.append("deployed-vs-repo hash check skipped: repo clone not "
                     "found (set MEMORY_REPO_DIR)")
    else:
        for deployed_rel, repo_rel in DEPLOYED_PAIRS:
            deployed = home / deployed_rel
            canonical = repo_dir / repo_rel
            if not canonical.is_file():
                notes.append(f"hash check skipped, repo file absent: {repo_rel}")
                continue
            if not deployed.is_file():
                warnings.append(f"deployed file missing: ~/{deployed_rel} "
                                f"(repo: {repo_rel})")
            elif sha256_file(deployed) != sha256_file(canonical):
                warnings.append(f"deployed file differs from repo: "
                                f"~/{deployed_rel} != {repo_rel} "
                                "(redeploy or commit the change)")
    tools_dir = home / "workspace" / "memory-tools"
    snapshot = tools_dir / "memory-snapshot.json"
    if not snapshot.is_file():
        warnings.append("snapshot missing: "
                        "~/workspace/memory-tools/memory-snapshot.json")
    else:
        try:
            captured = json.loads(snapshot.read_text(encoding="utf8")) \
                .get("capturedAt", "")
            captured_dt = datetime.fromisoformat(
                captured.replace("Z", "+00:00"))
            if captured_dt.tzinfo is None:
                captured_dt = captured_dt.replace(tzinfo=timezone.utc)
            age_hours = ((now or datetime.now(timezone.utc))
                         - captured_dt).total_seconds() / 3600
            notes.append(f"snapshot capturedAt {captured} "
                         f"({age_hours:.1f}h old)")
            if age_hours > SNAPSHOT_MAX_AGE_HOURS:
                warnings.append(f"snapshot stale: capturedAt {captured} is "
                                f"{age_hours:.1f}h old "
                                f"(> {SNAPSHOT_MAX_AGE_HOURS}h)")
        except (ValueError, OSError) as e:
            warnings.append(f"snapshot unparseable: {e}")
    whitelist = tools_dir / "restriction-whitelist.json"
    if not whitelist.is_file():
        warnings.append("restriction-whitelist.json missing: "
                        "~/workspace/memory-tools/restriction-whitelist.json")
    else:
        try:
            json.loads(whitelist.read_text(encoding="utf8"))
        except (ValueError, OSError) as e:
            warnings.append(f"restriction-whitelist.json unparseable: {e}")
    pending = tools_dir / "pending-push.json"
    if pending.is_file():
        try:
            json.loads(pending.read_text(encoding="utf8"))
        except (ValueError, OSError) as e:
            warnings.append(f"pending-push.json unparseable: {e}")
    else:
        notes.append("pending-push.json absent (no mirror yet)")
    return warnings, notes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""))
    ap.add_argument("--repo", default=os.environ.get("MEMORY_REPO_DIR", ""))
    args = ap.parse_args(argv)
    home = Path(args.home).expanduser() if args.home else Path.home()
    repo = Path(args.repo).expanduser() if args.repo \
        else home / "workspace" / "muse-layered-memory"
    warnings, notes = audit(home, repo)
    for note in notes:
        print(note)
    if warnings:
        print("\nWARNINGS:")
        for w in warnings:
            print(" -", w)
        return 1
    print("\nOK: memory structure conforms to architecture v3 "
          "(index-only MEMORY.md) and deployment health checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
