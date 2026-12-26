#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
for tool in date jq python3 git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fail: required tool missing: $tool" >&2
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"memory-repo-update-check\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"memory-repo-update-check\"}"
    exit 0
  fi
done

# Daily check whether the muse-layered-memory repo has a new version
# (tools/check_update.py, deployed to ~/workspace/memory-tools/).
# Pure script, zero AI: hourly poll, one formal check per
# Asia/Shanghai day (first poll after 00:00). Silent when up to date;
# wakes the main agent once per new remote SHA so it can ask the owner
# before pulling (never auto-pulls, never overwrites memory data).
# Diverged and missing-clone states are explicit wakes, not silence.
# An inconclusive check (network/remote unreachable) is recorded in
# state so it is not retried every hour — one formal check per day.
# A missing check_update.py wakes once ever (until it reappears), not
# once per day. State writes are atomic (tmp+rename), and the
# notified SHA is recorded only AFTER a successful wake, so a failed
# wake is retried on the next poll instead of swallowing the reminder.

STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-repo-update-check}"
mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/state.json"
TODAY="$(TZ=Asia/Shanghai date +%F)"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
LAST_DATE=""
NOTIFIED=""
MISSING_SCRIPT_NOTIFIED=0
CLONE_NOTIFIED_REMOTE=""
if [ -f "$STATE" ]; then
  LAST_DATE="$(jq -r '.date // ""' "$STATE" 2>/dev/null || echo "")"
  NOTIFIED="$(jq -r '.notified_remote // ""' "$STATE" 2>/dev/null || echo "")"
  MISSING_SCRIPT_NOTIFIED="$(jq -r 'if .missing_script_notified then 1 else 0 end' "$STATE" 2>/dev/null || echo 0)"
  CLONE_NOTIFIED_REMOTE="$(jq -r '.clone_missing_notified_remote // ""' "$STATE" 2>/dev/null || echo "")"
fi
case "$MISSING_SCRIPT_NOTIFIED" in ''|*[!0-9]*) MISSING_SCRIPT_NOTIFIED=0 ;; esac

# write_state <date> <notified_remote> <missing_script_notified 0/1>
#             <clone_missing_notified_remote> <last_result>
write_state() {
  [ "$DRY" = "1" ] && return 0
  local tmp="$STATE.tmp.$$"
  if jq -n --arg date "$1" --arg notified "$2" \
       --argjson missing "$3" --arg clone_notified "$4" --arg result "$5" \
       '{date:$date, notified_remote:$notified,
         missing_script_notified:($missing == 1),
         clone_missing_notified_remote:$clone_notified,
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
    '{date:$date,error:"check_update.py missing",clone_exists:false,needs_clone:false,inconclusive:true}')"
  log "daily repo update check" "$PAYLOAD"
  if [ "$MISSING_SCRIPT_NOTIFIED" = "1" ] && [ "$DRY" != "1" ]; then
    # Already reminded once; stay silent (but record today so the
    # hourly poll does not re-log all day).
    write_state "$TODAY" "$NOTIFIED" 1 "$CLONE_NOTIFIED_REMOTE" "check_update.py missing (already notified)" || true
    silent "check_update.py missing (already notified)" "$PAYLOAD"
    exit 0
  fi
  echo "fail: check_update.py missing: $CHECK" >&2
  if wake "memory repo update check failed" "$PAYLOAD"; then
    write_state "$TODAY" "$NOTIFIED" 1 "$CLONE_NOTIFIED_REMOTE" "check_update.py missing" || true
  else
    log "repo update wake failed" "$PAYLOAD" || true
  fi
  exit 0
fi

OUT="$(python3 "$CHECK" 2>/dev/null || echo '{}')"
if ! printf '%s' "$OUT" | jq -e . >/dev/null 2>&1; then
  OUT='{}'
fi
LOCAL="$(printf '%s' "$OUT" | jq -r '.local // ""')"
REMOTE="$(printf '%s' "$OUT" | jq -r '.remote // ""')"
AVAIL="$(printf '%s' "$OUT" | jq -r '.update_available // false')"
DIVERGED="$(printf '%s' "$OUT" | jq -r '.diverged // false')"
CLONE_EXISTS="$(printf '%s' "$OUT" | jq -r 'if has("clone_exists") then .clone_exists else true end')"
NEEDS_CLONE="$(printf '%s' "$OUT" | jq -r '.needs_clone // false')"
# An empty/garbled result is inconclusive, never "no update".
INCONCLUSIVE="$(printf '%s' "$OUT" | jq -r 'if has("inconclusive") then .inconclusive elif has("update_available") then false else true end')"
ERROR="$(printf '%s' "$OUT" | jq -r '.error // ""')"
PAYLOAD="$(jq -cn --arg date "$TODAY" --arg local "$LOCAL" --arg remote "$REMOTE" \
  --argjson update_available "$AVAIL" --argjson diverged "$DIVERGED" \
  --argjson clone_exists "$CLONE_EXISTS" --argjson needs_clone "$NEEDS_CLONE" \
  --argjson inconclusive "$INCONCLUSIVE" --arg error "$ERROR" \
  '{date:$date,local:$local,remote:$remote,update_available:$update_available,
    diverged:$diverged,clone_exists:$clone_exists,needs_clone:$needs_clone,
    inconclusive:$inconclusive,error:$error}')"
log "daily repo update check" "$PAYLOAD"

# Missing clone: explicit wake once per remote SHA (not silence).
if [ "$CLONE_EXISTS" = "false" ] || [ "$NEEDS_CLONE" = "true" ]; then
  MARKER="${REMOTE:-unknown}"
  if [ "$CLONE_NOTIFIED_REMOTE" = "$MARKER" ] && [ "$DRY" != "1" ]; then
    write_state "$TODAY" "$NOTIFIED" 0 "$CLONE_NOTIFIED_REMOTE" "clone missing (already notified)" || true
    silent "memory repo clone missing (already notified)" "$PAYLOAD"
    exit 0
  fi
  if wake "memory repo clone missing" "$PAYLOAD"; then
    write_state "$TODAY" "$NOTIFIED" 0 "$MARKER" "clone missing" || true
  else
    log "repo update wake failed" "$PAYLOAD" || true
  fi
  exit 0
fi

# Inconclusive: record today in state, retry tomorrow — not hourly.
if [ "$INCONCLUSIVE" = "true" ]; then
  write_state "$TODAY" "$NOTIFIED" 0 "$CLONE_NOTIFIED_REMOTE" "inconclusive" || true
  silent "remote check inconclusive" "$PAYLOAD"
  exit 0
fi

if [ "$AVAIL" = "true" ]; then
  if [ -n "$REMOTE" ] && [ "$REMOTE" = "$NOTIFIED" ] && [ "$DRY" != "1" ]; then
    write_state "$TODAY" "$NOTIFIED" 0 "" "update already notified" || true
    silent "repo update already notified" "$PAYLOAD"
    exit 0
  fi
  WAKE_REASON="memory repo update available"
  [ "$DIVERGED" = "true" ] && WAKE_REASON="memory repo diverged from remote"
  # Wake first; only a successful wake records the notified SHA.
  if wake "$WAKE_REASON" "$PAYLOAD"; then
    write_state "$TODAY" "$REMOTE" 0 "" "$WAKE_REASON" || true
  else
    log "repo update wake failed" "$PAYLOAD" || true
  fi
  exit 0
fi

write_state "$TODAY" "$NOTIFIED" 0 "" "no update" || true
silent "no update" "$PAYLOAD"
