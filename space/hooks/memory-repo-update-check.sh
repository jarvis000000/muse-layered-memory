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

# Deployed-script execution gate: a hook must never execute a
# deployed Python script that is a symlink (or under a symlinked
# parent), hardlinked, not chmod 444, empty/oversize, or — when a
# repo canonical is declared/present — hash-different from that
# canonical. Repo resolution mirrors self-heal/audit:
# $MEMORY_REPO_DIR (operator-declared: canonical must exist and
# match) > deploy-stamp repoDir contained under home (declared:
# canonical must exist and match; an escaping repoDir is
# untrusted and fails) > default clone (canonical compared when
# present; absent is the ordinary no-clone deployment, where the
# 444/regular/no-symlink seal is the gate). Execution is through
# the verified fd (/dev/fd/N, python -I) so the bytes hashed are
# the bytes run — no verify-then-swap window.
DEPLOYED_SCRIPT_VERIFIER="$(cat <<'VERIFYPY'
import hashlib, json, os, stat, sys
mode, path, repo_rel = sys.argv[1], sys.argv[2], sys.argv[3]
rest = sys.argv[4:]
home = os.path.expanduser("~")
def fail(reason):
    print(f"deployed script unverified: {path}: {reason}",
          file=sys.stderr)
    sys.exit(126)
# Parent containment: no symlinked component between home and
# the script (lexical path under home only; an operator path
# outside home still gets the final-component checks below).
home_abs = os.path.abspath(home)
path_abs = os.path.abspath(path)
if path_abs == home_abs or path_abs.startswith(home_abs + os.sep):
    cur = home_abs
    for part in os.path.relpath(path_abs, home_abs).split(os.sep)[:-1]:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            fail(f"parent directory is a symlink: {cur}")
try:
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
except OSError as e:
    fail(f"cannot open ({e})")
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        fail("not a regular file (symlink/FIFO/dir/device)")
    if st.st_nlink > 1:
        fail("hardlinked (other name unknowable)")
    if (st.st_mode & 0o777) != 0o444:
        fail(f"mode {st.st_mode & 0o777:03o} != 444")
    if st.st_size <= 0 or st.st_size > 8 * 1024 * 1024:
        fail(f"size {st.st_size} out of bounds")
    digest = hashlib.sha256()
    total = 0
    while total <= 8 * 1024 * 1024:
        chunk = os.read(fd, 262144)
        if not chunk:
            break
        digest.update(chunk)
        total += len(chunk)
    if total != st.st_size:
        fail("size changed while hashing")
    deployed_hash = digest.hexdigest()
    def expand(value):
        if value == "~":
            return home
        if value.startswith("~/"):
            return os.path.join(home, value[2:])
        return value if os.path.isabs(value) \
            else os.path.join(home, value)
    def usable(value):
        return isinstance(value, str) and bool(value.strip()) \
            and len(value) <= 500 \
            and not any(ord(c) < 32 or ord(c) == 127
                        for c in value)
    repo, declared = None, False
    env_repo = os.environ.get("MEMORY_REPO_DIR")
    if usable(env_repo):
        repo, declared = expand(env_repo), True
    else:
        stamp_path = os.path.join(
            home, "workspace/memory-tools/scheme-version.json")
        stamp = None
        try:
            sfd = os.open(stamp_path, os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0))
            try:
                sst = os.fstat(sfd)
                if stat.S_ISREG(sst.st_mode) \
                        and sst.st_nlink == 1 \
                        and sst.st_size <= 64 * 1024:
                    raw = b""
                    while len(raw) <= 64 * 1024:
                        chunk = os.read(sfd, 65536)
                        if not chunk:
                            break
                        raw += chunk
                    parsed = json.loads(raw.decode("utf8"))
                    if isinstance(parsed, dict):
                        stamp = parsed
            finally:
                os.close(sfd)
        except (OSError, ValueError):
            stamp = None
        stamp_repo = stamp.get("repoDir") if stamp else None
        if usable(stamp_repo):
            candidate = expand(stamp_repo)
            home_real = os.path.realpath(home)
            cand_real = os.path.realpath(candidate)
            if cand_real == home_real or cand_real.startswith(
                    home_real + os.sep):
                repo, declared = candidate, True
            else:
                fail("stamp repoDir escapes home; hash source "
                     "untrusted")
        else:
            repo = os.path.join(
                home, "workspace/muse-layered-memory")
    canonical = os.path.join(repo, repo_rel)
    if os.path.lexists(canonical):
        try:
            cfd = os.open(canonical, os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0))
        except OSError as e:
            fail(f"repo canonical unreadable ({e})")
        try:
            cst = os.fstat(cfd)
            repo_real = os.path.realpath(repo)
            canon_real = os.path.realpath(canonical)
            if not stat.S_ISREG(cst.st_mode) \
                    or cst.st_size > 8 * 1024 * 1024 \
                    or not (canon_real == repo_real
                            or canon_real.startswith(
                                repo_real + os.sep)):
                fail("repo canonical not a contained regular file")
            cdigest = hashlib.sha256()
            ctotal = 0
            while ctotal <= 8 * 1024 * 1024:
                chunk = os.read(cfd, 262144)
                if not chunk:
                    break
                cdigest.update(chunk)
                ctotal += len(chunk)
            if ctotal != cst.st_size \
                    or cdigest.hexdigest() != deployed_hash:
                fail("hash differs from repo canonical "
                     f"{repo_rel} (drifted deployment; sync "
                     "repo->deployed and chmod 444)")
        finally:
            os.close(cfd)
    elif declared:
        fail(f"declared repo canonical missing: {canonical}")
    if mode == "--verify":
        sys.exit(0)
    os.lseek(fd, 0, os.SEEK_SET)
    os.set_inheritable(fd, True)
    os.execv(sys.executable,
             [sys.executable, "-I", f"/dev/fd/{fd}", *rest])
except SystemExit:
    raise
except OSError as e:
    fail(str(e))
VERIFYPY
)"
# verify_deployed_script <path> <repo-rel>: 0 = verified;
# nonzero + reason on stderr = do not execute.
verify_deployed_script() {
  python3 -c "$DEPLOYED_SCRIPT_VERIFIER" --verify "$1" "$2"
}
# run_verified_script <secs> <path> <repo-rel> [args...]:
# verify + execute the verified bytes under the time limiter.
run_verified_script() {
  local secs="$1" script_path="$2" repo_rel="$3"
  shift 3
  run_limited "$secs" python3 -c "$DEPLOYED_SCRIPT_VERIFIER" \
    --exec "$script_path" "$repo_rel" "$@"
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
# Never execute an unverified deployed check_update.py (symlink /
# mode != 444 / hash drift): treat it like a missing script —
# wake once ever until a verified deployment reappears.
CHECK_UNVERIFIED=""
if [ -e "$CHECK" ] || [ -L "$CHECK" ]; then
  if CHECK_UNVERIFIED="$(verify_deployed_script "$CHECK" tools/check_update.py 2>&1 >/dev/null)"; then
    CHECK_UNVERIFIED=""
  elif [ -z "$CHECK_UNVERIFIED" ]; then
    CHECK_UNVERIFIED="deployed script unverified: $CHECK"
  fi
fi
if [ ! -f "$CHECK" ] || [ -n "$CHECK_UNVERIFIED" ]; then
  CHECK_ERROR="check_update.py missing"
  [ -n "$CHECK_UNVERIFIED" ] && CHECK_ERROR="check_update.py unverified (not executed): $(printf '%s' "$CHECK_UNVERIFIED" | tail -n 1 | head -c 300)"
  PAYLOAD="$(jq -cn --arg date "$TODAY" --arg error "$CHECK_ERROR" \
    '{date:$date,error:$error,mode:"unknown",status:"inconclusive",clone_exists:false,needs_clone:false,needs_deploy_stamp:false,inconclusive:true}')"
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

OUT="$(run_verified_script 180 "$CHECK" tools/check_update.py 2>/dev/null || echo '{}')"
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
