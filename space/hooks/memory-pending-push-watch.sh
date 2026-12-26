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

MIRROR="$HOME/workspace/memory-tools/pending-push.json"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-pending-push-watch}"
mkdir -p "$STATE_DIR"
LAST_WAKE_FILE="$STATE_DIR/last-wake.json"
LAST_SELFHEAL_FILE="$STATE_DIR/last-selfheal-wake"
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
