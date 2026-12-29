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
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"memory-architecture-audit\"}" || true
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"memory-architecture-audit\"}"
    exit 0
  fi
done
# Internal budget well under the registered script_timeout_secs
# (300): a hung audit must fail as an execution failure (wake +
# hourly retry), never be killed silently by the platform timeout.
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

# Memory architecture daily audit. Polls hourly, formally scans once
# per Asia/Shanghai calendar day after 01:10. Script-only, zero AI
# when clean; wakes an agent only on new/changed warnings (same
# warnings re-remind at most every 7 days) or on execution failure.
# Payload carries warning types/locations only, never memory content.
#
# Exit-code contract of memory_audit.py: 0 + an "OK" line and zero
# warnings = verified clean (fail-closed: exit 0 without the OK
# line, or with warning lines, is never recorded clean),
# 1 = warnings (with "- ..." lines), 2 + DEGRADED line = degraded
# (no warnings, but verification incomplete — e.g. no repo clone,
# so deployed-vs-repo hashes were skipped; recorded as degraded,
# never as clean, and silent: no-clone is the ordinary default,
# so it must not wake the owner daily). Anything else — exit 3+,
# exit 2 without a DEGRADED line, exit 1 without warning lines,
# missing script, or output containing "错误:" — is an execution
# failure, reported distinctly from warnings. A legacy audit that
# still exits 0 with a WARNING downgrade is recorded degraded too.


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

# Safe state-file write: tmp in same dir + rename. A symlinked
# state file is replaced itself, never followed/truncated; a
# symlinked state dir is refused. (Direct `> file` followed a
# planted symlink and truncated its target.)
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

record_audit_failure_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_WAKE_FILE" "$(printf '{"date":"%s","execution_failed":true}' "$TODAY")" || true
  fi
}
record_audit_warnings_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_WAKE_FILE" "$(printf '{"date":"%s","hash":"%s"}' "$TODAY" "$1")" || true
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
}
TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-architecture-audit}"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
[ "$DRY" = "1" ] || mkdir -p -m 700 "$STATE_DIR"
LAST_SCAN_FILE="$STATE_DIR/last-scan-date"
LAST_WAKE_FILE="$STATE_DIR/last-wake.json"

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE")" = "$TODAY" ]; then
    silent "already scanned today" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
  if [ "$NOW_HM" -lt 0110 ]; then
    silent "before daily scan window" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
fi

AUDIT="$HOME/workspace/memory-tools/memory_audit.py"
if [ ! -f "$AUDIT" ]; then
  OUTPUT="错误: 审计脚本不存在（~/workspace/memory-tools/memory_audit.py）"
  STATUS=2
else
  set +e
  OUTPUT="$(run_limited 240 python3 "$AUDIT" 2>&1)"
  STATUS=$?
  set -e
fi

WARNINGS_JSON="$(printf '%s\n' "$OUTPUT" | python3 -c '
import json, sys
lines = [l.strip()[2:] for l in sys.stdin if l.strip().startswith("- ")]
print(json.dumps(lines, ensure_ascii=False))
')"
COUNT="$(printf '%s' "$WARNINGS_JSON" | jq 'length')"
case "$COUNT" in ''|*[!0-9]*) COUNT=0 ;; esac

IS_DEGRADED=0
if [ "$COUNT" -eq 0 ] && printf '%s' "$OUTPUT" | grep -q '^DEGRADED:'; then
  IS_DEGRADED=1
elif [ "$STATUS" -eq 0 ] && [ "$COUNT" -eq 0 ] \
    && printf '%s' "$OUTPUT" | grep -q '^WARNING:'; then
  # Legacy deployed audit: exit 0 with a WARNING downgrade.
  IS_DEGRADED=1
fi

IS_FAILURE=0
if printf '%s' "$OUTPUT" | grep -q '错误[:：]'; then
  IS_FAILURE=1
elif [ "$IS_DEGRADED" = "1" ] && { [ "$STATUS" -eq 2 ] || [ "$STATUS" -eq 0 ]; }; then
  IS_FAILURE=0
elif [ "$STATUS" -ne 0 ] && [ "$STATUS" -ne 1 ]; then
  IS_FAILURE=1
elif [ "$STATUS" -eq 1 ] && [ "$COUNT" -eq 0 ]; then
  IS_FAILURE=1
elif [ "$STATUS" -eq 0 ] && [ "$COUNT" -eq 0 ] \
    && ! printf '%s' "$OUTPUT" | grep -Eq '^OK([:[:space:]]|$)'; then
  # Fail-closed: exit 0 alone proves nothing (empty/garbled output,
  # a truncated audit, a wrapper swallowing the verdict). Clean
  # requires warnings=0 AND the audit's explicit OK line.
  IS_FAILURE=1
fi

if [ "$IS_FAILURE" = "1" ]; then
  # Execution failure: do not mark today scanned (hourly retry), but
  # wake at most once per day for the same failure.
  TAIL="$(printf '%s' "$OUTPUT" | tail -n 1 | head -c 300)"
  PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson status "$STATUS" \
    --arg error "错误: 审计执行失败（exit $STATUS）：$TAIL" \
    '{date:$date,status:$status,error:$error,execution_failed:true}')"
  log "daily audit execution failed" "$PAYLOAD"
  PREV_FAIL_DATE=""
  if [ -f "$LAST_WAKE_FILE" ]; then
    PREV_FAIL_DATE="$(jq -r 'if .execution_failed then (.date // "") else "" end' "$LAST_WAKE_FILE" 2>/dev/null || echo "")"
  fi
  if [ "$DRY" != "1" ] && [ "$PREV_FAIL_DATE" = "$TODAY" ]; then
    silent "daily audit execution failed (already woken today, retrying hourly)" "$PAYLOAD"
    exit 0
  fi
  # Arm last-wake record before wake (EXIT trap records it; a
  # failed wake disarms and retries next poll).
  WAKE_RECORD_FN=record_audit_failure_wake
  WAKE_RECORD_ARGS=()
  wake "memory architecture audit execution failed" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "daily audit wake failed (will retry next poll)" "$PAYLOAD" || true; }
  exit 0
fi

if [ "$IS_DEGRADED" = "1" ]; then
  # Degraded, not clean: record it as such (payload degraded=true,
  # status="degraded") so no record/classifier may read this run
  # as "审计干净", but stay silent — no-clone is the ordinary
  # default and waking daily for it would train the owner to
  # ignore the audit. Today counts as scanned.
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
  log "daily audit degraded" "{\"date\":\"$TODAY\",\"status\":\"degraded\",\"degraded\":true,\"warnings\":0}"
  silent "memory architecture audit degraded" "{\"date\":\"$TODAY\",\"warnings\":0,\"degraded\":true,\"status\":\"degraded\"}"
  exit 0
fi

if [ "$STATUS" -eq 0 ]; then
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
  log "daily audit clean" "{\"date\":\"$TODAY\",\"status\":\"ok\"}"
  silent "memory architecture audit clean" "{\"date\":\"$TODAY\",\"warnings\":0}"
  exit 0
fi

HASH="$(printf '%s' "$WARNINGS_JSON" | python3 -c '
import hashlib, sys
print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())
')"
log "daily audit warnings" "{\"date\":\"$TODAY\",\"warnings\":$COUNT,\"hash\":\"$HASH\"}"

# Wake on new/changed warnings; repeat at most every 7 days if unchanged.
SHOULD_WAKE=1
if [ -f "$LAST_WAKE_FILE" ]; then
  PREV_HASH="$(jq -r '.hash // ""' "$LAST_WAKE_FILE" 2>/dev/null || echo "")"
  PREV_DATE="$(jq -r '.date // ""' "$LAST_WAKE_FILE" 2>/dev/null || echo "")"
  if [ "$PREV_HASH" = "$HASH" ] && [ -n "$PREV_DATE" ]; then
    DAYS="$(python3 -c "
import sys
from datetime import date
try:
    print((date.fromisoformat(sys.argv[1]) - date.fromisoformat(sys.argv[2])).days)
except ValueError:
    print(999)
" "$TODAY" "$PREV_DATE")"
    case "$DAYS" in ''|*[!0-9-]*) DAYS=999 ;; esac
    if [ "$DAYS" -lt 7 ]; then
      SHOULD_WAKE=0
    fi
  fi
fi

if [ "$SHOULD_WAKE" = "1" ]; then
  PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson warnings "$WARNINGS_JSON" '{date:$date,warnings:$warnings}')"
  # Arm last-wake + scanned record before wake (EXIT trap); on
  # wake failure neither is written and the next poll retries.
  WAKE_RECORD_FN=record_audit_warnings_wake
  WAKE_RECORD_ARGS=("$HASH")
  wake "memory architecture audit warnings" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "daily audit wake failed (will retry next poll)" "$PAYLOAD" || true; }
else
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
  silent "same warnings as last wake, within 7-day repeat window" "{\"date\":\"$TODAY\",\"warnings\":$COUNT}"
fi
