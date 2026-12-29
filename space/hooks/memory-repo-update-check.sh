#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
HOOK_ID="memory-repo-update-check"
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
STATE="$STATE_DIR/memory-repo-update-check-state.json"
TODAY="$(TZ=Asia/Shanghai date +%F)"
DRY="${HATCH_HOOK_DRY_RUN:-0}"
ensure_state_dir "$DRY"
migrate_legacy_state_file "$STATE" "$STATE_DIR/state.json" 0
acquire_hook_lock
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
  # target truncated by the jq redirect. A symlinked ancestor
  # of the state dir (not just the dir itself) is refused
  # outright; HOME and above are the trusted boundary.
  local cur="$STATE_DIR" parent home_dir="${HOME%/}"
  while [ "$cur" != "$home_dir" ] && [ "$cur" != "/" ] && [ "$cur" != "." ]; do
    [ -L "$cur" ] && return 1
    parent="$(dirname "$cur")"
    [ "$parent" = "$cur" ] && break
    cur="$parent"
  done
  local tmp
  tmp="$(mktemp "$STATE_DIR/.${HOOK_ID:-hook}-state-XXXXXX")" || return 1
  if jq -n --arg date "$1" --arg notified "$2" \
       --argjson missing "$3" --argjson stamp_notified "$4" \
       --arg result "$5" \
       '{date:$date, notified_remote:$notified,
         missing_script_notified:($missing == 1),
         stamp_missing_notified:($stamp_notified == 1),
         last_result:$result}' > "$tmp"; then
    # mv into a directory target is a false success (tmp lands
    # inside it): refuse, then read back after the rename.
    if [ -d "$STATE" ] && [ ! -L "$STATE" ]; then
      rm -f "$tmp"; return 1
    fi
    if ! mv "$tmp" "$STATE"; then
      rm -f "$tmp"; return 1
    fi
    if [ ! -f "$STATE" ] || [ -L "$STATE" ] \
        || ! jq -e . "$STATE" >/dev/null 2>&1; then
      return 1
    fi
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
  log "daily repo update check" "$PAYLOAD" || true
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
log "daily repo update check" "$PAYLOAD" || true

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
