#!/usr/bin/env bash
set -euo pipefail
if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -f "$HATCH_HOOK_RUNTIME" ]; then
  echo "fail: HATCH_HOOK_RUNTIME missing or unreadable" >&2
  exit 2
fi
source "$HATCH_HOOK_RUNTIME"
HOOK_ID="memory-architecture-audit"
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
ensure_state_dir "$DRY"
LAST_SCAN_FILE="$STATE_DIR/memory-architecture-audit-last-scan-date"
LAST_WAKE_FILE="$STATE_DIR/memory-architecture-audit-last-wake.json"
# Both legacy names were shared with other hooks: ambiguous in
# the shared state dir, migrate only from a per-hook dir.
migrate_legacy_state_file "$LAST_SCAN_FILE" "$STATE_DIR/last-scan-date" 1
migrate_legacy_state_file "$LAST_WAKE_FILE" "$STATE_DIR/last-wake.json" 1
acquire_hook_lock

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE" 2>/dev/null)" = "$TODAY" ]; then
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

WARNINGS_JSON="$(printf '%s\n' "$OUTPUT" | python3 -I -c '
import json, sys
lines = [l.strip()[2:] for l in sys.stdin if l.strip().startswith("- ")]
print(json.dumps(lines, ensure_ascii=False))
')"
COUNT="$(printf '%s' "$WARNINGS_JSON" | jq 'length' 2>/dev/null || echo 0)"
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
  log "daily audit execution failed" "$PAYLOAD" || true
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
  log "daily audit degraded" "{\"date\":\"$TODAY\",\"status\":\"degraded\",\"degraded\":true,\"warnings\":0}" || true
  silent "memory architecture audit degraded" "{\"date\":\"$TODAY\",\"warnings\":0,\"degraded\":true,\"status\":\"degraded\"}"
  exit 0
fi

if [ "$STATUS" -eq 0 ]; then
  if [ "$DRY" != "1" ]; then
    write_state_file "$LAST_SCAN_FILE" "$TODAY" || true
  fi
  log "daily audit clean" "{\"date\":\"$TODAY\",\"status\":\"ok\"}" || true
  silent "memory architecture audit clean" "{\"date\":\"$TODAY\",\"warnings\":0}"
  exit 0
fi

HASH="$(printf '%s' "$WARNINGS_JSON" | python3 -I -c '
import hashlib, sys
print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())
')"
log "daily audit warnings" "{\"date\":\"$TODAY\",\"warnings\":$COUNT,\"hash\":\"$HASH\"}" || true

# Wake on new/changed warnings; repeat at most every 7 days if unchanged.
SHOULD_WAKE=1
if [ -f "$LAST_WAKE_FILE" ]; then
  PREV_HASH="$(jq -r '.hash // ""' "$LAST_WAKE_FILE" 2>/dev/null || echo "")"
  PREV_DATE="$(jq -r '.date // ""' "$LAST_WAKE_FILE" 2>/dev/null || echo "")"
  if [ "$PREV_HASH" = "$HASH" ] && [ -n "$PREV_DATE" ]; then
    DAYS="$(python3 -I -c "
import sys
from datetime import date
try:
    print((date.fromisoformat(sys.argv[1]) - date.fromisoformat(sys.argv[2])).days)
except ValueError:
    print(999)
" "$TODAY" "$PREV_DATE")"
    case "$DAYS" in ''|*[!0-9-]*) DAYS=999 ;; esac
    # A future last-wake date (corrupt/planted) yields negative
    # DAYS and would suppress warnings indefinitely: invalid.
    if [ "$DAYS" -ge 0 ] && [ "$DAYS" -lt 7 ]; then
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
