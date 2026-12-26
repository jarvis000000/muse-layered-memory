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

# Daily check whether the muse-layered-memory repo has a new version
# (tools/check_update.py, deployed to ~/workspace/memory-tools/).
# Pure script, zero AI: silent when up to date or inconclusive; wakes
# the main agent once per new remote SHA so it can ask the owner
# before pulling (never auto-pulls, never overwrites memory data).
# State file records last check date + notified remote SHA.

STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-repo-update-check}"
mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/state.json"
TODAY="$(TZ=Asia/Shanghai date +%F)"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
LAST_DATE=""
NOTIFIED=""
if [ -f "$STATE" ]; then
  LAST_DATE="$(jq -r '.date // ""' "$STATE" 2>/dev/null || echo "")"
  NOTIFIED="$(jq -r '.notified_remote // ""' "$STATE" 2>/dev/null || echo "")"
fi
if [ "$LAST_DATE" = "$TODAY" ] && [ "$DRY" != "1" ]; then
  silent "already checked today" "{\"date\":\"$TODAY\"}"
  exit 0
fi

CHECK="$HOME/workspace/memory-tools/check_update.py"
if [ ! -f "$CHECK" ]; then
  echo "fail: check_update.py missing: $CHECK" >&2
  log "repo update check failed" "{\"date\":\"$TODAY\",\"error\":\"check_update.py missing\"}"
  wake "memory repo update check failed" "{\"date\":\"$TODAY\",\"error\":\"check_update.py missing\"}"
  exit 0
fi
OUT="$(python3 "$CHECK" 2>/dev/null || echo '{}')"
if ! printf '%s' "$OUT" | jq -e . >/dev/null 2>&1; then
  OUT='{}'
fi
LOCAL="$(printf '%s' "$OUT" | jq -r '.local // ""')"
REMOTE="$(printf '%s' "$OUT" | jq -r '.remote // ""')"
AVAIL="$(printf '%s' "$OUT" | jq -r '.update_available // false')"

if [ -z "$REMOTE" ]; then
  log "check inconclusive" "{\"date\":\"$TODAY\"}"
  silent "remote check inconclusive" "{\"date\":\"$TODAY\"}"
  exit 0
fi

if [ "$AVAIL" = "true" ] && [ "$REMOTE" != "$NOTIFIED" ]; then
  if [ "$DRY" != "1" ]; then
    jq -n --arg d "$TODAY" --arg n "$REMOTE" '{date:$d, notified_remote:$n}' > "$STATE"
  fi
  log "repo update available" "{\"date\":\"$TODAY\",\"local\":\"$LOCAL\",\"remote\":\"$REMOTE\"}"
  wake "memory repo update available" "{\"local\":\"$LOCAL\",\"remote\":\"$REMOTE\"}"
else
  if [ "$DRY" != "1" ]; then
    jq -n --arg d "$TODAY" --arg n "$NOTIFIED" '{date:$d, notified_remote:$n}' > "$STATE"
  fi
  silent "no update" "{\"local\":\"$LOCAL\",\"remote\":\"$REMOTE\"}"
fi
