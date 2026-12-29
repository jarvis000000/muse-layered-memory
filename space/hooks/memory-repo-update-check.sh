#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
for tool in date jq python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fail: required tool missing: $tool" >&2
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"memory-repo-update-check\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"memory-repo-update-check\"}"
    exit 0
  fi
done
# Internal budget well under the registered script_timeout_secs
# (600): a hung network/git check must end as inconclusive today,
# never be killed silently by the platform timeout.
run_limited() {
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then
    timeout -k 2 "$secs" "$@"
    return $?
  fi
  # No timeout(1): never run unbounded (a hung step would be
  # platform-killed silently at script_timeout_secs). python3 is
  # a checked hook dependency; the wrapper inherits stdin/stdout
  # so heredoc-fed inline scripts keep working, and kills the
  # whole process group on expiry (124, like timeout(1)).
  python3 -c '
import os, signal, subprocess, sys
secs = float(sys.argv[1]); cmd = sys.argv[2:]
p = subprocess.Popen(cmd, start_new_session=True)
try:
    sys.exit(p.wait(timeout=secs))
except subprocess.TimeoutExpired:
    try:
        os.killpg(p.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        p.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        p.wait()
    sys.exit(124)
' "$secs" "$@"
}

# Daily check whether the muse-layered-memory scheme has a new
# version (tools/check_update.py, deployed to
# ~/workspace/memory-tools/). Simplified model: only "local differs
# from remote" is checked — clone HEAD vs remote main, or (no
# clone, the ordinary default) deploy-stamp commit
# (scheme-version.json) vs remote main, via git ls-remote or the
# GitHub API when git is absent (so git is NOT a hook dependency).
# Pure script, zero AI: hourly poll, one formal check per
# Asia/Shanghai day (first poll after 00:00). Silent when identical;
# wakes the main agent once per new remote SHA (either mode) so it
# can report "有更新" in the main chat (never auto-deploys, never
# overwrites memory data; the actual update runs in the main chat
# after the owner clicks 去主聊天更新 in the space or confirms
# there). A missing deploy stamp (needs_deploy_stamp) wakes once ever
# until a stamp appears, not daily. An inconclusive check (no
# network / remote unreachable) is silently recorded in state so it
# is not retried every hour — one formal check per day. A missing
# check_update.py wakes once ever (until it reappears), not once per
# day. State writes are atomic (tmp+rename), and notified markers
# are recorded via an EXIT trap armed before wake (wake exits
# on success), disarmed on wake failure so it retries next poll.

STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-repo-update-check}"
STATE="$STATE_DIR/state.json"
TODAY="$(TZ=Asia/Shanghai date +%F)"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
[ "$DRY" = "1" ] || mkdir -p -m 700 "$STATE_DIR"
LAST_DATE=""
NOTIFIED=""
MISSING_SCRIPT_NOTIFIED=0
STAMP_NOTIFIED=0
if [ -f "$STATE" ]; then
  LAST_DATE="$(jq -r '.date // ""' "$STATE" 2>/dev/null || echo "")"
  NOTIFIED="$(jq -r '.notified_remote // ""' "$STATE" 2>/dev/null || echo "")"
  MISSING_SCRIPT_NOTIFIED="$(jq -r 'if .missing_script_notified then 1 else 0 end' "$STATE" 2>/dev/null || echo 0)"
  # Legacy state (pre-archive model) recorded a missing-clone wake
  # in clone_missing_notified_remote; count it as the stamp reminder
  # already sent so the upgrade does not re-wake for the same thing.
  STAMP_NOTIFIED="$(jq -r 'if has("stamp_missing_notified") then (if .stamp_missing_notified then 1 else 0 end) elif (.clone_missing_notified_remote // "") != "" then 1 else 0 end' "$STATE" 2>/dev/null || echo 0)"
fi
case "$MISSING_SCRIPT_NOTIFIED" in ''|*[!0-9]*) MISSING_SCRIPT_NOTIFIED=0 ;; esac
case "$STAMP_NOTIFIED" in ''|*[!0-9]*) STAMP_NOTIFIED=0 ;; esac

# write_state <date> <notified_remote> <missing_script_notified 0/1>
#             <stamp_missing_notified 0/1> <last_result>

# wake()/silent() EXIT the script on success (platform runtime:
# _hatch_hook_emit prints the result and exits 0) — code after a
# successful wake never runs. Recording wake-suppression state
# "after wake returns" therefore never happened and every poll
# re-woke (update check hourly for the same SHA). Instead the
# record step is armed before wake and run from an EXIT trap:
# it fires exactly when wake emitted and exited, and is disarmed
# if wake returns failure, so a failed wake still retries.
WAKE_RECORD_FN=""
WAKE_RECORD_ARGS=()
_hook_exit_trap() {
  if [ -n "$WAKE_RECORD_FN" ]; then
    "$WAKE_RECORD_FN" "${WAKE_RECORD_ARGS[@]}" || true
  fi
}
trap _hook_exit_trap EXIT

record_update_state() {
  write_state "$@" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
}
write_state() {
  [ "$DRY" = "1" ] && return 0
  # mktemp in the state dir, never a predictable tmp name: a
  # planted symlink at $STATE.tmp.$$ would be followed and its
  # target truncated by the jq redirect. Symlinked state dir
  # is refused outright.
  [ -L "$STATE_DIR" ] && return 1
  local tmp
  tmp="$(mktemp "$STATE_DIR/.state-XXXXXX")" || return 1
  if jq -n --arg date "$1" --arg notified "$2" \
       --argjson missing "$3" --argjson stamp_notified "$4" \
       --arg result "$5" \
       '{date:$date, notified_remote:$notified,
         missing_script_notified:($missing == 1),
         stamp_missing_notified:($stamp_notified == 1),
         last_result:$result}' > "$tmp"; then
    mv "$tmp" "$STATE"
  else
    rm -f "$tmp"
    return 1
  fi
}

if [ "$LAST_DATE" = "$TODAY" ] && [ "$DRY" != "1" ]; then
  silent "already checked today" "{\"date\":\"$TODAY\"}"
  exit 0
fi

CHECK="$HOME/workspace/memory-tools/check_update.py"
if [ ! -f "$CHECK" ]; then
  PAYLOAD="$(jq -cn --arg date "$TODAY" \
    '{date:$date,error:"check_update.py missing",mode:"unknown",status:"inconclusive",clone_exists:false,needs_clone:false,needs_deploy_stamp:false,inconclusive:true}')"
  log "daily repo update check" "$PAYLOAD"
  if [ "$MISSING_SCRIPT_NOTIFIED" = "1" ] && [ "$DRY" != "1" ]; then
    # Already reminded once; stay silent (but record today so the
    # hourly poll does not re-log all day).
    write_state "$TODAY" "$NOTIFIED" 1 "$STAMP_NOTIFIED" "check_update.py missing (already notified)" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
    silent "check_update.py missing (already notified)" "$PAYLOAD"
    exit 0
  fi
  echo "fail: check_update.py missing: $CHECK" >&2
  WAKE_RECORD_FN=record_update_state
  WAKE_RECORD_ARGS=("$TODAY" "$NOTIFIED" 1 "$STAMP_NOTIFIED" "check_update.py missing")
  wake "memory repo update check failed" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "repo update wake failed" "$PAYLOAD" || true; }
  exit 0
fi

OUT="$(run_limited 180 python3 "$CHECK" 2>/dev/null || echo '{}')"
if ! printf '%s' "$OUT" | jq -e . >/dev/null 2>&1; then
  OUT='{}'
fi
LOCAL="$(printf '%s' "$OUT" | jq -r '.local // ""')"
REMOTE="$(printf '%s' "$OUT" | jq -r '.remote // ""')"
AVAIL="$(printf '%s' "$OUT" | jq -r '.update_available // false')"
DIVERGED="$(printf '%s' "$OUT" | jq -r '.diverged // false')"
CLONE_EXISTS="$(printf '%s' "$OUT" | jq -r 'if has("clone_exists") then .clone_exists else true end')"
NEEDS_CLONE="$(printf '%s' "$OUT" | jq -r '.needs_clone // false')"
MODE="$(printf '%s' "$OUT" | jq -r '.mode // (if .clone_exists then "clone" else "archive" end)')"
STATUS="$(printf '%s' "$OUT" | jq -r '.status // ""')"
# Old deployed check_update.py (pre-archive) reports needs_clone
# instead of needs_deploy_stamp; map it so an upgraded hook with a
# not-yet-redeployed script still reminds once, about the stamp.
NEEDS_STAMP="$(printf '%s' "$OUT" | jq -r 'if has("needs_deploy_stamp") then .needs_deploy_stamp else (.needs_clone // false) end')"
# An empty/garbled result is inconclusive, never "no update".
INCONCLUSIVE="$(printf '%s' "$OUT" | jq -r 'if has("inconclusive") then .inconclusive elif has("update_available") then false else true end')"
ERROR="$(printf '%s' "$OUT" | jq -r '.error // ""')"
PAYLOAD="$(jq -cn --arg date "$TODAY" --arg local "$LOCAL" --arg remote "$REMOTE" \
  --arg mode "$MODE" --arg status "$STATUS" \
  --argjson update_available "$AVAIL" --argjson diverged "$DIVERGED" \
  --argjson clone_exists "$CLONE_EXISTS" --argjson needs_clone "$NEEDS_CLONE" \
  --argjson needs_deploy_stamp "$NEEDS_STAMP" \
  --argjson inconclusive "$INCONCLUSIVE" --arg error "$ERROR" \
  '{date:$date,local:$local,remote:$remote,mode:$mode,status:$status,
    update_available:$update_available,
    diverged:$diverged,clone_exists:$clone_exists,needs_clone:$needs_clone,
    needs_deploy_stamp:$needs_deploy_stamp,
    inconclusive:$inconclusive,error:$error}')"
log "daily repo update check" "$PAYLOAD"

# Missing deploy stamp (archive mode, no clone to fall back on):
# explicit wake once ever until a stamp appears — not daily, and
# checked before the inconclusive branch because this state is
# also inconclusive=true.
if [ "$NEEDS_STAMP" = "true" ]; then
  if [ "$STAMP_NOTIFIED" = "1" ] && [ "$DRY" != "1" ]; then
    write_state "$TODAY" "$NOTIFIED" 0 1 "deploy stamp missing (already notified)" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
    silent "memory scheme deploy stamp missing (already notified)" "$PAYLOAD"
    exit 0
  fi
  WAKE_RECORD_FN=record_update_state
  WAKE_RECORD_ARGS=("$TODAY" "$NOTIFIED" 0 1 "deploy stamp missing")
  wake "memory scheme deploy stamp missing" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "repo update wake failed" "$PAYLOAD" || true; }
  exit 0
fi

# Inconclusive (e.g. no network): silently record today in state,
# retry tomorrow — not hourly, no wake.
if [ "$INCONCLUSIVE" = "true" ]; then
  write_state "$TODAY" "$NOTIFIED" 0 "$STAMP_NOTIFIED" "inconclusive" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
  silent "remote check inconclusive" "$PAYLOAD"
  exit 0
fi

if [ "$AVAIL" = "true" ]; then
  if [ -n "$REMOTE" ] && [ "$REMOTE" = "$NOTIFIED" ] && [ "$DRY" != "1" ]; then
    write_state "$TODAY" "$NOTIFIED" 0 0 "update already notified" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
    silent "repo update already notified" "$PAYLOAD"
    exit 0
  fi
  WAKE_REASON="memory repo update available"
  [ "$DIVERGED" = "true" ] && WAKE_REASON="memory repo diverged from remote"
  # Arm the notified-SHA record, then wake (trap records it).
  WAKE_RECORD_FN=record_update_state
  WAKE_RECORD_ARGS=("$TODAY" "$REMOTE" 0 0 "$WAKE_REASON")
  wake "$WAKE_REASON" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "repo update wake failed" "$PAYLOAD" || true; }
  exit 0
fi

write_state "$TODAY" "$NOTIFIED" 0 0 "no update" || log "repo update state write failed (reminder may repeat)" "$PAYLOAD" || true
silent "no update" "$PAYLOAD"
