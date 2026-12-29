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
# Internal budgets well under the registered script_timeout_secs
# (600): flock wait 60 + collect 300 + retention 60 + rotation,
# so a hung step ends as a reported failure, never a silent
# platform kill. Without timeout(1) run_limited falls back to a
# python3 process-group limiter — never unbounded.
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

# Safe state-file write: tmp in same dir + rename. A symlinked
# state file is replaced itself, never followed/truncated; a
# symlinked state dir is refused.
write_state_file() {
  local file="$1" content="$2" dir tmp
  dir="$(dirname "$file")"
  [ -L "$dir" ] && return 1
  tmp="$(mktemp "$dir/.state-XXXXXX")" || return 1
  if ! printf '%s' "$content" > "$tmp"; then
    rm -f "$tmp"; return 1
  fi
  chmod 600 "$tmp" 2>/dev/null || true
  mv "$tmp" "$file"
}

# Space slug: fresh installs are memory-manager (repo space.json);
# an existing deployment may carry a different slug (e.g.
# ji-yi-guan-li) — never rename/recreate it to match. Resolution:
# $MEMORY_SPACE_SLUG > ts-spaces/memory-manager > the single
# ts-spaces/*/tools/collect_memory_snapshot.py candidate >
# memory-manager. Only the fallback tool paths depend on it;
# ~/workspace/memory-tools stays primary.
resolve_space_slug() {
  local slug="${MEMORY_SPACE_SLUG:-}" cand count=0 found=""
  case "$slug" in
    ''|*[!A-Za-z0-9_-]*|-*) slug="" ;;
  esac
  if [ -n "$slug" ]; then printf '%s' "$slug"; return; fi
  if [ -d "$HOME/workspace/ts-spaces/memory-manager/tools" ]; then
    printf 'memory-manager'; return
  fi
  for cand in "$HOME"/workspace/ts-spaces/*/tools/collect_memory_snapshot.py; do
    [ -f "$cand" ] || continue
    count=$((count + 1)); found="$cand"
  done
  if [ "$count" -eq 1 ]; then
    cand="${found#"$HOME"/workspace/ts-spaces/}"
    printf '%s' "${cand%%/*}"; return
  fi
  printf 'memory-manager'
}
SPACE_SLUG="$(resolve_space_slug)"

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
# (collect still retries hourly). A collect failure never skips due
# maintenance, and a retention failure never skips log rotation:
# each step's error is collected and reported together at the end.
# Payload carries counts/errors only, never memory content.
# Dry-run validates everything, writes no state/snapshot/logs
# (rotation is reported as logsWouldRotate, logsRotated stays 0).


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

TMP_SNAP=""
TMP_ERR=""
_hook_exit_trap() {
  [ -n "$TMP_SNAP" ] && rm -f "$TMP_SNAP"
  [ -n "$TMP_ERR" ] && rm -f "$TMP_ERR"
  if [ -n "$WAKE_RECORD_FN" ]; then
    "$WAKE_RECORD_FN" "${WAKE_RECORD_ARGS[@]}" || true
  fi
}
record_snapshot_wake() {
  write_state_file "$LAST_WAKE_FILE" "$TODAY" || true
}
TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-snapshot-daily}"
[ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ] || mkdir -p -m 700 "$STATE_DIR"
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
TS_TOOLS="$HOME/workspace/ts-spaces/$SPACE_SLUG/tools"
COLLECTOR="$MEMORY_TOOLS/collect_memory_snapshot.py"
[ -f "$COLLECTOR" ] || COLLECTOR="$TS_TOOLS/collect_memory_snapshot.py"
RETENTION="$MEMORY_TOOLS/backup_retention.py"
[ -f "$RETENTION" ] || RETENTION="$TS_TOOLS/backup_retention.py"
SNAPSHOT="$HOME/workspace/memory-tools/memory-snapshot.json"
mkdir -p -m 700 "$HOME/workspace/memory-tools"

# Report collected step errors: log always, wake at most once per
# day; last-wake record is armed before wake (EXIT trap, wake
# exits on success) and disarmed on wake failure for retry.
# Returns normally; the caller decides the final silent/wake event.
report_failure() {
  local msg="$1" payload="$2"
  log "snapshot collect failed" "$payload"
  if [ "$DRY" = "1" ]; then
    wake "snapshot collect failed" "$payload" \
      || log "daily snapshot wake failed" "$payload" || true
    return 0
  fi
  if [ -f "$LAST_WAKE_FILE" ] && [ "$(cat "$LAST_WAKE_FILE")" = "$TODAY" ]; then
    silent "daily snapshot failed (already woken today, retrying hourly)" "$payload"
    return 0
  fi
  WAKE_RECORD_FN=record_snapshot_wake
  WAKE_RECORD_ARGS=()
  wake "snapshot collect failed" "$payload" || { WAKE_RECORD_FN=""; log "daily snapshot wake failed (will retry next poll)" "$payload" || true; }
  return 0
}

# 1. Collect (to temp, validate, atomic rename).
# Collect lock: the per-minute pending-push hook (and a manual
# collect) write the same snapshot file; serialize collect+rename
# so an older collect never renames over a newer one. Wait (this
# is the hourly backstop — it must land), but bounded. Any collect
# error is recorded and maintenance below still runs.
COLLECT_ERROR=""
FILES_COUNT=0
LOCK_HELD=0
if [ "$DRY" != "1" ]; then
  # Append-open, never truncate: a planted .collect.lock symlink
  # must not truncate its target. Symlink lock/dir refused.
  if [ -L "$HOME/workspace/memory-tools" ] || [ -L "$HOME/workspace/memory-tools/.collect.lock" ]; then
    COLLECT_ERROR="collect lock or memory-tools dir is a symlink, snapshot not collected this poll"
  else
    exec 9>>"$HOME/workspace/memory-tools/.collect.lock"
    if [ -L "$HOME/workspace/memory-tools/.collect.lock" ]; then
      COLLECT_ERROR="collect lock swapped to symlink, snapshot not collected this poll"
      exec 9>&-
    elif flock -w 60 9; then
      LOCK_HELD=1
    else
      COLLECT_ERROR="collect lock held >60s, snapshot not collected this poll"
      exec 9>&-
    fi
  fi
fi
if [ -z "$COLLECT_ERROR" ]; then
  TMP_SNAP="$(mktemp "$HOME/workspace/memory-tools/.memory-snapshot.json.tmp-XXXXXX")"
  TMP_ERR="$(mktemp "$HOME/workspace/memory-tools/.collector-err-XXXXXX")"
  # EXIT trap (armed at top) removes the tmp files and records
  # any armed wake suppression; do not replace it here.
  set +e
  run_limited 300 python3 "$COLLECTOR" > "$TMP_SNAP" 2> "$TMP_ERR"
  COLLECT_STATUS=$?
  COLLECT_ERR="$(cat "$TMP_ERR")"
  set -e
  if [ "$COLLECT_STATUS" -ne 0 ]; then
    COLLECT_ERROR="collector exit $COLLECT_STATUS: $(printf '%s' "$COLLECT_ERR" | head -c 300)"
  else
    FILES_COUNT="$(jq -r 'if (.files | type) == "array" and (.memoryChars // 0) > 0 then (.files | length) else -1 end' "$TMP_SNAP" 2>/dev/null || echo -1)"
    FILES_COUNT="${FILES_COUNT:--1}"
    case "$FILES_COUNT" in ''|*[!0-9-]*) FILES_COUNT=-1 ;; esac
    if [ "$FILES_COUNT" -le 0 ]; then
      COLLECT_ERROR="collector produced empty/invalid snapshot (files=$FILES_COUNT), not overwriting previous snapshot"
      FILES_COUNT=0
    elif [ "$DRY" != "1" ]; then
      chmod 600 "$TMP_SNAP"
      mv "$TMP_SNAP" "$SNAPSHOT"
    fi
  fi
  rm -f "$TMP_SNAP" "$TMP_ERR"
  TMP_SNAP=""
  TMP_ERR=""
fi
[ "$LOCK_HELD" = "1" ] && exec 9>&-

BACKUPS_DELETED=0
BACKUPS_WOULD_DELETE=0
RETENTION_ENABLED=false
RETENTION_DRY=true
LOGS_ROTATED=0
LOGS_WOULD_ROTATE=0
MAINT_ERROR=""
if [ "$MAINTENANCE" = "1" ]; then
# 2. Backup retention (opt-in; default report-only. When enabled:
#    keep newest 5 per source, >30 days deleted,
#    newest copy never deleted). Failure is recorded, not fatal:
#    log rotation below still runs.
set +e
if [ "$DRY" = "1" ]; then
  RETENTION_OUT="$(run_limited 60 python3 "$RETENTION" --dry-run 2>&1)"
else
  RETENTION_OUT="$(run_limited 60 python3 "$RETENTION" 2>&1)"
fi
RETENTION_STATUS=$?
set -e
if [ "$RETENTION_STATUS" -ne 0 ]; then
  MAINT_ERROR="backup retention exit $RETENTION_STATUS: $(printf '%s' "$RETENTION_OUT" | head -c 300)"
else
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
fi

# 3. Rotate memory hook logs: keep last 500 lines each. Per-log
# isolation: a missing logs dir, a symlinked log (never followed
# or replaced through), or one log's tail/mv failure neither
# blocks the other logs nor turns a good collect into a failure;
# failures are collected into MAINT_ERROR. Dry-run only counts
# logsWouldRotate.
for log_id in side-chat-memory-daily-cleanup memory-architecture-audit memory-pending-push-watch memory-snapshot-daily memory-repo-update-check; do
  LOG_FILE="$HOME/hooks/logs/$log_id.jsonl"
  [ -f "$LOG_FILE" ] || continue
  if [ -L "$LOG_FILE" ]; then
    MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation skipped symlinked $log_id.jsonl"
    continue
  fi
  LINES="$(wc -l < "$LOG_FILE" 2>/dev/null | tr -d ' ' || echo 0)"
  case "$LINES" in ''|*[!0-9]*) LINES=0 ;; esac
  [ "$LINES" -gt 500 ] || continue
  if [ "$DRY" = "1" ]; then
    LOGS_WOULD_ROTATE=$((LOGS_WOULD_ROTATE + 1))
    continue
  fi
  TMP_LOG="$(mktemp "$HOME/hooks/logs/.rotate-XXXXXX" 2>/dev/null || echo "")"
  if [ -z "$TMP_LOG" ]; then
    MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation mktemp failed for $log_id.jsonl"
    continue
  fi
  if run_limited 20 tail -n 500 "$LOG_FILE" > "$TMP_LOG"; then
    # Preserve the log's original permission bits across rotation
    # (mktemp creates 600; do not silently tighten/loosen).
    chmod "$(stat -c %a "$LOG_FILE" 2>/dev/null || echo 600)" "$TMP_LOG" 2>/dev/null || true
    if mv "$TMP_LOG" "$LOG_FILE"; then
      LOGS_ROTATED=$((LOGS_ROTATED + 1))
    else
      rm -f "$TMP_LOG"
      MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation rename failed for $log_id.jsonl"
    fi
  else
    rm -f "$TMP_LOG"
    MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation tail failed for $log_id.jsonl"
  fi
done

fi
# Maintenance counts as done only when it actually completed; a
# maintenance error retries next poll (rotation/retention are
# idempotent), even if the collect itself succeeded.
if [ "$DRY" != "1" ] && [ "$MAINTENANCE" = "1" ] && [ -z "$MAINT_ERROR" ]; then
  write_state_file "$LAST_RUN_FILE" "$TODAY" || true
fi
ERROR_ALL="$COLLECT_ERROR"
[ -n "$MAINT_ERROR" ] && ERROR_ALL="${ERROR_ALL:+$ERROR_ALL; }$MAINT_ERROR"
PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson files "$FILES_COUNT" \
  --argjson maintenance "$([ "$MAINTENANCE" = "1" ] && echo true || echo false)" \
  --argjson backupsDeleted "$BACKUPS_DELETED" \
  --argjson backupsWouldDelete "$BACKUPS_WOULD_DELETE" \
  --argjson retentionEnabled "$RETENTION_ENABLED" \
  --argjson retentionDryRun "$RETENTION_DRY" \
  --argjson logsRotated "$LOGS_ROTATED" \
  --argjson logsWouldRotate "$LOGS_WOULD_ROTATE" \
  --arg error "$ERROR_ALL" \
  '{date:$date,files:$files,maintenance:$maintenance,backupsDeleted:$backupsDeleted,
    backupsWouldDelete:$backupsWouldDelete,
    retentionEnabled:$retentionEnabled,retentionDryRun:$retentionDryRun,
    logsRotated:$logsRotated,logsWouldRotate:$logsWouldRotate}
   + (if $error == "" then {} else {error:$error} end)')"
if [ -n "$ERROR_ALL" ]; then
  report_failure "$ERROR_ALL" "$PAYLOAD"
  exit 0
fi
log "snapshot collected" "$PAYLOAD"
silent "snapshot collected" "$PAYLOAD"
