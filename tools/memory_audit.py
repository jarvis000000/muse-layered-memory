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
  present (ordinary/no-clone mode included). Deployed scripts match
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


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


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
    for hook_id in HOOK_IDS:
        definition = home / "hooks" / "definitions" / f"{hook_id}.json"
        if not definition.is_file():
            warnings.append(f"hook definition missing: "
                            f"~/hooks/definitions/{hook_id}.json")
            continue
        try:
            parsed = json.loads(definition.read_text(encoding="utf8"))
        except (ValueError, OSError) as e:
            warnings.append(f"hook definition unparseable: "
                            f"~/hooks/definitions/{hook_id}.json ({e})")
            continue
        if not isinstance(parsed, dict):
            warnings.append(f"hook definition is not a JSON object: "
                            f"~/hooks/definitions/{hook_id}.json")
        elif parsed.get("enabled") is False:
            notes.append(f"hook definition disabled by owner: "
                         f"~/hooks/definitions/{hook_id}.json "
                         "(enabled=false; legitimate disable, "
                         "not a warning)")
        elif parsed.get("enabled") is not True:
            warnings.append(f"hook definition not enabled: "
                            f"~/hooks/definitions/{hook_id}.json "
                            f"(enabled={parsed.get('enabled')!r})")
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
        if not deployed.is_file():
            warnings.append(f"deployed file missing: ~/{deployed_rel} "
                            f"(repo: {repo_rel})")
            continue
        if not repo_present:
            continue
        canonical = repo_dir / repo_rel
        if not canonical.is_file():
            # A clone missing a canonical file is itself broken;
            # skipping silently would fake a clean comparison.
            warnings.append(f"hash check skipped, repo file absent: "
                            f"{repo_rel} (clone incomplete; "
                            f"~/{deployed_rel} unverified)")
        elif repo_rel == "skills/memory-management/SKILL.md" and \
                skill_matches_repo(
                    deployed.read_text(encoding="utf8",
                                       errors="replace"),
                    canonical.read_text(encoding="utf8",
                                        errors="replace")):
            notes.append("deployed skill matches repo "
                         "(slug-normalized)")
        elif sha256_file(deployed) != sha256_file(canonical):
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
        if not deployed.is_file():
            continue
        mode = deployed.stat().st_mode & 0o777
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
        if not deployed.is_file() or not repo_present:
            continue
        canonical = repo_dir / repo_rel
        if canonical.is_file() and sha256_file(deployed) != sha256_file(canonical):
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
        if not deployed.is_file():
            notes.append(f"ts-spaces fallback copy absent (ok, "
                         f"memory-tools is primary): ~/{deployed_rel}")
            continue
        canonical = None
        canonical_desc = ""
        if repo_dir is not None and (repo_dir / repo_rel).is_file():
            canonical = repo_dir / repo_rel
            canonical_desc = repo_rel
        else:
            primary = (home / "workspace/memory-tools"
                       / Path(deployed_rel).name)
            if primary.is_file():
                canonical = primary
                canonical_desc = f"~/workspace/memory-tools/{primary.name}"
        if canonical is None:
            # Present fallback copy with nothing to compare against
            # (no clone, primary deployment also missing): the copy
            # is unverified, so warn instead of noting a skip.
            warnings.append(f"ts-spaces hash check skipped, no "
                            f"canonical to compare: ~/{deployed_rel} "
                            "(fallback copy unverified)")
        elif sha256_file(deployed) != sha256_file(canonical):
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
        if not directory.is_dir():
            continue
        try:
            dir_mode = directory.stat().st_mode & 0o777
        except OSError:
            continue
        if dir_mode != 0o700:
            warnings.append(
                f"directory permissions too open: ~/{rel} "
                f"is {dir_mode:03o}, must be 700 "
                "(it holds full memory contents; chmod 700 it)")
    snapshot = tools_dir / "memory-snapshot.json"
    if not snapshot.is_file():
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
            data = json.loads(snapshot.read_text(encoding="utf8"))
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
    if not whitelist.is_file():
        # No whitelist synced yet is a normal state (nothing was ever
        # confirmed in the UI / the queue has not flushed): note it,
        # do not warn — a permanent warning here trains the owner to
        # ignore the audit. Present-but-unparseable still warns below.
        notes.append("restriction-whitelist.json absent (no whitelist "
                     "synced yet; not a warning)")
    else:
        try:
            wl = json.loads(whitelist.read_text(encoding="utf8"))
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
                    for line in log_file.read_text(
                            encoding="utf8").splitlines()[-200:]:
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
                except OSError:
                    pass
                backup_dir = tools_dir / "backups"
                try:
                    for bak in sorted(backup_dir.glob(
                            "*restriction-whitelist*.bak")):
                        try:
                            old = json.loads(bak.read_text(encoding="utf8"))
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
    if pending.is_file():
        try:
            json.loads(pending.read_text(encoding="utf8"))
        except (ValueError, OSError) as e:
            warnings.append(f"pending-push.json unparseable: {e}")
    else:
        notes.append("pending-push.json absent (no mirror yet)")
    scope_file = tools_dir / "inventory-scope.json"
    if not scope_file.is_file():
        notes.append("inventory-scope.json absent (static inventory "
                     "scope; not a warning)")
    else:
        try:
            scope = json.loads(scope_file.read_text(encoding="utf8"))
            if not isinstance(scope, dict) \
                    or scope.get("version") != 1 \
                    or isinstance(scope.get("version"), bool) \
                    or not isinstance(scope.get("added"), list) \
                    or not isinstance(scope.get("removed"), list):
                warnings.append(
                    "inventory-scope.json invalid (need version=1 and "
                    "added/removed arrays); collector falls back to "
                    "the static inventory")
        except (ValueError, OSError) as e:
            warnings.append(f"inventory-scope.json unparseable: {e} "
                            "(collector falls back to the static "
                            "inventory)")
    evidence_file = tools_dir / "evidence-card.json"
    if not evidence_file.is_file():
        notes.append("evidence-card.json absent (default evidence "
                     "cards on; not a warning)")
    else:
        try:
            evidence = json.loads(
                evidence_file.read_text(encoding="utf8"))
            if not isinstance(evidence, dict) \
                    or evidence.get("version") != 1 \
                    or isinstance(evidence.get("version"), bool) \
                    or not isinstance(evidence.get("enabled"), bool):
                warnings.append(
                    "evidence-card.json invalid (need version=1 and "
                    "boolean enabled)")
        except (ValueError, OSError) as e:
            warnings.append(f"evidence-card.json unparseable: {e}")
    praise_file = tools_dir / "praise-memory.json"
    if not praise_file.is_file():
        notes.append("praise-memory.json absent (praise memory off "
                     "by default; not a warning)")
    else:
        try:
            praise = json.loads(praise_file.read_text(encoding="utf8"))
            if not isinstance(praise, dict) \
                    or praise.get("version") != 1 \
                    or isinstance(praise.get("version"), bool) \
                    or not isinstance(praise.get("enabled"), bool):
                warnings.append(
                    "praise-memory.json invalid (need version=1 and "
                    "boolean enabled)")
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

    if args.repo:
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
            lst = stamp_path.lstat()
            # S_ISREG on the lstat (symlink/FIFO/dir never
            # open()ed: a FIFO open would block the audit).
            if stat.S_ISREG(lst.st_mode) and lst.st_size <= 64 * 1024:
                stamp = json.loads(stamp_path.read_text(encoding="utf8"))
                repo_dir = stamp.get("repoDir") if isinstance(stamp, dict) else None
                if isinstance(repo_dir, str) and repo_dir:
                    repo = expand_under_home(repo_dir)
        except (ValueError, OSError):
            pass
    warnings, notes = audit(home, repo)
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
