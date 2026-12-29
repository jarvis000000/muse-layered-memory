#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
HOOK_ID="memory-pending-push-watch"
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
# Internal budgets under the registered script_timeout_secs (120):
# self-heal 25 + fingerprint 15 + collect 35 (+2s kill grace each
# + mirror parse), so a hung step ends
# as a logged/reported failure, never a silent platform kill.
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
# memory-manager. Fallback tool paths and self-heal pairs use it.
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
export SPACE_SLUG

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
# Change-triggered snapshot collect (zero-AI definition): every
# minute also fingerprint everything the collector inventories
# EXCEPT hooks/logs (path+mtime+size: L0 + memory/**.md,
# docs/dreams, custom skills, goals, hook definitions/scripts,
# config, backups listing, scope/state json, owner-added scope
# entries — via the collector's own
# is_inventoried/load_inventory_scope when importable). Hook logs
# are excluded on purpose: they append on every poll (this hook
# itself logs every minute), so fingerprinting them would churn
# and self-trigger a collect every minute without memory
# changing; the collector's snapshot fingerprint excludes them
# too and carries the audit status instead, and the hourly
# snapshot hook is the backstop that refreshes log records.
# No change
# = no collect, silent. Changed = pure-script run the collector to
# refresh ~/workspace/memory-tools/memory-snapshot.json (atomic,
# chmod 600), NO AI wake; space sync then just maps/imports that
# already-collected file. The hourly snapshot hook is the backstop
# collect. First run only baselines. Collect failure retries next
# minute and wakes at most once per day.
# Deployed-script self-heal: every minute, deployed hook/tool
# scripts drifting from the repo source (content or 444 mode) are
# repaired repo->deployed pure-script, no AI wake (see
# self_heal_scripts below).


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

record_selfheal_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SELFHEAL_FILE" "$NOW_EPOCH" || true
  fi
}
record_collect_wake() {
  write_state_file "$LAST_COLLECT_WAKE_FILE" "$1" || true
}
record_pending_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_WAKE_FILE" "$(printf '{"ids":%s,"at":%s}' "$1" "$2")" || true
  fi
}
MIRROR="$HOME/workspace/memory-tools/pending-push.json"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-pending-push-watch}"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
export DRY
ensure_state_dir "$DRY"
LAST_WAKE_FILE="$STATE_DIR/memory-pending-push-watch-last-wake.json"
LAST_SELFHEAL_FILE="$STATE_DIR/memory-pending-push-watch-last-selfheal-wake"
LAST_SELFHEAL_SKIP_FILE="$STATE_DIR/memory-pending-push-watch-last-selfheal-skip"
LAST_SELFHEAL_ERROR_FILE="$STATE_DIR/memory-pending-push-watch-last-selfheal-error"
FINGERPRINT_FILE="$STATE_DIR/memory-pending-push-watch-memory-fingerprint"
LAST_COLLECT_WAKE_FILE="$STATE_DIR/memory-pending-push-watch-last-collect-wake"
LAST_COLLECT_LOG_FILE="$STATE_DIR/memory-pending-push-watch-last-collect-log"
# last-wake.json was shared with the audit hook (different
# schema): ambiguous in the shared dir, migrate only from a
# per-hook dir. The rest were unique to this hook.
migrate_legacy_state_file "$LAST_WAKE_FILE" "$STATE_DIR/last-wake.json" 1
migrate_legacy_state_file "$LAST_SELFHEAL_FILE" "$STATE_DIR/last-selfheal-wake" 0
migrate_legacy_state_file "$LAST_SELFHEAL_SKIP_FILE" "$STATE_DIR/last-selfheal-skip" 0
migrate_legacy_state_file "$FINGERPRINT_FILE" "$STATE_DIR/memory-fingerprint" 0
migrate_legacy_state_file "$LAST_COLLECT_WAKE_FILE" "$STATE_DIR/last-collect-wake" 0
migrate_legacy_state_file "$LAST_COLLECT_LOG_FILE" "$STATE_DIR/last-collect-log" 0
acquire_hook_lock
NOW_EPOCH="$(date +%s)"
case "$NOW_EPOCH" in ''|*[!0-9]*) NOW_EPOCH=0 ;; esac

# Wake at most once per day to re-sync a missing/corrupt/stale mirror.
self_heal() {
  local state="$1" count="${2:-0}" ids="${3:-[]}"
  local payload
  payload="$(jq -cn --arg mirrorState "$state" --argjson count "$count" \
    --argjson ids "$ids" \
    '{count:$count,ids:$ids,mirrorState:$mirrorState,selfHeal:true}')"
  if [ "$DRY" != "1" ] && [ -f "$LAST_SELFHEAL_FILE" ]; then
    local prev
    prev="$(cat "$LAST_SELFHEAL_FILE" 2>/dev/null || echo 0)"
    case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
    # A future dedup timestamp (corrupt/planted, e.g.
    # 9999999999) is invalid, never an indefinite suppression.
    if [ "${#prev}" -gt 10 ] || [ "$prev" -gt $((NOW_EPOCH + 300)) ]; then
      prev=0
    fi
    if [ "$prev" -gt 0 ] && [ $((NOW_EPOCH - prev)) -lt 86400 ]; then
      silent "pending-push mirror $state (self-heal already woken within 24h)" "$payload"
      exit 0
    fi
  fi
  log "pending-push mirror self-heal" "$payload" || true
  # Arm the 24h suppression record before wake (EXIT trap); a
  # failed wake disarms and retries next minute.
  WAKE_RECORD_FN=record_selfheal_wake
  WAKE_RECORD_ARGS=()
  wake "pending-push mirror self-heal" "$payload" || { WAKE_RECORD_FN=""; log "pending-push mirror self-heal wake failed (will retry)" "$payload" || true; }
  exit 0
}

memory_fingerprint() {
  run_limited 15 python3 -I - "$HOME" "$SPACE_SLUG" <<'PYEOF'
import contextlib, hashlib, importlib.util, io, os, re, sys
home = sys.argv[1]
space_slug = sys.argv[2] if len(sys.argv) > 2 else "memory-manager"
roots = ["MEMORY.md", "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
         "TOOLS.md", "HEARTBEAT.md", "PROACTIVE_PREFERENCES.md"]
# State files that change snapshot content without being inventoried
# files themselves (scope/whitelist/evidence-card/stamp/retention).
extra = ["workspace/memory-tools/inventory-scope.json",
         "workspace/memory-tools/restriction-whitelist.json",
         "workspace/memory-tools/evidence-card.json",
         "workspace/memory-tools/scheme-version.json",
         "workspace/memory-tools/retention-config.json"]
# Bounded candidate trees; membership is decided by the collector's
# is_inventoried (static inventory + owner scope), so this list only
# bounds the walk, it does not redefine the inventory. Depth caps
# keep one-level patterns (custom-skills/*/SKILL.md, goals/*/GOAL.md)
# from walking whole trees every minute.
trees = [("memory", None), ("docs", None), ("dreams", None),
         ("hooks/scripts", 1), ("hooks/definitions", 1),
         # hooks/logs deliberately absent (see header): log churn
         # must not fingerprint-trigger a collect every minute.
         ("hooks/state", 1),
         ("workspace/system", 1), ("workspace/self_improvement", 2),
         ("workspace/custom-skills", 2), ("workspace/goals", 2),
         ("workspace/cron.d", 3), ("workspace/memory-tools", 1),
         ("workspace/side-chat-memory-guard", 1),
         (f"workspace/ts-spaces/{space_slug}/tools", 1),
         ("config", 1), ("user", 1), ("assets/onboarding_tour", 1),
         (".hermes", 3)]
# Walk bounds: an unbounded tree (deep nesting, huge entry
# count, owner scope pointing at a giant tree) must report a
# fingerprint error, never silently time out / truncate and
# miss changes. Caps are operator-tunable within sane ranges.
def _env_cap(name, default, lo, hi):
    try:
        return max(lo, min(hi, int(os.environ.get(name, default))))
    except (TypeError, ValueError):
        return default
MAX_WALK_DEPTH = _env_cap("MEMORY_FINGERPRINT_MAX_DEPTH", 32, 1, 512)
MAX_WALK_ENTRIES = _env_cap(
    "MEMORY_FINGERPRINT_MAX_ENTRIES", 50000, 100, 1000000)
_visited = [0]
def _visit(n=1):
    _visited[0] += n
    if _visited[0] > MAX_WALK_ENTRIES:
        raise RuntimeError(
            f"fingerprint walk exceeded {MAX_WALK_ENTRIES} entries; "
            "refusing a silently truncated fingerprint")
collector = None
scope = None
for cand in ("workspace/memory-tools/collect_memory_snapshot.py",
             f"workspace/ts-spaces/{space_slug}/tools/"
             "collect_memory_snapshot.py"):
    path = os.path.join(home, cand)
    if not os.path.isfile(path):
        continue
    try:
        spec = importlib.util.spec_from_file_location(
            "collector_for_fingerprint", path)
        mod = importlib.util.module_from_spec(spec)
        os.environ["MEMORY_TOOLS_HOME"] = home
        with contextlib.redirect_stdout(io.StringIO()):
            spec.loader.exec_module(mod)
        if hasattr(mod, "is_inventoried"):
            collector = mod
            scope = mod.load_inventory_scope()
    except BaseException as e:
        # The collector was verified before the fingerprint ran;
        # a verified collector that raises/exits on import is a
        # real failure. Report it (deduped log + daily wake via
        # the collect-failure path) instead of silently falling
        # back to a partial fingerprint that misses changes.
        raise RuntimeError(f"collector import failed: {e!r}") from e
    break
h = hashlib.sha256(); seen = set()
def add(rel):
    _visit()
    # hooks/logs/* is inventoried for display but never part of
    # the change fingerprint (log appends churn every poll; the
    # collector snapshot fingerprint excludes them too). This
    # filter also covers the POLICY_EXTRA_EXACT log entries and
    # any owner-added scope entry pointing into hooks/logs.
    if rel.startswith("hooks/logs/"):
        return
    if rel in seen:
        return
    seen.add(rel)
    p = os.path.join(home, rel)
    try:
        st = os.stat(p)
    except OSError:
        h.update(f"{rel}\0missing\n".encode()); return
    h.update(f"{rel}\0{st.st_mtime_ns}\0{st.st_size}\n".encode())
for rel in roots + extra:
    add(rel)
if collector is not None:
    for rel in sorted(collector.POLICY_MANAGED_ROOT
                      | collector.POLICY_SCRIPT_EXTRA
                      | collector.POLICY_EXTRA_EXACT):
        add(rel)
    _visit(len((scope or {}).get("added", [])))
    for entry in (scope or {}).get("added", []):
        # Owner-added scope: a .md file directly, a directory tree.
        if entry.lower().endswith(".md"):
            add(entry)
        else:
            trees.append((entry, None))
def wanted(rel):
    if rel.startswith("memory/") and rel.endswith(".md"):
        return True
    return collector is not None and collector.is_inventoried(rel, scope)
for tree, max_depth in trees:
    base = os.path.join(home, tree)
    if not os.path.isdir(base):
        continue
    for dirpath, dirs, files in os.walk(base):
        rel_dir = os.path.relpath(dirpath, home)
        depth = 0 if rel_dir == tree else \
            rel_dir[len(tree) + 1:].count("/") + 1
        _visit(len(dirs) + len(files))
        # Depth bound: trees whose inventory pattern is deeper
        # than the global cap (unbounded memory/docs/dreams and
        # owner-scope trees) error out instead of silently
        # pruning — a pruned subtree's changes would never
        # trigger a collect. Shallow-pattern trees (max_depth
        # 1-3) prune by design and are exempt.
        if (max_depth is None or max_depth > MAX_WALK_DEPTH) \
                and depth >= MAX_WALK_DEPTH \
                and any(not d.startswith(".") for d in dirs):
            raise RuntimeError(
                f"fingerprint walk exceeded depth "
                f"{MAX_WALK_DEPTH} under {tree}; refusing a "
                "silently truncated fingerprint")
        dirs[:] = sorted(d for d in dirs
                         if not d.startswith(".")
                         and (max_depth is None or depth < max_depth)
                         and depth < MAX_WALK_DEPTH)
        for name in sorted(files):
            rel = os.path.relpath(os.path.join(dirpath, name), home)
            if wanted(rel):
                add(rel)
# Backups listing (names+mtime+size) feeds the snapshot backups
# section; content is never read for the fingerprint. Recognize
# every name the collector lists as a backup — new .bak names AND
# legacy .md backup names (e.g. MEMORY-2026-01-01-page-edit.md,
# topic-2026-01-01.md) — or an old-style backup appearing/changing
# would never trigger a collect. Mirror collect_backups: backup-
# shaped name, no "..", not secret-named, not a symlink.
SECRET_NAME_RE = re.compile(
    r"(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password"
    r"|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)"
    r"|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)"
    r"|(^|[-_.])keys?($|[-_.]))", re.I)
backups = os.path.join(home, "workspace/memory-tools/backups")
try:
    _backup_names = sorted(os.listdir(backups))
    _visit(len(_backup_names))
    for name in _backup_names:
        if not re.match(r"^\.?[\w][\w.-]*$", name) or ".." in name \
                or SECRET_NAME_RE.search(name):
            continue
        if os.path.islink(os.path.join(backups, name)):
            continue
        add("workspace/memory-tools/backups/" + name)
except OSError:
    pass
print(f"{h.hexdigest()} {len(seen)}")
PYEOF
}


# Collect failure/skip accounting, shared by every way a
# collect can fail (collector unverified, bad collect lock,
# collector exit): the fingerprint is never advanced, the
# failure is logged once per distinct error per day (this
# hook polls every minute — a persistent failure must not
# spam the log), and AI is woken at most once per day via
# last-collect-wake. A merely-held lock is transient (another
# collect is running), so it only gets the deduped log, no
# wake. Returns normally; a successful wake exits the script
# (platform runtime) and the EXIT trap records the wake date.
dedup_log_once() {
  # $1 = dedup state file, $2 = key, $3 = reason, $4 = payload.
  # Log once per distinct key per day. A future/garbage dedup
  # timestamp is invalid and never suppresses the log.
  local state_file="$1" key="$2" reason="$3" payload="$4"
  local hash prev_key prev_at
  hash="$(printf '%s' "$key" | python3 -I -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())' 2>/dev/null)"
  prev_key=""; prev_at=0
  if [ -f "$state_file" ]; then
    read -r prev_key prev_at < "$state_file" 2>/dev/null || true
    case "$prev_at" in ''|*[!0-9]*) prev_at=0 ;; esac
    if [ "${#prev_at}" -gt 10 ] \
        || [ "$prev_at" -gt $((NOW_EPOCH + 300)) ]; then
      prev_at=0
    fi
  fi
  if [ "$DRY" = "1" ] || [ -z "$hash" ] || [ "$hash" != "$prev_key" ] \
      || [ "$prev_at" -le 0 ] \
      || [ $((NOW_EPOCH - prev_at)) -ge 86400 ]; then
    log "$reason" "$payload" || true
    if [ "$DRY" != "1" ] && [ -n "$hash" ]; then
      write_state_file "$state_file" "$hash $NOW_EPOCH" || true
    fi
  fi
  return 0
}
collect_log_once() {
  dedup_log_once "$LAST_COLLECT_LOG_FILE" "$1" "$2" "$3"
}
report_collect_failure() {
  local key="$1" payload="$2" today
  today="$(TZ=Asia/Shanghai date +%F)"
  collect_log_once "$key" "memory change collect failed" "$payload"
  if [ "$DRY" = "1" ]; then
    wake "memory change collect failed" "$payload" || true
  elif [ -f "$LAST_COLLECT_WAKE_FILE" ] \
      && [ "$(cat "$LAST_COLLECT_WAKE_FILE" 2>/dev/null)" = "$today" ]; then
    : # already woken today; retry next minute, no log spam
  elif write_state_file "$LAST_COLLECT_WAKE_FILE" "$today"; then
    # Dedup record pre-written (the EXIT trap rewrites it):
    # if the state dir is unwritable (symlink/full) the daily
    # dedup can never land, and waking here would block the
    # pending-push wake below every single minute. In that
    # case log-only and let the pending path run; the collect
    # failure is still in the deduped log above.
    WAKE_RECORD_FN=record_collect_wake
    WAKE_RECORD_ARGS=("$today")
    wake "memory change collect failed" "$payload" || { WAKE_RECORD_FN=""; rm -f "$LAST_COLLECT_WAKE_FILE" || true; log "memory change collect wake failed (will retry)" "$payload" || true; }
  else
    collect_log_once "collect-wake-dedup-unwritable:$key" \
      "memory change collect failed (wake suppressed: dedup state unwritable, pending-push path continues)" \
      "$payload" || true
  fi
  return 0
}

# Pure-script collect on change; never wakes AI on success.
# Returns normally in all cases (pending-push logic continues).
check_memory_changes() {
  local fp count prev
  # Self-heal ran first; if it could not repair the collector
  # (drifted/symlinked/mode != 444, guard-blocked, dirty repo),
  # the collector is unverified and must not be imported for the
  # fingerprint nor executed for a collect. This is a collect
  # failure like any other: fingerprint not advanced, deduped
  # log, wake at most once per day — never a silent skipped
  # log every minute with no wake ever reaching the owner.
  local collector="$HOME/workspace/memory-tools/collect_memory_snapshot.py"
  [ -e "$collector" ] || [ -L "$collector" ] \
    || collector="$HOME/workspace/ts-spaces/$SPACE_SLUG/tools/collect_memory_snapshot.py"
  local verify_err
  if ! verify_err="$(verify_deployed_script "$collector" \
        space/tools/collect_memory_snapshot.py 2>&1 >/dev/null)"; then
    local today payload
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" \
      --arg error "collector unverified (not imported or executed): $(printf '%s' "$verify_err" | tail -n 1 | head -c 300)" \
      '{memoryChanged:false,collected:false,collectorUnverified:true,collectFailed:true,date:$date,error:$error}')"
    report_collect_failure "collector-unverified:$verify_err" "$payload"
    return 0
  fi
  # Fingerprint failure (collector throws, walk bound hit,
  # timeout) is a collect failure like any other: deduped log
  # + wake at most once per day, fingerprint not advanced —
  # never the old silent empty-fp return. Every fallible step
  # in this function is explicitly guarded so a collect-path
  # failure can never set -e-exit the hook before the
  # pending-push wake below.
  local fp_out fp_status
  fp_out="$(memory_fingerprint 2>&1)"; fp_status=$?
  read -r fp count <<EOF
$fp_out
EOF
  case "$fp" in ''|*[!0-9a-f]*) fp="" ;; esac
  [ "${#fp}" -eq 64 ] || fp=""
  case "${count:-}" in ''|*[!0-9]*) count=0 ;; esac
  if [ "$fp_status" -ne 0 ] || [ -z "$fp" ]; then
    local today payload
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" \
      --arg error "memory fingerprint failed (exit $fp_status): $(printf '%s' "$fp_out" | tail -n 1 | head -c 300)" \
      '{memoryChanged:false,collected:false,fingerprintFailed:true,collectFailed:true,date:$date,error:$error}')"
    report_collect_failure "fingerprint-failed:$fp_status:$fp_out" "$payload"
    return 0
  fi
  if [ ! -f "$FINGERPRINT_FILE" ]; then
    if [ "$DRY" != "1" ] \
        && ! write_state_file "$FINGERPRINT_FILE" "$fp"; then
      local today payload
      today="$(TZ=Asia/Shanghai date +%F)"
      payload="$(jq -cn --arg date "$today" \
        --arg error "fingerprint baseline state write failed (state dir symlink/full or target is a directory)" \
        '{memoryChanged:false,collected:false,collectFailed:true,date:$date,error:$error}')"
      report_collect_failure "fingerprint-baseline-write-failed" "$payload"
    fi
    return 0
  fi
  prev="$(cat "$FINGERPRINT_FILE" 2>/dev/null || echo "")"
  [ "$prev" = "$fp" ] && return 0
  local snapshot="$HOME/workspace/memory-tools/memory-snapshot.json"
  if ! mkdir -p -m 700 "$HOME/workspace/memory-tools" 2>/dev/null; then
    local today payload
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" --argjson files "${count:-0}" \
      --arg error "memory-tools dir unavailable, snapshot not collected" \
      '{memoryChanged:true,files:$files,collected:false,collectFailed:true,date:$date,error:$error}')"
    report_collect_failure "memory-tools-mkdir-failed" "$payload"
    return 0
  fi
  # Collect lock: the hourly snapshot hook (and a manual collect)
  # write the same snapshot file; never collect concurrently or an
  # older collect can rename over a newer one. Non-blocking here:
  # another collect is already refreshing the snapshot, and the
  # fingerprint is NOT advanced, so any change it missed is
  # re-collected next minute.
  if [ "$DRY" != "1" ]; then
    # Lock open must never block or truncate: a planted FIFO at
    # .collect.lock made append-open (>>) hang the minute poll
    # forever. Refuse symlink/non-regular lock or symlinked
    # parents, open RDWR (<> never blocks on a FIFO), then
    # fstat-verify the fd is the regular single-link file named.
    if [ -L "$HOME/workspace" ] || [ -L "$HOME/workspace/memory-tools" ] \
        || [ -L "$HOME/workspace/memory-tools/.collect.lock" ] \
        || { [ -e "$HOME/workspace/memory-tools/.collect.lock" ] \
             && [ ! -f "$HOME/workspace/memory-tools/.collect.lock" ]; }; then
      report_collect_failure "collect-lock-symlink" \
        "$(jq -cn --argjson files "${count:-0}" \
          --arg date "$(TZ=Asia/Shanghai date +%F)" \
          --arg error "collect lock or memory-tools dir is a symlink/non-regular file, snapshot not collected" \
          '{memoryChanged:true,files:$files,collected:false,lockSymlink:true,collectFailed:true,date:$date,error:$error}')"
      return 0
    fi
    if ! { exec 9<>"$HOME/workspace/memory-tools/.collect.lock"; } 2>/dev/null; then
      report_collect_failure "collect-lock-unopenable" \
        "$(jq -cn --argjson files "${count:-0}" \
          --arg date "$(TZ=Asia/Shanghai date +%F)" \
          --arg error "collect lock cannot be opened, snapshot not collected" \
          '{memoryChanged:true,files:$files,collected:false,lockSymlink:true,collectFailed:true,date:$date,error:$error}')"
      return 0
    fi
    if [ -L "$HOME/workspace/memory-tools/.collect.lock" ] \
        || ! python3 -I -c 'import os, stat, sys
st = os.fstat(9)
lst = os.lstat(sys.argv[1])
sys.exit(0 if stat.S_ISREG(st.st_mode) and st.st_nlink == 1
         and (st.st_dev, st.st_ino) == (lst.st_dev, lst.st_ino)
         else 1)' "$HOME/workspace/memory-tools/.collect.lock"; then
      exec 9>&-
      report_collect_failure "collect-lock-swapped" \
        "$(jq -cn --argjson files "${count:-0}" \
          --arg date "$(TZ=Asia/Shanghai date +%F)" \
          --arg error "collect lock swapped to symlink/non-regular file, snapshot not collected" \
          '{memoryChanged:true,files:$files,collected:false,lockSymlink:true,collectFailed:true,date:$date,error:$error}')"
      return 0
    fi
    if ! flock -n 9; then
      exec 9>&-
      collect_log_once "collect-lock-held" \
        "memory change collect skipped (collect lock held)" \
        "$(jq -cn --argjson files "${count:-0}" \
          '{memoryChanged:true,files:$files,collected:false,lockHeld:true}')"
      return 0
    fi
  fi
  local tmp_snap tmp_err status err files_count
  tmp_snap="$(mktemp "$HOME/workspace/memory-tools/.memory-snapshot.json.tmp-XXXXXX" 2>/dev/null || echo "")"
  tmp_err="$(mktemp "$HOME/workspace/memory-tools/.collector-err-XXXXXX" 2>/dev/null || echo "")"
  if [ -z "$tmp_snap" ] || [ -z "$tmp_err" ]; then
    [ -n "$tmp_snap" ] && rm -f "$tmp_snap"
    [ -n "$tmp_err" ] && rm -f "$tmp_err"
    local payload today
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" --argjson files "${count:-0}" \
      --arg error "snapshot temp file creation failed (disk full or memory-tools unwritable)" \
      '{memoryChanged:true,files:$files,collected:false,collectFailed:true,date:$date,error:$error}')"
    report_collect_failure "snapshot-mktemp-failed" "$payload"
    { [ "$DRY" != "1" ] && exec 9>&-; } || true
    return 0
  fi
  run_verified_script 35 "$collector" space/tools/collect_memory_snapshot.py > "$tmp_snap" 2> "$tmp_err"
  status=$?
  err="$(cat "$tmp_err" 2>/dev/null || echo "")"
  files_count="$(jq -r 'if (.files | type) == "array" and (.memoryChars // 0) > 0 then (.files | length) else -1 end' "$tmp_snap" 2>/dev/null || echo -1)"
  case "$files_count" in ''|*[!0-9-]*) files_count=-1 ;; esac
  if [ "$status" -ne 0 ] || [ "$files_count" -le 0 ]; then
    rm -f "$tmp_snap" "$tmp_err" || true
    local payload today
    today="$(TZ=Asia/Shanghai date +%F)"
    payload="$(jq -cn --arg date "$today" --argjson files "${count:-0}" \
      --arg error "collector exit $status files=$files_count: $(printf '%s' "$err" | head -c 300)" \
      '{memoryChanged:true,files:$files,collectFailed:true,date:$date,error:$error}')"
    # Fingerprint NOT updated: retry next minute, deduped
    # log, wake at most once per day.
    report_collect_failure \
      "collector-exit:$status:$files_count:$err" "$payload"
    { [ "$DRY" != "1" ] && exec 9>&-; } || true
    return 0
  fi
  rm -f "$tmp_err" || true
  if [ "$DRY" != "1" ]; then
    # mv tmp snapshot where the snapshot path is a DIRECTORY
    # moves tmp INTO it and exits 0 — the old code then
    # advanced the fingerprint over a snapshot that never
    # landed. Refuse the directory target, check the rename,
    # and only then advance the fingerprint; a fingerprint
    # write failure is reported, not set -e-fatal.
    local land_error=""
    if [ -d "$snapshot" ] && [ ! -L "$snapshot" ]; then
      land_error="snapshot path is a directory, snapshot not collected"
    elif ! chmod 600 "$tmp_snap" 2>/dev/null; then
      land_error="snapshot chmod failed, snapshot not collected"
    elif ! mv "$tmp_snap" "$snapshot" 2>/dev/null; then
      land_error="snapshot rename failed, snapshot not collected"
    elif [ ! -f "$snapshot" ] || [ -L "$snapshot" ]; then
      land_error="snapshot did not land as a regular file"
    elif ! write_state_file "$FINGERPRINT_FILE" "$fp"; then
      land_error="fingerprint state write failed after collect (will recollect next minute)"
    fi
    if [ -n "$land_error" ]; then
      rm -f "$tmp_snap" || true
      local payload today
      today="$(TZ=Asia/Shanghai date +%F)"
      payload="$(jq -cn --arg date "$today" --argjson files "${count:-0}" \
        --arg error "$land_error" \
        '{memoryChanged:true,files:$files,collected:false,collectFailed:true,date:$date,error:$error}')"
      report_collect_failure "snapshot-land-failed:$land_error" "$payload"
      { [ "$DRY" != "1" ] && exec 9>&-; } || true
      return 0
    fi
  else
    rm -f "$tmp_snap" || true
  fi
  log "memory files changed, snapshot collected" \
    "$(jq -cn --argjson files "${count:-0}" --argjson snapshotFiles "$files_count" \
      '{memoryChanged:true,files:$files,snapshotFiles:$snapshotFiles,collected:true}')" || true
  { [ "$DRY" != "1" ] && exec 9>&-; } || true
  return 0
}

# Deployed-script self-heal (zero AI, every minute): a dispatched
# agent with shell access can chmod 660 and bulk-rewrite old
# snapshot script contents over the deployment despite the 444
# seal (observed repeatedly, same-second batch). Prompt wording
# alone cannot stop that, so this hook repairs it within a
# minute: any deployed hook/tool script (incl. "-2" registration
# copies and ts-spaces fallback copies, when present) that differs
# from the repo source ($MEMORY_REPO_DIR, default
# ~/workspace/muse-layered-memory) is atomically replaced
# repo->deployed and chmod 444; mode-only drift is chmod 444.
# Version guard: a repo whose commit neither matches the deploy
# stamp nor is proven newer (stamp ancestor of HEAD) never
# overwrites deployed content (stale clone), and neither does a
# repo whose commit is unknown while the stamp commit is known,
# and never when the stamp exists but is corrupt/unreadable
# (fail-closed: unproven source, mode-only repair still applies);
# overwritten files
# are backed up under memory-tools/backups/self-heal-*.bak first.
# SKILL.md heals slug-preservingly; missing required deployments
# are recreated, symlinks replaced (never followed). Byte-level
# guard: in a git clone the canonical bytes must equal the HEAD
# blob — a dirty working tree (uncommitted edits, whoever made
# them) never overwrites deployed content; commit/deploy first.
# Parent-directory containment: any symlinked component in a
# deployed/backup parent path skips that file (writes must land
# lexically under home, never through a symlink to elsewhere),
# and every write is read back and byte-compared before it
# counts as healed.
# With no repo clone, content cannot be verified, but mode drift
# is still healed to 444. Never wakes AI; failures only log and
# retry next minute. Atomic rename (not in-place copy) so
# replacing this very hook script mid-run cannot corrupt the
# running bash (it keeps reading the old inode).
self_heal_scripts() {
  local result healed
  result="$(run_limited 25 python3 -I - "$HOME" <<'PYEOF' 2>/dev/null || echo '{"healed":[],"errors":["self-heal crashed"],"skipped":[]}'
import hashlib, json, os, re, stat, subprocess, sys, tempfile, time
# Global deadline for the whole self-heal pass: the shell wraps
# this in run_limited 25, so every git subprocess below shares
# one 20s budget (timeout=min(cap, remaining)) instead of each
# call getting a fresh cap — a hung git must not stack
# 10+10+5*N seconds and get the poll platform-killed mid-heal.
_deadline = time.monotonic() + 20
def _read_bounded(path, cap):
    """Regular-file bytes up to cap, fd-bound (O_NOFOLLOW|
    O_NONBLOCK + fstat): a FIFO/symlink swapped in after an lstat
    check is never opened-and-blocked or followed. Raises
    OSError/ValueError on non-regular/oversize."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not a regular file")
        if st.st_size > cap:
            raise ValueError("oversize")
        chunks, total = [], 0
        while total <= cap:
            chunk = os.read(fd, min(262144, cap + 1 - total))
            if not chunk:
                break
            chunks.append(chunk); total += len(chunk)
        if total > cap:
            raise ValueError("oversize")
        return b"".join(chunks)
    finally:
        os.close(fd)
def _git_timeout(cap):
    remaining = _deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("self-heal global deadline exceeded")
    return min(cap, remaining)
home = sys.argv[1]
dry = os.environ.get("DRY") == "1"
space_slug = os.environ.get("SPACE_SLUG") or "memory-manager"
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", space_slug):
    space_slug = "memory-manager"
# Stamp acceptance unified with TS/Python repoDir resolution:
# regular file only, no symlink, <= 64 KiB, JSON object. A stamp
# that EXISTS but fails acceptance/parsing is corrupt, which is
# NOT the same as no stamp: corrupt blocks content self-heal
# (fail-closed — the deployment version is unprovable), while a
# genuinely absent stamp is a pre-stamp deployment and may heal.
_stamp_corrupt = False
def _stamp():
    global _stamp_corrupt
    path = os.environ.get("MEMORY_SCHEME_VERSION_FILE") or os.path.join(
        home, "workspace/memory-tools/scheme-version.json")
    if path == "~":
        path = home
    elif path.startswith("~/"):
        path = os.path.join(home, path[2:])
    elif not os.path.isabs(path):
        path = os.path.join(home, path)
    try:
        lst = os.lstat(path)
    except FileNotFoundError:
        return {}
    except OSError:
        _stamp_corrupt = True
        return {}
    try:
        # S_ISREG on the lstat: symlink/FIFO/directory/socket
        # stamps are corrupt and must never be open()ed (a FIFO
        # open would block the minute poll forever). Hardlinks
        # refuse too (other name unknowable, Python parity).
        if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1 \
                or lst.st_size > 64 * 1024:
            raise ValueError("stamp non-regular/oversize")
        # Parent containment for the default stamp location:
        # O_NOFOLLOW covers only the final component, so a
        # symlinked workspace/memory-tools parent would let an
        # outside stamp decide the heal source. An explicit
        # MEMORY_SCHEME_VERSION_FILE is the operator's path and
        # is exempt from containment (not from the recheck).
        _default_stamp = not os.environ.get(
            "MEMORY_SCHEME_VERSION_FILE")
        def _parent_ok():
            if not _default_stamp:
                return True
            _tools_real = os.path.realpath(os.path.join(
                home, "workspace/memory-tools"))
            return os.path.realpath(path) == os.path.join(
                _tools_real, "scheme-version.json")
        if not _parent_ok():
            raise ValueError("stamp parent escapes memory-tools")
        raw = _read_bounded(path, 64 * 1024)
        # Bind the check to the inode read: a swap between the
        # lstat and the open (or during it) changes dev/ino/
        # size/mtime and discards the stamp as corrupt instead
        # of trusting bytes that arrived through a swapped path.
        after = os.lstat(path)
        if (after.st_dev, after.st_ino, after.st_size,
                after.st_mtime_ns) != (lst.st_dev, lst.st_ino,
                                       lst.st_size, lst.st_mtime_ns) \
                or not _parent_ok():
            raise ValueError("stamp changed during read")
        data = json.loads(raw.decode("utf8"))
        if not isinstance(data, dict):
            raise ValueError("stamp not a JSON object")
        # Valid JSON with no valid commit ({} and friends) is
        # corrupt, same as the execution gate: replacing the
        # stamp with {} must not turn content self-heal back on
        # as if pre-stamp. Legacy commitSha / SHA-in-version
        # still counts as a commit.
        # Per-field fallback like normalize_stamp: an invalid
        # non-empty commit must not shadow a valid commitSha /
        # SHA-in-version.
        if not any(isinstance(_sha, str) and re.fullmatch(
                r"[0-9a-fA-F]{7,64}", _sha)
                for _sha in (data.get("commit"),
                             data.get("commitSha"),
                             data.get("version"))):
            raise ValueError("stamp has no valid commit")
        return data
    except Exception:
        _stamp_corrupt = True
        return {}
_stamp_data = _stamp()
# Repo resolution: $MEMORY_REPO_DIR > stamp repoDir (archive
# extract dir) > default clone path. Canonical expansion (TS
# serverLogic.resolveRepoDir parity): only "~"/"~/" expand,
# against home; "~user/..." is relative under home, never
# another user's home; other relative paths resolve under home.
# Containment split by source: an explicit $MEMORY_REPO_DIR is
# the operator's choice and may live outside home, but a
# stamp-derived repoDir is deployment data — a stamp pointing
# outside home (absolute, "~/..", "../..", or a symlink out)
# would heal deployed scripts from an attacker-chosen "repo",
# so it is ignored, the default clone is used instead, and the
# escape is recorded in warnings (degraded, not a heal
# failure: the fallback repo still heals).
_repo_warnings = []
def _resolve_repo(value):
    if value == "~":
        return home
    if value.startswith("~/"):
        return os.path.join(home, value[2:])
    return value if os.path.isabs(value) else os.path.join(home, value)
_default_repo = os.path.join(home, "workspace/muse-layered-memory")
_env_repo = os.environ.get("MEMORY_REPO_DIR")
_stamp_repo = _stamp_data.get("repoDir")
if isinstance(_env_repo, str) and _env_repo:
    repo = _resolve_repo(_env_repo)
elif isinstance(_stamp_repo, str) and _stamp_repo:
    _candidate = _resolve_repo(_stamp_repo)
    _home_real = os.path.realpath(home)
    _cand_real = os.path.realpath(_candidate)
    _prefix = _home_real if _home_real.endswith(os.sep) \
        else _home_real + os.sep
    if _cand_real == _home_real or _cand_real.startswith(_prefix):
        repo = _candidate
    else:
        repo = _default_repo
        _repo_warnings.append(
            f"stamp repoDir escapes home ({_stamp_repo!r}); "
            "ignored, using default repo path; a repo outside "
            "home must be declared explicitly via "
            "MEMORY_REPO_DIR (operator setting), not via "
            "stamp repoDir")
else:
    repo = _default_repo
hooks = ["side-chat-memory-daily-cleanup", "memory-architecture-audit",
         "memory-pending-push-watch", "memory-snapshot-daily",
         "memory-repo-update-check"]
# (deployed, canonical, required, readonly444)
pairs = [
    ("workspace/memory-tools/memory_audit.py", "tools/memory_audit.py", True, True),
    ("workspace/memory-tools/apply_write_queue.py",
     "space/tools/apply_write_queue.py", True, True),
    ("workspace/memory-tools/collect_memory_snapshot.py",
     "space/tools/collect_memory_snapshot.py", True, True),
    ("workspace/memory-tools/backup_retention.py",
     "space/tools/backup_retention.py", True, True),
    ("workspace/memory-tools/find_duplicates.py",
     "tools/find_duplicates.py", True, True),
    ("workspace/memory-tools/check_update.py", "tools/check_update.py", True, True),
    ("workspace/memory-tools/evidence_log.py", "tools/evidence_log.py", True, True),
    ("workspace/custom-skills/memory-management/SKILL.md",
     "skills/memory-management/SKILL.md", True, False),
] + [(f"hooks/scripts/{h}.sh", f"space/hooks/{h}.sh", True, True) for h in hooks] \
  + [(f"hooks/scripts/{h}-2.sh", f"space/hooks/{h}.sh", False, True) for h in hooks] \
  + [(f"workspace/ts-spaces/{space_slug}/tools/{n}.py",
      f"space/tools/{n}.py", False, True)
     for n in ("collect_memory_snapshot", "backup_retention",
               "apply_write_queue")]
# errors = this poll truly failed to heal something it should
# have; warnings = degraded/operator states (stamp escape,
# version guard, dirty tree, symlinked parent, FIFO/oversize
# deployed path, missing source) where skipping is the correct
# outcome. Conflating them logged "self-heal failed" every
# minute for states that are not failures.
healed, errors, skipped = [], [], []
warnings = list(_repo_warnings)

def digest_bytes(data):
    return hashlib.sha256(data).hexdigest()

_git_dir_ok_cache = []
def _small_regular_text(path, cap=4096):
    lst = os.lstat(path)
    if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1 \
            or lst.st_size > cap:
        raise ValueError("not a small single-link regular file")
    return _read_bounded(path, cap).decode("utf8")
def _is_plain_dir(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False
def _git_dir_ok():
    """True when repo/.git is a git directory, or a gitdir FILE
    (linked worktree / separate-git-dir) pointing at a
    structurally valid gitdir — the same rule as the
    deployed-script verifier / check_update / bootstrap. The
    target legitimately lives OUTSIDE the repo for worktrees,
    so containment is not required (the old inside-repo rule
    meant a linked-worktree repo never self-healed); instead
    HEAD must be sane, the common dir (commondir file when
    present, else the target itself) must hold objects/ +
    refs/, and a gitdir backlink file, when present, must
    point back at this repo's .git file. Memoized: the minute
    poll checks it from several places."""
    if _git_dir_ok_cache:
        return _git_dir_ok_cache[0]
    result = _git_dir_ok_uncached()
    _git_dir_ok_cache.append(result)
    return result
def _git_dir_ok_uncached():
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
def _git(args, cap, text=True, input_data=None):
    """git with a sanitized environment and repo-config execution
    vectors pinned off (fsmonitor/hooks/pager/ssh/askpass from a
    poisoned .git/config or inherited GIT_* must not run during
    the minute poll). Local read-only plumbing only."""
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("GIT_", "LD_", "DYLD_"))}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull,
               GIT_CONFIG_SYSTEM=os.devnull,
               GIT_PROTOCOL_FROM_USER="0")
    try:
        return subprocess.run(
        ["git", "--no-optional-locks", "-C", repo,
         "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null",
         "-c", "core.pager=cat", "-c", "core.sshCommand=",
         "-c", "protocol.allow=never", *args],
        capture_output=True, text=text, input=input_data,
        timeout=_git_timeout(cap), env=env)
    except subprocess.TimeoutExpired:
        # A hung git is a true transient failure, unlike the
        # degraded guard/dirty skips it causes downstream.
        globals()["_git_timed_out"] = True
        raise
_repo_commit_cache = []
def repo_commit():
    if _repo_commit_cache:
        return _repo_commit_cache[0]
    result = _repo_commit_uncached()
    _repo_commit_cache.append(result)
    return result
def _repo_commit_uncached():
    # Archive extract dir carries the SHA12 suffix; a clone's HEAD
    # is read via git (read-only). Unknown -> None.
    m = re.search(r"muse-layered-memory-([0-9a-f]{7,40})$",
                  os.path.basename(repo.rstrip("/")))
    if m and not os.path.lexists(os.path.join(repo, ".git")):
        return m.group(1)
    if not _git_dir_ok():
        return None
    try:
        r = _git(["rev-parse", "HEAD"], 10)
        sha = r.stdout.strip()
        if r.returncode == 0 and re.fullmatch(r"[0-9a-f]{7,64}", sha):
            return sha
    except Exception:
        pass
    return None

_stamp_commit_cache = []
def stamp_commit():
    if _stamp_commit_cache:
        return _stamp_commit_cache[0]
    result = _stamp_commit_uncached()
    _stamp_commit_cache.append(result)
    return result
def _stamp_commit_uncached():
    # Per-field fallback, same order as normalize_stamp (see
    # the verifier stamp_commit): invalid commit does not
    # shadow a valid legacy commitSha / SHA-in-version.
    for sha in (_stamp_data.get("commit"),
                _stamp_data.get("commitSha"),
                _stamp_data.get("version")):
        if isinstance(sha, str) and re.fullmatch(
                r"[0-9a-fA-F]{7,64}", sha):
            return sha.lower()
    return None

def version_guard_allows():
    """Never let a stale/foreign clone overwrite a newer deployment.

    Allow when repo commit == stamp, or stamp is an ancestor of
    repo HEAD (repo is same-or-newer), or the stamp side is
    unknown (pre-stamp deployment; backups still protect the
    overwrite). Block known mismatches that are not
    ancestor-proven newer (deployed-newer, diverged clones) and,
    fail-closed, an unknown repo commit against a known stamp:
    an unproven source must not overwrite deployed content just
    because its version could not be read (renamed archive dir,
    broken/absent git). Mode-only 444 repair is always allowed
    by the caller.
    """
    if _stamp_corrupt:
        return False, ("deploy stamp exists but is corrupt/"
                       "unreadable; content self-heal skipped "
                       "(fail-closed version guard)")
    _src = _stamp_data.get("source")
    if _src not in ("archive", "clone"):
        _src = ("clone" if _stamp_data.get("mode") == "maintainer"
                else "archive")
    if _src == "clone" and stamp_commit() and not os.path.lexists(
            os.path.join(repo, ".git")):
        # Same rule as the execution gate: a clone-source stamp
        # whose .git is gone must not heal content from the
        # writable canonical, declared repoDir or not. Archive
        # stamps keep the canonical trust level.
        return False, ("clone-source deploy stamp but no .git "
                       f"at {repo}; content self-heal skipped "
                       "(fail-closed clone anchor)")
    rc, sc = repo_commit(), stamp_commit()
    if sc and not rc:
        return False, (f"repo commit unknown but deploy stamp "
                       f"{sc[:12]} is known; content self-heal "
                       "skipped (fail-closed version guard)")
    if not rc or not sc:
        return True, ""
    if sc.startswith(rc) or rc.startswith(sc):
        return True, ""
    try:
        r = _git(["merge-base", "--is-ancestor", sc, rc], 10)
        if r.returncode == 0:
            return True, ""
    except Exception:
        pass
    return False, (f"repo {rc[:12]} does not match deploy stamp "
                   f"{sc[:12]} and is not proven newer; content "
                   "self-heal skipped (stale clone guard)")

guard_ok, guard_reason = version_guard_allows()

home_real = os.path.realpath(home)
repo_real = os.path.realpath(repo)

def parent_contained(rel):
    """Deployed parent must resolve lexically under home with no
    symlinked component. Missing tail components are fine (they
    are created); an existing non-directory component is not."""
    parent_rel = os.path.dirname(rel)
    cur = home
    for part in parent_rel.split("/") if parent_rel else []:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            return False
        if os.path.lexists(cur) and not os.path.isdir(cur):
            return False
    expected = os.path.join(home_real, parent_rel) if parent_rel \
        else home_real
    return os.path.realpath(os.path.join(home, parent_rel)) == expected

def canonical_contained(canonical):
    return not os.path.islink(canonical) and \
        os.path.realpath(canonical).startswith(repo_real + os.sep)

_head_blob_cache = {}
_head_blobs_prefetched = [False]
def _prefetch_head_blobs():
    """All HEAD blobs in two git calls total (cat-file
    --batch-check for sizes, then --batch for contents),
    instead of two git processes per pair every minute.
    Sizes are checked before contents are captured, per-blob
    and in total, so a poisoned repo cannot blow the poll.
    Missing/oversize/unproven blobs cache as False
    (fail-closed, same as the per-pair reads)."""
    if _head_blobs_prefetched[0]:
        return
    _head_blobs_prefetched[0] = True
    if not os.path.lexists(os.path.join(repo, ".git")):
        return  # archive extract: head_blob() returns None
    rels = sorted({repo_rel for _rel, repo_rel, _req, _ro
                   in pairs})
    if not _git_dir_ok():
        for rel in rels:
            _head_blob_cache[rel] = False
        return
    try:
        inp = "".join(f"HEAD:{rel}\n" for rel in rels)
        rs = _git(["cat-file", "--batch-check"], 5, input_data=inp)
        lines = rs.stdout.splitlines()
        if rs.returncode != 0 or len(lines) != len(rels):
            raise ValueError("batch-check failed")
        sizes = {}
        for rel, line in zip(rels, lines):
            parts = line.split()
            if len(parts) >= 3 and parts[1] == "blob" \
                    and parts[2].isdigit() \
                    and int(parts[2]) <= 8 * 1024 * 1024:
                sizes[rel] = int(parts[2])
            else:
                _head_blob_cache[rel] = False
        if sum(sizes.values()) > 64 * 1024 * 1024:
            raise ValueError("HEAD blobs oversize in total")
        if not sizes:
            return
        ordered = [rel for rel in rels if rel in sizes]
        inp = "".join(f"HEAD:{rel}\n" for rel in ordered)
        rb = _git(["cat-file", "--batch"], 5, text=False,
                  input_data=inp.encode())
        if rb.returncode != 0:
            raise ValueError("batch failed")
        data, pos = rb.stdout, 0
        for rel in ordered:
            nl = data.find(b"\n", pos)
            if nl < 0:
                raise ValueError("batch output truncated")
            header = data[pos:nl].split()
            pos = nl + 1
            if len(header) < 3 or header[1] != b"blob" \
                    or not header[2].isdigit() \
                    or int(header[2]) != sizes[rel]:
                _head_blob_cache[rel] = False
                # Cannot resync the stream after a bad header.
                for rest in ordered:
                    _head_blob_cache.setdefault(rest, False)
                return
            size = sizes[rel]
            blob = data[pos:pos + size]
            pos += size + 1  # content + trailing LF
            _head_blob_cache[rel] = blob \
                if len(blob) == size else False
    except Exception:
        for rel in rels:
            _head_blob_cache.setdefault(rel, False)
def head_blob(repo_rel):
    """HEAD blob bytes for a git clone; None when the repo is not
    a git checkout (archive extract — no dirty-tree concept);
    False when it is a checkout but the blob cannot be read
    (unproven bytes, fail-closed)."""
    _prefetch_head_blobs()
    if repo_rel in _head_blob_cache:
        return _head_blob_cache[repo_rel]
    return False if os.path.lexists(
        os.path.join(repo, ".git")) else None

def skill_slug_match(deployed_text, repo_text):
    # Mirror memory_audit.skill_matches_repo; returns captured slug
    # or None. Placeholder may stay, or one identical real slug.
    ph = "<your-space-slug>"
    if ph not in repo_text:
        return "" if deployed_text == repo_text else None
    capture = r"(?P<slug><your-space-slug>|[\w-]+)"
    pattern = re.escape(repo_text).replace(re.escape(ph), capture)
    first = pattern.find(capture)
    head = pattern[:first + len(capture)]
    tail = pattern[first + len(capture):]
    pattern = head + tail.replace(capture, "(?P=slug)")
    m = re.fullmatch(pattern, deployed_text, re.S)
    return m.group("slug") if m else None

def backup_existing(rel, deployed):
    # Preserve whatever is about to be overwritten (regular file
    # content; symlink target recorded as text) under backups/,
    # mode 600, so a wrong heal is always recoverable.
    if not parent_contained("workspace/memory-tools/backups/x"):
        raise OSError("backup parent is symlinked/not contained")
    bdir = os.path.join(home, "workspace/memory-tools/backups")
    os.makedirs(bdir, mode=0o700, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]+", "__", rel)
    name = f"self-heal-{safe}.{time.strftime('%Y%m%d-%H%M%S')}.bak"
    path = os.path.join(bdir, name)
    lst = os.lstat(deployed)
    if stat.S_ISLNK(lst.st_mode):
        data = f"symlink -> {os.readlink(deployed)}\n".encode()
    elif stat.S_ISREG(lst.st_mode):
        # Bounded fd read: FIFO/dir/device never opened (a FIFO
        # backup open blocked the poll until the limiter killed
        # it, every minute).
        data = _read_bounded(deployed, 8 * 1024 * 1024)
    else:
        raise OSError("deployed is not a regular file/symlink; "
                      "refusing to back up FIFO/dir/device")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return name

for rel, repo_rel, required, readonly in pairs:
    deployed = os.path.join(home, rel)
    canonical = os.path.join(repo, repo_rel)
    exists = os.path.lexists(deployed)
    if not parent_contained(rel):
        # Never write/chmod through a symlinked parent: the bytes
        # would land outside the lexical home path.
        skipped.append(rel)
        warnings.append(f"{rel}: parent directory symlinked or not "
                      "contained under home; skipped")
        continue
    if time.monotonic() > _deadline:
        errors.append("self-heal deadline exceeded; remaining "
                      "files retry next minute")
        break
    if exists:
        try:
            _lst = os.lstat(deployed)
        except OSError as e:
            skipped.append(rel); errors.append(f"{rel}: {e}")
            continue
        if not (stat.S_ISREG(_lst.st_mode)
                or stat.S_ISLNK(_lst.st_mode)):
            # FIFO/socket/device/directory at a deployed path:
            # never open (blocks), never replace blindly; report
            # and skip so the rest still heal.
            skipped.append(rel)
            warnings.append(f"{rel}: deployed path is not a regular "
                          "file/symlink (FIFO/dir/device); skipped")
            continue
    if not exists and not required:
        continue
    if not os.path.isfile(canonical) or not canonical_contained(canonical):
        if required and not exists:
            skipped.append(rel)
            warnings.append(f"{rel}: deployed missing and repo source absent")
        elif readonly and exists and not os.path.islink(deployed) \
                and os.path.isfile(deployed):
            # No clone: content unverifiable, mode still healed.
            # Per-file try: one file's stat/chmod failure must not
            # abort mode repair (or content heal) for the rest.
            try:
                if (os.stat(deployed).st_mode & 0o777) != 0o444:
                    if not dry:
                        os.chmod(deployed, 0o444)
                    healed.append(rel)
            except Exception as e:
                errors.append(f"{rel}: {e}")
        continue
    try:
        try:
            canon = _read_bounded(canonical, 8 * 1024 * 1024)
        except Exception:
            skipped.append(rel)
            warnings.append(f"{rel}: repo source non-regular/"
                            "oversize; skipped")
            continue
        blob = head_blob(repo_rel)
        if blob is False or (blob is not None and blob != canon):
            # Dirty/unproven working tree: uncommitted bytes must
            # never overwrite the deployment. Mode-only repair
            # still applies to a regular deployed file.
            skipped.append(rel)
            warnings.append(f"{rel}: repo working tree dirty or HEAD "
                          "blob unproven; content self-heal skipped")
            if readonly and exists and not os.path.islink(deployed) \
                    and os.path.isfile(deployed) \
                    and (os.stat(deployed).st_mode & 0o777) != 0o444:
                if not dry:
                    os.chmod(deployed, 0o444)
                healed.append(rel)
            continue
        is_skill = repo_rel == "skills/memory-management/SKILL.md"
        slug = None
        differs = True
        mode = None
        if exists and not os.path.islink(deployed) and os.path.isfile(deployed):
            mode = os.stat(deployed).st_mode & 0o777
            try:
                current = _read_bounded(deployed, 8 * 1024 * 1024)
            except Exception:
                current = b"x" * (8 * 1024 * 1024 + 1)
            if len(current) > 8 * 1024 * 1024:
                skipped.append(rel)
                warnings.append(f"{rel}: deployed file oversize; skipped")
                continue
            if is_skill:
                slug = skill_slug_match(
                    current.decode("utf8", "replace"),
                    canon.decode("utf8", "replace"))
                differs = slug is None
                if differs:
                    # Preserve the deployed slug if one is present.
                    m = re.search(rb"memory-manager|[\w-]+(?=/|\"|'|\s|$)",
                                  current)
                    slug = None
            else:
                differs = digest_bytes(current) != digest_bytes(canon)
        target_mode = 0o444 if readonly else (mode or 0o644)
        if exists and not differs and (not readonly or mode == 0o444):
            continue
        if differs and not guard_ok:
            skipped.append(rel)
            # Mode-only repair still applies to a regular file.
            if readonly and exists and not os.path.islink(deployed) \
                    and os.path.isfile(deployed) and mode != 0o444:
                if not dry:
                    os.chmod(deployed, 0o444)
                healed.append(rel)
            continue
        if dry:
            healed.append(rel)
            continue
        data = canon
        if is_skill:
            # Re-apply deployed slug: extract from current file by
            # aligning placeholder positions is overkill; reuse a
            # slug-shaped token that appears where canonical has
            # the placeholder context, else default memory-manager.
            chosen = space_slug
            if exists and not os.path.islink(deployed):
                try:
                    cur = _read_bounded(
                        deployed, 8 * 1024 * 1024).decode(
                            "utf8", "replace")
                    cand = re.findall(r"ts-spaces/([\w-]+)/", cur)
                    if cand and len(set(cand)) == 1:
                        chosen = cand[0]
                except Exception:
                    pass
            data = canon.replace(b"<your-space-slug>",
                                 chosen.encode())
        if exists:
            backup_existing(rel, deployed)
        parent = os.path.dirname(deployed)
        os.makedirs(parent, mode=0o700, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=parent, prefix=".self-heal-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.chmod(tmp, target_mode)
            with open(tmp, "rb") as f:
                if f.read() != data:
                    raise OSError("self-heal temp byte check failed")
            os.replace(tmp, deployed)  # replaces symlink itself
            with open(deployed, "rb") as f:
                if f.read() != data:
                    raise OSError("self-heal read-back byte check failed")
            if (os.stat(deployed).st_mode & 0o777) != target_mode:
                raise OSError("self-heal read-back mode check failed")
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        healed.append(rel)
    except Exception as e:
        # Per-file isolation: one bad file never blocks the rest.
        errors.append(f"{rel}: {e}")
if skipped and guard_reason:
    warnings.append(guard_reason)
if globals().get("_git_timed_out"):
    errors.append("git timed out during self-heal version "
                  "checks; retry next minute")
print(json.dumps({"healed": healed, "errors": errors,
                  "warnings": warnings, "skipped": skipped}))
PYEOF
)"
  healed="$(printf '%s' "$result" | jq -r '.healed | length' 2>/dev/null || echo 0)"
  case "$healed" in ''|*[!0-9]*) healed=0 ;; esac
  if [ "$healed" -gt 0 ]; then
    log "deployed scripts self-healed repo->deployed" "$result" || true
  fi
  if printf '%s' "$result" | jq -e '(.errors | length) > 0' >/dev/null 2>&1; then
    # True heal failures: log once per distinct error set per
    # day (this hook polls every minute), independently of
    # any files that did heal in the same pass.
    dedup_log_once "$LAST_SELFHEAL_ERROR_FILE" \
      "selfheal-errors:$result" \
      "deployed script self-heal failed (retry next minute)" "$result"
  elif [ "$healed" -eq 0 ] \
      && printf '%s' "$result" | jq -e '((.warnings // []) | length) > 0 or (.skipped | length) > 0' >/dev/null 2>&1; then
    # Degraded/operator state (stamp repoDir escape, version
    # guard, dirty tree, symlinked parent): skipping is the
    # correct outcome, not a heal failure. Log it as skipped,
    # and only when the warning set changes or once a day —
    # the same permanent state must not log every minute.
    dedup_log_once "$LAST_SELFHEAL_SKIP_FILE" \
      "selfheal-skipped:$(printf '%s' "$result" | jq -c '{warnings:(.warnings // []),skipped}' 2>/dev/null)" \
      "deployed script self-heal skipped (degraded state, retry next minute)" \
      "$result"
  fi
  return 0
}

# Neither step may block the pending-push wake below: a
# collect/self-heal failure is dedup-logged and the mirror
# logic still runs this minute.
if ! self_heal_scripts; then
  collect_log_once "self-heal-scripts-exit" \
    "deployed script self-heal crashed (retry next minute)" \
    '{"selfHealCrashed":true}' || true
fi
if ! check_memory_changes; then
  collect_log_once "check-memory-changes-exit" \
    "memory change collect crashed (retry next minute)" \
    '{"collectCrashed":true}' || true
fi

if [ ! -f "$MIRROR" ]; then
  self_heal "missing"
fi

# Bounded, strict mirror parse: a planted multi-GB mirror, a
# symlink/FIFO mirror, unbounded/duplicate/non-int ids, a
# count/ids mismatch, or a future updatedAt (mirror would look
# fresh forever and never self-heal) are all "invalid" and
# route to the once-a-day self-heal wake instead of being
# trusted by the minute poll.
PARSED="$(python3 -I -c '
import json, os, stat, sys, time
from datetime import datetime, timezone
def invalid():
    print(json.dumps({"count": 0, "ids": [], "invalid": True}))
    sys.exit(0)
try:
    fd = os.open(sys.argv[1], os.O_RDONLY
                 | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1 \
                or st.st_size > 1024 * 1024:
            invalid()
        raw = b""
        while len(raw) <= 1024 * 1024:
            chunk = os.read(fd, 262144)
            if not chunk:
                break
            raw += chunk
        if len(raw) > 1024 * 1024:
            invalid()
    finally:
        os.close(fd)
    data = json.loads(raw.decode("utf8"))
    if not isinstance(data, dict):
        invalid()
    ids = data.get("ids")
    count = data.get("count")
    if not isinstance(ids, list) or len(ids) > 10000 \
            or not all(isinstance(i, int)
                       and not isinstance(i, bool)
                       and 0 < i <= 9007199254740991
                       for i in ids) \
            or len(set(ids)) != len(ids) \
            or not isinstance(count, int) \
            or isinstance(count, bool) or count != len(ids):
        invalid()
    updated = data.get("updatedAt") or ""
    updated_epoch = 0
    if updated:
        if not isinstance(updated, str) or len(updated) > 64:
            invalid()
        parsed = datetime.fromisoformat(
            updated.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        if parsed.timestamp() > time.time() + 300:
            invalid()
        updated_epoch = int(parsed.timestamp())
    set_at = data.get("setAt")
    if set_at is not None:
        if not isinstance(set_at, str) or len(set_at) > 64:
            invalid()
        parsed = datetime.fromisoformat(
            set_at.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        if parsed.timestamp() > time.time() + 86400:
            invalid()
    print(json.dumps({"count": count, "ids": ids,
                      "updatedAt": updated,
                      "updatedEpoch": updated_epoch}))
except SystemExit:
    raise
except Exception:
    invalid()
' "$MIRROR")" || PARSED='{"count":0,"ids":[],"invalid":true}'
COUNT="$(printf '%s' "$PARSED" | jq -r '.count // 0' 2>/dev/null || echo 0)"
case "$COUNT" in ''|*[!0-9]*) COUNT=0 ;; esac
IDS_JSON="$(printf '%s' "$PARSED" | jq -c 'if (.ids | type) == "array" then .ids else [] end' 2>/dev/null || echo '[]')"
INVALID="$(printf '%s' "$PARSED" | jq -r '.invalid // false' 2>/dev/null || echo true)"
UPDATED_EPOCH="$(printf '%s' "$PARSED" | jq -r '.updatedEpoch // 0' 2>/dev/null || echo 0)"
case "$UPDATED_EPOCH" in ''|*[!0-9]*) UPDATED_EPOCH=0 ;; esac

if [ "$INVALID" = "true" ]; then
  self_heal "invalid"
fi

# Mirror freshness applies to non-empty mirrors too: a stale
# non-empty mirror means the server-side sync is broken and
# the queued ids may already be pushed/gone — re-waking every
# 10 minutes forever never fixes it. Route it to the
# once-a-day self-heal re-sync (carrying count/ids) instead.
# Old mirrors without updatedAt fall back to file mtime.
# updatedEpoch comes from the mirror parser itself (no GNU
# date -d dependency); old mirrors without updatedAt fall
# back to file mtime via python (no GNU stat either).
MIRROR_EPOCH="$UPDATED_EPOCH"
if [ "$MIRROR_EPOCH" -le 0 ]; then
  MIRROR_EPOCH="$(python3 -I -c 'import os, sys
print(int(os.path.getmtime(sys.argv[1])))' "$MIRROR" 2>/dev/null || echo 0)"
  case "$MIRROR_EPOCH" in ''|*[!0-9]*) MIRROR_EPOCH=0 ;; esac
fi
if [ "$MIRROR_EPOCH" -gt $((NOW_EPOCH + 300)) ]; then
  # Future stamp/mtime: the mirror would look fresh forever.
  self_heal "future" "$COUNT" "$IDS_JSON"
fi
if [ "$MIRROR_EPOCH" -gt 0 ] && [ $((NOW_EPOCH - MIRROR_EPOCH)) -gt 86400 ]; then
  self_heal "stale" "$COUNT" "$IDS_JSON"
fi
if [ "$COUNT" -le 0 ]; then
  silent "no pending pushes" "$PARSED"
  exit 0
fi

NOW="$(date +%s)"
SHOULD_WAKE=1
if [ -f "$LAST_WAKE_FILE" ]; then
  PREV_IDS="$(jq -c '.ids // []' "$LAST_WAKE_FILE" 2>/dev/null || echo '[]')"
  PREV_AT="$(jq -r '.at // 0' "$LAST_WAKE_FILE" 2>/dev/null || echo 0)"
  case "$PREV_AT" in ''|*[!0-9]*) PREV_AT=0 ;; esac
  # A future at (corrupt/planted, e.g. 9999999999) is invalid
  # and must not suppress the pending wake indefinitely.
  if [ "${#PREV_AT}" -gt 10 ] || [ "$PREV_AT" -gt $((NOW + 300)) ]; then
    PREV_AT=0
  fi
  if [ "$PREV_IDS" = "$IDS_JSON" ] && [ "$PREV_AT" -gt 0 ] \
      && [ $((NOW - PREV_AT)) -lt 600 ]; then
    SHOULD_WAKE=0
  fi
fi

if [ "$SHOULD_WAKE" = "1" ]; then
  log "pending pushes waiting" "$PARSED" || true
  # Arm the 10-minute throttle record before wake (EXIT trap);
  # a failed wake disarms and retries next minute.
  WAKE_RECORD_FN=record_pending_wake
  WAKE_RECORD_ARGS=("$IDS_JSON" "$NOW")
  wake "memory pending pushes waiting" "$PARSED" || { WAKE_RECORD_FN=""; log "pending pushes wake failed (will retry next minute)" "$PARSED" || true; }
else
  silent "pending pushes already woken within 10 minutes" "$PARSED"
fi
