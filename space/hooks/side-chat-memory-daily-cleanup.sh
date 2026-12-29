#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
HOOK_ID="side-chat-memory-daily-cleanup"
# Dependency-missing wake/log is deduped for 24h per tool: the
# per-minute poll must not re-wake/re-log every minute for the
# same missing binary. The dedup record lives in the (shared)
# state dir under a hook-namespaced name; it is written before
# wake (wake exits on success) and removed if wake fails, so a
# failed wake still retries. A future/garbage timestamp never
# suppresses. If the state dir is unusable we still wake.
for tool in date jq python3; do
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
# Internal budgets under the registered script_timeout_secs (300):
# scan 180 + evidence cleanup 60, so a hung/poisoned input ends as
# a reported failure, never a silent platform kill.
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

# Side-chat no-memory daily cleanup backstop (side-chat-no-memory:v1).
# Polls hourly, formally scans once per Asia/Shanghai calendar day.
# Silent + zero AI when clean; wakes an agent only on new candidates.
# Candidates carry type/file/line/hash only, never line content.
#
# Authorization is NOT judged from inline wording anymore (a line
# claiming "已授权" proves nothing): a marker line is excluded only
# when it hits the shared restriction whitelist
# (~/workspace/memory-tools/restriction-whitelist.json), the
# authorized-hashes file, or the pre-existing baseline. Whitelist
# matching mirrors the server exactly (actions.ts restrictionHash:
# cyrb53 two seeds over "~/<rel>\n<whitespace-collapsed trimmed
# line>", UTF-16 code units), plus snippet comparison on the full
# untruncated line. Prefix compatibility exists ONLY for old-format
# records whose snippet was truncated at exactly 500 UTF-16 units
# (the pre-fix slice(0, 500)); see whitelist_hit for the exact
# length/boundary conditions — a new entry that merely shares a
# prefix with a whitelisted line is still a candidate.
# Excluded whitelist hits are counted as excluded_whitelist in every
# log payload.
# Poison tolerance: one unreadable/oversize/non-regular/symlink-
# escaping file, a corrupt/oversize whitelist, or a huge tree must
# never crash or hang the whole scan — the offending file becomes
# a scan_error candidate (type/file only) and the rest still
# scans. Candidate cap: rule_missing and scan_errors are retained
# first (a flood of memory_entry candidates can crowd out
# neither the "AGENTS.md rule section lost" signal nor the
# "part of the tree could not be scanned" signal), the
# over-limit remainder is counted (truncated/dropped_candidates
# in every log/wake/baseline payload, plus a scan_truncated
# candidate), never silently dropped. The wake payload also
# carries rule_ok alongside the candidates. Dry-run writes nothing: candidates travel on stdout, no
# candidates file, no baseline/scan-date/state-dir creation.
# Evidence logs (~/memory/evidence-*.md) are never scanned: they are
# script-written流水 quoting past reports (which legitimately mention
# side chats), not memory entries — scanning them would wake the
# owner over his own evidence trail. They are also excluded from the
# baseline, so no stale hashes linger.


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

record_cleanup_fail_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_FAIL_WAKE_FILE" "$TODAY" || true
  fi
}
record_cleanup_scan_wake() {
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
}
TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/side-chat-memory-daily-cleanup}"
DRY_EARLY="${HATCH_HOOK_DRY_RUN:-0}"
ensure_state_dir "$DRY_EARLY"
LAST_SCAN_FILE="$STATE_DIR/side-chat-memory-daily-cleanup-last-scan-date"
BASELINE_FILE="$STATE_DIR/side-chat-memory-daily-cleanup-baseline-hashes.txt"
LAST_FAIL_WAKE_FILE="$STATE_DIR/side-chat-memory-daily-cleanup-last-failure-wake-date"
# last-scan-date was shared with the audit hook: ambiguous in
# the shared dir. The baseline is unique to this hook and must
# migrate, or the first scan would re-baseline and swallow
# candidates that were never reviewed.
migrate_legacy_state_file "$LAST_SCAN_FILE" "$STATE_DIR/last-scan-date" 1
migrate_legacy_state_file "$BASELINE_FILE" "$STATE_DIR/baseline-hashes.txt" 0
migrate_legacy_state_file "$LAST_FAIL_WAKE_FILE" "$STATE_DIR/last-failure-wake-date" 0
acquire_hook_lock
AUTH_FILE="$HOME/workspace/side-chat-memory-guard/authorized-hashes.txt"
WHITELIST_FILE="$HOME/workspace/memory-tools/restriction-whitelist.json"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE" 2>/dev/null)" = "$TODAY" ]; then
    silent "already scanned today" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
  if [ "$NOW_HM" -lt 0030 ]; then
    silent "before daily scan window" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
fi

BASELINE_EXISTS=0
[ -f "$BASELINE_FILE" ] && BASELINE_EXISTS=1

set +e
CANDIDATES_JSON="$(run_limited 180 python3 -I - "$BASELINE_FILE" "$AUTH_FILE" "$WHITELIST_FILE" <<'PYEOF'
import hashlib, json, os, pathlib, re, stat, struct, sys, unicodedata

# --- Server restrictionHash mirror (actions.ts) ---
# normalized = "<path with ~/>\n<text.trim().replace(/\s+/g, ' ')>",
# hashed with cyrb53 under seeds 0 and 1 over UTF-16 code units
# (JS charCodeAt / Math.imul semantics). JS \s and trim() use the
# WhiteSpace + LineTerminator set below, which differs slightly from
# Python's str.split() whitespace, so it is spelled out explicitly.
_JS_WS = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005" \
         "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_JS_WS_RUN = re.compile("[" + re.escape(_JS_WS) + "]+")


def normalize_text(text):
    """JS text.trim().replace(/\\s+/g, " ")."""
    return _JS_WS_RUN.sub(" ", text.strip(_JS_WS))


def is_evidence_rel(rel):
    """memory/evidence-<prefix>.md, JS charset exactly
    ([\\p{L}\\p{N}\\p{M}_-]: letters, numbers, combining marks,
    "_" and "-"). Python [\\w-] excludes combining marks
    (category M), so a decomposed-accent evidence name would be
    excluded from the JS restriction scan but scanned here;
    category checks give exact parity. Keep in sync with
    collect_memory_snapshot.py / apply_write_queue.py /
    evidence_log.py."""
    if not rel.startswith("memory/evidence-") \
            or not rel.endswith(".md"):
        return False
    prefix = rel[len("memory/evidence-"):-len(".md")]
    return bool(prefix) and all(
        c in "_-" or unicodedata.category(c)[0] in "LNM"
        for c in prefix)


def _utf16_units(text):
    raw = text.encode("utf-16-be", "surrogatepass")
    return struct.unpack(">%dH" % (len(raw) // 2), raw) if raw else ()


def _imul(a, b):
    return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF


def restriction_hash(path, text):
    """Identical to actions.ts restrictionHash(path, text).

    path must carry the "~/" prefix exactly as the server passes it
    (snapshot file paths are "~/<rel>"); text is normalized inside.
    """
    normalized = path + "\n" + normalize_text(text)
    units = _utf16_units(normalized)

    def cyrb(seed):
        h1 = (0xDEADBEEF ^ seed) & 0xFFFFFFFF
        h2 = (0x41C6CE57 ^ seed) & 0xFFFFFFFF
        for ch in units:
            h1 = _imul(h1 ^ ch, 2654435761)
            h2 = _imul(h2 ^ ch, 1597334677)
        h1 = _imul(h1 ^ (h1 >> 16), 2246822507) ^ _imul(h2 ^ (h2 >> 13), 3266489909)
        h2 = _imul(h2 ^ (h2 >> 16), 2246822507) ^ _imul(h1 ^ (h1 >> 13), 3266489909)
        return "%08x%08x" % (h2 & 0xFFFFFFFF, h1 & 0xFFFFFFFF)

    return cyrb(0) + cyrb(1)


def utf16_slice(text, limit):
    """JS text.slice(0, limit) — by UTF-16 code units, possibly
    splitting a surrogate pair exactly like the server does."""
    units = _utf16_units(text)[:limit]
    raw = struct.pack(">%dH" % len(units), *units) if units else b""
    return raw.decode("utf-16-be", "surrogatepass")


# Old-format whitelist records stored snippet = line.trim().slice(0, 500)
# (JS UTF-16 units); the current server stores the full line. A snippet
# of exactly 500 UTF-16 units is therefore the truncation signature:
# shorter was never truncated, longer is a new full-line record. Only
# such records may prefix-match, and only under the boundary conditions
# in whitelist_hit, so a NEW entry that shares a long prefix with a
# whitelisted line is not silently excluded.
_OLD_SNIPPET_CAP_UNITS = 500
# A snippet ending at a natural boundary looks like a complete entry
# with more text appended after it, not a mid-flow truncation cut.
_SNIPPET_BOUNDARY_END = "。；;.!！?？）)】」』…"


def whitelist_hit(rel, text, wl_hashes, wl_by_path):
    """True when a memory line is on the shared restriction whitelist.

    Hash path: full untruncated line first; the server scan currently
    hashes line.trim().slice(0, 2000), so that truncated form is also
    accepted for long lines until the server stops truncating.
    Snippet path: normalized full line equals the normalized snippet,
    or the old-format truncated-snippet prefix case, which requires
    ALL of:
      - raw snippet is exactly 500 UTF-16 units (the old slice cap;
        any other length is a complete snippet, equality only);
      - normalized snippet is still >=400 chars (whitespace
        collapsing did not shrink the evidence away);
      - normalized line is strictly longer and starts with the
        normalized snippet;
      - boundary: the snippet does not end at a natural boundary
        (sentence punctuation / closing bracket) and the remainder
        does not start with a space — both shapes mean "complete
        entry + appended text", i.e. a different, new entry.
    Anything failing these stays a candidate (fail-safe: wake and
    let the owner re-confirm rather than silently exclude).
    """
    path = "~/" + rel
    if restriction_hash(path, text) in wl_hashes:
        return True
    trimmed = text.strip(_JS_WS)
    if len(_utf16_units(trimmed)) > 2000 and \
            restriction_hash(path, utf16_slice(trimmed, 2000)) in wl_hashes:
        return True
    normalized = normalize_text(text)
    for raw_snippet, snippet in wl_by_path.get(rel, ()):
        if normalized == snippet:
            return True
        if len(_utf16_units(raw_snippet)) != _OLD_SNIPPET_CAP_UNITS:
            continue
        if len(snippet) < 400 or len(normalized) <= len(snippet):
            continue
        if not normalized.startswith(snippet):
            continue
        remainder = normalized[len(snippet):]
        if snippet[-1] in _SNIPPET_BOUNDARY_END:
            continue
        if remainder[:1] in (" ", "\t"):
            continue
        return True
    return False


MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_LIST_BYTES = 4 * 1024 * 1024
MAX_FILES = 20000
MAX_CANDIDATES = 1000
# Aggregate bounds: per-file caps alone allowed 20000 files x
# 8MB of scanning and an unbounded all_hashes list/output/
# baseline (one hash per marker line). Past these budgets the
# scan reports truncation instead of growing without limit.
MAX_SCAN_BYTES = 64 * 1024 * 1024
MAX_ALL_HASHES = 100000
MAX_KNOWN_HASHES = 200000


def main(argv):
    baseline_file, auth_file, whitelist_file = \
        map(pathlib.Path, argv[1:4])
    home = pathlib.Path.home()
    home_real = home.resolve()
    scan_errors = []
    scan_error_total = [0]  # incl. errors beyond the stored cap
    root_scan_error = [False]  # a whole root tree was unscanned

    def scan_error(rel, root=False):
        if root:
            root_scan_error[0] = True
        scan_error_total[0] += 1
        if len(scan_errors) < MAX_CANDIDATES:
            scan_errors.append({"type": "scan_error", "file": rel,
                                "line": 0, "hash": "scan_error"})

    def read_capped(f, cap):
        # Fd-pinned: symlink/FIFO/hardlink swapped in after an
        # lstat is never followed or blocked on.
        try:
            fd = os.open(f, os.O_RDONLY
                         | getattr(os, "O_NOFOLLOW", 0)
                         | getattr(os, "O_NONBLOCK", 0))
        except OSError:
            return None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1 \
                    or st.st_size > cap:
                return None
            chunks, total = [], 0
            while total <= cap:
                chunk = os.read(fd, min(262144, cap + 1 - total))
                if not chunk:
                    break
                chunks.append(chunk); total += len(chunk)
            data = b"".join(chunks)
            return data if len(data) <= cap else None
        except OSError:
            return None
        finally:
            os.close(fd)

    known = set()
    for f in (baseline_file, auth_file):
        if not os.path.lexists(f):
            continue
        data = read_capped(f, MAX_LIST_BYTES)
        if data is None:
            scan_error(str(f))
            continue
        for line in data.decode("utf8", "ignore").splitlines():
            line = line.strip()
            if line and len(line) <= 128 \
                    and len(known) < MAX_KNOWN_HASHES:
                known.add(line)

    # Shared restriction whitelist: entries {hash,path,line,snippet}.
    # Strict type validation: a whitelist that is a list, whose
    # hashes is a string (iterating chars!), entries not a list,
    # or entries with non-string/oversize fields is corrupt as a
    # whole — exclude nothing and scan_error, never partially
    # trust it and never crash the scan (wl.get on a list used
    # to AttributeError past the except clause).
    wl_hashes, wl_by_path = set(), {}
    wl_data = None
    try:
        wl_data = read_capped(whitelist_file, MAX_LIST_BYTES)
        if wl_data is None and os.path.lexists(whitelist_file):
            scan_error(str(whitelist_file))
            raise ValueError("whitelist unreadable/oversize")
        wl = json.loads(wl_data.decode("utf8")) if wl_data else {}
        if not isinstance(wl, dict):
            raise ValueError("whitelist is not an object")
        hashes = wl.get("hashes", [])
        entries = wl.get("entries", [])
        if hashes is None:
            hashes = []
        if entries is None:
            entries = []
        if not isinstance(hashes, list) or len(hashes) > 10000 \
                or not all(isinstance(h, str) and h
                           and len(h) <= 128 for h in hashes):
            raise ValueError("whitelist hashes malformed")
        if not isinstance(entries, list) or len(entries) > 10000:
            raise ValueError("whitelist entries malformed")
        count = wl.get("count")
        if count is not None and (isinstance(count, bool)
                or not isinstance(count, int) or count < 0
                or (entries and count != len(entries))):
            raise ValueError("whitelist count malformed")
        parsed_hashes = set(hashes)
        parsed_by_path = {}
        for e in entries:
            if not isinstance(e, dict):
                raise ValueError("whitelist entry not an object")
            ehash = e.get("hash")
            if ehash is not None:
                if not isinstance(ehash, str) or not ehash \
                        or len(ehash) > 128:
                    raise ValueError("whitelist entry hash bad")
                parsed_hashes.add(ehash)
            path = e.get("path", "")
            snippet = e.get("snippet", "")
            if not isinstance(path, str) or len(path) > 512 \
                    or not isinstance(snippet, str) \
                    or len(snippet) > 100000:
                raise ValueError("whitelist entry path/snippet bad")
            if snippet:
                rel = path[2:] if path.startswith("~/") else path
                parsed_by_path.setdefault(rel, []).append(
                    (snippet, normalize_text(snippet)))
        wl_hashes, wl_by_path = parsed_hashes, parsed_by_path
    except (OSError, ValueError):
        # Missing/corrupt whitelist excludes nothing. A present
        # but malformed one is a scan_error (unreadable/oversize
        # already recorded one above; avoid double-counting by
        # only recording when the file was readable).
        if wl_data is not None:
            scan_error(str(whitelist_file))

    marker = re.compile(r"旁聊|旁路聊天|side[ -]?chat", re.I)
    candidates, all_hashes = [], []
    all_hash_set = set()
    hashes_dropped = [0]
    scan_bytes = [0]
    candidate_total = [0]  # incl. candidates beyond the stored cap
    excluded = [0]  # mutable counter for the closure

    def add_candidate(candidate):
        candidate_total[0] += 1
        if len(candidates) < MAX_CANDIDATES:
            candidates.append(candidate)

    def consider(kind, rel, line_no, text):
        # Baseline/authorized hash: unchanged legacy sha256 key, so
        # existing baseline files stay valid. It is NOT the whitelist
        # hash; whitelist matching uses restriction_hash above.
        h = hashlib.sha256(f"{rel}\n{text.strip()}".encode()).hexdigest()
        if kind == "memory_entry" and \
                whitelist_hit(rel, text, wl_hashes, wl_by_path):
            excluded[0] += 1
            return  # not a candidate, and not baselined either
        if h not in all_hash_set:
            if len(all_hashes) < MAX_ALL_HASHES:
                all_hash_set.add(h)
                all_hashes.append(h)
            else:
                hashes_dropped[0] += 1
        if h not in known:
            add_candidate({"type": kind, "file": rel, "line": line_no, "hash": h})

    def contained(f):
        try:
            f.resolve().relative_to(home_real)
            return True
        except (ValueError, OSError):
            return False

    def walk_md(root):
        out = []
        if not root.is_dir() or root.is_symlink():
            # A root that EXISTS but is a symlink / non-directory
            # (e.g. ~/memory -> elsewhere) is unscanned memory,
            # not an empty tree: report scan_error instead of
            # the old silent candidates:0. A genuinely missing
            # root (fresh install, side chat without memory/)
            # is not an error.
            if os.path.lexists(root):
                try:
                    rel = str(root.relative_to(home))
                except ValueError:
                    rel = str(root)
                scan_error(rel, root=True)
            return out
        for dirpath, dirs, names in os.walk(root):
            dirs[:] = sorted(
                d for d in dirs
                if not os.path.islink(os.path.join(dirpath, d)))
            for name in sorted(names):
                if name.endswith(".md"):
                    out.append(pathlib.Path(dirpath) / name)
                    if len(out) >= MAX_FILES:
                        scan_error(str(root))
                        return out
        return out

    files = [home / "MEMORY.md"] + walk_md(home / "memory")
    for f in files:
        if not os.path.lexists(f):
            continue
        try:
            rel = str(f.relative_to(home))
        except ValueError:
            continue
        if is_evidence_rel(rel):
            continue
        if not contained(f):
            scan_error(rel)
            continue
        if scan_bytes[0] > MAX_SCAN_BYTES:
            scan_error(rel)
            continue
        data = read_capped(f, MAX_FILE_BYTES)
        if data is None:
            scan_error(rel)
            continue
        scan_bytes[0] += len(data)
        text = data.decode("utf8", "ignore")
        for i, line in enumerate(text.splitlines(), 1):
            if re.match(r"\s+- (quote|claim|sources|supersedes):", line):
                continue
            if marker.search(line):
                consider("memory_entry", rel, i, line)

    sc = home / "side-chats"
    if os.path.lexists(sc) and (sc.is_symlink()
                                or not sc.is_dir()):
        # Existing but unscannable side-chats root: same
        # fail-closed scan_error as a symlinked ~/memory.
        scan_error("side-chats", root=True)
    if sc.is_dir() and not sc.is_symlink():
        seen_sc = set()
        try:
            chat_dirs = sorted(sc.iterdir())
            if len(chat_dirs) > 5000:
                scan_error("side-chats")
                chat_dirs = chat_dirs[:5000]
        except OSError:
            chat_dirs = []
            scan_error("side-chats")
        for pat_root in chat_dirs:
            if pat_root.is_symlink() or not pat_root.is_dir():
                continue
            cands = [pat_root / "MEMORY.md"] + walk_md(pat_root / "memory")
            for f in cands:
                if f in seen_sc or not os.path.lexists(f):
                    continue
                seen_sc.add(f)
                try:
                    st = os.lstat(f)
                    rel = str(f.relative_to(home))
                except (OSError, ValueError):
                    continue
                if not stat.S_ISREG(st.st_mode):
                    scan_error(rel)
                    continue
                if st.st_size > 0 and contained(f):
                    consider("side_chat_memory_file", rel, 0,
                             f"{rel}:{st.st_size}:{int(st.st_mtime)}")

    agents = home / "AGENTS.md"
    agents_data = read_capped(agents, MAX_FILE_BYTES)
    rule_ok = agents_data is not None and \
        b"side-chat-no-memory:v1" in agents_data
    # rule_missing is kept OUT of the capped candidates list:
    # appended at its end it was the first thing truncation
    # dropped, so a candidate flood silently swallowed the
    # "rule section lost" signal (and the wake payload carried
    # no rule_ok to say it either). It is retained with
    # priority, like scan_errors.
    rule_candidates = []
    if not rule_ok:
        rule_candidates.append(
            {"type": "rule_missing", "file": "AGENTS.md",
             "line": 0, "hash": "rule_missing"})
    # Truncation must never silently swallow rule_missing or
    # scan_errors: both are retained first (a flood of
    # memory_entry candidates cannot crowd out either signal),
    # the over-limit remainder is counted in
    # dropped_candidates, and one slot carries an explicit
    # scan_truncated candidate so the wake payload itself says
    # the list is incomplete.
    total = candidate_total[0] + len(rule_candidates) \
        + scan_error_total[0]
    truncated = total > MAX_CANDIDATES or hashes_dropped[0] > 0
    dropped = 0
    if truncated:
        # One slot carries the scan_truncated marker; the rest
        # of the cap keeps rule_missing, then scan_errors, then
        # ordinary candidates. keep_* are capped by what was
        # actually stored: when truncation is only from the
        # baseline-hash cap (total can be far below
        # MAX_CANDIDATES, e.g. every entry already baselined),
        # the uncapped budget arithmetic made dropped negative
        # and the old elif for that case was dead code, since
        # hashes_dropped already makes truncated true.
        keep_rule = len(rule_candidates)
        budget = max(0, MAX_CANDIDATES - 1 - keep_rule)
        keep_scan = min(len(scan_errors), budget)
        keep_other = min(len(candidates), budget - keep_scan)
        dropped = total - (keep_rule + keep_scan + keep_other) \
            + hashes_dropped[0]
        candidates = rule_candidates \
            + candidates[:keep_other] \
            + scan_errors[:keep_scan] \
            + [{"type": "scan_truncated", "file": "", "line": 0,
                "hash": "scan_truncated",
                "dropped_candidates": dropped}]
    else:
        candidates = candidates + rule_candidates + scan_errors

    print(json.dumps(
        {"candidates": candidates, "all_hashes": all_hashes, "rule_ok": rule_ok,
         "root_scan_error": root_scan_error[0],
         "excluded_whitelist": excluded[0],
         "truncated": truncated, "dropped_candidates": dropped},
        ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv)
PYEOF
)"
SCAN_STATUS=$?
set -e
if [ "$SCAN_STATUS" -ne 0 ] || ! printf '%s' "$CANDIDATES_JSON" | jq -e '.candidates' >/dev/null 2>&1; then
  # Whole-scan failure (timeout/crash): wake at most once per day
  # (record armed before wake, EXIT trap), never mark today
  # scanned so the hourly poll retries. Dry-run writes nothing.
  PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson status "$SCAN_STATUS" \
    '{date:$date,status:$status,error:"side-chat cleanup scan failed",execution_failed:true}')"
  log "side-chat cleanup scan failed" "$PAYLOAD"
  if [ "$DRY" != "1" ] && [ -f "$LAST_FAIL_WAKE_FILE" ] \
      && [ "$(cat "$LAST_FAIL_WAKE_FILE" 2>/dev/null)" = "$TODAY" ]; then
    silent "side-chat cleanup scan failed (already woken today, retrying hourly)" "$PAYLOAD"
  else
    WAKE_RECORD_FN=record_cleanup_fail_wake
    WAKE_RECORD_ARGS=()
    wake "side-chat memory cleanup scan failed" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "side-chat cleanup failure wake failed (will retry)" "$PAYLOAD" || true; }
  fi
  exit 0
fi

# Evidence-log expiry (pure script, zero AI): per-chat evidence
# files (~/memory/evidence-<chat>.md, written by evidence_log.py)
# older than 7 days are deleted here. Chat-existence comparison
# (deleted chat -> delete its evidence file sooner) needs the live
# chat list, which only Muse can see: when candidates wake Muse,
# it also runs evidence_log.py cleanup --keep-chat-ids <live ids>.
# Dry-run only reports. Failure is logged, never blocks the scan.
EVIDENCE_LOG="$HOME/workspace/memory-tools/evidence_log.py"
# Never execute an unverified deployed evidence_log.py (symlink /
# mode != 444 / hash drift): skip expiry, log the refusal.
if [ -e "$EVIDENCE_LOG" ] || [ -L "$EVIDENCE_LOG" ]; then
  if ! verify_deployed_script "$EVIDENCE_LOG" tools/evidence_log.py 2>/dev/null; then
    log "evidence log cleanup skipped (deployed script unverified)" "{\"date\":\"$TODAY\"}" || true
    EVIDENCE_LOG=""
  fi
fi
if [ -n "$EVIDENCE_LOG" ]; then
  EVIDENCE_ARGS="cleanup --days 7"
  [ "$DRY" = "1" ] && EVIDENCE_ARGS="$EVIDENCE_ARGS --dry-run"
  if EVIDENCE_OUT="$(run_verified_script 60 "$EVIDENCE_LOG" tools/evidence_log.py $EVIDENCE_ARGS 2>/dev/null)"; then
    EVIDENCE_DELETED="$(printf '%s' "$EVIDENCE_OUT" | jq '.deleted | length' 2>/dev/null || echo 0)"
    case "$EVIDENCE_DELETED" in ''|*[!0-9]*) EVIDENCE_DELETED=0 ;; esac
    log "evidence log cleanup" "{\"date\":\"$TODAY\",\"deleted\":$EVIDENCE_DELETED,\"dry_run\":$([ "$DRY" = "1" ] && echo true || echo false)}" || true
  else
    log "evidence log cleanup failed" "{\"date\":\"$TODAY\"}" || true
  fi
fi

COUNT="$(printf '%s' "$CANDIDATES_JSON" | jq '.candidates | length' 2>/dev/null || echo 0)"
case "$COUNT" in ''|*[!0-9]*) COUNT=0 ;; esac
ROOT_SCAN_ERROR="$(printf '%s' "$CANDIDATES_JSON" | jq -r '.root_scan_error // false' 2>/dev/null || echo false)"
case "$ROOT_SCAN_ERROR" in true|false) ;; *) ROOT_SCAN_ERROR=false ;; esac
RULE_OK="$(printf '%s' "$CANDIDATES_JSON" | jq -r '.rule_ok' 2>/dev/null || echo false)"
case "$RULE_OK" in true|false) ;; *) RULE_OK=false ;; esac
EXCLUDED="$(printf '%s' "$CANDIDATES_JSON" | jq -r '.excluded_whitelist // 0')"
case "$EXCLUDED" in ''|*[!0-9]*) EXCLUDED=0 ;; esac
TRUNCATED="$(printf '%s' "$CANDIDATES_JSON" | jq -r '.truncated // false')"
case "$TRUNCATED" in true|false) ;; *) TRUNCATED=false ;; esac
DROPPED="$(printf '%s' "$CANDIDATES_JSON" | jq -r '.dropped_candidates // 0')"
case "$DROPPED" in ''|*[!0-9]*) DROPPED=0 ;; esac

if [ "$BASELINE_EXISTS" = "0" ]; then
  # First scan with a root scan error (e.g. ~/memory is a
  # symlink): a whole tree was never scanned, so establishing a
  # baseline over the partial result would swallow the error
  # and mark today scanned. Report the scan_error candidates,
  # wake at most once per day, mark nothing scanned, and
  # retry hourly until the tree is scannable.
  if [ "$ROOT_SCAN_ERROR" = "true" ]; then
    PAYLOAD="$(printf '%s' "$CANDIDATES_JSON" | jq -c --arg date "$TODAY" --argjson excluded_whitelist "$EXCLUDED" --argjson rule_ok "$RULE_OK" \
      '{date:$date,candidates:.candidates,rule_ok:$rule_ok,excluded_whitelist:$excluded_whitelist,truncated:(.truncated // false),dropped_candidates:(.dropped_candidates // 0),baselineEstablished:false,error:"scan errors on first scan; baseline not established"}')"
    log "baseline not established (scan errors)" "$PAYLOAD" || true
    if [ "$DRY" != "1" ] && [ -f "$LAST_FAIL_WAKE_FILE" ] \
        && [ "$(cat "$LAST_FAIL_WAKE_FILE" 2>/dev/null)" = "$TODAY" ]; then
      silent "side-chat cleanup scan errors (already woken today, retrying hourly)" "$PAYLOAD"
    else
      WAKE_RECORD_FN=record_cleanup_fail_wake
      WAKE_RECORD_ARGS=()
      wake "side-chat memory cleanup scan errors (baseline not established)" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "side-chat cleanup failure wake failed (will retry)" "$PAYLOAD" || true; }
    fi
    exit 0
  fi
  # First scan: pre-existing entries are baselined, never retroactively deleted.
  _baseline_written=1
  if [ -d "$BASELINE_FILE" ] && [ ! -L "$BASELINE_FILE" ]; then
    _baseline_written=0
  elif [ "$DRY" != "1" ]; then
    # Baseline via tmp+rename in the state dir (a symlinked
    # baseline file is replaced, never followed/truncated; a
    # symlinked ancestor of the state dir refuses the write,
    # same chain check as write_state_file). A directory
    # target refuses too: mv into it would be a false success.
    _baseline_ok=1
    _cur="$STATE_DIR"
    _home_dir="${HOME%/}"
    while [ "$_cur" != "$_home_dir" ] && [ "$_cur" != "/" ] && [ "$_cur" != "." ]; do
      if [ -L "$_cur" ]; then _baseline_ok=0; break; fi
      _parent="$(dirname "$_cur")"
      [ "$_parent" = "$_cur" ] && break
      _cur="$_parent"
    done
    if [ "$_baseline_ok" = "1" ]; then
      _baseline_tmp="$(mktemp "$STATE_DIR/.side-chat-memory-daily-cleanup-baseline-XXXXXX" 2>/dev/null || echo "")"
      if [ -n "$_baseline_tmp" ] && printf '%s' "$CANDIDATES_JSON" | jq -r '.all_hashes[]' > "$_baseline_tmp"; then
        chmod 600 "$_baseline_tmp" 2>/dev/null || true
        if mv "$_baseline_tmp" "$BASELINE_FILE" 2>/dev/null \
            && [ -f "$BASELINE_FILE" ] && [ ! -L "$BASELINE_FILE" ]; then
          _baseline_written=1
        else
          _baseline_written=0
          rm -f "$_baseline_tmp" || true
        fi
      else
        _baseline_written=0
        [ -n "$_baseline_tmp" ] && rm -f "$_baseline_tmp" || true
      fi
    else
      _baseline_written=0
    fi
  fi
  if [ "$_baseline_written" != "1" ]; then
    # Baseline write failed (state dir symlink/full, target is
    # a directory): report a scan_error, wake at most once per
    # day, do NOT mark today scanned and do NOT claim the
    # baseline was established.
    PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson rule_ok "$RULE_OK" \
      --argjson excluded_whitelist "$EXCLUDED" \
      '{date:$date,candidates:[{type:"scan_error",file:"side-chat-memory-daily-cleanup-baseline-hashes.txt",line:0,hash:"scan_error"}],rule_ok:$rule_ok,excluded_whitelist:$excluded_whitelist,baselineEstablished:false,error:"baseline write failed; baseline not established"}')"
    log "baseline write failed" "$PAYLOAD" || true
    if [ "$DRY" != "1" ] && [ -f "$LAST_FAIL_WAKE_FILE" ] \
        && [ "$(cat "$LAST_FAIL_WAKE_FILE" 2>/dev/null)" = "$TODAY" ]; then
      silent "side-chat cleanup baseline write failed (already woken today, retrying hourly)" "$PAYLOAD"
    else
      WAKE_RECORD_FN=record_cleanup_fail_wake
      WAKE_RECORD_ARGS=()
      wake "side-chat memory cleanup baseline write failed" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "side-chat cleanup failure wake failed (will retry)" "$PAYLOAD" || true; }
    fi
    exit 0
  fi
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" \
      || log "side-chat cleanup last-scan state write failed" "{\"date\":\"$TODAY\"}" || true
  fi
  log "baseline established" "{\"date\":\"$TODAY\",\"baselined\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED,\"truncated\":$TRUNCATED,\"dropped_candidates\":$DROPPED}" || true
  silent "baseline established; pre-existing entries not retroactively cleaned" "{\"date\":\"$TODAY\",\"baselined_candidates\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED,\"truncated\":$TRUNCATED,\"dropped_candidates\":$DROPPED}"
  exit 0
fi

log "daily scan" "{\"date\":\"$TODAY\",\"candidates\":$COUNT,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED,\"truncated\":$TRUNCATED,\"dropped_candidates\":$DROPPED}" || true

if [ "$COUNT" -gt 0 ]; then
  # rule_ok rides the wake payload too (consumers read it from
  # the logged payload): without it a rule_missing wake — or
  # one where truncation was in play — never said the rule
  # section was lost.
  PAYLOAD="$(printf '%s' "$CANDIDATES_JSON" | jq -c --arg date "$TODAY" --argjson excluded_whitelist "$EXCLUDED" --argjson rule_ok "$RULE_OK" \
    '{date:$date,candidates:.candidates,rule_ok:$rule_ok,excluded_whitelist:$excluded_whitelist,truncated:(.truncated // false),dropped_candidates:(.dropped_candidates // 0)}')"
  # Arm scanned record before wake (EXIT trap); a failed wake
  # disarms and retries next hour instead of swallowing them.
  WAKE_RECORD_FN=record_cleanup_scan_wake
  WAKE_RECORD_ARGS=()
  wake "side-chat memory cleanup candidates found" "$PAYLOAD" || { WAKE_RECORD_FN=""; log "side-chat cleanup wake failed (will retry next poll)" "$PAYLOAD" || true; }
else
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
  silent "no unauthorized side-chat memory candidates" "{\"date\":\"$TODAY\",\"candidates\":0,\"rule_ok\":$RULE_OK,\"excluded_whitelist\":$EXCLUDED,\"truncated\":$TRUNCATED,\"dropped_candidates\":$DROPPED}"
fi
