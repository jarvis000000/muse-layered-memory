#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
for tool in date jq python3 flock; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fail: required tool missing: $tool" >&2
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"memory-pending-push-watch\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"memory-pending-push-watch\"}"
    exit 0
  fi
done

# Memory pending-push watch (, user approved 1-minute check).
# Pure script, zero AI: every minute read ONLY the mirror file
# ~/workspace/memory-tools/pending-push.json ({"count":N,"ids":[...]},
# never conclusion text). Fresh empty mirror -> silent.
# Non-empty -> wake the main agent to claim via listPendingPushes,
# push the full pending list to the main chat and markPushed.
# Same id set re-wakes at most every 10 minutes so a slow push does
# not spawn an agent every minute. There is no AI cron fallback.
# Self-heal (): the mirror carries updatedAt; if it is
# missing/corrupt or >24h stale, wake the main agent at most once per
# day to re-sync it from listPendingPushes (pushing anything queued).
# A fresh empty mirror stays silent zero-AI as before.
# Change-triggered snapshot collect (zero-AI definition): every
# minute also fingerprint everything the collector inventories
# EXCEPT hooks/logs (path+mtime+size: L0 + memory/**.md,
# docs/dreams, custom skills, goals, hook definitions/scripts,
# config, backups listing, scope/state json, owner-added scope
# entries — via the collector's own
# is_inventoried/load_inventory_scope when importable). Hook logs
# are excluded on purpose: they append on every poll (this hook
# itself logs every minute), so fingerprinting them would churn
# and self-trigger a collect every minute without memory
# changing; the collector's snapshot fingerprint excludes them
# too and carries the audit status instead, and the hourly
# snapshot hook is the backstop that refreshes log records.
# No change
# = no collect, silent. Changed = pure-script run the collector to
# refresh ~/workspace/memory-tools/memory-snapshot.json (atomic,
# chmod 600), NO AI wake; space sync then just maps/imports that
# already-collected file. The hourly snapshot hook is the backstop
# collect. First run only baselines. Collect failure retries next
# minute and wakes at most once per day.
# Deployed-script self-heal: every minute, deployed hook/tool
# scripts drifting from the repo source (content or 444 mode) are
# repaired repo->deployed pure-script, no AI wake (see
# self_heal_scripts below).

MIRROR="$HOME/workspace/memory-tools/pending-push.json"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-pending-push-watch}"
mkdir -p -m 700 "$STATE_DIR"
LAST_WAKE_FILE="$STATE_DIR/last-wake.json"
LAST_SELFHEAL_FILE="$STATE_DIR/last-selfheal-wake"
FINGERPRINT_FILE="$STATE_DIR/memory-fingerprint"
LAST_COLLECT_WAKE_FILE="$STATE_DIR/last-collect-wake"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
NOW_EPOCH="$(date +%s)"
case "$NOW_EPOCH" in ''|*[!0-9]*) NOW_EPOCH=0 ;; esac

# Wake at most once per day to re-sync a missing/corrupt/stale mirror.
self_heal() {
  local state="$1"
  local payload
  payload="$(jq -cn --arg mirrorState "$state" '{count:0,ids:[],mirrorState:$mirrorState,selfHeal:true}')"
  if [ "$DRY" != "1" ] && [ -f "$LAST_SELFHEAL_FILE" ]; then
    local prev
    prev="$(cat "$LAST_SELFHEAL_FILE" 2>/dev/null || echo 0)"
    case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
    if [ $((NOW_EPOCH - prev)) -lt 86400 ]; then
      silent "pending-push mirror $state (self-heal already woken within 24h)" "$payload"
      exit 0
    fi
  fi
  if [ "$DRY" != "1" ]; then
    printf '%s' "$NOW_EPOCH" > "$LAST_SELFHEAL_FILE"
  fi
  log "pending-push mirror self-heal" "$payload"
  wake "pending-push mirror self-heal" "$payload"
  exit 0
}

memory_fingerprint() {
  python3 - "$HOME" <<'PYEOF'
import contextlib, hashlib, importlib.util, io, os, re, sys
home = sys.argv[1]
roots = ["MEMORY.md", "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
         "TOOLS.md", "HEARTBEAT.md", "PROACTIVE_PREFERENCES.md"]
# State files that change snapshot content without being inventoried
# files themselves (scope/whitelist/evidence-card/stamp/retention).
extra = ["workspace/memory-tools/inventory-scope.json",
         "workspace/memory-tools/restriction-whitelist.json",
         "workspace/memory-tools/evidence-card.json",
         "workspace/memory-tools/scheme-version.json",
         "workspace/memory-tools/retention-config.json"]
# Bounded candidate trees; membership is decided by the collector's
# is_inventoried (static inventory + owner scope), so this list only
# bounds the walk, it does not redefine the inventory. Depth caps
# keep one-level patterns (custom-skills/*/SKILL.md, goals/*/GOAL.md)
# from walking whole trees every minute.
trees = [("memory", None), ("docs", None), ("dreams", None),
         ("hooks/scripts", 1), ("hooks/definitions", 1),
         # hooks/logs deliberately absent (see header): log churn
         # must not fingerprint-trigger a collect every minute.
         ("hooks/state", 1),
         ("workspace/system", 1), ("workspace/self_improvement", 2),
         ("workspace/custom-skills", 2), ("workspace/goals", 2),
         ("workspace/cron.d", 3), ("workspace/memory-tools", 1),
         ("workspace/side-chat-memory-guard", 1),
         ("workspace/ts-spaces/memory-manager/tools", 1),
         ("config", 1), ("user", 1), ("assets/onboarding_tour", 1),
         (".hermes", 3)]
collector = None
scope = None
for cand in ("workspace/memory-tools/collect_memory_snapshot.py",
             "workspace/ts-spaces/memory-manager/tools/"
             "collect_memory_snapshot.py"):
    path = os.path.join(home, cand)
    if not os.path.isfile(path):
        continue
    try:
        spec = importlib.util.spec_from_file_location(
            "collector_for_fingerprint", path)
        mod = importlib.util.module_from_spec(spec)
        os.environ["MEMORY_TOOLS_HOME"] = home
        with contextlib.redirect_stdout(io.StringIO()):
            spec.loader.exec_module(mod)
        if hasattr(mod, "is_inventoried"):
            collector = mod
            scope = mod.load_inventory_scope()
    except BaseException:
        # Import must never take the fingerprint down (a collector
        # that raises/exits on import falls back to L0+memory).
        collector = None
    break
h = hashlib.sha256(); seen = set()
def add(rel):
    # hooks/logs/* is inventoried for display but never part of
    # the change fingerprint (log appends churn every poll; the
    # collector snapshot fingerprint excludes them too). This
    # filter also covers the POLICY_EXTRA_EXACT log entries and
    # any owner-added scope entry pointing into hooks/logs.
    if rel.startswith("hooks/logs/"):
        return
    if rel in seen:
        return
    seen.add(rel)
    p = os.path.join(home, rel)
    try:
        st = os.stat(p)
    except OSError:
        h.update(f"{rel}\0missing\n".encode()); return
    h.update(f"{rel}\0{st.st_mtime_ns}\0{st.st_size}\n".encode())
for rel in roots + extra:
    add(rel)
if collector is not None:
    for rel in sorted(collector.POLICY_MANAGED_ROOT
                      | collector.POLICY_SCRIPT_EXTRA
                      | collector.POLICY_EXTRA_EXACT):
        add(rel)
    for entry in (scope or {}).get("added", []):
        # Owner-added scope: a .md file directly, a directory tree.
        if entry.lower().endswith(".md"):
            add(entry)
        else:
            trees.append((entry, None))
def wanted(rel):
    if rel.startswith("memory/") and rel.endswith(".md"):
        return True
    return collector is not None and collector.is_inventoried(rel, scope)
for tree, max_depth in trees:
    base = os.path.join(home, tree)
    if not os.path.isdir(base):
        continue
    for dirpath, dirs, files in os.walk(base):
        rel_dir = os.path.relpath(dirpath, home)
        depth = 0 if rel_dir == tree else \
            rel_dir[len(tree) + 1:].count("/") + 1
        dirs[:] = sorted(d for d in dirs
                         if not d.startswith(".")
                         and (max_depth is None or depth < max_depth))
        for name in sorted(files):
            rel = os.path.relpath(os.path.join(dirpath, name), home)
            if wanted(rel):
                add(rel)
# Backups listing (names+mtime+size) feeds the snapshot backups
# section; content is never read for the fingerprint. Recognize
# every name the collector lists as a backup — new .bak names AND
# legacy .md backup names (e.g. MEMORY-2026-01-01-page-edit.md,
# topic-2026-01-01.md) — or an old-style backup appearing/changing
# would never trigger a collect. Mirror collect_backups: backup-
# shaped name, no "..", not secret-named, not a symlink.
SECRET_NAME_RE = re.compile(
    r"(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password"
    r"|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)"
    r"|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)"
    r"|(^|[-_.])keys?($|[-_.]))", re.I)
backups = os.path.join(home, "workspace/memory-tools/backups")
try:
    for name in sorted(os.listdir(backups)):
        if not re.match(r"^\.?[\w][\w.-]*$", name) or ".." in name \
                or SECRET_NAME_RE.search(name):
            continue
        if os.path.islink(os.path.join(backups, name)):
            continue
        add("workspace/memory-tools/backups/" + name)
except OSError:
    pass
print(f"{h.hexdigest()} {len(seen)}")
PYEOF
}

# Pure-script collect on change; never wakes AI on success.
# Returns normally in all cases (pending-push logic continues).
check_memory_changes() {
  local fp count prev
  read -r fp count <<EOF
$(memory_fingerprint)
EOF
  [ -n "$fp" ] || return 0
  if [ ! -f "$FINGERPRINT_FILE" ]; then
    [ "$DRY" != "1" ] && printf '%s' "$fp" > "$FINGERPRINT_FILE"
    return 0
  fi
  prev="$(cat "$FINGERPRINT_FILE" 2>/dev/null || echo "")"
  [ "$prev" = "$fp" ] && return 0
  local collector="$HOME/workspace/memory-tools/collect_memory_snapshot.py"
  [ -f "$collector" ] || collector="$HOME/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py"
  local snapshot="$HOME/workspace/memory-tools/memory-snapshot.json"
  mkdir -p -m 700 "$HOME/workspace/memory-tools"
  # Collect lock: the hourly snapshot hook (and a manual collect)
  # write the same snapshot file; never collect concurrently or an
  # older collect can rename over a newer one. Non-blocking here:
  # another collect is already refreshing the snapshot, and the
  # fingerprint is NOT advanced, so any change it missed is
  # re-collected next minute.
  if [ "$DRY" != "1" ]; then
    exec 9>"$HOME/workspace/memory-tools/.collect.lock"
    if ! flock -n 9; then
      exec 9>&-
      log "memory change collect skipped (collect lock held)" \
        "$(jq -cn --argjson files "${count:-0}" \
          '{memoryChanged:true,files:$files,collected:false,lockHeld:true}')"
      return 0
    fi
  fi
  local tmp_snap tmp_err status err files_count
  tmp_snap="$(mktemp "$HOME/workspace/memory-tools/.memory-snapshot.json.tmp-XXXXXX")"
  tmp_err="$(mktemp "$HOME/workspace/memory-tools/.collector-err-XXXXXX")"
  set +e
  python3 "$collector" > "$tmp_snap" 2> "$tmp_err"
  status=$?
  err="$(cat "$tmp_err")"
  set -e
  files_count="$(jq -r 'if (.files | type) == "array" and (.memoryChars // 0) > 0 then (.files | length) else -1 end' "$tmp_snap" 2>/dev/null || echo -1)"
  case "$files_count" in ''|*[!0-9-]*) files_count=-1 ;; esac
  if [ "$status" -ne 0 ] || [ "$files_count" -le 0 ]; then
    rm -f "$tmp_snap" "$tmp_err"
    local payload today
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" --argjson files "${count:-0}" \
      --arg error "collector exit $status files=$files_count: $(printf '%s' "$err" | head -c 300)" \
      '{memoryChanged:true,files:$files,collectFailed:true,date:$date,error:$error}')"
    log "memory change collect failed" "$payload"
    # Fingerprint NOT updated: retry next minute. Wake at most
    # once per day (record only after a successful wake).
    if [ "$DRY" = "1" ]; then
      wake "memory change collect failed" "$payload" || true
    elif [ -f "$LAST_COLLECT_WAKE_FILE" ] && [ "$(cat "$LAST_COLLECT_WAKE_FILE")" = "$today" ]; then
      log "memory change collect failed (already woken today, retrying)" "$payload"
    elif wake "memory change collect failed" "$payload"; then
      printf '%s' "$today" > "$LAST_COLLECT_WAKE_FILE"
    fi
    [ "$DRY" != "1" ] && exec 9>&-
    return 0
  fi
  rm -f "$tmp_err"
  if [ "$DRY" != "1" ]; then
    chmod 600 "$tmp_snap"
    mv "$tmp_snap" "$snapshot"
    chmod 600 "$snapshot"
    printf '%s' "$fp" > "$FINGERPRINT_FILE"
  else
    rm -f "$tmp_snap"
  fi
  log "memory files changed, snapshot collected" \
    "$(jq -cn --argjson files "${count:-0}" --argjson snapshotFiles "$files_count" \
      '{memoryChanged:true,files:$files,snapshotFiles:$snapshotFiles,collected:true}')"
  [ "$DRY" != "1" ] && exec 9>&-
  return 0
}

# Deployed-script self-heal (zero AI, every minute): a dispatched
# agent with shell access can chmod 660 and bulk-rewrite old
# snapshot script contents over the deployment despite the 444
# seal (observed repeatedly, same-second batch). Prompt wording
# alone cannot stop that, so this hook repairs it within a
# minute: any deployed hook/tool script (incl. "-2" registration
# copies and ts-spaces fallback copies, when present) that differs
# from the repo source ($MEMORY_REPO_DIR, default
# ~/workspace/muse-layered-memory) is atomically replaced
# repo->deployed and chmod 444; mode-only drift is chmod 444.
# With no repo clone, content cannot be verified, but mode drift
# is still healed to 444. Never wakes AI; failures only log and
# retry next minute. Atomic rename (not in-place copy) so
# replacing this very hook script mid-run cannot corrupt the
# running bash (it keeps reading the old inode).
self_heal_scripts() {
  local result healed
  result="$(DRY="$DRY" python3 - "$HOME" <<'PYEOF' 2>/dev/null || echo '{"healed":[],"errors":["self-heal crashed"]}'
import hashlib, json, os, sys, tempfile
home = sys.argv[1]
dry = os.environ.get("DRY") == "1"
repo = os.environ.get("MEMORY_REPO_DIR") or os.path.join(
    home, "workspace/muse-layered-memory")
hooks = ["side-chat-memory-daily-cleanup", "memory-architecture-audit",
         "memory-pending-push-watch", "memory-snapshot-daily",
         "memory-repo-update-check"]
pairs = [
    ("workspace/memory-tools/memory_audit.py", "tools/memory_audit.py"),
    ("workspace/memory-tools/apply_write_queue.py",
     "space/tools/apply_write_queue.py"),
    ("workspace/memory-tools/collect_memory_snapshot.py",
     "space/tools/collect_memory_snapshot.py"),
    ("workspace/memory-tools/backup_retention.py",
     "space/tools/backup_retention.py"),
    ("workspace/memory-tools/find_duplicates.py",
     "tools/find_duplicates.py"),
    ("workspace/memory-tools/check_update.py", "tools/check_update.py"),
    ("workspace/memory-tools/evidence_log.py", "tools/evidence_log.py"),
] + [(f"hooks/scripts/{h}.sh", f"space/hooks/{h}.sh") for h in hooks] \
  + [(f"hooks/scripts/{h}-2.sh", f"space/hooks/{h}.sh") for h in hooks] \
  + [(f"workspace/ts-spaces/memory-manager/tools/{n}.py",
      f"space/tools/{n}.py")
     for n in ("collect_memory_snapshot", "backup_retention",
               "apply_write_queue")]
healed, errors = [], []
def digest(p):
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()
for rel, repo_rel in pairs:
    deployed = os.path.join(home, rel)
    if not os.path.isfile(deployed) or os.path.islink(deployed):
        continue
    canonical = os.path.join(repo, repo_rel)
    try:
        mode = os.stat(deployed).st_mode & 0o777
        differs = (os.path.isfile(canonical)
                   and os.path.realpath(deployed)
                   != os.path.realpath(canonical)
                   and digest(deployed) != digest(canonical))
        if not differs and mode == 0o444:
            continue
        if dry:
            healed.append(rel)
            continue
        if differs:
            with open(canonical, "rb") as f:
                data = f.read()
            fd, tmp = tempfile.mkstemp(
                dir=os.path.dirname(deployed),
                prefix=".self-heal-", suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                os.chmod(tmp, 0o444)
                os.replace(tmp, deployed)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        else:
            os.chmod(deployed, 0o444)
        healed.append(rel)
    except OSError as e:
        errors.append(f"{rel}: {e}")
print(json.dumps({"healed": healed, "errors": errors}))
PYEOF
)"
  healed="$(printf '%s' "$result" | jq -r '.healed | length' 2>/dev/null || echo 0)"
  case "$healed" in ''|*[!0-9]*) healed=0 ;; esac
  if [ "$healed" -gt 0 ]; then
    log "deployed scripts self-healed repo->deployed" "$result" || true
  elif printf '%s' "$result" | jq -e '.errors | length > 0' >/dev/null 2>&1; then
    log "deployed script self-heal failed (retry next minute)" "$result" || true
  fi
  return 0
}

self_heal_scripts
check_memory_changes

if [ ! -f "$MIRROR" ]; then
  self_heal "missing"
fi

PARSED="$(python3 -c '
import json, sys
try:
    with open(sys.argv[1], encoding="utf8") as f:
        data = json.load(f)
    ids = [int(i) for i in data.get("ids", [])]
    count = int(data.get("count", len(ids)))
    if count <= 0:
        ids = []
    updated = data.get("updatedAt") or ""
    print(json.dumps({"count": max(count, len(ids)), "ids": ids,
                      "updatedAt": updated}))
except Exception:
    print(json.dumps({"count": 0, "ids": [], "invalid": True}))
' "$MIRROR")"

COUNT="$(printf '%s' "$PARSED" | jq -r '.count')"
case "$COUNT" in ''|*[!0-9]*) COUNT=0 ;; esac
IDS_JSON="$(printf '%s' "$PARSED" | jq -c '.ids')"
INVALID="$(printf '%s' "$PARSED" | jq -r '.invalid // false')"
UPDATED_AT="$(printf '%s' "$PARSED" | jq -r '.updatedAt // ""')"

if [ "$INVALID" = "true" ]; then
  self_heal "invalid"
fi

if [ "$COUNT" -le 0 ]; then
  # Empty queue: silent, unless the mirror timestamp is stale (>24h),
  # which means the server-side mirror sync may be broken and a queued
  # push could be invisible. Old mirrors without updatedAt fall back
  # to file mtime.
  MIRROR_EPOCH=0
  if [ -n "$UPDATED_AT" ]; then
    MIRROR_EPOCH="$(date -d "$UPDATED_AT" +%s 2>/dev/null || echo 0)"
  fi
  case "$MIRROR_EPOCH" in ''|*[!0-9]*) MIRROR_EPOCH=0 ;; esac
  if [ "$MIRROR_EPOCH" -le 0 ]; then
    MIRROR_EPOCH="$(stat -c %Y "$MIRROR" 2>/dev/null || echo 0)"
    case "$MIRROR_EPOCH" in ''|*[!0-9]*) MIRROR_EPOCH=0 ;; esac
  fi
  if [ "$MIRROR_EPOCH" -gt 0 ] && [ $((NOW_EPOCH - MIRROR_EPOCH)) -gt 86400 ]; then
    self_heal "stale"
  fi
  silent "no pending pushes" "$PARSED"
  exit 0
fi

NOW="$(date +%s)"
SHOULD_WAKE=1
if [ -f "$LAST_WAKE_FILE" ]; then
  PREV_IDS="$(jq -c '.ids // []' "$LAST_WAKE_FILE" 2>/dev/null || echo '[]')"
  PREV_AT="$(jq -r '.at // 0' "$LAST_WAKE_FILE" 2>/dev/null || echo 0)"
  case "$PREV_AT" in ''|*[!0-9]*) PREV_AT=0 ;; esac
  if [ "$PREV_IDS" = "$IDS_JSON" ] && [ $((NOW - PREV_AT)) -lt 600 ]; then
    SHOULD_WAKE=0
  fi
fi

if [ "$SHOULD_WAKE" = "1" ]; then
  if [ "$DRY" != "1" ]; then
    printf '{"ids":%s,"at":%s}' "$IDS_JSON" "$NOW" > "$LAST_WAKE_FILE"
  fi
  log "pending pushes waiting" "$PARSED"
  wake "memory pending pushes waiting" "$PARSED"
else
  silent "pending pushes already woken within 10 minutes" "$PARSED"
fi
