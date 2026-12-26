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
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"memory-snapshot-daily\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"memory-snapshot-daily\"}"
    exit 0
  fi
done

# Memory snapshot collect + daily maintenance. Pure script, zero AI on
# success: hourly poll, formal collect EVERY hour so the on-disk
# snapshot file stays fresh for the space's open-triggered sync;
# maintenance (backup retention + log rotation) still runs once per
# Asia/Shanghai day, first poll after 02:20.
#   1. Collect snapshot -> ~/workspace/memory-tools/memory-snapshot.json
#      (atomic tmp+rename, chmod 600: it holds full memory contents;
#      the audit warns when group/other can read it). The space imports it incrementally (only
#      contentHash-changed files) on open / manual sync, zero AI.
#      NOTE: memory-snapshot.json is deliberately NOT inventoried by the
#      collector itself (it contains the whole snapshot; listing it
#      would recurse).
#   2. Backup retention (OPT-IN, default off): backup_retention.py
#      only reports unless retention-config.json / env enables it;
#      when enabled: per source keep newest 5, delete >30 days,
#      never the newest copy.
#   3. Rotate memory hook logs to the last 500 lines.
# Success = silent. Failure = wake main agent at most once per day
# (collect still retries hourly). Payload carries counts/errors only,
# never memory content. Dry-run validates everything, writes nothing.

TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-snapshot-daily}"
mkdir -p -m 700 "$STATE_DIR"
LAST_RUN_FILE="$STATE_DIR/last-maintenance-date"
LAST_WAKE_FILE="$STATE_DIR/last-wake-date"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

# Maintenance gate: retention + log rotation once per Shanghai day,
# first poll after 02:20. Collection itself runs every poll (hourly).
MAINTENANCE=0
if [ "$NOW_HM" -ge 0220 ] && { [ ! -f "$LAST_RUN_FILE" ] || [ "$(cat "$LAST_RUN_FILE")" != "$TODAY" ]; }; then
  MAINTENANCE=1
fi
[ "$DRY" = "1" ] && MAINTENANCE=1

# Deployed tools: ~/workspace/memory-tools is primary (that is where
# deployment puts them and where the snapshot/backups live); the
# ts-spaces checkout copies are fallback only, resolved per script so
# a stale checkout copy never shadows the deployed one.
MEMORY_TOOLS="$HOME/workspace/memory-tools"
TS_TOOLS="$HOME/workspace/ts-spaces/memory-manager/tools"
COLLECTOR="$MEMORY_TOOLS/collect_memory_snapshot.py"
[ -f "$COLLECTOR" ] || COLLECTOR="$TS_TOOLS/collect_memory_snapshot.py"
RETENTION="$MEMORY_TOOLS/backup_retention.py"
[ -f "$RETENTION" ] || RETENTION="$TS_TOOLS/backup_retention.py"
SNAPSHOT="$HOME/workspace/memory-tools/memory-snapshot.json"
mkdir -p -m 700 "$HOME/workspace/memory-tools"

fail() {
  local msg="$1"
  local payload
  payload="$(jq -cn --arg date "$TODAY" --arg error "$msg" '{date:$date,error:$error}')"
  log "snapshot collect failed" "$payload"
  if [ "$DRY" = "1" ]; then
    wake "snapshot collect failed" "$payload" || log "daily snapshot wake failed" "$payload" || true
    exit 0
  fi
  # Wake at most once per day; hourly retries continue silently.
  # Record last-wake only AFTER a successful wake (same pattern as
  # memory-repo-update-check.sh): a failed wake must not swallow
  # the reminder — the next hourly retry wakes again.
  if [ -f "$LAST_WAKE_FILE" ] && [ "$(cat "$LAST_WAKE_FILE")" = "$TODAY" ]; then
    silent "daily snapshot failed (already woken today, retrying hourly)" "$payload"
    exit 0
  fi
  if wake "snapshot collect failed" "$payload"; then
    printf '%s' "$TODAY" > "$LAST_WAKE_FILE"
  else
    log "daily snapshot wake failed (will retry next poll)" "$payload" || true
  fi
  exit 0
}

# 1. Collect (to temp, validate, atomic rename).
# Collect lock: the per-minute pending-push hook (and a manual
# collect) write the same snapshot file; serialize collect+rename
# so an older collect never renames over a newer one. Wait (this
# is the hourly backstop — it must land), but bounded.
if [ "$DRY" != "1" ]; then
  exec 9>"$HOME/workspace/memory-tools/.collect.lock"
  if ! flock -w 300 9; then
    fail "collect lock held >300s, snapshot not collected this poll"
  fi
fi
TMP_SNAP="$(mktemp "$HOME/workspace/memory-tools/.memory-snapshot.json.tmp-XXXXXX")"
TMP_ERR="$(mktemp "$HOME/workspace/memory-tools/.collector-err-XXXXXX")"
trap 'rm -f "$TMP_SNAP" "$TMP_ERR"' EXIT
set +e
python3 "$COLLECTOR" > "$TMP_SNAP" 2> "$TMP_ERR"
COLLECT_STATUS=$?
COLLECT_ERR="$(cat "$TMP_ERR")"
rm -f "$TMP_ERR"
set -e
if [ "$COLLECT_STATUS" -ne 0 ]; then
  fail "collector exit $COLLECT_STATUS: $(printf '%s' "$COLLECT_ERR" | head -c 300)"
fi
FILES_COUNT="$(jq -r 'if (.files | type) == "array" and (.memoryChars // 0) > 0 then (.files | length) else -1 end' "$TMP_SNAP" 2>/dev/null || echo -1)"
FILES_COUNT="${FILES_COUNT:--1}"
case "$FILES_COUNT" in ''|*[!0-9-]*) FILES_COUNT=-1 ;; esac
if [ "$FILES_COUNT" -le 0 ]; then
  fail "collector produced empty/invalid snapshot (files=$FILES_COUNT), not overwriting previous snapshot"
fi
if [ "$DRY" != "1" ]; then
  chmod 600 "$TMP_SNAP"
  mv "$TMP_SNAP" "$SNAPSHOT"
  chmod 600 "$SNAPSHOT"
fi
rm -f "$TMP_SNAP" "$TMP_ERR"
[ "$DRY" != "1" ] && exec 9>&-

BACKUPS_DELETED=0
BACKUPS_WOULD_DELETE=0
RETENTION_ENABLED=false
RETENTION_DRY=true
LOGS_ROTATED=0
if [ "$MAINTENANCE" = "1" ]; then
# 2. Backup retention (opt-in; default report-only. When enabled:
#    keep newest 5 per source, >30 days deleted,
#    newest copy never deleted).
set +e
if [ "$DRY" = "1" ]; then
  RETENTION_OUT="$(python3 "$RETENTION" --dry-run 2>&1)"
else
  RETENTION_OUT="$(python3 "$RETENTION" 2>&1)"
fi
RETENTION_STATUS=$?
set -e
if [ "$RETENTION_STATUS" -ne 0 ]; then
  fail "backup retention exit $RETENTION_STATUS: $(printf '%s' "$RETENTION_OUT" | head -c 300)"
fi
# Retention output contract: {"deleted":N,"enabled":bool,"dryRun":bool}.
# When disabled (opt-in default) or dry-running, "deleted" is the
# WOULD-delete count and nothing was removed — report it as
# backupsWouldDelete with backupsDeleted=0, never as deletions.
RETENTION_COUNT="$(printf '%s' "$RETENTION_OUT" | jq -r '.deleted // 0' 2>/dev/null || echo 0)"
case "$RETENTION_COUNT" in ''|*[!0-9]*) RETENTION_COUNT=0 ;; esac
RETENTION_ENABLED="$(printf '%s' "$RETENTION_OUT" | jq -r 'if .enabled == true then "true" else "false" end' 2>/dev/null || echo false)"
RETENTION_DRY="$(printf '%s' "$RETENTION_OUT" | jq -r 'if .dryRun == true then "true" else "false" end' 2>/dev/null || echo true)"
if [ "$RETENTION_ENABLED" = "true" ] && [ "$RETENTION_DRY" != "true" ]; then
  BACKUPS_DELETED="$RETENTION_COUNT"
  BACKUPS_WOULD_DELETE=0
else
  BACKUPS_DELETED=0
  BACKUPS_WOULD_DELETE="$RETENTION_COUNT"
fi

# 3. Rotate memory hook logs: keep last 500 lines each.
for log_id in side-chat-memory-daily-cleanup memory-architecture-audit memory-pending-push-watch memory-snapshot-daily memory-repo-update-check; do
  LOG_FILE="$HOME/hooks/logs/$log_id.jsonl"
  [ -f "$LOG_FILE" ] || continue
  LINES="$(wc -l < "$LOG_FILE" | tr -d ' ')"
  if [ "$LINES" -gt 500 ]; then
    LOGS_ROTATED=$((LOGS_ROTATED + 1))
    if [ "$DRY" != "1" ]; then
      TMP_LOG="$(mktemp "$HOME/hooks/logs/.rotate-XXXXXX")"
      if tail -n 500 "$LOG_FILE" > "$TMP_LOG"; then
        # Preserve the log's original permission bits across rotation
        # (mktemp creates 600; do not silently tighten/loosen).
        chmod "$(stat -c %a "$LOG_FILE" 2>/dev/null || echo 600)" "$TMP_LOG" 2>/dev/null || true
        mv "$TMP_LOG" "$LOG_FILE"
      else
        rm -f "$TMP_LOG"
      fi
    fi
  fi
done

fi
PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson files "$FILES_COUNT" \
  --argjson maintenance "$([ "$MAINTENANCE" = "1" ] && echo true || echo false)" \
  --argjson backupsDeleted "$BACKUPS_DELETED" \
  --argjson backupsWouldDelete "$BACKUPS_WOULD_DELETE" \
  --argjson retentionEnabled "$RETENTION_ENABLED" \
  --argjson retentionDryRun "$RETENTION_DRY" \
  --argjson logsRotated "$LOGS_ROTATED" \
  '{date:$date,files:$files,maintenance:$maintenance,backupsDeleted:$backupsDeleted,
    backupsWouldDelete:$backupsWouldDelete,
    retentionEnabled:$retentionEnabled,retentionDryRun:$retentionDryRun,
    logsRotated:$logsRotated}')"
log "snapshot collected" "$PAYLOAD"
if [ "$DRY" != "1" ] && [ "$MAINTENANCE" = "1" ]; then
  printf '%s' "$TODAY" > "$LAST_RUN_FILE"
fi
silent "snapshot collected" "$PAYLOAD"
