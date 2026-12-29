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

# Deployed-script execution gate: a hook must never execute a
# deployed Python script that is a symlink (or under a symlinked
# parent), hardlinked, not chmod 444 (POSIX; see Windows note
# below), empty/oversize, or hash-different from its trusted
# anchor. The anchor is NEVER the repo working tree: a dirty
# tree could be edited to match a tampered deployment (bypass)
# or differ from the correct deployment (misreject), and
# self-heal already refuses to deploy dirty bytes. Anchors, in
# order: the deploy-stamp commit's blob in the repo (the exact
# deployed version), else the HEAD blob. Explicit degradation
# to the seal-only gate (regular/no-symlink/no-hardlink/444/
# size), never a misreject, when no trusted anchor exists:
# archive/no-git repo whose provenance does not match the
# stamp (e.g. an archive upgrade beside an old clone that
# lacks the stamp commit), a corrupt stamp (self-heal blocks
# overwrites and the audit reports it; comparing against a
# possibly-old repo would only misreject), or no repo at all.
# An archive extract whose SHA suffix matches the stamp is
# stamp-anchored, so its canonical file is compared. With no
# stamp and no git, the declared/default canonical is the
# only source self-heal would deploy from, so it is compared
# (documented degraded trust). Repo resolution mirrors
# self-heal/audit: $MEMORY_REPO_DIR > stamp repoDir contained
# under home (an escaping repoDir is untrusted, ignored in
# favour of the default clone, mirroring self-heal) >
# default clone. The rule is uniform: an available anchor is
# enforced; an unavailable anchor (missing commit/path/
# canonical, no git binary) degrades to the seal — repo
# misconfiguration is surfaced by self-heal/audit, not by
# refusing to run every deployed tool.
# Execution runs the verified bytes in-process (compile with
# the deployed path as filename, __file__/argv[0] set to it):
# the bytes hashed are the bytes run, with no verify-then-swap
# window and no /dev/fd dependency, so __file__-relative logic
# in deployed tools keeps working on every platform.
# Windows degradation, explicit: POSIX mode bits only encode
# the readonly attribute there (ACLs are the real gate), so
# the 444 check is skipped rather than rejecting every
# deployment; O_NOFOLLOW is absent, so the final-component
# symlink check is a pre-open islink (a swap race remains);
# git may be absent from PATH, which degrades a git repo to
# seal-only instead of failing every tool. Hash anchoring,
# symlink/hardlink/size checks still apply where available.
DEPLOYED_SCRIPT_VERIFIER="$(cat <<'VERIFYPY'
import hashlib, json, os, re, stat, subprocess, sys
mode, path, repo_rel = sys.argv[1], sys.argv[2], sys.argv[3]
rest = sys.argv[4:]
home = os.path.expanduser("~")
windows = os.name == "nt"
def fail(reason):
    print(f"deployed script unverified: {path}: {reason}",
          file=sys.stderr)
    sys.exit(126)
if repo_rel.startswith(("/", "\\")) or ".." in repo_rel.split("/"):
    fail(f"bad repo-relative path {repo_rel!r}")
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
if os.path.islink(path):
    fail("script is a symlink")
try:
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
except OSError as e:
    fail(f"cannot open ({e})")
executing = [False]
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        fail("not a regular file (symlink/FIFO/dir/device)")
    if st.st_nlink > 1:
        fail("hardlinked (other name unknowable)")
    if not windows and (st.st_mode & 0o777) != 0o444:
        fail(f"mode {st.st_mode & 0o777:03o} != 444")
    if st.st_size <= 0 or st.st_size > 8 * 1024 * 1024:
        fail(f"size {st.st_size} out of bounds")
    chunks, total = [], 0
    while total <= 8 * 1024 * 1024:
        chunk = os.read(fd, 262144)
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    if total != st.st_size:
        fail("size changed while hashing")
    deployed = b"".join(chunks)
    deployed_hash = hashlib.sha256(deployed).hexdigest()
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
    # Deploy stamp: absent is pre-stamp; present but failing
    # acceptance/parsing is corrupt (degrades the anchor, see
    # header) — never silently treated as a trusted source.
    stamp, stamp_corrupt = None, False
    stamp_env = os.environ.get("MEMORY_SCHEME_VERSION_FILE")
    stamp_path = expand(stamp_env) if usable(stamp_env) else \
        os.path.join(home,
                     "workspace/memory-tools/scheme-version.json")
    try:
        lst = os.lstat(stamp_path)
    except FileNotFoundError:
        lst = None
    except OSError:
        lst, stamp_corrupt = None, True
    if lst is not None:
        try:
            if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1 \
                    or lst.st_size > 64 * 1024:
                raise ValueError("stamp non-regular/oversize")
            if not usable(stamp_env):
                tools_real = os.path.realpath(os.path.join(
                    home, "workspace/memory-tools"))
                if os.path.realpath(stamp_path) != os.path.join(
                        tools_real, "scheme-version.json"):
                    raise ValueError("stamp parent escapes "
                                     "memory-tools")
            sfd = os.open(stamp_path, os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0))
            try:
                sst = os.fstat(sfd)
                if (sst.st_dev, sst.st_ino) != (lst.st_dev,
                                                lst.st_ino):
                    raise ValueError("stamp swapped during open")
                raw = b""
                while len(raw) <= 64 * 1024:
                    chunk = os.read(sfd, 65536)
                    if not chunk:
                        break
                    raw += chunk
            finally:
                os.close(sfd)
            after = os.lstat(stamp_path)
            if (after.st_dev, after.st_ino, after.st_size,
                    after.st_mtime_ns) != (lst.st_dev, lst.st_ino,
                                           lst.st_size,
                                           lst.st_mtime_ns):
                raise ValueError("stamp changed during read")
            parsed = json.loads(raw.decode("utf8"))
            if not isinstance(parsed, dict):
                raise ValueError("stamp not a JSON object")
            stamp = parsed
        except (OSError, ValueError):
            stamp, stamp_corrupt = None, True
    def stamp_commit():
        if not stamp:
            return None
        sha = stamp.get("commit") or stamp.get("commitSha") or ""
        if isinstance(stamp.get("version"), str) and not sha:
            sha = stamp["version"]
        if isinstance(sha, str) \
                and re.fullmatch(r"[0-9a-fA-F]{7,64}", sha):
            return sha.lower()
        return None
    repo, declared = None, False
    env_repo = os.environ.get("MEMORY_REPO_DIR")
    if usable(env_repo):
        repo, declared = expand(env_repo), True
    else:
        stamp_repo = stamp.get("repoDir") if stamp else None
        if usable(stamp_repo):
            candidate = expand(stamp_repo)
            home_real = os.path.realpath(home)
            cand_real = os.path.realpath(candidate)
            if cand_real == home_real or cand_real.startswith(
                    home_real + os.sep):
                repo, declared = candidate, True
            else:
                # Untrusted hash source: ignore it and fall
                # back to the default clone (self-heal parity).
                repo = os.path.join(
                    home, "workspace/muse-layered-memory")
        else:
            repo = os.path.join(
                home, "workspace/muse-layered-memory")
    sc = stamp_commit()
    anchor_hash, anchor_desc = None, ""
    def git_dir_ok():
        git_path = os.path.join(repo, ".git")
        try:
            glst = os.lstat(git_path)
        except OSError:
            return False
        if stat.S_ISDIR(glst.st_mode):
            return True
        if not stat.S_ISREG(glst.st_mode) or glst.st_size > 4096:
            return False
        try:
            gfd = os.open(git_path, os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0))
            try:
                text = os.read(gfd, 4096).decode("utf8").strip()
            finally:
                os.close(gfd)
        except (OSError, ValueError):
            return False
        if not text.startswith("gitdir:"):
            return False
        target = text[len("gitdir:"):].strip()
        if not os.path.isabs(target):
            target = os.path.join(repo, target)
        repo_real = os.path.realpath(repo)
        target_real = os.path.realpath(target)
        return target_real == repo_real or \
            target_real.startswith(repo_real + os.sep)
    git_missing = [False]
    def git(args, text=True):
        # Sanitized env + repo-config execution vectors pinned
        # off (self-heal parity): a poisoned .git/config or
        # inherited GIT_* must not run code during verification.
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("GIT_", "LD_", "DYLD_"))}
        env.update(GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1",
                   GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_CONFIG_SYSTEM=os.devnull,
                   GIT_PROTOCOL_FROM_USER="0")
        try:
            return subprocess.run(
                ["git", "--no-optional-locks", "-C", repo,
                 "-c", "core.fsmonitor=",
                 "-c", "core.hooksPath=/dev/null",
                 "-c", "core.pager=cat", "-c", "core.sshCommand=",
                 "-c", "protocol.allow=never", *args],
                capture_output=True, text=text, timeout=5, env=env)
        except FileNotFoundError:
            git_missing[0] = True
            return None
        except subprocess.TimeoutExpired:
            fail("git timed out reading trusted blob")
    def blob_at(rev):
        """(status, hash): ok / missing_commit / missing_path.
        Size is checked before the blob is read into memory."""
        r = git(["cat-file", "-s", f"{rev}:{repo_rel}"])
        if r is None:
            return "missing_commit", None
        if r.returncode != 0:
            e = git(["cat-file", "-e", f"{rev}^{{commit}}"])
            if e is None or e.returncode != 0:
                return "missing_commit", None
            return "missing_path", None
        try:
            size = int(r.stdout.strip())
        except ValueError:
            fail("git blob size unparseable")
        if size < 0 or size > 8 * 1024 * 1024:
            fail("trusted blob oversize")
        r = git(["show", f"{rev}:{repo_rel}"], text=False)
        if r is None or r.returncode != 0 \
                or len(r.stdout) != size:
            fail("git blob unreadable")
        return "ok", hashlib.sha256(r.stdout).hexdigest()
    def canonical_hash():
        """Working-tree canonical hash, or None when absent.
        Only used where the header documents it as the anchor
        (stamp-matched archive, or no stamp and no git)."""
        canonical = os.path.join(repo, repo_rel)
        if not os.path.lexists(canonical):
            return None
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
            cdigest, ctotal = hashlib.sha256(), 0
            while ctotal <= 8 * 1024 * 1024:
                chunk = os.read(cfd, 262144)
                if not chunk:
                    break
                cdigest.update(chunk)
                ctotal += len(chunk)
            if ctotal != cst.st_size:
                fail("repo canonical changed while hashing")
            return cdigest.hexdigest()
        finally:
            os.close(cfd)
    if stamp_corrupt:
        pass  # explicit degradation: seal only (see header)
    elif os.path.lexists(os.path.join(repo, ".git")):
        if not git_dir_ok():
            fail("repo .git is not a contained git directory; "
                 "trusted blob unproven")
        elif sc:
            status, anchor_hash = blob_at(sc)
            anchor_desc = f"deploy-stamp commit {sc[:12]} blob"
            if status == "missing_commit":
                # Old clone beside a newer archive deployment:
                # the deployed version is not in this repo, so
                # comparing to its HEAD/worktree would only
                # misreject. Degrade to the seal.
                anchor_hash = None
            elif status == "missing_path":
                anchor_hash = None  # no anchor at stamp: seal
        else:
            r = git(["rev-parse", "HEAD"])
            head = r.stdout.strip() if r is not None else ""
            if r is not None and r.returncode == 0 \
                    and re.fullmatch(r"[0-9a-f]{7,64}", head):
                status, anchor_hash = blob_at(head)
                anchor_desc = f"HEAD {head[:12]} blob"
                if status != "ok":
                    anchor_hash = None
            # else: no HEAD / no git binary — seal only.
    else:
        # Archive extract / plain copy: no git anchor exists.
        m = re.search(r"muse-layered-memory-([0-9a-f]{7,40})$",
                      os.path.basename(repo.rstrip("/\\")))
        archive_sha = m.group(1) if m else None
        if sc and archive_sha and (sc.startswith(archive_sha)
                                   or archive_sha.startswith(sc)):
            anchor_hash = canonical_hash()
            anchor_desc = (f"archive canonical at deploy-stamp "
                           f"commit {sc[:12]}")
            # Missing canonical: no anchor, seal only.
        elif sc:
            pass  # provenance unproven vs known stamp: seal only
        else:
            anchor_hash = canonical_hash()
            anchor_desc = "repo canonical (no stamp, no git)"
            # Missing canonical: no anchor, seal only.
    if anchor_hash is not None and anchor_hash != deployed_hash:
        fail(f"hash differs from {anchor_desc} {repo_rel} "
             "(drifted deployment; sync repo->deployed and "
             "chmod 444)")
    if mode == "--verify":
        sys.exit(0)
    # Execute the verified bytes with the deployed path as
    # __file__/argv[0] (see header). Wrappers invoke this
    # verifier under python3 -I, so no cwd/PYTHONPATH entries
    # leak into the tool's imports.
    os.close(fd)
    fd = None
    executing[0] = True
    sys.argv = [path, *rest]
    if "" in sys.path:
        sys.path.remove("")
    import importlib.machinery
    tool_globals = {
        "__name__": "__main__",
        "__file__": path,
        "__package__": "",
        "__loader__": importlib.machinery.SourceFileLoader(
            "__main__", path),
        "__spec__": None,
    }
    exec(compile(deployed, path, "exec", dont_inherit=True),
         tool_globals)
except SystemExit:
    raise
except OSError as e:
    if executing[0]:
        raise  # the tool's own OSError, not a verify failure
    fail(str(e))
VERIFYPY
)"
# verify_deployed_script <path> <repo-rel>: 0 = verified;
# nonzero + reason on stderr = do not execute.
verify_deployed_script() {
  python3 -I -c "$DEPLOYED_SCRIPT_VERIFIER" --verify "$1" "$2"
}
# run_verified_script <secs> <path> <repo-rel> [args...]:
# verify + execute the verified bytes under the time limiter.
run_verified_script() {
  local secs="$1" script_path="$2" repo_rel="$3"
  shift 3
  run_limited "$secs" python3 -I -c "$DEPLOYED_SCRIPT_VERIFIER" \
    --exec "$script_path" "$repo_rel" "$@"
}
# run_verified_script <secs> <path> <repo-rel> [args...]:
# verify + execute the verified bytes under the time limiter.
run_verified_script() {
  local secs="$1" script_path="$2" repo_rel="$3"
  shift 3
  run_limited "$secs" python3 -c "$DEPLOYED_SCRIPT_VERIFIER" \
    --exec "$script_path" "$repo_rel" "$@"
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
# any symlinked ancestor of the state dir is refused. (Direct `> file` followed a
# planted symlink and truncated its target.)
write_state_file() {
  local file="$1" content="$2" dir tmp cur parent home_dir="${HOME%/}"
  dir="$(dirname "$file")"
  # Refuse any symlinked ancestor, not just the direct dir:
  # a planted ~/hooks symlink would otherwise redirect every
  # state write outside home. HOME itself and above are the
  # trusted boundary; the walk stops there.
  cur="$dir"
  while [ "$cur" != "$home_dir" ] && [ "$cur" != "/" ] && [ "$cur" != "." ]; do
    [ -L "$cur" ] && return 1
    parent="$(dirname "$cur")"
    [ "$parent" = "$cur" ] && break
    cur="$parent"
  done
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
if [ ! -e "$AUDIT" ] && [ ! -L "$AUDIT" ]; then
  OUTPUT="错误: 审计脚本不存在（~/workspace/memory-tools/memory_audit.py）"
  STATUS=2
else
  # Never execute an unverified deployed audit (symlink / mode
  # != 444 / hash drift vs repo canonical): a planted or drifted
  # audit printing OK would otherwise be recorded clean.
  set +e
  OUTPUT="$(run_verified_script 240 "$AUDIT" tools/memory_audit.py 2>&1)"
  STATUS=$?
  set -e
  if [ "$STATUS" -eq 126 ]; then
    OUTPUT="错误: 审计脚本未通过部署验证，未执行：$(printf '%s' "$OUTPUT" | tail -n 1 | head -c 300)"
    STATUS=2
  fi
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
elif [ "$STATUS" -eq 0 ] && [ "$COUNT" -gt 0 ]; then
  # Fail-closed: exit 0 WITH warning lines is a contract
  # violation (warnings are exit 1), never clean — the old
  # fall-through recorded exactly this as "audit clean".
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
