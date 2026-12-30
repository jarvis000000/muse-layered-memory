#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
HOOK_ID="memory-snapshot-daily"
# Dependency-missing wake/log is deduped for 24h per tool: the
# per-minute poll must not re-wake/re-log every minute for the
# same missing binary. The dedup record lives in the (shared)
# state dir under a hook-namespaced name; it is written before
# wake (wake exits on success) and removed if wake fails, so a
# failed wake still retries. A future/garbage timestamp never
# suppresses. If the state dir is unusable we still wake.
for tool in date jq python3 flock; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fail: required tool missing: $tool" >&2
    _dep_dir="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/$HOOK_ID}"
    _dep_file="$_dep_dir/$HOOK_ID-last-dependency-wake"
    _dep_now="$(printf '%(%s)T' -1 2>/dev/null || echo 0)"
    case "$_dep_now" in ''|*[!0-9]*) _dep_now=0 ;; esac
    _dep_prev_tool=""; _dep_prev_at=0
    if [ -f "$_dep_file" ] && [ ! -L "$_dep_file" ]; then
      read -r _dep_prev_tool _dep_prev_at < "$_dep_file" 2>/dev/null || true
    fi
    case "$_dep_prev_at" in ''|*[!0-9]*) _dep_prev_at=0 ;; esac
    if [ "${#_dep_prev_at}" -gt 10 ] \
        || [ "$_dep_prev_at" -gt $((_dep_now + 300)) ]; then
      _dep_prev_at=0
    fi
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ] \
        && [ "$_dep_prev_tool" = "$tool" ] && [ "$_dep_prev_at" -gt 0 ] \
        && [ $((_dep_now - _dep_prev_at)) -lt 86400 ]; then
      silent "hook dependency missing: $tool (already woken within 24h)" \
        "{\"tool\":\"$tool\",\"hook\":\"$HOOK_ID\",\"dependencyMissing\":true}"
      exit 0
    fi
    log "hook dependency missing" "{\"tool\":\"$tool\",\"hook\":\"$HOOK_ID\"}" || true
    _dep_wrote=0
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ] && [ "$_dep_now" -gt 0 ] \
        && [ ! -L "$_dep_dir" ] \
        && mkdir -p -m 700 "$_dep_dir" 2>/dev/null \
        && { [ ! -e "$_dep_file" ] || [ -f "$_dep_file" ]; } \
        && [ ! -d "$_dep_file" ]; then
      _dep_tmp="$(mktemp "$_dep_dir/.$HOOK_ID-dependency-XXXXXX" 2>/dev/null || echo "")"
      if [ -n "$_dep_tmp" ] \
          && printf '%s %s' "$tool" "$_dep_now" > "$_dep_tmp" \
          && mv "$_dep_tmp" "$_dep_file" 2>/dev/null \
          && [ -f "$_dep_file" ] && [ ! -L "$_dep_file" ]; then
        _dep_wrote=1
      else
        [ -n "$_dep_tmp" ] && rm -f "$_dep_tmp"
      fi
    fi
    wake "hook dependency missing: $tool" "{\"tool\":\"$tool\",\"hook\":\"$HOOK_ID\"}" \
      || { [ "$_dep_wrote" = "1" ] && rm -f "$_dep_file"; }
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
  python3 -I -c '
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
# anchor. The anchor is NEVER the repo working tree of a git
# clone: a dirty tree could be edited to match a tampered
# deployment (bypass) or differ from the correct deployment
# (misreject), and self-heal already refuses to deploy dirty
# bytes. Anchors, in order: the deploy-stamp commit's blob in
# the repo (the exact deployed version), else the HEAD blob;
# without git, the declared source directory's canonical file
# (archive/plain-copy trust level, below).
# Fail-closed vs seal-only degradation — the distinction is
# whether an anchor was DECLARED/PROVEN and then found broken,
# versus no anchor ever having been declared:
#   * A stamp that exists but is corrupt/unreadable — including
#     valid JSON carrying no valid commit ({} and friends; a
#     legacy commitSha / SHA-in-version still counts) — REFUSES
#     execution (exit 126): destroying
#     local state must not switch content verification off.
#     (Self-heal already blocks content overwrite the same way;
#     repair by rewriting a valid stamp or removing it.)
#   * A declared repo ($MEMORY_REPO_DIR, or a contained stamp
#     repoDir) whose stamp commit is absent from its git
#     objects, whose stamp commit lacks this path, whose HEAD
#     is unreadable (no stamp), or whose canonical file is
#     missing (no git) REFUSES execution: the declared source
#     is inconsistent with the deployment it claims to anchor.
#     A clone-source stamp (source/mode says clone) whose
#     commit is absent from the clone — or whose clone / its
#     .git is gone entirely, declared repoDir or not —
#     refuses the same way: the stamp claims a git anchor,
#     and deleting .git must not downgrade it to the writable
#     canonical or to seal-only. (An archive stamp without
#     repoDir claims no local source; its absent source stays
#     seal-only below. Archive + repoDir keeps the declared
#     canonical anchor.)
#   * Seal-only degradation (regular/no-symlink/no-hardlink/
#     444/size, no content comparison) applies ONLY where no
#     anchor was ever declared or the declared source is
#     legitimately absent as a whole: no stamp and no repo
#     (pre-stamp first install), an archive stamp with no
#     repoDir and no clone (ordinary no-clone deployment; the
#     source directory is simply not recorded/kept), an
#     archive stamp beside an UNDECLARED default clone/copy
#     that lacks the stamp commit (stale neighbour, not the
#     declared source — comparing would only misreject).
#     Separately, with no git binary a git anchor cannot be
#     read at all, so even a declared git anchor degrades to
#     seal-only then (a declared no-git canonical is still
#     compared). Degraded is reported as downgraded, never
#     as verified.
# An archive extract whose SHA suffix matches the stamp is
# stamp-anchored, so its canonical file is compared; a
# declared no-git source is canonical-compared whatever its
# directory name (the declaration + in-directory hash is the
# archive trust level). With no stamp and no git, a canonical
# at the default path is compared when present.
# Repo resolution mirrors self-heal/audit: $MEMORY_REPO_DIR >
# stamp repoDir contained under home (an escaping repoDir is
# untrusted, ignored in favour of the default clone, mirroring
# self-heal) > default clone. A .git FILE (linked worktree /
# separate-git-dir) is legitimate: the gitdir target may live
# outside the repo, but must be a structurally valid gitdir
# (HEAD, commondir/objects/refs, backlink when present); the
# stamp-commit blob remains the content anchor, so a forged
# gitdir still has to contain the stamped objects to pass.
# Execution runs the verified bytes in-process (compile with
# the deployed path as filename, __file__/argv[0] set to it,
# sys.modules["__main__"] replaced by a module whose dict is
# the tool globals, restored afterwards): the bytes hashed
# are the bytes run, with no verify-then-swap window and no
# /dev/fd dependency, so __file__-relative logic, import
# __main__, pickle and typing in deployed tools keep working.
# The verifier itself always runs under python3 -I (isolated:
# no cwd/PYTHONPATH/user-site on sys.path), so a planted
# json.py beside the hook's cwd cannot hijack its imports
# before verification; the tool inherits that isolation (its
# own directory is not added to sys.path).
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
    stamp, stamp_corrupt, stamp_present = None, False, False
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
            stamp, stamp_present = parsed, True
        except (OSError, ValueError):
            stamp, stamp_corrupt = None, True
    def stamp_commit():
        if not stamp:
            return None
        # Per-field fallback, same order as check_update
        # normalize_stamp: a non-empty but invalid commit must
        # not shadow a valid legacy commitSha / SHA-in-version
        # (the or-short-circuit judged mixed legacy stamps
        # corrupt here while the update check accepted them).
        for sha in (stamp.get("commit"), stamp.get("commitSha"),
                    stamp.get("version")):
            if isinstance(sha, str) and re.fullmatch(
                    r"[0-9a-fA-F]{7,64}", sha):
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
    def _small_regular_text(p, cap=4096):
        lst = os.lstat(p)
        if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1 \
                or lst.st_size > cap:
            raise ValueError("not a small single-link regular file")
        fd = os.open(p, os.O_RDONLY
                     | getattr(os, "O_NOFOLLOW", 0)
                     | getattr(os, "O_NONBLOCK", 0))
        try:
            raw = os.read(fd, cap + 1)
        finally:
            os.close(fd)
        if len(raw) > cap:
            raise ValueError("oversize")
        return raw.decode("utf8")
    def _is_plain_dir(p):
        try:
            return stat.S_ISDIR(os.lstat(p).st_mode)
        except OSError:
            return False
    def git_dir_ok():
        """True when repo/.git is a git directory, or a gitdir
        FILE (linked worktree / separate-git-dir) pointing at a
        structurally valid gitdir. The target legitimately
        lives OUTSIDE the repo for worktrees, so containment
        is not required; instead HEAD must be sane, the common
        dir (commondir file when present, else the target
        itself) must hold objects/ + refs/, and a gitdir
        backlink file, when present, must point back at this
        repo's .git file (a pointer into another repo's
        worktree gitdir is refused). Content trust still comes
        from the stamp-commit blob read through git, never
        from the pointer alone."""
        git_path = os.path.join(repo, ".git")
        try:
            glst = os.lstat(git_path)
        except OSError:
            return False
        if stat.S_ISDIR(glst.st_mode):
            return True
        if not stat.S_ISREG(glst.st_mode):
            return False
        try:
            text = _small_regular_text(git_path).strip()
        except (OSError, ValueError):
            return False
        lines = text.splitlines()
        if len(lines) != 1 or not lines[0].startswith("gitdir:"):
            return False
        target = lines[0][len("gitdir:"):].strip()
        if not target or any(ord(c) < 32 or ord(c) == 127
                             for c in target):
            return False
        if not os.path.isabs(target):
            target = os.path.normpath(os.path.join(repo, target))
        if not _is_plain_dir(target):
            return False
        try:
            head = _small_regular_text(
                os.path.join(target, "HEAD")).strip()
            if not (re.fullmatch(r"ref: refs/[^\s]+", head)
                    or re.fullmatch(r"[0-9a-fA-F]{7,64}", head)):
                return False
            common = target
            commondir_path = os.path.join(target, "commondir")
            if os.path.lexists(commondir_path):
                rel = _small_regular_text(commondir_path).strip()
                if not rel or any(ord(c) < 32 or ord(c) == 127
                                  for c in rel):
                    return False
                common = rel if os.path.isabs(rel) else \
                    os.path.normpath(os.path.join(target, rel))
            if not _is_plain_dir(common) \
                    or not _is_plain_dir(os.path.join(common,
                                                      "objects")) \
                    or not _is_plain_dir(os.path.join(common,
                                                      "refs")):
                return False
            backlink_path = os.path.join(target, "gitdir")
            if os.path.lexists(backlink_path):
                back = _small_regular_text(backlink_path).strip()
                if not back or os.path.realpath(back) != \
                        os.path.realpath(git_path):
                    return False
        except (OSError, ValueError):
            return False
        return True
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
    # Stamp source (canonical + legacy spellings): a clone
    # stamp claims the clone as its source even without a
    # repoDir; an archive stamp without repoDir claims no
    # local source at all. Unknown legacy stamps claim
    # neither and follow the archive rule.
    stamp_source = None
    if stamp:
        if stamp.get("source") in ("archive", "clone"):
            stamp_source = stamp["source"]
        elif stamp.get("mode") == "maintainer":
            stamp_source = "clone"
        elif "mode" in stamp:
            stamp_source = "archive"
    if stamp_corrupt:
        fail("deploy stamp present but corrupt/unreadable; "
             "refusing seal-only execution (rewrite a valid "
             "stamp or remove it, then retry)")
    if stamp_present and not sc:
        # Present but no valid commit ({} / commit garbage /
        # commitSha garbage): corrupt, exactly like unparseable
        # JSON. Treating it as pre-stamp let replacing the stamp
        # with {} switch content verification off in the
        # no-.git archive case. Legacy commitSha / SHA-in-
        # version stamps carry a valid sc and never reach here;
        # a genuinely absent stamp stays pre-stamp.
        fail("deploy stamp present but corrupt/unreadable "
             "(no valid commit); refusing seal-only execution "
             "(rewrite a valid stamp or remove it, then retry)")
    if os.path.lexists(os.path.join(repo, ".git")):
        if not git_dir_ok():
            fail("repo .git is not a valid git directory or "
                 "gitdir file; trusted blob unproven")
        elif sc:
            status, anchor_hash = blob_at(sc)
            anchor_desc = f"deploy-stamp commit {sc[:12]} blob"
            if git_missing[0]:
                anchor_hash = None  # no git binary: seal only
            elif status == "missing_path":
                fail(f"deploy-stamp commit {sc[:12]} has no "
                     f"{repo_rel}; deployment inconsistent "
                     "with stamp, refusing seal-only execution")
            elif status == "missing_commit":
                if declared or stamp_source == "clone":
                    fail(f"deploy-stamp commit {sc[:12]} not "
                         f"in repo {repo}; declared/clone "
                         "anchor inconsistent, refusing "
                         "seal-only execution")
                # Archive stamp, undeclared default clone
                # beside the deployment lacking the stamp
                # commit: stale neighbour, not the declared
                # source. Seal only (see header).
                anchor_hash = None
        else:
            r = git(["rev-parse", "HEAD"])
            head = r.stdout.strip() if r is not None else ""
            if r is not None and r.returncode == 0 \
                    and re.fullmatch(r"[0-9a-f]{7,64}", head):
                status, anchor_hash = blob_at(head)
                anchor_desc = f"HEAD {head[:12]} blob"
                if status != "ok":
                    if declared and not git_missing[0]:
                        fail(f"declared repo HEAD {head[:12]} "
                             f"has no {repo_rel}; refusing "
                             "seal-only execution")
                    anchor_hash = None
            elif declared and not git_missing[0]:
                fail(f"declared repo {repo} has no readable "
                     "HEAD; refusing seal-only execution")
            # else: no git binary, or an undeclared empty/
            # broken default .git with no stamp — seal only.
    else:
        # No git anchor: archive extract / plain copy / absent.
        m = re.search(r"muse-layered-memory-([0-9a-f]{7,40})$",
                      os.path.basename(repo.rstrip("/\\")))
        archive_sha = m.group(1) if m else None
        if sc and stamp_source == "clone":
            # Clone-source claim is a git anchor: with .git gone
            # it refuses, even when repoDir/MEMORY_REPO_DIR
            # declares the directory — a declared repoDir must
            # not downgrade the anchor to the writable
            # canonical. (Archive + repoDir keeps the declared
            # canonical anchor below; that is its documented
            # trust level.)
            fail(f"clone-source deploy stamp {sc[:12]} but no "
                 f".git at {repo}; claimed clone anchor gone, "
                 "refusing seal-only execution")
        elif sc and archive_sha and (sc.startswith(archive_sha)
                                   or archive_sha.startswith(sc)):
            anchor_hash = canonical_hash()
            anchor_desc = (f"archive canonical at deploy-stamp "
                           f"commit {sc[:12]}")
            if anchor_hash is None:
                fail("stamp-matched archive canonical missing: "
                     f"{os.path.join(repo, repo_rel)}; "
                     "refusing seal-only execution")
        elif declared:
            # Declared source without git: its canonical file
            # is the anchor whatever the directory is named,
            # and it must exist (declared-but-missing is a
            # broken anchor, not a no-clone deployment).
            anchor_hash = canonical_hash()
            anchor_desc = "declared repo canonical (no git)"
            if anchor_hash is None:
                fail("declared repo canonical missing: "
                     f"{os.path.join(repo, repo_rel)}; "
                     "refusing seal-only execution")
        elif sc:
            pass  # archive stamp, source undeclared/absent:
            # legitimate no-clone deployment, seal only.
        else:
            anchor_hash = canonical_hash()
            anchor_desc = "repo canonical (no stamp, no git)"
            # Missing canonical: no stamp, no clone, first
            # install — seal only.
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
    import importlib.machinery, types
    # Replace sys.modules["__main__"] with a module whose dict
    # IS the tool globals: import __main__, pickle of classes
    # defined by the tool (looked up as __main__.Class), and
    # typing.get_type_hints forward references then resolve
    # against the tool, exactly as under `python3 <path>`.
    # The verifier's own __main__ is restored afterwards.
    main_mod = types.ModuleType("__main__")
    main_mod.__dict__.update({
        "__file__": path,
        "__package__": "",
        "__cached__": None,
        "__loader__": importlib.machinery.SourceFileLoader(
            "__main__", path),
        "__spec__": None,
    })
    prev_main = sys.modules.get("__main__")
    sys.modules["__main__"] = main_mod
    try:
        exec(compile(deployed, path, "exec", dont_inherit=True),
             main_mod.__dict__)
    finally:
        if prev_main is not None:
            sys.modules["__main__"] = prev_main
        else:
            sys.modules.pop("__main__", None)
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

# The platform injects ONE shared state dir (~/hooks/state) for
# every hook, so every state filename is namespaced with the
# hook id (<hook>-<name>): unprefixed names collided across
# hooks (audit vs cleanup last-scan-date, audit vs pending
# last-wake.json with different schemas) and one hook's record
# silently suppressed another hook's scan/wake.
ensure_state_dir() {
  # $1 = dry flag. A symlinked/uncreatable state dir (disk
  # full, planted file) must never kill the hook with a bare
  # set -e exit and no log: log it and continue without dedup
  # state (writes will fail soft at their call sites).
  if [ "$1" = "1" ]; then return 0; fi
  if [ -L "$STATE_DIR" ]; then
    log "hook state dir is a symlink (state writes refused, continuing)" \
      "{\"hook\":\"$HOOK_ID\",\"stateDirSymlink\":true}" || true
    return 0
  fi
  if ! mkdir -p -m 700 "$STATE_DIR" 2>/dev/null; then
    log "hook state dir unavailable (continuing without dedup state)" \
      "{\"hook\":\"$HOOK_ID\",\"stateDirUnavailable\":true}" || true
  fi
  return 0
}
migrate_legacy_state_file() {
  # $1 = new namespaced path, $2 = legacy unprefixed path,
  # $3 = 1 when the legacy name was shared by several hooks.
  # Unique legacy names migrate once (rename) so baselines and
  # dedup records survive the rename. Shared legacy names are
  # ambiguous in the shared state dir — which hook wrote them
  # is unknowable — so they are ignored there (one extra
  # scan/wake, never a collision); they only migrate when the
  # state dir is this hook's own per-hook fallback directory.
  if [ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ]; then return 0; fi
  if [ -e "$1" ] || [ -L "$1" ]; then return 0; fi
  local state_base="${STATE_DIR%/}"
  if [ "$3" = "1" ] && [ "${state_base##*/}" != "$HOOK_ID" ]; then
    return 0
  fi
  if [ -f "$2" ] && [ ! -L "$2" ]; then
    mv "$2" "$1" 2>/dev/null || true
  fi
  return 0
}
acquire_hook_lock() {
  # Whole-hook overlap lock (fd 8, non-blocking): a poll whose
  # predecessor is still running (budgets can exceed the poll
  # interval) exits silently instead of racing state writes.
  # Dry-run takes no lock and writes nothing. A missing flock
  # binary or an unusable/planted lock file degrades to
  # unlocked-with-log, never to a dead hook.
  if [ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ]; then return 0; fi
  if ! command -v flock >/dev/null 2>&1; then return 0; fi
  local lock_file="$STATE_DIR/$HOOK_ID.lock"
  if [ -L "$STATE_DIR" ] || [ -L "$lock_file" ] \
      || { [ -e "$lock_file" ] && [ ! -f "$lock_file" ]; }; then
    log "hook lock unavailable (continuing unlocked)" \
      "{\"hook\":\"$HOOK_ID\",\"hookLockUnavailable\":true}" || true
    return 0
  fi
  if ! { exec 8<>"$lock_file"; } 2>/dev/null; then
    log "hook lock unavailable (continuing unlocked)" \
      "{\"hook\":\"$HOOK_ID\",\"hookLockUnavailable\":true}" || true
    return 0
  fi
  if [ -L "$lock_file" ] || ! python3 -I -c 'import os, stat, sys
st = os.fstat(8)
lst = os.lstat(sys.argv[1])
sys.exit(0 if stat.S_ISREG(st.st_mode) and st.st_nlink == 1
         and (st.st_dev, st.st_ino) == (lst.st_dev, lst.st_ino)
         else 1)' "$lock_file" 2>/dev/null; then
    exec 8>&-
    log "hook lock unavailable (continuing unlocked)" \
      "{\"hook\":\"$HOOK_ID\",\"hookLockUnavailable\":true}" || true
    return 0
  fi
  if ! flock -n 8; then
    exec 8>&-
    silent "$HOOK_ID already running (hook lock held)" \
      "{\"hook\":\"$HOOK_ID\",\"lockHeld\":true}"
    exit 0
  fi
  return 0
}

# Safe state-file write: tmp in same dir + rename. A symlinked
# state file is replaced itself, never followed/truncated; a
# any symlinked ancestor of the state dir is refused.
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
  tmp="$(mktemp "$dir/.${HOOK_ID:-hook}-state-XXXXXX")" || return 1
  if ! printf '%s' "$content" > "$tmp"; then
    rm -f "$tmp"; return 1
  fi
  chmod 600 "$tmp" 2>/dev/null || true
  # mv tmp target where target is a DIRECTORY moves tmp INTO
  # it and exits 0 — a false success that advanced dedup /
  # fingerprint state while the state file never landed.
  # Refuse a directory target, and read back after the rename.
  if [ -d "$file" ] && [ ! -L "$file" ]; then
    rm -f "$tmp"; return 1
  fi
  if ! mv "$tmp" "$file"; then
    rm -f "$tmp"; return 1
  fi
  if [ ! -f "$file" ] || [ -L "$file" ] \
      || [ "$(cat "$file" 2>/dev/null)" != "$content" ]; then
    return 1
  fi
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
TMP_SNAP=""
TMP_ERR=""
# Single EXIT trap: tmp cleanup + wake-suppression record.
# (This was once two _hook_exit_trap definitions, the second
# silently overriding the first; keep exactly one.)
_hook_exit_trap() {
  [ -n "$TMP_SNAP" ] && rm -f "$TMP_SNAP" || true
  [ -n "$TMP_ERR" ] && rm -f "$TMP_ERR" || true
  if [ -n "$WAKE_RECORD_FN" ]; then
    "$WAKE_RECORD_FN" "${WAKE_RECORD_ARGS[@]}" || true
  fi
}
trap _hook_exit_trap EXIT
record_snapshot_wake() {
  write_state_file "$LAST_WAKE_FILE" "$TODAY" || true
}
TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-snapshot-daily}"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
ensure_state_dir "$DRY"
LAST_RUN_FILE="$STATE_DIR/memory-snapshot-daily-last-maintenance-date"
LAST_WAKE_FILE="$STATE_DIR/memory-snapshot-daily-last-wake-date"
migrate_legacy_state_file "$LAST_RUN_FILE" "$STATE_DIR/last-maintenance-date" 0
migrate_legacy_state_file "$LAST_WAKE_FILE" "$STATE_DIR/last-wake-date" 0
acquire_hook_lock

# Maintenance gate: retention + log rotation once per Shanghai day,
# first poll after 02:20. Collection itself runs every poll (hourly).
MAINTENANCE=0
if [ "$NOW_HM" -ge 0220 ] && { [ ! -f "$LAST_RUN_FILE" ] || [ "$(cat "$LAST_RUN_FILE" 2>/dev/null)" != "$TODAY" ]; }; then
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
# A memory-tools dir that cannot be created (disk full,
# planted file) is a collect error reported at the end —
# never a bare set -e exit with no log/wake, and maintenance
# below still runs.
TOOLS_ERROR=""
if ! mkdir -p -m 700 "$HOME/workspace/memory-tools" 2>/dev/null; then
  TOOLS_ERROR="memory-tools dir unavailable, snapshot not collected this poll"
fi

# Report collected step errors: log always, wake at most once per
# day; last-wake record is armed before wake (EXIT trap, wake
# exits on success) and disarmed on wake failure for retry.
# Returns normally; the caller decides the final silent/wake event.
report_failure() {
  local msg="$1" payload="$2"
  log "snapshot collect failed" "$payload" || true
  if [ "$DRY" = "1" ]; then
    wake "snapshot collect failed" "$payload" \
      || log "daily snapshot wake failed" "$payload" || true
    return 0
  fi
  if [ -f "$LAST_WAKE_FILE" ] && [ "$(cat "$LAST_WAKE_FILE" 2>/dev/null)" = "$TODAY" ]; then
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
COLLECT_ERROR="$TOOLS_ERROR"
FILES_COUNT=0
LOCK_HELD=0
if [ "$DRY" != "1" ] && [ -z "$COLLECT_ERROR" ]; then
  # Lock open must never block or truncate: a planted FIFO at
  # .collect.lock made append-open (>>) hang forever before the
  # flock timeout ever applied. Refuse symlink/non-regular lock
  # or symlinked parents up front, open RDWR (<> never blocks on
  # a FIFO, never truncates), then fstat-verify the opened fd is
  # the regular single-link file the path names (swap race).
  if [ -L "$HOME/workspace" ] || [ -L "$HOME/workspace/memory-tools" ] \
      || [ -L "$HOME/workspace/memory-tools/.collect.lock" ] \
      || { [ -e "$HOME/workspace/memory-tools/.collect.lock" ] \
           && [ ! -f "$HOME/workspace/memory-tools/.collect.lock" ]; }; then
    COLLECT_ERROR="collect lock or memory-tools dir is a symlink/non-regular file, snapshot not collected this poll"
  elif ! { exec 9<>"$HOME/workspace/memory-tools/.collect.lock"; } 2>/dev/null; then
    COLLECT_ERROR="collect lock cannot be opened, snapshot not collected this poll"
  elif [ -L "$HOME/workspace/memory-tools/.collect.lock" ] \
      || ! python3 -I -c 'import os, stat, sys
st = os.fstat(9)
lst = os.lstat(sys.argv[1])
sys.exit(0 if stat.S_ISREG(st.st_mode) and st.st_nlink == 1
         and (st.st_dev, st.st_ino) == (lst.st_dev, lst.st_ino)
         else 1)' "$HOME/workspace/memory-tools/.collect.lock"; then
    COLLECT_ERROR="collect lock swapped to symlink/non-regular file, snapshot not collected this poll"
    exec 9>&-
  elif flock -w 60 9; then
    LOCK_HELD=1
  else
    COLLECT_ERROR="collect lock held >60s, snapshot not collected this poll"
    exec 9>&-
  fi
fi
if [ -z "$COLLECT_ERROR" ]; then
  TMP_SNAP="$(mktemp "$HOME/workspace/memory-tools/.memory-snapshot.json.tmp-XXXXXX" 2>/dev/null || echo "")"
  TMP_ERR="$(mktemp "$HOME/workspace/memory-tools/.collector-err-XXXXXX" 2>/dev/null || echo "")"
  if [ -z "$TMP_SNAP" ] || [ -z "$TMP_ERR" ]; then
    COLLECT_ERROR="snapshot temp file creation failed (disk full or memory-tools unwritable), snapshot not collected this poll"
    [ -n "$TMP_SNAP" ] && rm -f "$TMP_SNAP" || true
    [ -n "$TMP_ERR" ] && rm -f "$TMP_ERR" || true
    TMP_SNAP=""; TMP_ERR=""
  else
  # EXIT trap (armed at top) removes the tmp files and records
  # any armed wake suppression; do not replace it here.
  set +e
  run_verified_script 300 "$COLLECTOR" space/tools/collect_memory_snapshot.py > "$TMP_SNAP" 2> "$TMP_ERR"
  COLLECT_STATUS=$?
  COLLECT_ERR="$(cat "$TMP_ERR" 2>/dev/null || echo "")"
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
      # mv tmp snapshot where the snapshot path is a DIRECTORY
      # moves tmp INTO it and exits 0 — a false success over a
      # snapshot that never landed. Refuse the directory
      # target and check chmod/rename/readback; failures are
      # collect errors, never set -e exits.
      if [ -d "$SNAPSHOT" ] && [ ! -L "$SNAPSHOT" ]; then
        COLLECT_ERROR="snapshot path is a directory, snapshot not collected this poll"
        FILES_COUNT=0
      elif ! chmod 600 "$TMP_SNAP" 2>/dev/null; then
        COLLECT_ERROR="snapshot chmod failed, snapshot not collected this poll"
        FILES_COUNT=0
      elif ! mv "$TMP_SNAP" "$SNAPSHOT" 2>/dev/null; then
        COLLECT_ERROR="snapshot rename failed, snapshot not collected this poll"
        FILES_COUNT=0
      elif [ ! -f "$SNAPSHOT" ] || [ -L "$SNAPSHOT" ]; then
        COLLECT_ERROR="snapshot did not land as a regular file"
        FILES_COUNT=0
      fi
    fi
  fi
  rm -f "$TMP_SNAP" "$TMP_ERR" || true
  TMP_SNAP=""
  TMP_ERR=""
  fi
fi
{ [ "$LOCK_HELD" = "1" ] && exec 9>&-; } || true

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
  RETENTION_OUT="$(run_verified_script 60 "$RETENTION" space/tools/backup_retention.py --dry-run 2>&1)"
else
  RETENTION_OUT="$(run_verified_script 60 "$RETENTION" space/tools/backup_retention.py 2>&1)"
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

# 3. Rotate memory hook logs: keep last 500 lines and at most
# ~1 MiB each (a few huge lines must not defeat rotation, and
# counting lines must not read a multi-GB log whole). Per-log
# isolation: a missing/symlinked logs dir, a symlinked or
# hardlinked log (never followed/replaced through), or one
# log's failure neither blocks the other logs nor turns a good
# collect into a failure; failures collect into MAINT_ERROR.
# The rotate itself is fd-pinned (O_NOFOLLOW, inode/size/mtime
# re-checked before rename): a log appended mid-rotation aborts
# that log instead of silently dropping the appended lines.
# Dry-run only counts logsWouldRotate.
for log_id in side-chat-memory-daily-cleanup memory-architecture-audit memory-pending-push-watch memory-snapshot-daily memory-repo-update-check; do
  LOG_FILE="$HOME/hooks/logs/$log_id.jsonl"
  [ -e "$LOG_FILE" ] || [ -L "$LOG_FILE" ] || continue
  if [ -L "$HOME/hooks" ] || [ -L "$HOME/hooks/logs" ]; then
    MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation skipped symlinked hooks/logs dir"
    break
  fi
  set +e
  ROTATE_OUT="$(run_limited 20 python3 -I - "$LOG_FILE" "$DRY" <<'PYEOF' 2>&1
import os, stat, sys, tempfile
path, dry = sys.argv[1], sys.argv[2] == "1"
MAX_BYTES = 1024 * 1024
MAX_LINES = 500
try:
    fd = os.open(path, os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
except OSError as e:
    print(f"open failed: {e}"); sys.exit(1)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
        print("not a regular single-link file"); sys.exit(1)
    # Bounded tail read: enough to decide and to keep. A log
    # under the byte cap is read whole (line count exact); a
    # larger log rotates regardless, keeping its bounded tail.
    read_from = max(0, st.st_size - MAX_BYTES)
    os.lseek(fd, read_from, os.SEEK_SET)
    chunks, total = [], 0
    while total <= MAX_BYTES:
        chunk = os.read(fd, min(262144, MAX_BYTES + 1 - total))
        if not chunk:
            break
        chunks.append(chunk); total += len(chunk)
    data = b"".join(chunks)
    lines = data.split(b"\n")
    if read_from > 0:
        lines = lines[1:]  # first line is a partial tail slice
    if lines and lines[-1] == b"":
        lines.pop()
    if st.st_size <= MAX_BYTES and len(lines) <= MAX_LINES:
        sys.exit(4)  # nothing to rotate
    if dry:
        sys.exit(3)  # would rotate
    kept = lines[-MAX_LINES:]
    out = b"\n".join(kept)
    if out:
        out += b"\n"
    if len(out) > MAX_BYTES:
        out = out[-MAX_BYTES:]
        nl = out.find(b"\n")
        out = out[nl + 1:] if nl >= 0 else b""
    parent = os.path.dirname(path)
    tfd, tmp = tempfile.mkstemp(dir=parent, prefix=".rotate-")
    try:
        with os.fdopen(tfd, "wb") as f:
            f.write(out)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, st.st_mode & 0o777)
        # Race check: the path must still name the inode read,
        # unchanged — an append during rotation aborts (retry
        # next poll) rather than dropping the appended lines.
        lst = os.lstat(path)
        if (lst.st_dev, lst.st_ino, lst.st_size,
                lst.st_mtime_ns) != (st.st_dev, st.st_ino,
                                     st.st_size, st.st_mtime_ns):
            os.unlink(tmp)
            print("log changed during rotation; deferred")
            sys.exit(1)
        os.rename(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    sys.exit(0)
finally:
    os.close(fd)
PYEOF
)"
  ROTATE_STATUS=$?
  set -e
  case "$ROTATE_STATUS" in
    0) LOGS_ROTATED=$((LOGS_ROTATED + 1)) ;;
    3) LOGS_WOULD_ROTATE=$((LOGS_WOULD_ROTATE + 1)) ;;
    4) : ;;
    *) MAINT_ERROR="${MAINT_ERROR:+$MAINT_ERROR; }log rotation failed for $log_id.jsonl: $(printf '%s' "$ROTATE_OUT" | head -c 200)" ;;
  esac
done

fi
# Maintenance counts as done only when it actually completed; a
# maintenance error retries next poll (rotation/retention are
# idempotent), even if the collect itself succeeded.
if [ "$DRY" != "1" ] && [ "$MAINTENANCE" = "1" ] && [ -z "$MAINT_ERROR" ]; then
  if ! write_state_file "$LAST_RUN_FILE" "$TODAY"; then
    log "snapshot maintenance state write failed (maintenance will retry next poll)" \
      "{\"date\":\"$TODAY\",\"stateWriteFailed\":true}" || true
  fi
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
log "snapshot collected" "$PAYLOAD" || true
silent "snapshot collected" "$PAYLOAD"
