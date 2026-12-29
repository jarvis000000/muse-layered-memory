#!/usr/bin/env python3
"""Apply a batch of queued memory-management write ops (zero AI).

Interface:
    MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --batch <id>
                         [--ops file] [--dry-run] [--home DIR]
    (the flush token travels in the environment, never in argv,
    where any local process could read it from the process list)
Ops come from --ops file or stdin: a JSON list
    [{"opId": ..., "kind": ..., "summary": ..., "payloadJson": ...}]
(payloadJson may be a JSON string or an inline object; a top-level
{"ops": [...]} wrapper is also accepted.)

--batch/token semantics: this script does NOT verify that the batch
or token belongs to a real flush, and it never contacts the server.
Ownership is validated server-side: getWriteQueueBatch checks
batchId+token (12-minute expiry) before handing out the ops, and the
receipt action re-checks them before marking ops done. Here --batch
is only echoed into the receipt summary and the token (environment
variable MEMORY_WRITE_QUEUE_TOKEN, never argv) only has to be
non-empty, so the dispatch shape stays explicit and a missing token
fails fast instead of silently applying an unauthenticated batch.
The ops file handed over by the dispatcher must be created with
mktemp and chmod 600 (it can contain full file contents) and deleted
right after the run.

Threat model: anyone who can already run shell commands as the owner
on this machine is inside the trust boundary — they can read/write
the memory files directly, so this script's path/backup/receipt
guards are accident- and forgery-resistance for the queue channel,
not a defense against a local shell user. The token only binds a
receipt to its flush batch server-side; it is not a credential
against local processes, which is exactly why it must not sit in
argv or in a world-readable ops file.
Prints exactly one JSON receipt line:
    {"ok": bool, "summary": str,
     "results": [{"opId": ..., "ok": bool, "error": str, "note": str}],
     "audit": {"ran": bool, "ok": bool|null, "degraded": bool,
               "warnings": [str]}}
Exit 0 = all ops ok, 1 = some op failed, 2 = argument/IO error.

Safety contract (shared with the space server):
  - Paths are home-relative ("~/" prefix stripped). Absolute paths,
    NUL/control characters, ".." segments and any "./" or "//"
    normalization change are rejected. The realpath must stay inside
    the real home and outside secret paths (.ssh/.env/...), and must
    equal the lexical path (no symlink redirection).
  - Only inventoried memory files are writable. Executable scripts
    (hooks/scripts/*.sh, *.py tools) and their guard files
    (workspace/side-chat-memory-guard/README.md,
    authorized-hashes.txt) are read-only: collect/display only, never
    edited through the queue (owner decision, plan A; SCRIPT_EXTRA
    mirrors pathPolicy.ts).
  - Every overwrite/delete backs the original up first to
    ~/workspace/memory-tools/backups/ as
    <rel path with "/"->"__">.<YYYYMMDD-HHMMSS-ffffff>.<kind>.bak;
    a failed backup aborts that op without touching the original.
  - All writes are tmp-in-same-dir (random suffix) -> fsync -> rename
    -> readback verification, preserving the original file's
    permission bits (a 600 file stays 600; new files are created
    600). Ops are idempotent where possible
    (already-saved content, already-deleted file/lines succeed).
  - Version check: save-file over an existing file requires a
    baseHash equal to the current content hash — a missing/empty/
    malformed baseHash is refused, never a blind overwrite (the
    empty base only means "file does not exist" for recreate).
    delete-file likewise requires baseHash matching the file being
    deleted; a changed file conflicts and is kept.
  - delete-backups deletes ONLY payload.names — all=true means the
    names list the server expanded from its snapshot at enqueue
    time, never a fresh directory listing (backups created after
    enqueue are not swept). The whole list is preflighted before
    any deletion: one illegal name / subdirectory / symlink /
    non-file rejects the op with every problem named and nothing
    deleted (no partial deletion). A name that is simply MISSING
    is not a problem: it counts as already-deleted (已不存在) and
    the rest still delete, so a receipt-lost retry — or a name
    retention/manual cleanup already removed — never wedges the
    op in preflight forever. The receipt note accounts for the
    whole list (已删 X + 已不存在 Y + 保留本批新备份 Z = payload
    names count) and lists only payload names, which the server
    cross-checks against payload.names. Backups created by this
    same batch are still kept, never deleted.
  - delete-lines payloads must carry per-stage baseHash/afterHash
    plus a per-item contextHash (see delete_lines_context_hash).
    A file whose current hash equals afterHash is the exact
    already-deleted state and succeeds as a no-op without
    re-framing each item's context (adjacent duplicate lines
    deleted in one batch leave no per-item prev/next adjacency to
    re-frame). Otherwise, a file whose current hash is neither
    baseHash nor the already-deleted state (target gone with its
    prev/next context now adjacent) is a conflict and is refused
    untouched — a retry after a successful delete therefore
    reports already-deleted instead of deleting a second identical
    line. Multi-stage chains for one file are retry-idempotent
    as a chain: if the file already sits at some later stage's
    afterHash (the whole chain, or a prefix of it, landed but the
    receipt was lost), every stage up to that point counts as
    already-deleted and planning resumes from the next stage —
    per-stage context re-framing alone would conflict there,
    because a later stage may have deleted an earlier stage's
    context neighbour. Unguarded (legacy) payloads are refused;
    rescan to regenerate. All files/stages are planned and
    verified in memory before any file is backed up or written.
  - Receipt notes are segmented/capped (NOTE_MAX_CHARS) so a long
    multi-file delete-lines or many-names delete-backups note is
    never rejected by the server's note length bound: per-file /
    per-name segments are kept until the budget, L0 evidence
    segments and the count accounting always survive, and the
    omitted tail is counted explicitly instead of truncated
    mid-name.
  - Receipt note contract (server backupNoteOk): an ok save-file /
    delete-file / delete-lines note names its backup as
    ~/workspace/memory-tools/backups/<legal backup name> (parenthesized
    so the name is captured cleanly), delete-backups accounts for
    its whole names list (已删/已不存在/保留 counts summing to the
    payload count, listed .bak names all from the payload), and a
    genuine no-op says so explicitly
    (已是目标内容 / 文件已不存在 / 原文已不存在 / no-op). A newly
    created file has no original to back up: its note carries the
    新建 marker and states the file did not exist before
    (原文件已不存在), which is the truthful no-backup evidence.
    The mirror/setting ops carry verifiable evidence too:
    whitelist-sync names restriction-whitelist.json + entries=<N>
    (plus the old file's backup name, or the 新建 marker when there
    was no old file), pending-mirror names pending-push.json +
    count=<N> + ids=<N>, hook-toggle names
    hooks/definitions/<id>.json + <id> + enabled=true|false — all
    cross-checked server-side against the payload, so a forged
    bare ok=true receipt is rejected and the op stays queued.
  - Protected-file fallback: L0 standing files (AGENTS/MEMORY/TOOLS/
    IDENTITY/USER/SOUL) may be root-owned; this script then fails that
    op with errorCode="permission" (never a fake success) and the
    dispatch prompt has the agent land it with the Muse file tools
    instead (backup first, readback, receipt note naming
    backups/<name>.bak). Conflicts carry errorCode="conflict" and must
    never be force-written by the fallback.
  - Setting ops (deterministic mirror channel, like pending-mirror):
    evidence-card-setting {version:1, enabled:bool, settingId, setAt}
    atomically writes ~/workspace/memory-tools/evidence-card.json as
    {"version":1,"enabled":bool,"updatedAt":UTC ISO8601} (note names
    evidence-card.json + enabled=true|false); praise-memory-setting
    (same payload shape, default OFF: record what was praised only
    when the owner explicitly compliments) atomically writes
    ~/workspace/memory-tools/praise-memory.json in the same
    {"version":1,"enabled":bool,"updatedAt":UTC ISO8601} shape (note
    names praise-memory.json + enabled=true|false);
    inventory-scope-setting
    accepts the server payload {version:1,
    entries:[{path,kind,source,label,readonly}], added:[{path,kind}],
    removedDefaults:[defaultId...], settingId, setAt} (legacy
    {added:[rel...], removed:[rel...]} string format also accepted)
    and atomically writes ~/workspace/memory-tools/inventory-scope.json
    as {version, entries, added:[rel...], removed:[rel...],
    removedDefaults, updatedAt} — added/removed are the string path
    arrays the collector reads, removed is removedDefaults mapped
    through the default-scope id->path table (unmappable ids stay in
    removedDefaults and are named in the receipt note). The note
    carries inventory-scope.json + entries=<N> (N = payload entries
    length) + added=/removed= counts, per the server receipt
    contract. Illegal paths (traversal/absolute/secret, script/guard
    or wildcard custom entries, malformed entries) are rejected.
    The scope file also adjusts is_writable_rel: added .md paths
    become queue-writable, removed paths/patterns stop being
    writable (MEMORY.md is always excepted). A missing/corrupt scope
    file falls back to the static inventory, exactly like the
    collector.
  - After memory files actually change, memory_audit.py runs and its
    result lands in the receipt (missing script -> audit.ran=false).
  - --dry-run validates only, writes nothing.
Home override for tests: --home or $MEMORY_TOOLS_HOME (default ~).
Timestamps stored are UTC ISO8601 with Z.
"""
import argparse
import bisect
import fcntl
import hashlib
import json
import os
import re
import secrets
import select
import stat
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

BACKUP_DIR_REL = "workspace/memory-tools/backups"
# Bounds enforced BEFORE reading/writing, never after: a planted
# multi-GB target/state/backup file must refuse the op, not be
# read whole into memory (and copied into a backup) first.
MAX_TARGET_BYTES = 8 * 1024 * 1024
MAX_STATE_BYTES = 2 * 1024 * 1024
MAX_WRITE_BYTES = 8 * 1024 * 1024
# Deep-JSON guard: ops/payload/state JSON nesting thousands deep
# must be a clean ValueError/OpError, not a RecursionError.
MAX_JSON_DEPTH = 100
_JSON_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"', re.S)


def loads_json_safe(raw):
    """json.loads with a nesting-depth cap (ValueError on excess)."""
    text = raw.decode("utf8") if isinstance(raw, (bytes, bytearray)) \
        else raw
    if not isinstance(text, str):
        raise ValueError("JSON input is not text")
    stripped = _JSON_STRING_RE.sub('""', text)
    depth = 0
    for match in re.finditer(r"[\[\]{}]", stripped):
        if match.group() in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                raise ValueError(
                    f"JSON nesting deeper than {MAX_JSON_DEPTH}")
        else:
            depth -= 1
    try:
        return json.loads(text)
    except RecursionError:
        raise ValueError(
            f"JSON nesting deeper than {MAX_JSON_DEPTH}") from None


def open_home_dir_fd(home: Path, rel_dir: str, create=False):
    """Pinned fd for home/rel_dir walking each component with
    O_NOFOLLOW (creating missing components owner-only when
    create=True). A symlinked component or a mid-walk swap can
    never redirect reads/writes outside the lexical home tree.
    Home itself may be a symlink; components below it may not."""
    fd = os.open(home, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        for part in rel_dir.split("/") if rel_dir else []:
            if part in ("", ".", ".."):
                raise OSError(f"unsafe directory component: {part!r}")
            try:
                nxt = os.open(part, os.O_RDONLY
                              | getattr(os, "O_DIRECTORY", 0)
                              | getattr(os, "O_NOFOLLOW", 0)
                              | getattr(os, "O_NONBLOCK", 0),
                              dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o700, dir_fd=fd)
                nxt = os.open(part, os.O_RDONLY
                              | getattr(os, "O_DIRECTORY", 0)
                              | getattr(os, "O_NOFOLLOW", 0),
                              dir_fd=fd)
                os.fchmod(nxt, 0o700)
            os.close(fd)
            fd = nxt
    except BaseException:
        os.close(fd)
        raise
    return fd


def read_home_file(home: Path, rel: str, max_bytes: int):
    """Bytes of home/rel: fd-pinned, regular, single-link,
    size-capped before reading. Raises OSError/ValueError.
    Hardlinks refuse: the other name may be a secret path, and
    backing up / echoing its content would leak it."""
    parent, _, name = rel.rpartition("/")
    dir_fd = open_home_dir_fd(home, parent)
    try:
        fd = os.open(name, os.O_RDONLY
                     | getattr(os, "O_NOFOLLOW", 0)
                     | getattr(os, "O_NONBLOCK", 0), dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"not a regular file: ~/{rel}")
        if st.st_nlink > 1:
            raise ValueError(
                f"hardlinked file refused (other name unknown): ~/{rel}")
        if st.st_size > max_bytes:
            raise ValueError(
                f"file too large ({st.st_size} > {max_bytes}): ~/{rel}")
        chunks, total = [], 0
        while total <= max_bytes:
            chunk = os.read(fd, min(262144, max_bytes + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > max_bytes:
            raise ValueError(f"file too large (> {max_bytes}): ~/{rel}")
        return b"".join(chunks)
    finally:
        os.close(fd)
HOOK_IDS = [
    "memory-architecture-audit",
    "memory-pending-push-watch",
    "memory-snapshot-daily",
    "side-chat-memory-daily-cleanup",
    "memory-repo-update-check",
]

MANAGED_ROOT = [
    "MEMORY.md", "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
    "HEARTBEAT.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md",
]
# L0 standing files (mirrors L0_REL_PATHS in pathPolicy.ts): their
# per-file receipt segments are evidence the server strengthens
# checks on, so note segmentation never drops them.
L0_REL_PATHS = frozenset(MANAGED_ROOT + ["workspace/system/system_prompt.md"])
# Executable scripts + their guard files: collected/displayed
# read-only, never queue-edited. Mirrors SCRIPT_EXTRA in
# space/server/src/pathPolicy.ts (the guard README / authorized
# hashes are read-only there, so they must be read-only here too —
# otherwise the queue could rewrite the very authorization record
# the side-chat cleanup hook trusts).
SCRIPT_EXTRA = [
    "hooks/scripts/side-chat-memory-daily-cleanup.sh",
    "hooks/scripts/memory-architecture-audit.sh",
    "hooks/scripts/memory-pending-push-watch.sh",
    "hooks/scripts/memory-snapshot-daily.sh",
    "hooks/scripts/memory-repo-update-check.sh",
    "workspace/memory-tools/memory_audit.py",
    "workspace/memory-tools/collect_memory_snapshot.py",
    "workspace/memory-tools/backup_retention.py",
    "workspace/memory-tools/apply_write_queue.py",
    "workspace/memory-tools/check_update.py",
    "workspace/memory-tools/find_duplicates.py",
    "workspace/memory-tools/evidence_log.py",
    "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
    "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
    "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
    "workspace/side-chat-memory-guard/README.md",
    "workspace/side-chat-memory-guard/authorized-hashes.txt",
]
EXTRA_EXACT = [
    "workspace/system/system_prompt.md",
    "assets/onboarding_tour/memory_import.md",
    "workspace/memory-tools/pending-push.json",
    "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt",
    "hooks/state/candidates.json",
    "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "hooks/state/memory-architecture-audit-last-scan-date",
    ".hermes/memories/MEMORY.md",
    ".hermes/memories/USER.md",
    ".hermes/SOUL.md",
    "config/skills.yaml",
    "config/home.yaml",
    "config/workspace-state.json",
    "user/voice_lifecycle.json",
    ".MEMORY.md.new",
    "workspace/your_files/memory-system-reuse-guide.md",
] + [f"hooks/definitions/{h}.json" for h in HOOK_IDS] \
  + [f"hooks/logs/{h}.jsonl" for h in HOOK_IDS]

_SEG = r"[\w@.:-]+"
EXTRA_PATTERNS = [
    re.compile(rf"^docs/(?:{_SEG}/)*{_SEG}\.md$"),
    re.compile(rf"^dreams/(?:{_SEG}/)*{_SEG}\.md$"),
    re.compile(rf"^workspace/self_improvement/{_SEG}/NOTES\.md$"),
    re.compile(rf"^workspace/custom-skills/{_SEG}/(SKILL\.md|skill\.yaml)$"),
    re.compile(rf"^workspace/goals/{_SEG}/GOAL\.md$"),
    re.compile(r"^workspace/cron\.d/minutely/(heartbeat|memory-pending-push-check)[\w@.:-]*\.md$"),
    # Actual space slug (e.g. ji-yi-guan-li), not only canonical.
    re.compile(r"^workspace/ts-spaces/[\w-]+/tools/"
               r"(collect_memory_snapshot|backup_retention|"
               r"apply_write_queue)\.py$"),
    re.compile(r"^workspace/cron\.d/daily/memory-manager-[\w@.:-]*\.md$"),
    re.compile(rf"^\.hermes/pending/memory/{_SEG}\.json$"),
]
MANAGED_PATTERNS = [
    re.compile(r"^memory/(topics|people|groups|materials)/[\w.-]+\.md$"),
    re.compile(r"^memory/\d{4}-\d{2}-\d{2}\.md$"),
    # memory/evidence-*.md is matched by is_evidence_rel below, not
    # a regex here: the charset includes combining marks.
]


def is_evidence_rel(rel: str) -> bool:
    """memory/evidence-<prefix>.md with the JS charset exactly
    ([\\p{L}\\p{N}\\p{M}_-]: letters, numbers, combining marks,
    "_" and "-"). Python [\\w-] excludes combining marks (category
    M), so a decomposed-accent or Devanagari evidence name would
    be readonly in JS but queue-writable here; category checks
    give exact parity. Keep in sync with collect_memory_snapshot.py,
    evidence_log.py and the side-chat cleanup hook."""
    if not isinstance(rel, str) \
            or not rel.startswith("memory/evidence-") \
            or not rel.endswith(".md"):
        return False
    prefix = rel[len("memory/evidence-"):-len(".md")]
    return bool(prefix) and all(
        c in "_-" or unicodedata.category(c)[0] in "LNM"
        for c in prefix)

SECRET_SEGMENTS = {".ssh", ".aws", ".gnupg", ".netrc"}
# Any path segment naming a credential is secret, wherever it sits:
# token/password/secret/credential(s) substrings included, so e.g.
# notes/api-token.md, config/db-password.yaml and a backups/ copy of
# either are never collected or written. Keep collector/apply copies
# identical (scope validation must agree on both sides), and
# identical to pathPolicy.ts SECRET_NAME_RE (contract test compares
# the pattern text): .env dot-segments (foo.env/.env.local), .envrc,
# key/cert-store extensions with suffixes (key.pem.bak), ssh keys
# with any suffix (id_rsa_backup), .netrc, bounded key/keys words
# (api-key.md, not monkey.md/keyboard.md).
SECRET_NAME_RE = re.compile(
    r"(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password"
    r"|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)"
    r"|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)"
    r"|(^|[-_.])keys?($|[-_.]))",
    re.I,
)
# Backup names: Unicode letters/digits (via \w), dot, underscore, hyphen;
# ".." and path separators are rejected separately.
BACKUP_NAME_RE = re.compile(r"^\.?[\w][\w.-]*$")

# Receipt note budget: the server accepts notes up to 100_000 chars
# (saveWriteQueueResult), but a generated note stays far under it
# by segmenting — segments are kept whole until the budget, never
# truncated mid-name/mid-evidence, and the omitted tail is counted.
NOTE_MAX_CHARS = 8000


def segmented_note(head, segments, priority=(), tail=""):
    """Join head + "；"-separated segments within NOTE_MAX_CHARS.

    `segments` is a list of strings; indices in `priority` (L0
    evidence segments) are always kept, other segments are kept in
    order until the budget runs out, and any omitted segments are
    replaced by one explicit count segment. `tail` (e.g. a dry-run
    marker) always survives. A note that already fits is returned
    byte-identical to the plain join."""
    full = head + "；".join(segments) + tail
    if len(full) <= NOTE_MAX_CHARS:
        return full
    keep = set(priority)
    # Reserve room for the omitted-count segment + tail.
    budget = NOTE_MAX_CHARS - len(head) - len(tail) - 40
    used = sum(len(segments[i]) + 1 for i in keep)
    for i, segment in enumerate(segments):
        if i in keep:
            continue
        if used + len(segment) + 1 > budget:
            continue
        keep.add(i)
        used += len(segment) + 1
    omitted = len(segments) - len(keep)
    kept = [segments[i] for i in sorted(keep)]
    if omitted:
        kept.append(f"其余 {omitted} 段省略（共 {len(segments)} 段）")
    return head + "；".join(kept) + tail


def capped_name_list(names, budget=1200):
    """Names joined for a receipt note, capped by characters (not
    just count): whole names only, omitted tail counted as
    "等 N 个" so the server's subset + count accounting still
    verifies against the payload."""
    shown, used = [], 0
    for name in names:
        extra = len(name) + (1 if shown else 0)
        if shown and used + extra > budget:
            break
        shown.append(name)
        used += extra
    text = "、".join(shown)
    if len(shown) < len(names):
        text += f" 等 {len(names)} 个"
    return text


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_backup_name(name) -> bool:
    # Lone-surrogate / surrogateescape names (payload "\ud800",
    # illegal-UTF-8 directory entries) are not backup names;
    # strict-encoding them here used to crash the caller.
    if not isinstance(name, str) or not name:
        return False
    try:
        encoded_len = len(name.encode("utf8"))
    except UnicodeEncodeError:
        return False
    return (
        encoded_len <= 255
        and "/" not in name
        and "\\" not in name
        and ".." not in name
        and not any(ord(c) < 32 or ord(c) == 127 for c in name)
        and bool(BACKUP_NAME_RE.match(name))
    )


def encode_backup_source(rel: str) -> str:
    """Unambiguous, length-bounded backup-name source encoding.

    Legacy "<rel with / -> __>" is kept when it is already
    unambiguous and short (no "__" in rel, no v2- prefix, name
    fits), so existing backups keep grouping with new ones.
    Otherwise v2 escaping: "_"->"__", "/"->"_-", any other byte
    outside [A-Za-z0-9.-] (UTF-8 bytes included) -> "_xHH" —
    a__b/c.md and a/b__c.md no longer collide into one guessed
    source (retention grouping / backup-content gating used to
   串源). Encodings over the cap truncate to
    "v2t-<first 117 chars of the v2 body>-h<sha256(rel utf8)
    [:24]>": the full name always fits the 255-byte filename
    limit (a long rel used to make backup() fail ENAMETOOLONG
    and abort the whole op), the hash keeps retention grouping
    per-source, and guessers return a v2hash token instead of a
    wrong path.

    Full backup name grammar (every parser — collector,
    retention, TS guessSourceName — must accept all of it):
      <encoded-source>.<YYYYMMDD-HHMMSS-ffffff>[-<attempt>]
        .<kind>.bak
    where the optional -<attempt> (1..9) is the collision-retry
    suffix backup() appends to the stamp. Legacy/v2 encoded
    sources decode back to the exact rel; v2t does not."""
    try:
        rel_bytes = rel.encode("utf8")
    except UnicodeEncodeError:
        raise ValueError(
            "备份源路径含孤立代理字符，无法编码备份名") from None
    legacy = rel.replace("/", "__")
    if "__" not in rel and not rel.startswith(("v2-", "v2t-")) \
            and len(legacy.encode("utf8")) <= 160 \
            and BACKUP_NAME_RE.match(legacy) \
            and ".." not in legacy:
        return legacy
    out = []
    for byte in rel_bytes:
        ch = chr(byte)
        if ch.isascii() and (ch.isalnum() or ch in ".-"):
            out.append(ch)
        elif ch == "_":
            out.append("__")
        elif ch == "/":
            out.append("_-")
        else:
            out.append(f"_x{byte:02x}")
    encoded = "v2-" + "".join(out)
    if len(encoded) <= 170:
        return encoded
    digest = hashlib.sha256(rel_bytes).hexdigest()[:24]
    return f"v2t-{encoded[3:120]}-h{digest}"


# --- delete-lines guards (baseHash + per-item context hash) ---
# Payload (generated by actions.ts deleteRestrictionLines):
#   {"version": 2, "items": [flat items, compat],
#    "stages": [{"path", "baseHash", "afterHash",
#                "items": [{"hash","path","line","text",
#                           "contextHash"}]}]}
# One stage per (file, enqueue batch): merging a second deletion
# batch for the same file appends a stage whose baseHash is the
# optimistic content after the first stage, so stages apply (and
# verify) sequentially against the evolving simulated content.
# contextHash = sha256 over length-framed parts
#   [prev raw line | null, trimmed target text,
#    next non-subordinate raw line | null]
# framed as b"-1:" for null, else b"<utf8 byte len>:" + utf8 bytes.
# The same framing is implemented in actions.ts
# (deleteLinesContextHash); a contract test pins a shared vector.
# After the target (and its subordinate lines) are deleted, prev
# and next become adjacent, so the deleted state is verifiable by
# re-framing [prev, target, next] over adjacent line pairs.
SUBORDINATE_LINE_RE = re.compile(
    r"\s+(quote|claim|sources?|原文|来源)\s*[:：]", re.I)
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
# Work budget for the already-deleted adjacency proof, per
# delete-lines OP (all stages share it). Re-framing every
# adjacent pair for every distinct target is O(targets x lines)
# sha256 computations under the global batch lock (measured
# 200 targets x 20000 lines = 6.8s); the proof instead searches
# outward from each item's expected adjacency position (recorded
# line minus deletions before it) and stops after this many
# examined pairs in total. Exhausting the budget without proof
# is a conflict (rescan), never a multi-second lock hold. The
# exact-afterHash retry path needs no adjacency proof at all.
DELETE_LINES_ADJACENCY_BUDGET = 200_000


def alt_base_hashes(raw) -> list:
    """Proven alternate base states from a chained-sibling repair
    payload (altBaseHashes): only well-formed sha256 entries
    count, deduped, capped at 4 (most-recent first as produced
    by the server) — a malformed list never widens the accepted
    set. Shared by save-file / delete-file / delete-lines stage."""
    hashes = []
    if isinstance(raw, list):
        for h in raw[:4]:
            if isinstance(h, str) and SHA256_HEX_RE.match(h) \
                    and h not in hashes:
                hashes.append(h)
    return hashes


def delete_lines_context_hash(prev_line, target_text, next_line) -> str:
    framed = b""
    for part in (prev_line, target_text, next_line):
        if part is None:
            framed += b"-1:"
        else:
            # backslashreplace: a lone-surrogate part hashes to a
            # non-matching digest (conflict) instead of crashing
            # the batch; valid text is byte-identical either way.
            raw = str(part).encode(
                "utf8", errors="backslashreplace")
            framed += str(len(raw)).encode("ascii") + b":" + raw
    return sha256_hex(framed)


def _next_context_index(lines, idx) -> int:
    """Index of the first line after idx that is not a subordinate
    quote/claim/sources line of the entry at idx (may be len)."""
    j = idx + 1
    while j < len(lines) and SUBORDINATE_LINE_RE.match(lines[j]):
        j += 1
    return j


def _delete_line_matches(line, target) -> bool:
    stripped = line.strip()
    return stripped == target or (
        len(target) >= 2000 and stripped[:len(target)] == target)


def _context_hash_at(lines, idx, target) -> str:
    prev_line = lines[idx - 1] if idx > 0 else None
    nxt = _next_context_index(lines, idx)
    next_line = lines[nxt] if nxt < len(lines) else None
    return delete_lines_context_hash(prev_line, target, next_line)


def _context_occurrence_present(lines, target, context_hash,
                                exclude=frozenset()) -> bool:
    """Target still present at a position whose surrounding context
    hashes to context_hash."""
    for i, line in enumerate(lines):
        if i in exclude:
            continue
        if _delete_line_matches(line, target) \
                and _context_hash_at(lines, i, target) == context_hash:
            return True
    return False


def _deleted_context_present(lines, target, context_hash) -> bool:
    """Already-deleted evidence: prev/next context lines are now
    adjacent (or at the file edge) exactly as deleting the target
    between them would leave them."""
    pairs = [(None, lines[0] if lines else None)]
    pairs += [(lines[j], lines[j + 1]) for j in range(len(lines) - 1)]
    if lines:
        pairs.append((lines[-1], None))
    if lines in ([], [""]):
        pairs.append((None, None))
    return any(
        delete_lines_context_hash(prev, target, nxt) == context_hash
        for prev, nxt in pairs)


def is_script_rel(rel: str) -> bool:
    if rel in SCRIPT_EXTRA:
        return True
    # Per-chat evidence logs are script-written流水: never queue-edited.
    if is_evidence_rel(rel):
        return True
    # Guard directory: no file in the guard zone is ever writable
    # (mirrors isReadonlyScriptPath in pathPolicy.ts).
    if rel.startswith("workspace/side-chat-memory-guard/"):
        return True
    if rel.startswith("hooks/scripts/") and rel.endswith(".sh"):
        return True
    if rel.endswith((".sh", ".py")) and (
        rel.startswith("workspace/memory-tools/")
        or "/tools/" in rel
        or rel.startswith("hooks/")
    ):
        return True
    return False


def is_secret_rel(rel: str) -> bool:
    for seg in rel.split("/"):
        if seg in SECRET_SEGMENTS or SECRET_NAME_RE.search(seg):
            return True
    return False


def safe_rel(raw):
    """Normalize a user-supplied path to a home-relative path or None.

    Rejects absolute paths, NUL/control chars, ".." segments, and any
    input that normalization would change ("./", "//", trailing "/").
    """
    if not isinstance(raw, str) or not raw:
        return None
    if any(ord(c) < 32 or ord(c) == 127 for c in raw):
        return None
    rel = raw[2:] if raw.startswith("~/") else raw
    if not rel or rel.startswith(("/", "~")) or "\\" in rel:
        return None
    if rel.endswith("/") or "//" in rel:
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    return rel


# --- inventory scope (~/workspace/memory-tools/inventory-scope.json) ---
# Owner-adjustable盘点范围 layered on the static inventory. The file
# written by the inventory-scope-setting op below is:
#   {"version":1,
#    "entries":[{"path","kind","source","label","readonly"}...],
#    "added":[rel...], "removed":[rel...],
#    "removedDefaults":[defaultId...], "updatedAt":...}
# entries is the effective-scope metadata exactly as the server sent
# it (defaults minus removedDefaults, plus customs); added/removed
# are plain string path arrays and are what this script
# (writability) and collect_memory_snapshot.py (collection) apply,
# with identical validation — keep the two validators in sync.
# removed is removedDefaults mapped through DEFAULT_INVENTORY_SCOPE
# below (id -> path; today id == path, the map is explicit so a
# future id rename still lands), so it may contain default file
# paths of any type and glob patterns (memory/topics/*.md,
# docs/**/*.md); scope_matches applies those patterns. Unmappable
# removedDefaults ids are kept in the file's removedDefaults field
# and named in the receipt note, but contribute no removed path.
# Custom added entries stay strict: home-relative .md file or
# directory, never wildcards/scripts/guard/secret paths.
SCOPE_REL = "workspace/memory-tools/inventory-scope.json"
EVIDENCE_CARD_REL = "workspace/memory-tools/evidence-card.json"
PRAISE_MEMORY_REL = "workspace/memory-tools/praise-memory.json"
# Directories that may never enter/leave the scope: executable scripts
# and their guard files stay read-only display, always inventoried.
SCOPE_FORBIDDEN_DIRS = (
    "hooks/scripts",
    "workspace/side-chat-memory-guard",
    "workspace/memory-tools",
    "workspace/ts-spaces/memory-manager/tools",
)
# A non-.md entry is a directory; reject names that look like files of
# a known non-markdown type (a directory literally named e.g.
# "workspace/cron.d" stays legal — ".d" is not a file extension here).
SCOPE_FILE_EXTS = {
    ".txt", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".sh", ".py",
    ".js", ".ts", ".tsx", ".html", ".css", ".bak", ".log", ".env",
    ".pem", ".key",
}
SCOPE_MAX_ENTRIES = 200
SCOPE_FILE_MAX_BYTES = 1024 * 1024

# Default inventory scope, mirroring DEFAULT_INVENTORY_SCOPE in
# space/server/src/pathPolicy.ts entry for entry (id/path/kind/
# label/readonly, same order; a contract test parses the TS table
# and compares). removedDefaults ids map to paths through this
# table; the legacy added/removed payload synthesizes its effective
# entries from it.
DEFAULT_INVENTORY_SCOPE = [
    {"id": "MEMORY.md", "path": "MEMORY.md", "kind": "file", "label": "路由索引", "readonly": False},
    {"id": "IDENTITY.md", "path": "IDENTITY.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "USER.md", "path": "USER.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "SOUL.md", "path": "SOUL.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "AGENTS.md", "path": "AGENTS.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "TOOLS.md", "path": "TOOLS.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "workspace/system/system_prompt.md", "path": "workspace/system/system_prompt.md", "kind": "file", "label": "常驻身份与守则（L0，自动注入）", "readonly": False},
    {"id": "HEARTBEAT.md", "path": "HEARTBEAT.md", "kind": "file", "label": "常驻偏好与心跳", "readonly": False},
    {"id": "PROACTIVE_PREFERENCES.md", "path": "PROACTIVE_PREFERENCES.md", "kind": "file", "label": "常驻偏好与心跳", "readonly": False},
    {"id": "memory/topics/*.md", "path": "memory/topics/*.md", "kind": "pattern", "label": "主题文件", "readonly": False},
    {"id": "memory/people/*.md", "path": "memory/people/*.md", "kind": "pattern", "label": "人物页", "readonly": False},
    {"id": "memory/groups/*.md", "path": "memory/groups/*.md", "kind": "pattern", "label": "群组页", "readonly": False},
    {"id": "memory/materials/*.md", "path": "memory/materials/*.md", "kind": "pattern", "label": "素材详情", "readonly": False},
    {"id": "memory/????-??-??.md", "path": "memory/????-??-??.md", "kind": "pattern", "label": "每日流水", "readonly": False},
    {"id": "memory/evidence-*.md", "path": "memory/evidence-*.md", "kind": "pattern", "label": "记忆证据流水", "readonly": True},
    {"id": "docs/**/*.md", "path": "docs/**/*.md", "kind": "pattern", "label": "系统文档", "readonly": False},
    {"id": "assets/onboarding_tour/memory_import.md", "path": "assets/onboarding_tour/memory_import.md", "kind": "file", "label": "系统文档", "readonly": False},
    {"id": "dreams/**/*.md", "path": "dreams/**/*.md", "kind": "pattern", "label": "对齐综合与证据", "readonly": False},
    {"id": "workspace/self_improvement/*/NOTES.md", "path": "workspace/self_improvement/*/NOTES.md", "kind": "pattern", "label": "自我改进笔记", "readonly": False},
    {"id": "workspace/custom-skills/*/SKILL.md", "path": "workspace/custom-skills/*/SKILL.md", "kind": "pattern", "label": "自定义技能", "readonly": False},
    {"id": "workspace/custom-skills/*/skill.yaml", "path": "workspace/custom-skills/*/skill.yaml", "kind": "pattern", "label": "自定义技能", "readonly": False},
    {"id": "workspace/goals/*/GOAL.md", "path": "workspace/goals/*/GOAL.md", "kind": "pattern", "label": "目标定义", "readonly": False},
    {"id": "hooks/definitions/side-chat-memory-daily-cleanup.json", "path": "hooks/definitions/side-chat-memory-daily-cleanup.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/definitions/memory-architecture-audit.json", "path": "hooks/definitions/memory-architecture-audit.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/definitions/memory-pending-push-watch.json", "path": "hooks/definitions/memory-pending-push-watch.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/definitions/memory-snapshot-daily.json", "path": "hooks/definitions/memory-snapshot-daily.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/definitions/memory-repo-update-check.json", "path": "hooks/definitions/memory-repo-update-check.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/logs/side-chat-memory-daily-cleanup.jsonl", "path": "hooks/logs/side-chat-memory-daily-cleanup.jsonl", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/logs/memory-architecture-audit.jsonl", "path": "hooks/logs/memory-architecture-audit.jsonl", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/logs/memory-pending-push-watch.jsonl", "path": "hooks/logs/memory-pending-push-watch.jsonl", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/logs/memory-snapshot-daily.jsonl", "path": "hooks/logs/memory-snapshot-daily.jsonl", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/logs/memory-repo-update-check.jsonl", "path": "hooks/logs/memory-repo-update-check.jsonl", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt", "path": "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/candidates.json", "path": "hooks/state/candidates.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "path": "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/memory-architecture-audit-last-scan-date", "path": "hooks/state/memory-architecture-audit-last-scan-date", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "workspace/memory-tools/pending-push.json", "path": "workspace/memory-tools/pending-push.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "workspace/cron.d/minutely/heartbeat*.md", "path": "workspace/cron.d/minutely/heartbeat*.md", "kind": "pattern", "label": "定时任务定义（记忆相关）", "readonly": False},
    {"id": "workspace/cron.d/minutely/memory-pending-push-check*.md", "path": "workspace/cron.d/minutely/memory-pending-push-check*.md", "kind": "pattern", "label": "定时任务定义（记忆相关）", "readonly": False},
    {"id": "workspace/cron.d/daily/memory-manager-*.md", "path": "workspace/cron.d/daily/memory-manager-*.md", "kind": "pattern", "label": "定时任务定义（记忆相关）", "readonly": False},
    {"id": ".hermes/memories/MEMORY.md", "path": ".hermes/memories/MEMORY.md", "kind": "file", "label": "Hermes 记忆", "readonly": False},
    {"id": ".hermes/memories/USER.md", "path": ".hermes/memories/USER.md", "kind": "file", "label": "Hermes 记忆", "readonly": False},
    {"id": ".hermes/SOUL.md", "path": ".hermes/SOUL.md", "kind": "file", "label": "Hermes 记忆", "readonly": False},
    {"id": ".hermes/pending/memory/*.json", "path": ".hermes/pending/memory/*.json", "kind": "pattern", "label": "Hermes 记忆", "readonly": False},
    {"id": "config/skills.yaml", "path": "config/skills.yaml", "kind": "file", "label": "配置与状态", "readonly": False},
    {"id": "config/home.yaml", "path": "config/home.yaml", "kind": "file", "label": "配置与状态", "readonly": False},
    {"id": "config/workspace-state.json", "path": "config/workspace-state.json", "kind": "file", "label": "配置与状态", "readonly": False},
    {"id": "user/voice_lifecycle.json", "path": "user/voice_lifecycle.json", "kind": "file", "label": "配置与状态", "readonly": False},
    {"id": ".MEMORY.md.new", "path": ".MEMORY.md.new", "kind": "file", "label": "遗留草稿", "readonly": False},
    {"id": "workspace/your_files/memory-system-reuse-guide.md", "path": "workspace/your_files/memory-system-reuse-guide.md", "kind": "file", "label": "记忆方案与采集工具", "readonly": False},
    {"id": "hooks/scripts/side-chat-memory-daily-cleanup.sh", "path": "hooks/scripts/side-chat-memory-daily-cleanup.sh", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "hooks/scripts/memory-architecture-audit.sh", "path": "hooks/scripts/memory-architecture-audit.sh", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "hooks/scripts/memory-pending-push-watch.sh", "path": "hooks/scripts/memory-pending-push-watch.sh", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "hooks/scripts/memory-snapshot-daily.sh", "path": "hooks/scripts/memory-snapshot-daily.sh", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "hooks/scripts/memory-repo-update-check.sh", "path": "hooks/scripts/memory-repo-update-check.sh", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/memory_audit.py", "path": "workspace/memory-tools/memory_audit.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/apply_write_queue.py", "path": "workspace/memory-tools/apply_write_queue.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/check_update.py", "path": "workspace/memory-tools/check_update.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/collect_memory_snapshot.py", "path": "workspace/memory-tools/collect_memory_snapshot.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/backup_retention.py", "path": "workspace/memory-tools/backup_retention.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/find_duplicates.py", "path": "workspace/memory-tools/find_duplicates.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/memory-tools/evidence_log.py", "path": "workspace/memory-tools/evidence_log.py", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/side-chat-memory-guard/README.md", "path": "workspace/side-chat-memory-guard/README.md", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/side-chat-memory-guard/authorized-hashes.txt", "path": "workspace/side-chat-memory-guard/authorized-hashes.txt", "kind": "file", "label": "脚本与守卫", "readonly": True},
    {"id": "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py", "path": "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py", "kind": "file", "label": "记忆方案与采集工具", "readonly": True},
    {"id": "workspace/ts-spaces/memory-manager/tools/backup_retention.py", "path": "workspace/ts-spaces/memory-manager/tools/backup_retention.py", "kind": "file", "label": "记忆方案与采集工具", "readonly": True},
    {"id": "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py", "path": "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py", "kind": "file", "label": "记忆方案与采集工具", "readonly": True},
]
DEFAULT_SCOPE_ID_TO_PATH = {e["id"]: e["path"]
                            for e in DEFAULT_INVENTORY_SCOPE}
DEFAULT_SCOPE_PATHS = frozenset(DEFAULT_SCOPE_ID_TO_PATH.values())
# Effective-entries cap for the server payload (66 defaults + up to
# 100 customs today; headroom for default-list growth).
SCOPE_MAX_EFFECTIVE_ENTRIES = 500


DEFAULT_COVERED_DIRS = (
    "docs", "dreams", "memory/topics", "memory/people",
    "memory/groups", "memory/materials",
)


def _is_static_inventoried(rel):
    if rel in MANAGED_ROOT or rel in EXTRA_EXACT \
            or rel in SCRIPT_EXTRA:
        return True
    if is_evidence_rel(rel):
        return True
    return any(p.match(rel)
               for p in MANAGED_PATTERNS + EXTRA_PATTERNS)


def validate_scope_entry(raw, _for_removed=False):
    """Normalize one *added* (custom) scope entry or raise.

    Custom entries are home-relative .md files or directories, never
    wildcards, scripts/guard files, secret paths, or anything inside
    (or swallowing) a script/guard read-only zone. Mirrors the
    server validateCustomScopeEntry rejections that matter here;
    keep the apply/collector copies in sync."""
    rel = safe_rel(raw)
    if rel is None or len(rel) > 300:
        raise OpError(f"盘点范围路径不合法（须为 home 内相对路径）：{raw!r}")
    if "*" in rel or "?" in rel:
        raise OpError(f"自定义盘点范围不支持通配符：~/{rel}")
    if is_secret_rel(rel):
        raise OpError(f"盘点范围路径指向密钥/凭据范围，拒绝：~/{rel}")
    if any(seg.startswith(".") for seg in rel.split("/")):
        raise OpError(f"隐藏文件/目录（. 开头）不纳入自定义范围：~/{rel}")
    if is_script_rel(rel) or rel.endswith((".sh", ".py")):
        raise OpError(f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    for forbidden in SCOPE_FORBIDDEN_DIRS:
        if rel == forbidden or rel.startswith(forbidden + "/") \
                or forbidden.startswith(rel + "/"):
            raise OpError(
                f"脚本/守卫只读区不可增删盘点范围：~/{rel}")
    # Any actual slug's ts-spaces tools copy (and ancestors).
    if re.fullmatch(r"workspace/ts-spaces(/[\w-]+(/tools(/.*)?)?)?",
                    rel):
        raise OpError(
            f"脚本/守卫只读区不可增删盘点范围：~/{rel}")
    for script in SCRIPT_EXTRA:
        if rel == script or script.startswith(rel + "/"):
            raise OpError(
                f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    base = rel.rsplit("/", 1)[-1]
    if base.lower() == ".md" or ("." in base
                         and not base.lower().endswith(".md")
                         and "." + base.rsplit(".", 1)[-1].lower()
                         in SCOPE_FILE_EXTS):
        raise OpError(
            f"盘点范围条目须为 .md 文件或目录：~/{rel}")
    # Default-covered paths need no custom entry (mirrors
    # validateCustomScopeEntry in pathPolicy.ts): a .md file already
    # in the static inventory, or a directory at/under a fully
    # default-covered directory.
    if _for_removed:
        pass
    elif rel.lower().endswith(".md"):
        if _is_static_inventoried(rel):
            raise OpError(f"该文件已在默认盘点范围内，无需重复添加：~/{rel}")
    elif any(rel == d or rel.startswith(d + "/")
             for d in DEFAULT_COVERED_DIRS):
        raise OpError(f"该目录已在默认盘点范围内，无需重复添加：~/{rel}")
    return rel


def validate_removed_entry(raw):
    """Normalize one *removed* scope entry or raise.

    A removed entry that is exactly a default-scope path (file or
    glob pattern, incl. script/guard/JSON/YAML defaults and
    MEMORY.md) is legal: the owner may narrow the default scope.
    Anything else must pass the same strict rules as an added
    entry, so an unknown script/guard/non-.md/wildcard/broad-dir
    removal is still rejected. MEMORY.md may be recorded as
    removed, but collection/writability always except it (the
    routing index is never actually dropped)."""
    rel = safe_rel(raw)
    if rel is None or len(rel) > 300:
        raise OpError(f"盘点范围路径不合法（须为 home 内相对路径）：{raw!r}")
    if is_secret_rel(rel):
        raise OpError(f"盘点范围路径指向密钥/凭据范围，拒绝：~/{rel}")
    if rel in DEFAULT_SCOPE_PATHS:
        return rel
    return validate_scope_entry(raw, _for_removed=True)


def validate_scope_entries(added_raw, removed_raw):
    """Validate + normalize the full added/removed string lists.

    Returns (added, removed) deduped and sorted. Raises on any
    illegal entry or added/removed overlap (exact, directory, or
    glob-pattern overlap, via scope_matches)."""
    if not isinstance(added_raw, list) \
            or not isinstance(removed_raw, list):
        raise OpError("inventory-scope 需要 added/removed 数组")
    if len(added_raw) > SCOPE_MAX_ENTRIES \
            or len(removed_raw) > SCOPE_MAX_ENTRIES:
        raise OpError(f"盘点范围条目过多（每侧上限 {SCOPE_MAX_ENTRIES}）")
    added = sorted({validate_scope_entry(e) for e in added_raw})
    removed = sorted({validate_removed_entry(e) for e in removed_raw})
    for a in added:
        for r in removed:
            if scope_matches(a, [r]) or scope_matches(r, [a]):
                raise OpError(
                    f"盘点范围 added/removed 重叠：~/{a} 与 ~/{r}")
    return added, removed


_SCOPE_GLOB_CACHE = {}


def _scope_glob_re(pattern):
    """Glob -> regex for default-scope patterns: ** crosses
    directories (**/ also matches zero directories), * and ? stay
    within one path segment."""
    cached = _SCOPE_GLOB_CACHE.get(pattern)
    if cached is not None:
        return cached
    out = []
    i = 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    compiled = re.compile("^" + "".join(out) + "$")
    _SCOPE_GLOB_CACHE[pattern] = compiled
    return compiled


def scope_matches(rel, entries):
    """True when rel is an entry itself, matches a glob-pattern
    entry (removed default patterns), or is a .md file under a
    directory entry."""
    for entry in entries:
        if rel == entry:
            return True
        if "*" in entry or "?" in entry:
            if _scope_glob_re(entry).match(rel):
                return True
            continue
        if rel.startswith(entry + "/") and rel.lower().endswith(".md"):
            return True
    return False


def _scope_file_lists(raw):
    """(added, removed) string lists from an inventory-scope.json
    dict. The file written by apply carries added/removed as string
    arrays (authoritative for collection/writability) plus entries
    and removedDefaults metadata, which readers ignore here. For
    shape tolerance, added elements may also be {path, kind}
    objects, and a file without removed but with removedDefaults
    derives removed through the default id->path map (unmappable
    ids contribute nothing). Anything else raises."""
    added_raw = raw.get("added")
    if not isinstance(added_raw, list):
        raise OpError("inventory-scope.json 需要 added 数组")
    added = []
    for e in added_raw:
        if isinstance(e, str):
            added.append(e)
        elif isinstance(e, dict) and isinstance(e.get("path"), str) \
                and e.get("kind", "file") in ("file", "dir"):
            added.append(e["path"])
        else:
            raise OpError(
                "inventory-scope.json added 条目须为路径字符串"
                "或 {path, kind} 对象")
    if "removed" in raw:
        removed_raw = raw.get("removed")
        if not isinstance(removed_raw, list) or not all(
                isinstance(e, str) for e in removed_raw):
            raise OpError("inventory-scope.json removed 须为路径字符串数组")
        removed = list(removed_raw)
    elif "removedDefaults" in raw:
        ids = raw.get("removedDefaults")
        if not isinstance(ids, list) or not all(
                isinstance(e, str) for e in ids):
            raise OpError(
                "inventory-scope.json removedDefaults 须为 id 字符串数组")
        removed = [DEFAULT_SCOPE_ID_TO_PATH[i] for i in ids
                   if i in DEFAULT_SCOPE_ID_TO_PATH]
    else:
        raise OpError(
            "inventory-scope.json 需要 removed 数组"
            "（或 removedDefaults 数组）")
    # Metadata blocks, when present, must be well-formed too
    # (mirror of the collector): garbage entries/removedDefaults
    # make the whole file corrupt -> fail closed, never a
    # partial scope.
    if "removedDefaults" in raw:
        ids = raw.get("removedDefaults")
        if not isinstance(ids, list) or len(ids) > SCOPE_MAX_ENTRIES \
                or not all(isinstance(e, str) and e and len(e) <= 300
                           for e in ids):
            raise OpError(
                "inventory-scope.json removedDefaults 须为 id 字符串数组")
    if "entries" in raw:
        entries = raw.get("entries")
        if not isinstance(entries, list) \
                or len(entries) > SCOPE_MAX_EFFECTIVE_ENTRIES:
            raise OpError("inventory-scope.json entries 须为数组")
        for e in entries:
            if not isinstance(e, dict) \
                    or not isinstance(e.get("path"), str) \
                    or len(e.get("path", "")) > 300 \
                    or e.get("kind") not in ("file", "dir", "pattern") \
                    or e.get("source") not in ("default", "custom") \
                    or not isinstance(e.get("label"), str) \
                    or len(e.get("label", "")) > 100 \
                    or not isinstance(e.get("readonly"), bool) \
                    or is_secret_rel(e["path"].removeprefix("~/")):
                raise OpError(
                    "inventory-scope.json entries 条目不合法")
    for key in ("settingId", "setAt", "updatedAt"):
        if key in raw and (not isinstance(raw[key], str)
                           or len(raw[key]) > 200):
            raise OpError(f"inventory-scope.json {key} 不合法")
    return added, removed


def validate_effective_entries(raw):
    """Validate the server payload's effective entries list.

    Each entry is {path, kind: file|dir|pattern,
    source: default|custom, label: str, readonly: bool} with a
    home-relative path (wildcards only for pattern entries, never
    for customs). Default entries may name script/guard/JSON/YAML
    files and glob patterns — that is the static inventory — but
    traversal/absolute/secret/control paths are rejected, as are
    malformed fields and duplicate (path, kind, source) entries.
    Returns normalized entries in payload order (the receipt note's
    entries=<N> is this list's length). Consistency with
    added/removedDefaults is the server's guarantee and is not
    re-derived here, so a future default-list addition does not
    wedge the queue."""
    if not isinstance(raw, list) \
            or len(raw) > SCOPE_MAX_EFFECTIVE_ENTRIES:
        raise OpError(
            "inventory-scope-setting entries 须为数组"
            f"（上限 {SCOPE_MAX_EFFECTIVE_ENTRIES}）")
    entries = []
    seen = set()
    for e in raw:
        if not isinstance(e, dict):
            raise OpError("inventory-scope-setting entries 条目须为对象")
        kind, source = e.get("kind"), e.get("source")
        label, readonly = e.get("label"), e.get("readonly")
        if kind not in ("file", "dir", "pattern"):
            raise OpError(
                f"inventory-scope-setting entries kind 不合法：{kind!r}")
        if source not in ("default", "custom"):
            raise OpError(
                f"inventory-scope-setting entries source 不合法：{source!r}")
        if not isinstance(label, str) or len(label) > 100 or any(
                ord(c) < 32 or ord(c) == 127 for c in label):
            raise OpError("inventory-scope-setting entries label 不合法")
        if not isinstance(readonly, bool):
            raise OpError(
                "inventory-scope-setting entries readonly 须为布尔")
        rel = safe_rel(e.get("path"))
        if rel is None or len(rel) > 300 or is_secret_rel(rel):
            raise OpError(
                "inventory-scope-setting entries 路径不合法"
                f"（须为 home 内相对路径）：{e.get('path')!r}")
        if kind == "pattern":
            if "*" not in rel and "?" not in rel:
                raise OpError(
                    f"inventory-scope-setting pattern 条目须含通配符：~/{rel}")
            if source == "custom":
                raise OpError(
                    f"自定义盘点范围不支持通配符：~/{rel}")
        elif "*" in rel or "?" in rel:
            raise OpError(
                f"inventory-scope-setting {kind} 条目不支持通配符：~/{rel}")
        key = (rel, kind, source)
        if key in seen:
            raise OpError(
                f"inventory-scope-setting entries 重复条目：~/{rel}")
        seen.add(key)
        entries.append({"path": rel, "kind": kind, "source": source,
                        "label": label, "readonly": readonly})
    return entries


def parse_added_payload(raw):
    """Added list from either payload shape -> (paths, {path: kind}).

    Server shape: [{path, kind: file|dir}]; legacy shape: [rel...]
    (kind inferred from the .md suffix). Mixed lists are accepted.
    Every path passes the strict custom-entry validation; a file
    entry must be a .md file."""
    if not isinstance(raw, list):
        raise OpError("inventory-scope-setting 需要 added 数组")
    paths, kinds = [], {}
    for e in raw:
        if isinstance(e, str):
            path, kind = e, None
        elif isinstance(e, dict):
            path, kind = e.get("path"), e.get("kind")
            if kind not in ("file", "dir"):
                raise OpError(
                    f"inventory-scope-setting added kind 不合法：{kind!r}")
        else:
            raise OpError(
                "inventory-scope-setting added 条目须为路径字符串"
                "或 {path, kind} 对象")
        rel = validate_scope_entry(path)
        if kind == "file" and not rel.endswith(".md"):
            raise OpError(
                f"盘点范围文件条目须为 .md 文件：~/{rel}")
        paths.append(rel)
        kinds[rel] = kind or ("file" if rel.endswith(".md") else "dir")
    return paths, kinds


def parse_removed_defaults(raw):
    """removedDefaults id list -> deduped, sorted ids. Ids are
    opaque here: unknown ids are not an error (the handler keeps
    them in the file and names them in the note); only malformed
    ids (non-string/empty/overlong/control chars) are rejected."""
    if not isinstance(raw, list) or len(raw) > SCOPE_MAX_ENTRIES:
        raise OpError(
            "inventory-scope-setting removedDefaults 须为数组"
            f"（上限 {SCOPE_MAX_ENTRIES}）")
    for i in raw:
        if not isinstance(i, str) or not i or len(i) > 300 or any(
                ord(c) < 32 or ord(c) == 127 for c in i):
            raise OpError(
                f"inventory-scope-setting removedDefaults id 不合法：{i!r}")
    return sorted(set(raw))


def _drop_secret_scope_entries(added_raw, removed_raw):
    """Drop secret-named entries from a scope *file* being loaded.

    A secret entry can only arrive via a hand-edited/legacy scope
    file or a secret-pattern widening that reclassifies a formerly
    legal entry. It must never take the whole scope down with it
    (fallback-invalid would silently lose every custom entry):
    drop just those entries — secrets are never inventoried anyway
    — and report them in the load error. The write path
    (validate_scope_entries via the setting op) still rejects a
    secret entry outright; only file loading is forgiving."""
    def is_secret_entry(raw):
        rel = raw[2:] if raw.startswith("~/") else raw
        return is_secret_rel(rel.rstrip("/"))
    dropped = [e for e in added_raw + removed_raw if is_secret_entry(e)]
    if not dropped:
        return added_raw, removed_raw, []
    return ([e for e in added_raw if not is_secret_entry(e)],
            [e for e in removed_raw if not is_secret_entry(e)],
            dropped)


_SCOPE_CACHE = {}


def load_inventory_scope(home: Path):
    """Read the scope file; missing -> static default, corrupt/
    invalid/symlink/oversize -> FAIL CLOSED (fallback-invalid:
    is_writable_rel then admits only MEMORY.md, mirroring the
    collector; never a silent widening back to the static
    inventory the owner may have narrowed).

    Returns {"source": "default"|"inventory-scope.json"|
    "fallback-invalid", "added": [...], "removed": [...],
    "error": str} — same shape the collector stamps into
    snapshot metadata. Cached by file identity: is_writable_rel
    runs per op/stage and must not re-read/re-parse the scope
    file hundreds of times per batch."""
    # Identity probe through the pinned parent dir.
    try:
        dir_fd = open_home_dir_fd(
            home, str(Path(SCOPE_REL).parent))
        try:
            lst = os.stat(Path(SCOPE_REL).name, dir_fd=dir_fd,
                          follow_symlinks=False)
        finally:
            os.close(dir_fd)
    except FileNotFoundError:
        return {"source": "default", "added": [], "removed": [],
                "error": ""}
    except OSError as e:
        return {"source": "fallback-invalid", "added": [],
                "removed": [], "error": str(e)}
    cache_key = (str(home), lst.st_ino, lst.st_mtime_ns, lst.st_size)
    cached = _SCOPE_CACHE.get(cache_key)
    if cached is not None:
        return cached
    try:
        raw = loads_json_safe(
            read_home_file(home, SCOPE_REL, SCOPE_FILE_MAX_BYTES))
        if not isinstance(raw, dict) or raw.get("version") != 1 \
                or isinstance(raw.get("version"), bool):
            raise OpError("inventory-scope.json version 须为 1")
        added_raw, removed_raw, dropped = _drop_secret_scope_entries(
            *_scope_file_lists(raw))
        added, removed = validate_scope_entries(added_raw, removed_raw)
    except (OSError, ValueError, OpError) as e:
        result = {"source": "fallback-invalid", "added": [],
                  "removed": [], "error": str(e)}
        if len(_SCOPE_CACHE) > 8:
            _SCOPE_CACHE.clear()
        _SCOPE_CACHE[cache_key] = result
        return result
    error = ("dropped secret scope entries (never inventoried): "
             + ", ".join(dropped)) if dropped else ""
    result = {"source": "inventory-scope.json", "added": added,
              "removed": removed, "error": error}
    if len(_SCOPE_CACHE) > 8:
        _SCOPE_CACHE.clear()
    _SCOPE_CACHE[cache_key] = result
    return result


def is_writable_rel(rel: str, home: Path) -> bool:
    # Static inventory (pathPolicy.ts contract) adjusted by the owner
    # inventory scope: a path routed from MEMORY.md but outside both
    # is NOT writable through the queue; routing alone never expands
    # the set. Removed scope paths stop being writable even when
    # statically inventoried (MEMORY.md always excepted, even when
    # recorded as removed); added .md paths become writable. Scripts/guard/secret
    # paths are never writable regardless of scope.
    if is_secret_rel(rel) or is_script_rel(rel):
        return False
    scope = load_inventory_scope(home)
    if scope.get("source") == "fallback-invalid":
        # Fail closed (mirror collector): corrupt scope file ->
        # only MEMORY.md stays queue-writable until repaired via
        # the inventory-scope-setting op (which does not consult
        # writability, so recovery is never wedged).
        return rel == "MEMORY.md"
    if rel != "MEMORY.md" and scope_matches(rel, scope["removed"]):
        return False
    if rel in MANAGED_ROOT or rel in EXTRA_EXACT:
        return True
    # Evidence logs never reach here (is_script_rel above returns
    # False first); this keeps the inventoried set identical to
    # the collector's for any future caller of this branch.
    if is_evidence_rel(rel):
        return True
    if any(p.match(rel) for p in MANAGED_PATTERNS + EXTRA_PATTERNS):
        return True
    return rel.lower().endswith(".md") \
        and not any(seg.startswith(".") for seg in rel.split("/")) \
        and scope_matches(rel, scope["added"])


class OpError(Exception):
    # code distinguishes failure classes the dispatcher may act on:
    # "permission" = EPERM/EACCES writing a protected (e.g. L0 root-owned
    # standing) file; the dispatch prompt then falls back to the Muse
    # file tools. "conflict" must never be force-written by that fallback.
    def __init__(self, message, code=""):
        super().__init__(message)
        self.code = code


def permission_op_error(action, exc):
    return OpError(
        f"[permission] {action}被系统拒绝（{exc}）：目标多为 L0 常驻等受保护文件，"
        "脚本无权写入；派发方改用 Muse 文件工具兜底落盘"
        "（先备份到 ~/workspace/memory-tools/backups/、回读验证、"
        "回执 note 含 backups/<备份名>.bak）",
        code="permission")


def ensure_private_dir(path: Path):
    """Create `path` and any missing ancestors owner-only (700).

    Directories this script creates hold memory contents (backups,
    new memory files), matching the audit's exact-700 rule for
    memory-tools/backups from birth instead of creating 755 under a
    loose umask and warning forever. Only newly created components
    are chmodded — an existing directory's mode is never silently
    tightened here (the audit reports it; the owner decides)."""
    missing = []
    cursor = path
    while not cursor.exists():
        missing.append(cursor)
        if cursor.parent == cursor:
            break
        cursor = cursor.parent
    for directory in reversed(missing):
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            continue  # raced creation: not ours to chmod
        # chmod only what we just created and only if it is still
        # a real directory (not a symlink swapped in under us).
        try:
            lst = directory.lstat()
        except OSError:
            continue
        if stat.S_ISDIR(lst.st_mode):
            os.chmod(directory, 0o700)



def parse_iso8601(value):
    """ISO8601 string -> aware datetime (naive = UTC), else None."""
    if not isinstance(value, str) or not value.strip() \
            or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(
            value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def effective_set_at(set_at_dt, now=None):
    """Fencing timestamp for a setting op, clamped against
    future poisoning: a setAt far in the future (clock skew or a
    forged payload) must not fence out every later legitimate
    setting forever, so the stored/compare value is capped at
    now + 5 minutes of skew allowance."""
    now = now or datetime.now(timezone.utc)
    cap = now + timedelta(minutes=5)
    return min(set_at_dt, cap)


def read_state_json(home: Path, rel: str, max_bytes=1024 * 1024):
    """Existing state-file JSON dict, or None when absent/
    unreadable/non-object/oversize/symlink/hardlink. Used for
    fencing comparisons only — a corrupt existing file never
    blocks a fresh setting write (the write repairs it)."""
    try:
        data = loads_json_safe(read_home_file(home, rel, max_bytes))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def stored_set_at(state):
    """Fencing stamp of an existing state file: its setAt field
    (written by fenced applies). Legacy files without setAt have
    no fencing stamp — their updatedAt is an apply time, not a
    set time, and comparing against it would block legitimate
    newer settings. A stored stamp far in the future is poison
    and is ignored so it cannot fence forever."""
    if not state:
        return None
    parsed = parse_iso8601(state.get("setAt"))
    if parsed is None:
        return None
    if parsed > datetime.now(timezone.utc) + timedelta(days=1):
        return None
    return parsed


def _run_bounded(argv, env, timeout=60, max_output=1_000_000,
                 pass_fds=()):
    """Run a child capturing at most max_output bytes combined;
    kill past cap/deadline. Returns (rc, text, overflowed)."""
    proc = subprocess.Popen(
        argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        env=env, pass_fds=pass_fds)
    chunks, total, overflow = [], 0, False
    deadline = time.monotonic() + timeout
    try:
        fd = proc.stdout.fileno()
        os.set_blocking(fd, False)
        while True:
            if proc.poll() is not None:
                while True:
                    try:
                        chunk = os.read(fd, 65536)
                    except BlockingIOError:
                        break
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_output:
                        overflow = True
                        break
                    chunks.append(chunk)
                break
            if time.monotonic() >= deadline:
                proc.kill()
                raise subprocess.TimeoutExpired(argv, timeout)
            ready, _, _ = select.select([fd], [], [], 0.2)
            if not ready:
                continue
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                continue
            if not chunk:
                continue
            total += len(chunk)
            if total > max_output:
                overflow = True
                proc.kill()
                break
            chunks.append(chunk)
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if proc.stdout is not None:
            proc.stdout.close()
    return proc.returncode, b"".join(chunks).decode(
        "utf8", errors="replace"), overflow


class Applier:
    def __init__(self, home: Path, dry_run: bool):
        self.home = home
        self.home_real = Path(os.path.realpath(home))
        self.dry_run = dry_run
        self.batch_backups = set()   # backup names created by this batch
        self.memory_changed = False

    # ---------- path / io primitives ----------
    def resolve(self, raw, *, writable=True):
        rel = safe_rel(raw)
        if rel is None:
            raise OpError(f"路径不合法：{raw!r}")
        if is_secret_rel(rel):
            raise OpError(f"路径指向密钥/凭据范围，拒绝：~/{rel}")
        if is_script_rel(rel):
            raise OpError(f"执行类脚本/守卫文件只读不可编辑：~/{rel}")
        if writable and not is_writable_rel(rel, self.home):
            raise OpError(f"路径不在记忆管理范围内：~/{rel}")
        abs_path = self.home / rel
        real = Path(os.path.realpath(abs_path))
        expected = self.home_real / rel
        if real != expected:
            # Symlink (file or parent) redirecting elsewhere, or escape.
            raise OpError(f"路径经符号链接指向别处，拒绝：~/{rel}")
        if self.home_real not in real.parents and real != self.home_real:
            raise OpError(f"路径越出 home，拒绝：~/{rel}")
        return rel, abs_path

    def _rel_of(self, abs_path: Path) -> str:
        return str(Path(abs_path).relative_to(self.home))

    def read_target(self, abs_path: Path, max_bytes=None,
                    allow_missing=False):
        """Bounded fd-pinned read of an existing target (regular,
        single-link, size cap before reading). Missing returns
        None only when allow_missing; symlink/hardlink/oversize
        is an OpError, never a silent None that a later create
        would race."""
        rel = self._rel_of(abs_path)
        if max_bytes is None:
            max_bytes = MAX_TARGET_BYTES
        try:
            return read_home_file(self.home, rel, max_bytes)
        except FileNotFoundError:
            if allow_missing:
                return None
            raise OpError(f"目标文件不存在：~/{rel}", code="conflict")
        except (OSError, ValueError) as e:
            raise OpError(f"目标文件不可读/不合法：~/{rel}（{e}）")

    def atomic_write(self, abs_path: Path, data: bytes,
                     expected_hash=None, create_only=False):
        """Tmp-in-same-dir -> fsync -> rename/link -> dir fsync,
        all through a pinned parent dir fd (component-wise
        O_NOFOLLOW): a symlinked parent component, or a swap
        after resolve(), cannot redirect the write. The target
        itself must be absent or a regular single-link file —
        rename over a symlink/hardlink is refused, not done.

        Permission bits: original mode preserved EXCEPT
        setuid/setgid/sticky and group/other write; new = 600.
        expected_hash re-verifies via the pinned dir immediately
        before rename; create_only uses linkat (atomic fail if
        the target appeared)."""
        if len(data) > MAX_WRITE_BYTES:
            raise OpError(
                f"写入内容超过上限（{len(data)} > {MAX_WRITE_BYTES} 字节）")
        rel = self._rel_of(abs_path)
        parent_rel, _, name = rel.rpartition("/")
        try:
            dir_fd = open_home_dir_fd(self.home, parent_rel,
                                      create=True)
        except OSError as e:
            raise OpError(f"目标目录不合法：~/{parent_rel}（{e}）")
        tmp_name = f".{name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
        try:
            try:
                lst = os.stat(name, dir_fd=dir_fd,
                              follow_symlinks=False)
                if not stat.S_ISREG(lst.st_mode) or lst.st_nlink > 1:
                    raise OpError(
                        "目标是符号链接/硬链接/非普通文件，拒绝写入")
                mode = lst.st_mode & 0o755
            except FileNotFoundError:
                mode = 0o600
            fd = os.open(tmp_name,
                         os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                         0o600, dir_fd=dir_fd)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                os.chmod(tmp_name, mode, dir_fd=dir_fd)
                if expected_hash is not None:
                    try:
                        current = self.read_target(abs_path)
                        current_hash = sha256_hex(current)
                    except OpError:
                        current_hash = ""
                    if current_hash != expected_hash:
                        raise OpError(
                            "冲突：写入前复核发现文件已被其他修改"
                            "（当前 hash 与 baseHash 不符），未覆盖",
                            code="conflict")
                if create_only:
                    try:
                        os.link(tmp_name, name, src_dir_fd=dir_fd,
                                dst_dir_fd=dir_fd)
                    except FileExistsError:
                        raise OpError(
                            "冲突：目标文件已存在（新建竞态），未覆盖",
                            code="conflict")
                    os.unlink(tmp_name, dir_fd=dir_fd)
                else:
                    # Re-check target type in the pinned dir right
                    # before rename: a swap to symlink/hardlink
                    # after the first check must not be renamed
                    # over (rename would replace the link itself,
                    # but the version check would be meaningless).
                    try:
                        lst = os.stat(name, dir_fd=dir_fd,
                                      follow_symlinks=False)
                        if not stat.S_ISREG(lst.st_mode) \
                                or lst.st_nlink > 1:
                            raise OpError(
                                "冲突：目标已被替换为链接/非普通文件，"
                                "未覆盖", code="conflict")
                    except FileNotFoundError:
                        pass
                    os.rename(tmp_name, name, src_dir_fd=dir_fd,
                              dst_dir_fd=dir_fd)
                os.fsync(dir_fd)
            except PermissionError as e:
                raise permission_op_error(f"写入 ~/{rel}", e)
            finally:
                try:
                    os.unlink(tmp_name, dir_fd=dir_fd)
                except OSError:
                    pass
        finally:
            os.close(dir_fd)

    def quarantine_delete(self, abs_path: Path, expected_inode=None,
                          expected_hash=None):
        """Delete exactly the verified inode, race-free.

        Rename the name to a random quarantine name inside the
        pinned parent dir (atomic), verify inode/hash on the
        quarantined file, then unlink it. A file swapped in
        after preflight lands in quarantine, fails verification,
        and is restored by linkat (create-only) — it is never
        unlinked. If restore is impossible because a new file
        took the name, the quarantined copy is kept and named
        in the error instead of being destroyed."""
        rel = self._rel_of(abs_path)
        parent_rel, _, name = rel.rpartition("/")
        dir_fd = open_home_dir_fd(self.home, parent_rel)
        qname = f".{name}.del-{os.getpid()}-{secrets.token_hex(6)}"
        try:
            os.rename(name, qname, src_dir_fd=dir_fd,
                      dst_dir_fd=dir_fd)
            try:
                lst = os.stat(qname, dir_fd=dir_fd,
                              follow_symlinks=False)
                ok = stat.S_ISREG(lst.st_mode) and lst.st_nlink == 1
                if expected_inode is not None \
                        and lst.st_ino != expected_inode:
                    ok = False
                if ok and expected_hash is not None:
                    data = read_home_file(
                        self.home,
                        f"{parent_rel}/{qname}" if parent_rel
                        else qname,
                        MAX_TARGET_BYTES)
                    ok = sha256_hex(data) == expected_hash
            except (OSError, ValueError):
                ok = False
            if not ok:
                try:
                    os.link(qname, name, src_dir_fd=dir_fd,
                            dst_dir_fd=dir_fd)
                    os.unlink(qname, dir_fd=dir_fd)
                    restored = True
                except OSError:
                    restored = False
                raise OpError(
                    f"冲突：删除前复核发现 ~/{rel} 已被替换，未删除"
                    + ("" if restored else
                       f"（原文件保存在同目录 {qname}，请人工处理）"),
                    code="conflict")
            os.unlink(qname, dir_fd=dir_fd)
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)

    def backup(self, rel: str, original: bytes, kind: str) -> str:
        """Write a backup; raise OpError on any failure (abort the op).

        create_only + retry on name collision: two backups in the
        same microsecond (or a planted file with the generated
        name) must never silently overwrite an earlier backup."""
        backup_dir = self.home / BACKUP_DIR_REL
        last_error = None
        for attempt in range(10):
            stamp = datetime.now(timezone.utc).strftime(
                "%Y%m%d-%H%M%S-%f")
            if attempt:
                # Frozen/coarse clock: vary the stamp so retries
                # can actually land on a fresh name.
                stamp = f"{stamp}-{attempt}"
            if not re.fullmatch(r"[\w-]+", kind):
                raise OpError(f"备份 kind 不合法：{kind!r}")
            name = f"{encode_backup_source(rel)}.{stamp}.{kind}.bak"
            if not is_backup_name(name):
                raise OpError(f"生成的备份名不合法：{name}")
            try:
                self.atomic_write(backup_dir / name, original,
                                  create_only=True)
                back = self.read_target(
                    backup_dir / name,
                    max_bytes=max(1, len(original)))
            except OpError as e:
                if e.code == "conflict":
                    last_error = e
                    continue
                raise
            except OSError as e:
                raise OpError(f"备份失败，已中止（原文件未动）：{e}")
            if sha256_hex(back) != sha256_hex(original):
                raise OpError("备份回读校验不一致，已中止（原文件未动）")
            self.batch_backups.add(name)
            return name
        raise OpError(f"备份名反复冲突，已中止（原文件未动）：{last_error}")

    # ---------- ops ----------
    def op_whitelist_sync(self, p):
        entries_in = p.get("entries")
        if entries_in is None and isinstance(p.get("hashes"), list):
            entries_in = [{"hash": h} for h in p["hashes"]]
        # Cap matches the hook-side reader (10000): a DB past the
        # old 2000 cap could never sync its whitelist again.
        if not isinstance(entries_in, list) or len(entries_in) > 10000:
            raise OpError("whitelist-sync 需要 entries 数组（上限 10000）")
        # Payload count/hashes, when present, must agree with
        # entries (a mismatched payload is corrupt, not a sync).
        if "count" in p and p.get("count") != len(entries_in):
            raise OpError("whitelist-sync count 与 entries 条数不一致")
        entries = []
        seen_hashes = set()
        snippet_total = 0
        for e in entries_in:
            if not isinstance(e, dict) \
                    or not isinstance(e.get("hash"), str) \
                    or not e["hash"] or len(e["hash"]) > 200:
                raise OpError("whitelist 条目缺少合法 hash")
            if e["hash"] in seen_hashes:
                raise OpError(f"whitelist 条目 hash 重复：{e['hash']}")
            seen_hashes.add(e["hash"])
            path = e.get("path", "")
            line = e.get("line", 0)
            snippet = e.get("snippet", "")
            if not isinstance(path, str) or len(path) > 300 \
                    or isinstance(line, bool) \
                    or not isinstance(line, int) or line < 0 \
                    or not isinstance(snippet, str) \
                    or len(snippet) > 100_000:
                raise OpError("whitelist 条目 path/line/snippet 不合法")
            snippet_total += len(snippet)
            if snippet_total > 2_000_000:
                raise OpError(
                    "whitelist snippet 总长超过上限（2000000 字符）")
            entries.append({"hash": e["hash"], "path": path,
                            "line": line, "snippet": snippet})
        if "hashes" in p and p.get("hashes") != \
                [e["hash"] for e in entries]:
            raise OpError("whitelist-sync hashes 与 entries 不一致")
        payload = {
            "version": 1,
            "source": "memory-manager restriction whitelist (user-confirmed in UI)",
            "count": len(entries),
            "hashes": [e["hash"] for e in entries],
            "entries": entries,
            "updatedAt": utc_now_iso(),
        }
        if isinstance(p.get("settingId"), str) and p["settingId"]:
            payload["settingId"] = p["settingId"][:200]
        target = self.home / "workspace/memory-tools/restriction-whitelist.json"
        # Anti-wipe guard: an empty/stale space DB once exported count=0
        # over 78 user-confirmed entries. Refuse a sudden drop (old>0 and
        # new < old/2) unless the payload explicitly marks a deliberate
        # user deletion: all=true (the UI "clear all" action) or
        # force=true (single/multi-select removal and stale-prune syncs
        # the user triggered, which can legitimately drop past half).
        # An unmarked empty export / sudden drop is still refused and
        # the old file stays untouched so the owner can recover instead
        # of silently losing the whitelist. Only the JSON boolean true
        # counts — a truthy string/number is not the marker.
        old_bytes = self.read_target(
            target, max_bytes=MAX_TARGET_BYTES, allow_missing=True)
        old_count = 0
        if old_bytes:
            try:
                old = loads_json_safe(old_bytes)
                if isinstance(old, dict):
                    if isinstance(old.get("entries"), list):
                        old_count = len(old["entries"])
                    elif isinstance(old.get("hashes"), list):
                        old_count = len(old["hashes"])
                    elif isinstance(old.get("count"), int):
                        old_count = old["count"]
            except (ValueError, UnicodeDecodeError):
                old_count = 0  # unparseable old file: backup still taken
        deliberate_delete = p.get("all") is True \
            or p.get("force") is True
        if old_count > 0 and len(entries) * 2 < old_count \
                and not deliberate_delete:
            raise OpError(
                f"白名单条数骤降（旧 {old_count} 条 → 新 {len(entries)} 条），"
                "疑似空间 DB 空导出覆盖，已拒绝落盘、旧文件未动；"
                "确系主动删除请带 payload force=true"
                "（清空全部为 all=true）")
        if self.dry_run:
            return (f"dry-run：将同步 restriction-whitelist.json "
                    f"entries={len(entries)}（no-op，未写入）")
        backup_note = "（新建文件，原文件已不存在，无原文件可备份）"
        if old_bytes:
            backup_name = self.backup(
                "workspace/memory-tools/restriction-whitelist.json",
                old_bytes, "pre-edit")
            backup_note = f"（旧白名单备份 backups/{backup_name}）"
        self.atomic_write(
            target,
            (json.dumps(payload, ensure_ascii=True, indent=2)
             + "\n").encode(),
            expected_hash=sha256_hex(old_bytes)
            if old_bytes is not None else None,
            create_only=old_bytes is None)
        back = loads_json_safe(self.read_target(
            target, max_bytes=MAX_WRITE_BYTES))
        if back.get("count") != len(entries) or back.get("hashes") != payload["hashes"] \
                or len(back.get("entries", [])) != len(entries):
            raise OpError("白名单文件回读验证不一致")
        return (f"白名单已同步 restriction-whitelist.json "
                f"entries={len(entries)} count={len(entries)}"
                f"{backup_note}")

    def op_pending_mirror(self, p):
        # Strict mirror validation: count and ids must both be
        # present and agree exactly. The previous leniency
        # (ids non-empty silently overrides count; missing ids
        # defaults to []) let a corrupt payload write a mirror
        # the hook then trusted (count>0 with no ids wakes
        # forever; count=0 with ids silences real pushes).
        if "ids" not in p or "count" not in p:
            raise OpError("pending-mirror 需要 count 与 ids 两字段")
        ids = p.get("ids")
        if not isinstance(ids, list) or len(ids) > 10000 or not all(
                isinstance(i, int) and not isinstance(i, bool)
                and 0 < i <= 9007199254740991 for i in ids):
            raise OpError("pending-mirror 需要正整数 ids 数组")
        if len(set(ids)) != len(ids):
            raise OpError("pending-mirror ids 有重复")
        count = p.get("count")
        if not isinstance(count, int) or isinstance(count, bool) \
                or count != len(ids):
            raise OpError(
                f"pending-mirror count 与 ids 条数不一致"
                f"（count={count!r}，ids={len(ids)}）")
        # Optional payload timestamps: any provided updatedAt/
        # setAt must be a sane, non-future instant (a future
        # stamp is rejected outright rather than written — it
        # would make the mirror look fresh forever and fence
        # out real updates). Fencing is setAt against setAt
        # only (stored_set_at/setting_is_stale, like the setting
        # ops): updatedAt in the file is the LANDING time of
        # the last apply, so comparing a sender setAt against
        # it mis-fences a legitimately newer mirror whose
        # batch merely landed late. A legacy payload without
        # setAt never fences, and a legacy file without setAt
        # carries no fencing stamp — but a legacy overwrite
        # must PRESERVE a stored setAt (below): dropping it
        # would disarm fencing, letting a late pre-legacy
        # batch with an older setAt roll the mirror back.
        set_at_dt = None
        for key in ("setAt", "updatedAt"):
            if p.get(key) is None:
                continue
            parsed = parse_iso8601(p.get(key))
            if parsed is None:
                raise OpError("pending-mirror 时间戳不是合法 ISO8601")
            if parsed > datetime.now(timezone.utc) \
                    + timedelta(minutes=5):
                raise OpError("pending-mirror 时间戳在未来，拒绝写入")
            if key == "setAt":
                set_at_dt = parsed
        target = self.home / "workspace/memory-tools/pending-push.json"
        if set_at_dt is not None and self.setting_is_stale(
                "workspace/memory-tools/pending-push.json", set_at_dt):
            # Late old batch: keep the newer mirror. Note
            # still carries count/ids of THIS payload for the
            # server receipt cross-check, marked superseded.
            return (f"待推送镜像已过期跳过 pending-push.json "
                    f"count={count} ids={len(ids)}"
                    "（已有更新镜像，不回滚，no-op）")
        old_bytes = self.read_target(
            target, max_bytes=MAX_STATE_BYTES, allow_missing=True)
        if set_at_dt is None and old_bytes:
            # Legacy payload (no setAt): keep the stored fencing
            # stamp so older setAt batches stay fenced out after
            # this overwrite. stored_set_at ignores unparseable
            # or far-future poison stamps (those are dropped).
            try:
                _existing = loads_json_safe(old_bytes)
            except (ValueError, UnicodeDecodeError):
                _existing = None
            if isinstance(_existing, dict):
                set_at_dt = stored_set_at(_existing)
        payload = {"count": count, "ids": ids,
                   "updatedAt": utc_now_iso()}
        if set_at_dt is not None:
            payload["setAt"] = set_at_dt.astimezone(timezone.utc) \
                .isoformat().replace("+00:00", "Z")
        if self.dry_run:
            return (f"dry-run：将写 pending-push.json count={count} "
                    f"ids={len(ids)}（no-op，未写入）")
        self.atomic_write(
            target,
            (json.dumps(payload, ensure_ascii=True, indent=2)
             + "\n").encode(),
            expected_hash=sha256_hex(old_bytes)
            if old_bytes is not None else None,
            create_only=old_bytes is None)
        back = loads_json_safe(self.read_target(
            target, max_bytes=MAX_STATE_BYTES))
        if back.get("count") != count or back.get("ids") != ids \
                or back.get("setAt") != payload.get("setAt"):
            raise OpError("待推送镜像回读验证不一致")
        return (f"待推送镜像已写 pending-push.json count={count} "
                f"ids={len(ids)}")

    # ---------- setting ops (deterministic mirror channel) ----------
    @staticmethod
    def validate_setting_payload(p, kind):
        """Strict {version:1, settingId:str, setAt:ISO8601} validation.

        version must be the int 1 (bool True == 1 in Python, so a plain
        == check would wrongly accept it); settingId/setAt make every
        payload unique so toggle A->B->A is never deduped away.
        Returns (setting_id, effective_set_at_dt): the fencing
        stamp, future-clamped (see effective_set_at)."""
        version = p.get("version")
        if not isinstance(version, int) or isinstance(version, bool) \
                or version != 1:
            raise OpError(f"{kind} 需要 version=1")
        setting_id = p.get("settingId")
        if not isinstance(setting_id, str) or not setting_id.strip() \
                or len(setting_id) > 200:
            raise OpError(f"{kind} 需要非空字符串 settingId")
        set_at_dt = parse_iso8601(p.get("setAt"))
        if set_at_dt is None:
            raise OpError(
                f"{kind} setAt 不是合法 ISO8601：{p.get('setAt')!r}")
        return setting_id, effective_set_at(set_at_dt)

    def write_setting_file(self, rel, payload, old_bytes="unset"):
        target = self.home / rel
        if old_bytes == "unset":
            old_bytes = self.read_target(
                target, max_bytes=MAX_STATE_BYTES,
                allow_missing=True)
        self.atomic_write(
            target,
            (json.dumps(payload, ensure_ascii=True, indent=2) + "\n")
            .encode(),
            expected_hash=sha256_hex(old_bytes)
            if old_bytes is not None else None,
            create_only=old_bytes is None)
        return loads_json_safe(self.read_target(
            target, max_bytes=MAX_WRITE_BYTES))

    def setting_is_stale(self, rel, set_at_dt):
        """True when the existing state file carries a NEWER
        fencing stamp than this op: a late-arriving old batch
        must not roll the setting back. Equal stamps apply
        (same-millisecond toggles / retries are indistinguishable
        and last-arrival-wins is the only option)."""
        existing = read_state_json(self.home, rel)
        stored = stored_set_at(existing)
        return stored is not None and stored > set_at_dt

    def op_bool_setting(self, p, kind, rel, label):
        """Shared boolean setting op (evidence-card / praise-memory):
        strict payload validation, atomic {version:1, enabled,
        updatedAt} write, read-back verify, receipt note naming the
        file + enabled=true|false for the server contract."""
        setting_id, set_at_dt = self.validate_setting_payload(p, kind)
        enabled = p.get("enabled")
        # Strict bool: isinstance(1, bool) is False, so int 0/1 and
        # "true" are all rejected here.
        if not isinstance(enabled, bool):
            raise OpError(f"{kind} 需要布尔 enabled")
        enabled_str = "true" if enabled else "false"
        if self.dry_run:
            return (f"dry-run：将写 ~/{rel} "
                    f"enabled={enabled_str}（no-op，未写入）")
        if self.setting_is_stale(rel, set_at_dt):
            return (f"{label}已过期跳过 ~/{rel} "
                    f"enabled={enabled_str}"
                    "（已有更新设置，不回滚，no-op）")
        payload = {"version": 1, "enabled": enabled,
                   "settingId": setting_id,
                   "setAt": set_at_dt.astimezone(timezone.utc)
                   .isoformat().replace("+00:00", "Z"),
                   "updatedAt": utc_now_iso()}
        back = self.write_setting_file(rel, payload)
        if back != payload:
            raise OpError(f"{rel.rsplit('/', 1)[-1]} 回读验证不一致")
        return (f"{label}已写 ~/{rel} "
                f"enabled={enabled_str}")

    def op_evidence_card_setting(self, p):
        return self.op_bool_setting(
            p, "evidence-card-setting", EVIDENCE_CARD_REL, "证据卡片开关")

    def op_praise_memory_setting(self, p):
        return self.op_bool_setting(
            p, "praise-memory-setting", PRAISE_MEMORY_REL, "夸奖记忆开关")

    def op_inventory_scope_setting(self, p):
        setting_id, set_at_dt = self.validate_setting_payload(
            p, "inventory-scope-setting")
        if "added" not in p:
            raise OpError(
                "inventory-scope-setting 需要 added 数组"
                "（新格式 entries/added/removedDefaults，"
                "或旧格式 added/removed）")
        has_entries = "entries" in p
        has_removed_defaults = "removedDefaults" in p
        has_removed = "removed" in p
        if has_entries or has_removed_defaults:
            # Server payload: the full triple is required (a legacy
            # removed list may additionally merge in).
            if not (has_entries and has_removed_defaults):
                raise OpError(
                    "inventory-scope-setting 新格式需要完整 "
                    "entries/added/removedDefaults 数组")
        elif not has_removed:
            raise OpError(
                "inventory-scope-setting 需要完整 added/removed 数组"
                "（旧格式）或 entries/added/removedDefaults（新格式）")
        added_paths, added_kinds = parse_added_payload(p["added"])
        removed_defaults = (parse_removed_defaults(p["removedDefaults"])
                            if has_removed_defaults else [])
        unmapped = [i for i in removed_defaults
                    if i not in DEFAULT_SCOPE_ID_TO_PATH]
        removed_mapped = [DEFAULT_SCOPE_ID_TO_PATH[i]
                          for i in removed_defaults
                          if i in DEFAULT_SCOPE_ID_TO_PATH]
        removed_legacy = []
        if has_removed:
            if not isinstance(p["removed"], list):
                raise OpError(
                    "inventory-scope-setting removed 须为路径字符串数组")
            removed_legacy = list(p["removed"])
        # One validation pass over the string lists the collector
        # will apply: strict customs, default-aware removals,
        # overlap (incl. glob patterns) rejected.
        added, removed = validate_scope_entries(
            added_paths, removed_mapped + removed_legacy)
        if not has_removed_defaults:
            # Legacy payload: record which default entries the
            # removed paths correspond to, so the file's
            # removedDefaults provenance stays truthful.
            removed_defaults = sorted(
                i for i, path in DEFAULT_SCOPE_ID_TO_PATH.items()
                if path in removed)
            unmapped = []
        if has_entries:
            entries = validate_effective_entries(p["entries"])
        else:
            # Legacy payload: synthesize the effective entries the
            # server would have sent (defaults minus removals, plus
            # customs not already in the default list).
            removed_set = set(removed)
            entries = [
                {"path": d["path"], "kind": d["kind"],
                 "source": "default", "label": d["label"],
                 "readonly": d["readonly"]}
                for d in DEFAULT_INVENTORY_SCOPE
                if d["path"] not in removed_set]
            present = {e["path"] for e in entries}
            entries += [
                {"path": a, "kind": added_kinds[a], "source": "custom",
                 "label": "自定义", "readonly": False}
                for a in added if a not in present]
        counts = (f"entries={len(entries)} added={len(added)} "
                  f"removed={len(removed)} "
                  f"removedDefaults={len(removed_defaults)}")
        unmapped_note = ""
        if unmapped:
            # Character-capped like the other receipt name lists:
            # 10 unmapped ids can each be 300 chars and push the
            # note past the server bound on their own.
            shown = capped_name_list(unmapped).replace("、", ", ")
            unmapped_note = (
                f"；未映射 removedDefaults {len(unmapped)} 条"
                f"（保留在 removedDefaults、未计入 removed）：{shown}")
        if self.dry_run:
            return (f"dry-run：将写 ~/{SCOPE_REL} {counts}"
                    f"{unmapped_note}（no-op，未写入）")
        if self.setting_is_stale(SCOPE_REL, set_at_dt):
            return (f"盘点范围已过期跳过 ~/{SCOPE_REL} {counts}"
                    f"{unmapped_note}（已有更新设置，不回滚，no-op）")
        payload = {"version": 1, "entries": entries, "added": added,
                   "removed": removed,
                   "removedDefaults": removed_defaults,
                   "settingId": setting_id,
                   "setAt": set_at_dt.astimezone(timezone.utc)
                   .isoformat().replace("+00:00", "Z"),
                   "updatedAt": utc_now_iso()}
        back = self.write_setting_file(SCOPE_REL, payload)
        if back != payload:
            raise OpError("inventory-scope.json 回读验证不一致")
        return f"盘点范围已写 ~/{SCOPE_REL} {counts}{unmapped_note}"

    def op_save_file(self, p):
        rel, abs_path = self.resolve(p.get("path", ""))
        content = p.get("content")
        if not isinstance(content, str) or len(content) > 1_000_000:
            raise OpError(
                "save-file 需要字符串 content（上限 1000000 字符，"
                "与服务端快照单文件上限对齐）")
        new_bytes = content.encode("utf8")
        new_hash = p.get("newHash") or p.get("contentHash") or sha256_hex(new_bytes)
        if new_hash != sha256_hex(new_bytes):
            raise OpError("newHash 与 content 的 sha256 不一致，拒绝保存")
        base_hash = p.get("baseHash")
        if not isinstance(base_hash, str):
            base_hash = ""
        # Chained-sibling repair (server mergeFlushingFailure-
        # SiblingPayload): when the flushing save this op chained
        # on failed, its receipt does not prove it never landed,
        # so the disk may hold the flushing base (baseHash) or
        # its result (altBaseHashes). Accept exactly those proven
        # states; any third state still conflicts. Only well-
        # formed sha256 alternates count, capped — a malformed
        # list never widens the accepted set.
        alt_hashes = alt_base_hashes(p.get("altBaseHashes"))
        accepted_hashes = ([base_hash] if SHA256_HEX_RE.match(base_hash)
                           else []) + alt_hashes
        current = self.read_target(abs_path, allow_missing=True)
        current_hash = sha256_hex(current) if current is not None else ""
        if current is not None and sha256_hex(current) == new_hash:
            return f"~/{rel} 已是目标内容，无需保存（no-op）"
        if current is not None:
            # Overwriting an existing file without a verifiable base
            # version is a blind overwrite: refuse. The empty base
            # only ever means "base = file does not exist" (recreate
            # after delete), never "overwrite whatever is there".
            if not accepted_hashes:
                raise OpError(
                    "冲突：save-file 缺少合法 baseHash 而目标文件已存在，"
                    "拒绝无版本核对覆盖（请重新同步快照后重试）",
                    code="conflict")
            if current_hash not in accepted_hashes:
                raise OpError("冲突：文件已被其他修改（当前 hash 既非 baseHash/altBaseHashes 也非 newHash），未覆盖", code="conflict")
        # Restore-after-delete: the file is gone on disk but the payload
        # says recreating it is intended — explicit createIfMissing, an
        # absent/empty base, or a base that was the empty recreated
        # snapshot entry (baseHash == sha256(""), which is what the
        # server enqueues today when restoring from a backup after the
        # source was deleted). A non-empty base with no marker still
        # conflicts: something deleted real content after enqueue.
        base_absent = (
            not base_hash
            or base_hash == sha256_hex(b"")
            or (p.get("baseContent") in (None, "") and "baseContent" in p)
            or p.get("baseMissing") is True
            or p.get("baseExists") is False
        )
        recreate = current is None and (
            p.get("createIfMissing") is True or base_absent
        )
        if current is None and not recreate:
            raise OpError("冲突：文件已不存在但 baseHash 非空且未标记 createIfMissing，未重建", code="conflict")
        if self.dry_run:
            verb = "新建" if current is None else "保存"
            return f"dry-run：将{verb} ~/{rel}（no-op，未写入）"
        backup_name = ""
        if current is not None:
            backup_name = self.backup(rel, current, "pre-edit")
        # Final recheck inside atomic_write: a non-lock writer
        # that changed the file since baseHash verification (or
        # created it during a recreate) conflicts instead of
        # being clobbered.
        self.atomic_write(
            abs_path, new_bytes,
            expected_hash=current_hash if current is not None else None,
            create_only=current is None)
        if sha256_hex(self.read_target(abs_path)) != new_hash:
            raise OpError("保存后回读 hash 不一致")
        self.memory_changed = True
        if backup_name:
            return (f"已保存 ~/{rel}"
                    f"（备份 ~/{BACKUP_DIR_REL}/{backup_name}）")
        # Newly created / restored: no original existed, so there is
        # honestly no backup to name. The 新建 marker plus the
        # 文件已不存在 statement is the receipt evidence.
        return f"已新建 ~/{rel}（新建文件，原文件已不存在，无原文件可备份）"

    def op_delete_file(self, p):
        rel, abs_path = self.resolve(p.get("path", ""))
        original = self.read_target(abs_path, allow_missing=True)
        if original is None:
            return f"~/{rel} 文件已不存在，无需删除（no-op）"
        # Version check: only delete a proven version — baseHash,
        # or an altBaseHashes state from a cross-kind chained-
        # sibling repair (save/delete-lines flushing op may or
        # may not have landed; disk holds its base or its
        # result, both proven). A missing/malformed base with no
        # valid alt, or any third state, conflicts and the file
        # is kept (never delete a newer version sight unseen).
        base_hash = p.get("baseHash")
        accepted_hashes = (
            [base_hash] if isinstance(base_hash, str)
            and SHA256_HEX_RE.match(base_hash) else []
        ) + alt_base_hashes(p.get("altBaseHashes"))
        if not accepted_hashes:
            raise OpError(
                "冲突：delete-file 缺少合法 baseHash，拒绝无版本核对"
                "删除（请重新同步快照后重试）", code="conflict")
        current_hash = sha256_hex(original)
        if current_hash not in accepted_hashes:
            raise OpError(
                "冲突：文件已被其他修改（当前 hash 既非 baseHash/"
                "altBaseHashes），未删除", code="conflict")
        if self.dry_run:
            return f"dry-run：将删除 ~/{rel}（no-op，未写入）"
        name = self.backup(rel, original, "pre-delete")
        # Quarantine-rename + hash verify + unlink: only the
        # exact proven version present is deleted, even if the
        # name was swapped after the backup.
        try:
            self.quarantine_delete(
                abs_path, expected_hash=current_hash)
        except PermissionError as e:
            raise permission_op_error(f"删除 ~/{rel}", e)
        self.memory_changed = True
        return f"已删除 ~/{rel}（备份 ~/{BACKUP_DIR_REL}/{name}）"

    def _delete_lines_stages(self, p):
        """Validate + normalize the guarded delete-lines payload.

        Accepted shapes (all must carry baseHash/afterHash per file
        stage and contextHash per item; anything else is refused so
        a legacy/unguarded payload can never delete by text alone):
          {"stages": [{path, baseHash, afterHash, items: [...]}]}
          {"files": [{path, baseHash, afterHash}], "items": [...]}
          {"path", "baseHash", "afterHash", "items": [...]}
        """
        raw_stages = p.get("stages")
        if raw_stages is None and isinstance(p.get("files"), list) \
                and p["files"] and isinstance(p.get("items"), list):
            # Group items by path once: scanning all items per
            # file was O(files x items) planning.
            items_by_path = {}
            for it in p["items"]:
                if isinstance(it, dict):
                    items_by_path.setdefault(
                        it.get("path") or p.get("path"),
                        []).append(it)
            raw_stages = []
            for entry in p["files"]:
                if not isinstance(entry, dict):
                    raise OpError("delete-lines files 条目不合法",
                                  code="conflict")
                raw_stages.append({
                    **entry,
                    "items": items_by_path.get(
                        entry.get("path"), []),
                })
        if raw_stages is None and p.get("baseHash") \
                and isinstance(p.get("items"), list) and p["items"]:
            first = p["items"][0] if isinstance(p["items"][0], dict) \
                else {}
            raw_stages = [{
                "path": p.get("path") or first.get("path"),
                "baseHash": p.get("baseHash"),
                "altBaseHashes": p.get("altBaseHashes"),
                "afterHash": p.get("afterHash"),
                "items": p["items"],
            }]
        # Stages cap matches the total-items cap below: merged
        # pending delete-lines ops (one stage per file per chunk)
        # legitimately exceed the old 500-stage ceiling and the
        # merged op could never land.
        if not isinstance(raw_stages, list) or not raw_stages \
                or len(raw_stages) > 5000:
            raise OpError(
                "delete-lines 缺少 baseHash/上下文哈希（stages），"
                "拒绝按文本盲删，请重新扫描后重试", code="conflict")
        stages = []
        for stage in raw_stages:
            if not isinstance(stage, dict):
                raise OpError("delete-lines stage 不合法", code="conflict")
            path = stage.get("path") or p.get("path") or ""
            base_hash = stage.get("baseHash")
            after_hash = stage.get("afterHash")
            items = stage.get("items")
            if not isinstance(path, str) or not path:
                raise OpError("delete-lines stage 缺少 path",
                              code="conflict")
            if not (isinstance(base_hash, str)
                    and SHA256_HEX_RE.match(base_hash)) \
                    or not (isinstance(after_hash, str)
                            and SHA256_HEX_RE.match(after_hash)):
                raise OpError(
                    f"delete-lines stage 缺少合法 baseHash/afterHash："
                    f"{path}，拒绝删行，请重新扫描后重试",
                    code="conflict")
            if not isinstance(items, list) or not items \
                    or len(items) > 5000:
                raise OpError(
                    f"delete-lines stage 需要非空 items：{path}",
                    code="conflict")
            norm_items = []
            for it in items:
                if not isinstance(it, dict) \
                        or not isinstance(it.get("text"), str) \
                        or not it["text"].strip() \
                        or len(it["text"]) > 100_000:
                    raise OpError("delete-lines 条目缺少 text",
                                  code="conflict")
                if it.get("path") and it["path"] != path:
                    raise OpError(
                        "delete-lines 条目 path 与 stage path 不一致："
                        f"{it['path']} != {path}", code="conflict")
                context_hash = it.get("contextHash")
                if not (isinstance(context_hash, str)
                        and SHA256_HEX_RE.match(context_hash)):
                    raise OpError(
                        f"delete-lines 条目缺少合法上下文哈希：{path}"
                        f" 第 {it.get('line')} 行，拒绝删行，"
                        "请重新扫描后重试", code="conflict")
                line = it.get("line")
                if isinstance(line, bool) or not isinstance(line, int) \
                        or line < 0:
                    line = 0
                norm_items.append({
                    "text": it["text"].strip(),
                    "line": line,
                    "contextHash": context_hash,
                })
            stages.append({
                "path": path, "baseHash": base_hash,
                # Cross-kind repair (save->delete-lines): stage
                # re-based onto the flushing base, its result in
                # altBaseHashes. Either proven state may be on
                # disk; planning accepts both (below).
                "altBaseHashes": alt_base_hashes(
                    stage.get("altBaseHashes")),
                "afterHash": after_hash, "items": norm_items})
        # Total caps across stages (per-stage caps alone allowed
        # many stages x 5000 items of quadratic planning).
        total_items = sum(len(st["items"]) for st in stages)
        total_text = sum(len(it["text"]) for st in stages
                         for it in st["items"])
        if total_items > 5000 or total_text > 2_000_000:
            raise OpError(
                "delete-lines 条目总量超过上限"
                "（5000 条 / 2000000 字符），拒绝删行",
                code="conflict")
        flat = p.get("items")
        if isinstance(flat, list) and flat:
            staged = sum(len(s["items"]) for s in stages)
            if len(flat) != staged:
                raise OpError(
                    "delete-lines payload items 与 stages 条数不一致"
                    f"（{len(flat)} != {staged}），拒绝删行",
                    code="conflict")
        return stages

    def _adjacency_proof(self, lines, wanted):
        """True iff every (target, contextHash) in wanted has an
        adjacent (prev, next) pair in lines re-framing to its
        hash. wanted maps (target, hash) -> expected pair
        position (index of the prev line; -1 = file start) or
        None. Positions are examined outward from the expected
        one; total examined positions across the whole op are
        capped by DELETE_LINES_ADJACENCY_BUDGET (shared via
        self._adjacency_budget, reset by op_delete_lines), each
        wanted entry getting a fair share of what remains so one
        unprovable entry cannot starve the rest. Returns False
        when proof is absent OR the budget runs out first — the
        caller conflicts either way, which is the safe outcome;
        the exact-afterHash retry never reaches here."""
        budget = getattr(self, "_adjacency_budget",
                         DELETE_LINES_ADJACENCY_BUDGET)

        def frame(part):
            if part is None:
                return b"-1:"
            raw = part.encode("utf8", errors="backslashreplace")
            return str(len(raw)).encode("ascii") + b":" + raw

        # Pre-framed line bytes once: the inner loop is then one
        # sha256 over three ready byte strings, no re-encoding.
        framed_lines = [frame(line) for line in lines]
        framed_none = b"-1:"
        n = len(lines)
        # Pair position pos names prev=lines[pos] (pos=-1: None,
        # next=lines[0]); next is lines[pos+1] or None at the end.
        entries = list(wanted.items())
        try:
            for idx, ((target, context_hash), expected) \
                    in enumerate(entries):
                remaining_entries = len(entries) - idx
                share = max(1, budget // remaining_entries) \
                    if budget > 0 else 0
                if share <= 0:
                    return False
                target_framed = frame(target)
                tried = set()
                found = False
                examined = 0

                def check(pos):
                    """Examine pair at pos; True when it proves."""
                    nonlocal examined
                    if pos < -1 or pos > n - 1:
                        return False
                    prev_line = lines[pos] if pos >= 0 else None
                    next_line = lines[pos + 1] \
                        if pos + 1 < n else None
                    pair = (prev_line, next_line)
                    examined += 1
                    if pair in tried:
                        return False
                    tried.add(pair)
                    prev_framed = framed_lines[pos] \
                        if pos >= 0 else framed_none
                    next_framed = framed_lines[pos + 1] \
                        if pos + 1 < n else framed_none
                    digest = hashlib.sha256(
                        prev_framed + target_framed
                        + next_framed).hexdigest()
                    return digest == context_hash

                # Degenerate empty-file pair (None, None) is not a
                # positional pair above when lines == [""].
                if lines in ([], [""]):
                    examined += 1
                    digest = hashlib.sha256(
                        framed_none + target_framed
                        + framed_none).hexdigest()
                    found = digest == context_hash
                if not found:
                    if expected is None:
                        positions = range(-1, n)
                        for pos in positions:
                            if examined >= share:
                                break
                            if check(pos):
                                found = True
                                break
                    else:
                        center = min(max(expected, -1), n - 1) \
                            if n else -1
                        radius = 0
                        while examined < share:
                            if radius == 0:
                                candidates = (center,)
                            else:
                                candidates = (center + radius,
                                              center - radius)
                            in_bounds = False
                            for pos in candidates:
                                if -1 <= pos <= n - 1:
                                    in_bounds = True
                                    if examined >= share:
                                        break
                                    if check(pos):
                                        found = True
                                        break
                            if found or not in_bounds:
                                break
                            radius += 1
                budget -= examined
                if not found:
                    return False
            return True
        finally:
            self._adjacency_budget = max(0, budget)

    def _plan_delete_lines_stage(self, plan, stage):
        """Verify one stage against the plan's simulated content and
        advance it. Returns (deleted, already_deleted). Raises
        OpError(conflict) without touching disk on any mismatch.

        Complexity: indexes are built once per stage — stripped
        text -> indices, long-line prefix -> indices, next
        non-subordinate index per line (reverse scan). Candidate
        lists are built in ONE pass per distinct target (pool
        occurrences hashed once, grouped by contextHash), not
        one pool scan per (target, contextHash) item — the old
        shape was O(items x pool) when many items shared a text.
        A BIT per candidate list gives nearest-unused assignment
        in O(log n) per item; subordinate ranges merge as
        intervals. The already-deleted adjacency proof is the
        one inherently targets x pairs search (a contextHash
        cannot be inverted to its prev/next lines), so it runs
        proximity-first from each item's expected position under
        a per-op work budget (DELETE_LINES_ADJACENCY_BUDGET);
        budget exhaustion without proof conflicts instead of
        holding the global lock for seconds."""
        rel = plan["rel"]
        text = plan["text"]
        lines = text.split("\n")
        current_hash = sha256_hex(text.encode("utf8"))
        items = stage["items"]
        # Next non-subordinate index for every line, O(lines).
        next_ctx = [len(lines)] * (len(lines) + 1)
        nxt = len(lines)
        for i in range(len(lines) - 1, -1, -1):
            next_ctx[i] = nxt
            if not SUBORDINATE_LINE_RE.match(lines[i]):
                nxt = i
        # Stripped-text index + long-line prefix index, O(lines).
        # Stripped forms are kept: re-stripping per pool filter
        # repeated the work for every distinct long target.
        stripped_lines = [line.strip() for line in lines]
        by_text = {}
        by_prefix = {}
        for i, stripped in enumerate(stripped_lines):
            by_text.setdefault(stripped, []).append(i)
            if len(stripped) >= 2000:
                by_prefix.setdefault(stripped[:2000], []).append(i)

        _pool_cache = {}

        def pool_for(target):
            # Long targets (>=2000) match by prefix: a line whose
            # stripped text starts with the whole target counts
            # (_delete_line_matches), including lines longer than
            # the target. The exact-text pool must not short-circuit
            # that: when an exact-length line exists elsewhere, the
            # longer prefix-matching line (the one the context hash
            # names) was invisible and the stage conflicted. The
            # prefix index is keyed on the first 2000 chars, so
            # filter its bucket to true prefix matches (exact lines
            # are a subset) instead of trusting the bucket.
            cached = _pool_cache.get(target)
            if cached is not None:
                return cached
            if len(target) >= 2000:
                # startswith, not a [:len] slice copy per line.
                pool = [i for i in by_prefix.get(target[:2000], [])
                        if stripped_lines[i].startswith(target)]
            else:
                pool = list(by_text.get(target, []))
            _pool_cache[target] = pool
            return pool

        _hash_cache = {}

        def context_hash_at(idx, target):
            prev_idx = idx - 1
            next_idx = next_ctx[idx]
            key = (prev_idx, target, next_idx)
            cached = _hash_cache.get(key)
            if cached is None:
                cached = delete_lines_context_hash(
                    lines[prev_idx] if prev_idx >= 0 else None,
                    target,
                    lines[next_idx]
                    if next_idx < len(lines) else None)
                _hash_cache[key] = cached
            return cached

        if current_hash != stage["baseHash"] \
                and current_hash not in stage.get(
                    "altBaseHashes", []):
            # Retry / already-applied check FIRST. An exact afterHash
            # match is conclusive on its own: the file is byte-for-byte
            # the post-delete state, so succeed without re-framing
            # each item's context — adjacent duplicate lines deleted
            # in one batch leave no per-item prev/next adjacency to
            # re-frame (each item's context named the other duplicate),
            # and requiring it would wedge the retry as a conflict.
            if current_hash == stage["afterHash"]:
                return 0, len(items)
            # Otherwise (e.g. an unrelated later edit moved the file
            # past afterHash): every target occurrence with its
            # context must be gone while prev/next context lines sit
            # adjacent as the deletion left them. Only then is this a
            # success no-op; a second identical line elsewhere
            # (different context) is never deleted on retry.
            # Batched: distinct (target, hash) pairs only, occurrence
            # hashes from the text index. The adjacency proof then
            # searches outward from each item's expected pair
            # position (recorded line, shifted up by the deletions
            # before it in this stage) under a shared per-op work
            # budget — see DELETE_LINES_ADJACENCY_BUDGET. A genuine
            # already-deleted file has each pair at/near its
            # expected position, so proof is near-linear in
            # practice; an unprovable one conflicts after bounded
            # work instead of O(targets x lines) hashing under the
            # global lock.
            sorted_item_lines = sorted(
                it["line"] for it in items if it["line"])
            wanted = {}  # (target, hash) -> expected pair position
            for it in items:
                key = (it["text"], it["contextHash"])
                if key in wanted and wanted[key] is not None:
                    continue
                if it["line"]:
                    before = bisect.bisect_left(
                        sorted_item_lines, it["line"])
                    wanted[key] = it["line"] - 2 - before
                else:
                    wanted.setdefault(key, None)
            present = set()
            for target in {target for target, _ in wanted}:
                for i in pool_for(target):
                    present.add((target, context_hash_at(i, target)))
            if set(wanted) & present:
                already = False
            else:
                already = self._adjacency_proof(lines, wanted)
            if already:
                return 0, len(items)
            raise OpError(
                f"冲突：~/{rel} 已变化（当前 hash 与 delete-lines "
                "baseHash 不符，且无已删证据），未删行，"
                "请重新扫描后重试", code="conflict")
        # Pristine base: locate each occurrence by text + context
        # hash (nearest recorded line breaks ties), never by text
        # alone, so duplicate identical lines delete the intended
        # occurrence only. Candidate lists are built in one pass
        # per distinct target — each pool occurrence hashed once
        # and grouped by contextHash (only hashes some item wants
        # are kept). The old per-(target, contextHash) pool scan
        # was O(items x pool): 200 items sharing one text in a
        # 20000-occurrence file re-scanned the pool 200 times.
        # A BIT over each list finds the nearest unused candidate
        # in O(log n) per item.
        wanted_hashes = {}
        for it in items:
            wanted_hashes.setdefault(it["text"], set()).add(
                it["contextHash"])
        grouped_cache = {}
        candidate_cache = {}

        def candidates_for(target, context_hash):
            key = (target, context_hash)
            entry = candidate_cache.get(key)
            if entry is None:
                grouped = grouped_cache.get(target)
                if grouped is None:
                    grouped = {}
                    want = wanted_hashes.get(target, set())
                    for i in pool_for(target):
                        digest = context_hash_at(i, target)
                        if digest in want:
                            grouped.setdefault(digest, []).append(i)
                    grouped_cache[target] = grouped
                cands = grouped.get(context_hash, [])
                # BIT of unused flags (1 = unused).
                bit = [0] * (len(cands) + 1)
                for j in range(1, len(cands) + 1):
                    bit[j] += 1
                    parent = j + (j & -j)
                    if parent < len(bit):
                        bit[parent] += bit[j]
                entry = [cands, bit, len(cands)]
                candidate_cache[key] = entry
            return entry

        def bit_add(bit, idx, delta):
            j = idx + 1
            while j < len(bit):
                bit[j] += delta
                j += j & -j

        def bit_sum(bit, idx):
            """Unused count in cands[:idx] (idx exclusive)."""
            total, j = 0, idx
            while j > 0:
                total += bit[j]
                j -= j & -j
            return total

        def bit_kth(bit, k):
            """Index of the k-th unused (0-based k), or None."""
            if k < 0:
                return None
            idx, step = 0, 1 << (len(bit).bit_length())
            while step:
                nxt_idx = idx + step
                if nxt_idx < len(bit) and bit[nxt_idx] <= k:
                    k -= bit[nxt_idx]
                    idx = nxt_idx
                step >>= 1
            return idx if idx < len(bit) - 1 else None

        remove = set()
        subordinate_ranges = []
        for it in items:
            target = it["text"]
            cands, bit, unused = candidates_for(
                target, it["contextHash"])
            if unused <= 0:
                raise OpError(
                    f"冲突：~/{rel} 第 {it['line']} 行目标的上下文"
                    "哈希无匹配，未删行，请重新扫描后重试",
                    code="conflict")
            want = it["line"]
            if want:
                # Nearest unused to the recorded line (ties keep
                # the smaller index, matching the old min()).
                pos = bisect.bisect_left(
                    cands, want - 1)
                before = bit_sum(bit, pos)
                options = []
                succ = bit_kth(bit, before)
                if succ is not None and succ < len(cands):
                    options.append(succ)
                pred = bit_kth(bit, before - 1)
                if pred is not None and pred < len(cands):
                    options.append(pred)
                best_pos = min(
                    options,
                    key=lambda j: (abs(cands[j] + 1 - want),
                                   cands[j]))
            else:
                best_pos = bit_kth(bit, 0)
            best = cands[best_pos]
            bit_add(bit, best_pos, -1)
            candidate_cache[(target, it["contextHash"])][2] -= 1
            remove.add(best)
            if next_ctx[best] > best + 1:
                subordinate_ranges.append(
                    (best + 1, next_ctx[best]))
        # Merge subordinate intervals; expand each line once.
        subordinate_ranges.sort()
        merged_start = merged_end = None
        for start, end in subordinate_ranges:
            if merged_start is None:
                merged_start, merged_end = start, end
            elif start <= merged_end:
                merged_end = max(merged_end, end)
            else:
                remove.update(range(merged_start, merged_end))
                merged_start, merged_end = start, end
        if merged_start is not None:
            remove.update(range(merged_start, merged_end))
        new_text = "\n".join(
            line for i, line in enumerate(lines) if i not in remove)
        if sha256_hex(new_text.encode("utf8")) != stage["afterHash"]:
            raise OpError(
                f"冲突：~/{rel} 删行结果 hash 与 afterHash 不符，"
                "未删行，请重新扫描后重试", code="conflict")
        plan["text"] = new_text
        return len(items), 0
    def op_delete_lines(self, p):
        # One adjacency-proof work budget for the whole op, so
        # many stages cannot each spend the full cap under the
        # global lock.
        self._adjacency_budget = DELETE_LINES_ADJACENCY_BUDGET
        stages = self._delete_lines_stages(p)
        # Plan every file/stage in memory first: any conflict
        # rejects the whole op before a single backup or write, so
        # a multi-file delete-lines never half-lands.
        plans = {}
        order = []
        _resolve_cache = {}

        def resolve_cached(path):
            if path not in _resolve_cache:
                _resolve_cache[path] = self.resolve(path)
            return _resolve_cache[path]

        for stage in stages:
            rel, abs_path = resolve_cached(stage["path"])
            if rel in plans:
                continue
            original = self.read_target(abs_path, allow_missing=True)
            if original is None:
                raise OpError(
                    f"冲突：~/{rel} 文件已不存在，无法核对 "
                    "baseHash/上下文哈希，未删行，"
                    "请重新扫描后重试", code="conflict")
            plan = {
                "rel": rel,
                "abs_path": abs_path,
                "original": original,
                "original_text": original.decode(
                    "utf8", errors="replace"),
                "deleted": 0,
                "already": 0,
            }
            plan["text"] = plan["original_text"]
            plans[rel] = plan
            order.append(plan)
        # Multi-stage chain retry idempotency: stages for one file
        # chain baseHash -> afterHash -> next baseHash. If the file
        # already sits exactly at some stage's afterHash, that
        # stage and every earlier stage for the file have landed
        # (receipt lost after the write, or a prefix landed before
        # a later file failed) — count them already-deleted and
        # resume planning from the next stage, whose baseHash is
        # this content. Without this, per-stage planning conflicts
        # on the first stage: its context neighbour may itself
        # have been deleted by a later stage, so neither its
        # afterHash nor its deleted-context adjacency matches the
        # final content, and the retry wedges as a conflict.
        already_stages = set()
        stages_by_rel = {}
        for idx, stage in enumerate(stages):
            rel, _ = resolve_cached(stage["path"])
            stages_by_rel.setdefault(rel, []).append(idx)
        for rel, indices in stages_by_rel.items():
            current_hash = sha256_hex(
                plans[rel]["original_text"].encode("utf8"))
            furthest = -1
            for pos, idx in enumerate(indices):
                if stages[idx]["afterHash"] == current_hash:
                    furthest = pos
            for idx in indices[:furthest + 1]:
                already_stages.add(idx)
        total_deleted = total_already = 0
        for idx, stage in enumerate(stages):
            rel, _ = resolve_cached(stage["path"])
            plan = plans[rel]
            if idx in already_stages:
                deleted, already = 0, len(stage["items"])
            else:
                deleted, already = self._plan_delete_lines_stage(
                    plan, stage)
            plan["deleted"] += deleted
            plan["already"] += already
            total_deleted += deleted
            total_already += already
        writes = [plan for plan in order
                  if plan["text"] != plan["original_text"]]
        backup_names = {}
        if writes and not self.dry_run:
            # Back up every file to be written before writing any:
            # a backup failure aborts with all originals untouched.
            for plan in writes:
                backup_names[plan["rel"]] = self.backup(
                    plan["rel"], plan["original"], "pre-delete-lines")
            # Re-verify every file still matches its planned
            # original before writing any of them.
            for plan in writes:
                if sha256_hex(self.read_target(
                        plan["abs_path"])) != \
                        sha256_hex(plan["original"]):
                    raise OpError(
                        f"冲突：~/{plan['rel']} 写入前复核发现已被"
                        "其他修改，整批未删行，请重新扫描后重试",
                        code="conflict")
            for plan in writes:
                data = plan["text"].encode("utf8")
                self.atomic_write(
                    plan["abs_path"], data,
                    expected_hash=sha256_hex(plan["original"]))
                if self.read_target(
                        plan["abs_path"],
                        max_bytes=max(1, len(data))) != data:
                    raise OpError(
                        f"~/{plan['rel']} 删行回读不一致"
                        f"（备份 ~/{BACKUP_DIR_REL}/"
                        f"{backup_names[plan['rel']]}）")
            self.memory_changed = True
        notes = []
        priority = []
        for plan in order:
            rel = plan["rel"]
            if rel in L0_REL_PATHS:
                priority.append(len(notes))
            if plan["deleted"] and self.dry_run:
                notes.append(
                    f"dry-run：~/{rel} 将删 {plan['deleted']} 条"
                    "（no-op，未写入）")
            elif plan["deleted"]:
                note = (f"~/{rel} 已删 {plan['deleted']} 条"
                        f"（备份 ~/{BACKUP_DIR_REL}/"
                        f"{backup_names[rel]}）")
                if plan["already"]:
                    note += f"，另 {plan['already']} 条已删除过"
                notes.append(note)
            else:
                notes.append(
                    f"~/{rel} 已删除过 {plan['already']} 条，"
                    "原文已不存在（no-op）")
        # Segmented note: a many-file delete must not produce a
        # note the server rejects for length; L0 segments (the
        # strengthened-check evidence) always survive the cap.
        if total_deleted == 0 and not self.dry_run:
            return segmented_note(
                f"删行 0 条，已删除过 {total_already} 条，"
                "原文已不存在（no-op）；", notes, priority)
        tail = "（dry-run，未写入）" if self.dry_run else ""
        return segmented_note(
            f"删行 {total_deleted} 条，已删除过 {total_already} 条；",
            notes, priority, tail)

    def op_hook_toggle(self, p):
        hook_id = p.get("hookId") or p.get("id") or ""
        enabled = p.get("enabled")
        if hook_id not in HOOK_IDS:
            raise OpError(f"hookId 不在白名单：{hook_id!r}")
        if not isinstance(enabled, bool):
            raise OpError("hook-toggle 需要布尔 enabled")
        # Fencing: server payloads carry version/settingId/setAt
        # (validated when present, mirroring setting ops); a
        # legacy payload without them still applies unfenced.
        setting_id = set_at_dt = None
        if "setAt" in p or "settingId" in p or "version" in p:
            setting_id, set_at_dt = self.validate_setting_payload(
                p, "hook-toggle")
        rel = f"hooks/definitions/{hook_id}.json"
        _, abs_path = self.resolve(rel)
        try:
            old_bytes = self.read_target(abs_path, max_bytes=262144)
        except OpError as e:
            raise OpError(f"钩子定义不存在/不合法/超限：~/{rel}（{e}）")
        try:
            raw = loads_json_safe(old_bytes)
        except ValueError as e:
            raise OpError(f"钩子定义不是合法 JSON，未改动：{e}")
        if not isinstance(raw, dict) or (raw.get("id") not in (None, hook_id)):
            raise OpError("钩子定义 id 不匹配，未改动")
        enabled_str = "true" if enabled else "false"
        if self.dry_run:
            return (f"dry-run：将{'启用' if enabled else '停用'} "
                    f"{hook_id} hooks/definitions/{hook_id}.json "
                    f"enabled={enabled_str}（no-op，未写入）")
        if set_at_dt is not None:
            stored = stored_set_at(raw)
            if stored is not None and stored > set_at_dt:
                return (f"{hook_id} 切换已过期跳过 "
                        f"hooks/definitions/{hook_id}.json "
                        f"enabled={enabled_str}"
                        "（已有更新设置，不回滚，no-op）")
        raw["enabled"] = enabled
        raw["updated_at_ms"] = int(datetime.now(timezone.utc).timestamp() * 1000)
        if setting_id is not None:
            # Fencing stamp for the next batch; extra fields are
            # ignored by the hook platform/collector.
            raw["settingId"] = setting_id
            raw["setAt"] = set_at_dt.astimezone(timezone.utc) \
                .isoformat().replace("+00:00", "Z")
        self.atomic_write(
            abs_path,
            (json.dumps(raw, ensure_ascii=True, indent=2) + "\n")
            .encode(),
            expected_hash=sha256_hex(old_bytes))
        back = loads_json_safe(self.read_target(
            abs_path, max_bytes=MAX_STATE_BYTES))
        if back.get("enabled") != enabled or back.get("updated_at_ms") != raw["updated_at_ms"]:
            raise OpError("钩子定义回读验证不一致")
        return (f"{hook_id} 已{'启用' if enabled else '停用'} "
                f"hooks/definitions/{hook_id}.json "
                f"enabled={enabled_str}")

    def op_delete_backups(self, p):
        # ONLY payload.names are ever deleted. all=true is just the
        # server's marker that names was expanded from its snapshot
        # at enqueue time ("clear all" then); the backup directory
        # is never re-listed here, so backups created after enqueue
        # (by this batch or anyone else) are not swept.
        names = p.get("names")
        # Cap above the snapshot backups list (1000) plus merged
        # pending names: all=true expands to the full list and
        # merges grow past the old 500 ceiling, wedging the op.
        if not isinstance(names, list) or len(names) > 10000:
            raise OpError(
                "delete-backups 需要 names 数组（all=true 时也只删 "
                "names 展开清单，不扫描备份目录）")
        seen = set()
        unique_names = []
        for name in names:
            key = name if isinstance(name, str) else repr(name)
            if key in seen:
                continue
            seen.add(key)
            unique_names.append(name)
        backup_dir = self.home / BACKUP_DIR_REL
        # Full preflight before deleting anything: one illegal name,
        # subdirectory, symlink or non-file rejects the whole op
        # with every problem named — no partial deletion of the
        # valid prefix of the list. A simply MISSING name is not a
        # problem: it is already deleted (receipt lost on the first
        # attempt, retention, manual cleanup), so it counts as
        # 已不存在 and the remaining names still delete instead of
        # the op wedging in preflight on every retry.
        problems = []
        targets, skipped_new, missing = [], [], []
        try:
            dir_fd = open_home_dir_fd(self.home, BACKUP_DIR_REL)
        except FileNotFoundError:
            dir_fd = None
            missing = [n for n in unique_names if is_backup_name(n)]
            problems = [f"备份名不合法：{n!r}"
                        for n in unique_names
                        if not is_backup_name(n)]
        except OSError:
            dir_fd = None
            problems.append("备份目录经符号链接指向别处或不合法")
        if dir_fd is not None:
            try:
                for name in unique_names:
                    if not is_backup_name(name):
                        problems.append(f"备份名不合法：{name!r}")
                        continue
                    try:
                        lst = os.stat(name, dir_fd=dir_fd,
                                      follow_symlinks=False)
                    except FileNotFoundError:
                        missing.append(name)
                        continue
                    except OSError:
                        missing.append(name)
                        continue
                    if stat.S_ISLNK(lst.st_mode):
                        problems.append(f"备份目标是符号链接：{name}")
                    elif stat.S_ISDIR(lst.st_mode):
                        problems.append(f"备份目标是子目录：{name}")
                    elif not stat.S_ISREG(lst.st_mode):
                        problems.append(
                            f"备份目标不是普通文件：{name}")
                    elif lst.st_nlink > 1:
                        problems.append(
                            f"备份目标是硬链接（另一名字未知）：{name}")
                    elif name in self.batch_backups:
                        skipped_new.append(name)
                    else:
                        targets.append((name, lst.st_ino))
            finally:
                os.close(dir_fd)
        if problems:
            raise OpError(segmented_note(
                "delete-backups 预检未通过，未删除任何备份：",
                problems))
        deleted = []
        for name, inode in targets:
            if not self.dry_run:
                try:
                    self.quarantine_delete(
                        backup_dir / name, expected_inode=inode)
                except PermissionError as e:
                    raise permission_op_error(f"删除备份 {name}", e)
            deleted.append(name)
        # Receipt accounting for delete-backups (no new backup is
        # created): 已删 + 已不存在 + 保留本批新备份 must sum to the
        # payload names count, and every listed .bak name is a
        # payload name — the server cross-checks both, so a note
        # naming an unrelated .bak or under-accounting the list
        # never lands the op. Name lists are character-capped
        # (whole names only) so a long list cannot push the note
        # past the server's length bound.
        segments = []
        if deleted:
            verb = "dry-run：将删" if self.dry_run else "已删"
            segments.append(
                f"{verb}备份 {len(deleted)} 个： "
                f"{capped_name_list(deleted)}")
        else:
            segments.append("已删备份 0 个（no-op，无备份可删）")
        if missing:
            segments.append(
                f"已不存在 {len(missing)} 个： "
                f"{capped_name_list(missing)}")
        if skipped_new:
            segments.append(
                f"保留本批新备份 {len(skipped_new)} 个： "
                f"{capped_name_list(skipped_new)}")
        tail = "（dry-run，未写入）" if self.dry_run else ""
        return segmented_note("", segments, tail=tail)

    def run_audit(self):
        if not self.memory_changed or self.dry_run:
            return {"ran": False, "ok": None, "degraded": False,
                    "warnings": []}
        # Resolve repo/stamp BEFORE loading the audit script:
        # the missing/empty-script early returns below must still
        # surface a stamp repoDir-escape warning via finish()
        # instead of silently dropping it.
        # Lock the audit to this home (explicit --home/--repo plus
        # pinned env) so residual MEMORY_TOOLS_HOME in the
        # caller's environment cannot redirect its home.
        # Archive deployments record repoDir in the deploy stamp.
        repo_dir = self.home / "workspace/muse-layered-memory"
        stamp_warning = ""
        # Operator declaration wins over the stamp (documented
        # order $MEMORY_REPO_DIR > stamp repoDir > default; the
        # stamp-escape warning below names exactly this setting,
        # so this path must read it or the advice could never
        # clear the degraded verdict). Canonical expansion only,
        # no containment (explicit operator choice, hook parity);
        # when set the stamp repoDir is not consulted and cannot
        # warn. Residual MEMORY_TOOLS_HOME still cannot redirect
        # the audit home (explicit --home below).
        _env_repo = os.environ.get("MEMORY_REPO_DIR")
        _env_repo_dir = None
        if isinstance(_env_repo, str) and _env_repo \
                and len(_env_repo) <= 500 \
                and not any(ord(c) < 32 for c in _env_repo):
            if _env_repo == "~":
                _env_repo_dir = self.home
            elif _env_repo.startswith("~/"):
                _env_repo_dir = self.home / _env_repo[2:]
            elif Path(_env_repo).is_absolute():
                _env_repo_dir = Path(_env_repo)
            else:
                _env_repo_dir = self.home / _env_repo
        if _env_repo_dir is not None:
            repo_dir = _env_repo_dir
        else:
            try:
                # Stamp acceptance + repoDir resolution unified with
                # the TS privileged channel (serverLogic.resolveRepoDir):
                # regular file only, no symlink, <= 64 KiB, JSON object;
                # only "~"/"~/" expand, against this applier's home —
                # "~user/..." is relative under home, never expanded.
                _stamp = loads_json_safe(read_home_file(
                    self.home,
                    "workspace/memory-tools/scheme-version.json",
                    64 * 1024))
                if True:
                    _rd = _stamp.get("repoDir") if isinstance(_stamp, dict) else None
                    if isinstance(_rd, str) and _rd and len(_rd) <= 500 \
                            and not any(ord(c) < 32 for c in _rd):
                        if _rd == "~":
                            _candidate = self.home
                        elif _rd.startswith("~/"):
                            _candidate = self.home / _rd[2:]
                        elif Path(_rd).is_absolute():
                            _candidate = Path(_rd)
                        else:
                            _candidate = self.home / _rd
                        # Containment: a stamp repoDir escaping home
                        # (~/.., /etc, symlink out) is ignored — the
                        # audit must never hash-compare deployed
                        # files against an attacker-chosen "repo".
                        _real = Path(os.path.realpath(_candidate))
                        if _real == self.home_real \
                                or self.home_real in _real.parents:
                            repo_dir = _candidate
                        else:
                            # Fallback must not be silent: this
                            # applier passes --repo explicitly, so
                            # the audit subprocess never sees the
                            # stamp. One warning per audit run,
                            # receipt/UI-visible via finish() below.
                            stamp_warning = (
                                "WARNING: stamp repoDir escapes home "
                                f"({_rd!r}); ignored, using default "
                                "repo path (degraded); a repo outside "
                                "home must be declared explicitly via "
                                "MEMORY_REPO_DIR (operator setting), "
                                "not via stamp repoDir")
            except (ValueError, OSError):
                pass

        def finish(result):
            if stamp_warning:
                result["warnings"] = [stamp_warning] + [
                    w for w in result["warnings"]
                    if w != stamp_warning]
                result["degraded"] = True
                if result["ok"]:
                    result["ok"] = False
            return result
        # Execution integrity (mirror collector): fd-pinned
        # script bytes are the bytes executed (/dev/fd/N), a
        # present repo canonical must hash-match before running,
        # and the audit must echo sha256(per-run token).
        try:
            dir_fd = open_home_dir_fd(
                self.home, "workspace/memory-tools")
            try:
                script_fd = os.open(
                    "memory_audit.py", os.O_RDONLY
                    | getattr(os, "O_NOFOLLOW", 0)
                    | getattr(os, "O_NONBLOCK", 0), dir_fd=dir_fd)
            finally:
                os.close(dir_fd)
            _sl = os.fstat(script_fd)
            if not stat.S_ISREG(_sl.st_mode) or _sl.st_nlink > 1 \
                    or _sl.st_size > 4_000_000:
                os.close(script_fd)
                raise OSError("audit script not regular/single-link")
            script_bytes = b""
            while len(script_bytes) <= 4_000_000:
                chunk = os.read(script_fd, 262144)
                if not chunk:
                    break
                script_bytes += chunk
        except OSError:
            return finish({"ran": False, "ok": None,
                           "degraded": False,
                           "warnings": ["审计脚本不存在（~/workspace/memory-tools/memory_audit.py），未运行审计"]})
        if not script_bytes.strip():
            os.close(script_fd)
            return finish({"ran": False, "ok": False,
                           "degraded": False,
                           "warnings": ["错误：审计脚本为空（~/workspace/memory-tools/memory_audit.py），未运行审计"]})
        # Canonical hash gate (when a repo canonical exists).
        canonical = Path(repo_dir) / "tools/memory_audit.py"
        try:
            cfd = os.open(canonical, os.O_RDONLY
                          | getattr(os, "O_NOFOLLOW", 0)
                          | getattr(os, "O_NONBLOCK", 0))
        except FileNotFoundError:
            cfd = None
        except OSError as e:
            os.close(script_fd)
            return finish({"ran": False, "ok": False,
                           "degraded": False,
                           "warnings": [f"错误：审计 canonical 不可信（{e}），未运行审计"]})
        if cfd is not None:
            try:
                cst = os.fstat(cfd)
                canon_real = Path(os.path.realpath(canonical))
                repo_real = Path(os.path.realpath(repo_dir))
                if not stat.S_ISREG(cst.st_mode) \
                        or cst.st_size > 4_000_000 \
                        or (repo_real != canon_real
                            and repo_real not in canon_real.parents):
                    os.close(script_fd)
                    return finish({"ran": False, "ok": False,
                                   "degraded": False,
                                   "warnings": ["错误：审计 canonical 不可信（非普通文件/越界），未运行审计"]})
                canon_bytes = b""
                while len(canon_bytes) <= 4_000_000:
                    chunk = os.read(cfd, 262144)
                    if not chunk:
                        break
                    canon_bytes += chunk
            finally:
                os.close(cfd)
            if hashlib.sha256(canon_bytes).digest() != \
                    hashlib.sha256(script_bytes).digest():
                os.close(script_fd)
                return finish({"ran": False, "ok": False,
                               "degraded": False,
                               "warnings": ["错误：部署审计脚本与仓库 canonical 不一致（完整性校验失败），未运行审计、未报通过；请按 repo->deployed 方向同步"]})
        token = secrets.token_hex(16)
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("PYTHON", "GIT_", "LD_",
                                    "DYLD_"))}
        env.update(HOME=str(self.home),
                   MEMORY_TOOLS_HOME=str(self.home),
                   MEMORY_REPO_DIR=str(repo_dir),
                   MEMORY_AUDIT_INTEGRITY_TOKEN=token)
        os.lseek(script_fd, 0, os.SEEK_SET)
        try:
            returncode, raw_output, overflow = _run_bounded(
                [sys.executable, f"/dev/fd/{script_fd}",
                 "--home", str(self.home),
                 "--repo", str(repo_dir)],
                env=env, timeout=60, pass_fds=(script_fd,))
        except Exception as e:  # noqa: BLE001
            return finish({"ran": True, "ok": False,
                           "degraded": False,
                           "warnings": [f"错误：审计运行失败：{e}"]})
        finally:
            os.close(script_fd)
        expected = "AUDIT-INTEGRITY: " + hashlib.sha256(
            token.encode()).hexdigest()
        _lines = raw_output.strip().split("\n") \
            if raw_output.strip() else []
        if overflow or expected not in [l.strip() for l in _lines]:
            return finish({"ran": True, "ok": False,
                           "degraded": False,
                           "warnings": ["错误：审计完整性 token 校验失败或输出超限，未报通过"]})
        output = "\n".join(
            l for l in _lines if l.strip() != expected).strip()[:200_000]
        proc_returncode = returncode
        warnings = [l.strip()[2:][:500]
                    for l in output.split("\n")
                    if l.strip().startswith("- ")][:100]
        # Degraded (exit 2, or a legacy audit exiting 0 with a
        # WARNING downgrade): verification incomplete — e.g. no
        # repo clone, deployed-vs-repo hashes never compared.
        # Not a pass: ok=false, degraded=true, reason in warnings.
        degraded = [l.strip()[:500] for l in output.split("\n")
                    if l.strip().startswith(
                        ("WARNING:", "DEGRADED:"))][:20]
        if proc_returncode == 0 and not warnings and not degraded \
                and "\nOK:" in "\n" + output:
            return finish({"ran": True, "ok": True,
                           "degraded": False,
                           "warnings": warnings})
        if (proc_returncode == 2 and degraded and not warnings) \
                or (proc_returncode == 0 and degraded
                    and not warnings):
            return finish({"ran": True, "ok": False,
                           "degraded": True,
                           "warnings": degraded})
        if proc_returncode == 0:
            tail = output.split("\n")[-1][:300] if output else "无输出"
            return finish({"ran": True, "ok": False,
                           "degraded": bool(degraded),
                           "warnings": warnings + degraded + [
                               f"错误：审计 exit 0 但无 OK 结论（{tail}），未报通过"]})
        if proc_returncode == 1 and warnings:
            return finish({"ran": True, "ok": False,
                           "degraded": bool(degraded),
                           "warnings": warnings + degraded})
        tail = output.split("\n")[-1][:300] if output else f"exit {proc_returncode}"
        return finish({"ran": True, "ok": False,
                       "degraded": bool(degraded),
                       "warnings": warnings + degraded + [f"错误：审计执行失败（exit {proc_returncode}）：{tail}"]})

    def apply(self, op):
        kind = op.get("kind", "")
        payload = op.get("payloadJson", op.get("payload", {}))
        if isinstance(payload, str):
            payload = loads_json_safe(payload) if payload.strip() else {}
        if not isinstance(payload, dict):
            raise OpError("payloadJson 不是 JSON 对象")
        handlers = {
            "whitelist-sync": self.op_whitelist_sync,
            "pending-mirror": self.op_pending_mirror,
            "evidence-card-setting": self.op_evidence_card_setting,
            "praise-memory-setting": self.op_praise_memory_setting,
            "inventory-scope-setting": self.op_inventory_scope_setting,
            "save-file": self.op_save_file,
            "delete-file": self.op_delete_file,
            "delete-lines": self.op_delete_lines,
            "hook-toggle": self.op_hook_toggle,
            "delete-backups": self.op_delete_backups,
        }
        if kind not in handlers:
            raise OpError(f"未知 op kind：{kind!r}")
        return handlers[kind](payload)



LOCK_REL = "workspace/memory-tools/.apply-write-queue.lock"


def acquire_global_lock(home: Path, dry_run: bool, timeout=60.0):
    """Exclusive batch lock: two apply processes (a retried flush
    racing the original, two spaces sharing one home) must never
    interleave ops — fencing alone cannot stop a stale batch
    whose ops land between a newer batch's ops.

    The lock file is never unlinked (unlinking a lock file is
    the classic split-lock race); it lives beside the state it
    guards. Opened O_NOFOLLOW so a planted symlink cannot
    redirect the lock; identity is re-checked after flock.

    dry-run takes a SHARED lock only when the lock file already
    exists (creating directories/files would break "dry-run
    writes nothing"); with no lock file there is nothing to
    exclude against for a read-only validation.

    Returns an open fd to hold for the batch, or None for a
    lockless dry-run. Raises OpError on timeout (bounded wait:
    a wedged holder must fail the flush, not hang it forever).
    """
    parent_rel, _, lock_name = LOCK_REL.rpartition("/")
    try:
        dir_fd = open_home_dir_fd(home, parent_rel,
                                  create=not dry_run)
    except OSError as e:
        if dry_run:
            return None
        raise OpError(f"锁目录经符号链接指向别处或不合法：{e}")
    flags = (os.O_RDONLY if dry_run else os.O_RDWR | os.O_CREAT) \
        | getattr(os, "O_NOFOLLOW", 0) \
        | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(lock_name, flags, 0o600, dir_fd=dir_fd)
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or fst.st_nlink > 1:
            os.close(fd)
            raise OpError("批次锁文件不合法（链接/非普通文件）")
    except FileNotFoundError:
        os.close(dir_fd)
        if dry_run:
            return None
        raise OpError("无法打开批次锁文件：不存在")
    except OSError as e:
        os.close(dir_fd)
        if dry_run:
            return None
        raise OpError(f"无法打开批次锁文件：{e}")
    mode = fcntl.LOCK_SH if dry_run else fcntl.LOCK_EX
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, mode | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.close(fd)
                raise OpError(
                    "另一批次正在落盘（全局锁等待超时），"
                    "本批次未执行，请稍后重试")
            time.sleep(0.05)
    # Identity check: the path must still name the inode we
    # locked (nobody unlinks our lock, but a swapped file would
    # split the lock silently).
    try:
        if os.fstat(fd).st_ino != os.stat(
                lock_name, dir_fd=dir_fd,
                follow_symlinks=False).st_ino:
            os.close(fd)
            raise OpError("批次锁文件被替换，拒绝执行批次")
    except OSError as e:
        os.close(fd)
        raise OpError(f"批次锁校验失败：{e}")
    finally:
        os.close(dir_fd)
    return fd


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Apply one queued write batch and print a JSON receipt. "
                    "--batch + MEMORY_WRITE_QUEUE_TOKEN ownership is "
                    "validated server-side (getWriteQueueBatch / receipt "
                    "action, 12-minute expiry); this script does not "
                    "verify the token against the server, it only "
                    "requires both to be present. The token travels in "
                    "the environment, never in argv.")
    ap.add_argument("--batch", required=True,
                    help="batch id from the dispatch (echoed in the receipt "
                         "summary; validated by the server, not here)")
    # No --token argument on purpose: argv is world-readable via the
    # process list. The flush token arrives in the environment.
    ap.add_argument("--ops", default="",
                    help="ops JSON file (default: read ops JSON from stdin)")
    ap.add_argument("--dry-run", action="store_true",
                    help="validate only, write nothing")
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""),
                    help="home override for tests (default: real home)")
    args = ap.parse_args(argv)
    token = os.environ.get("MEMORY_WRITE_QUEUE_TOKEN", "")
    if not args.batch or not token:
        print(json.dumps({"ok": False,
                          "summary": "缺少 --batch 或环境变量 "
                                     "MEMORY_WRITE_QUEUE_TOKEN（token "
                                     "不进 argv，见脚本说明）",
                          "results": [],
                          "audit": {"ran": False, "ok": None,
                                    "degraded": False,
                                    "warnings": []}},
                         ensure_ascii=True))
        return 2
    try:
        if args.ops:
            # O_NOFOLLOW + regular/single-link + cap before read:
            # a symlinked/FIFO ops path must not redirect or hang.
            _ofd = os.open(args.ops, os.O_RDONLY
                           | getattr(os, "O_NOFOLLOW", 0)
                           | getattr(os, "O_NONBLOCK", 0))
            try:
                _ost = os.fstat(_ofd)
                if not stat.S_ISREG(_ost.st_mode) \
                        or _ost.st_nlink > 1 \
                        or _ost.st_size > 64 * 1024 * 1024:
                    raise ValueError(
                        "ops 文件不合法或超过大小上限")
                _chunks, _total = [], 0
                while _total <= 64 * 1024 * 1024:
                    _chunk = os.read(_ofd, 262144)
                    if not _chunk:
                        break
                    _chunks.append(_chunk)
                    _total += len(_chunk)
                if _total > 64 * 1024 * 1024:
                    raise ValueError("ops JSON 超过大小上限")
                raw = b"".join(_chunks).decode("utf8")
            finally:
                os.close(_ofd)
        else:
            raw_bytes = sys.stdin.buffer.read(64 * 1024 * 1024 + 1)
            if len(raw_bytes) > 64 * 1024 * 1024:
                raise ValueError("ops JSON 超过大小上限")
            raw = raw_bytes.decode("utf8")
        if not raw.strip():
            source = f"--ops 文件 {args.ops}" if args.ops else "stdin"
            raise ValueError(
                f"{source} 为空，未收到 ops JSON；请通过 stdin 传入 ops "
                f"数组（或 {{\"ops\": [...]}}），或用 --ops 指定 ops 文件")
        data = loads_json_safe(raw)
        ops = data.get("ops") if isinstance(data, dict) else data
        if not isinstance(ops, list) or len(ops) > 500:
            raise ValueError("ops 不是数组或超过 500 条上限")
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "summary": f"读取 ops 失败：{e}",
                          "results": [],
                          "audit": {"ran": False, "ok": None,
                                    "degraded": False,
                                    "warnings": []}},
                         ensure_ascii=True))
        return 2
    home = Path(args.home).expanduser() if args.home else Path.home()
    try:
        lock_fd = acquire_global_lock(home, args.dry_run)
    except OpError as e:
        print(json.dumps({"ok": False, "summary": str(e),
                          "results": [],
                          "audit": {"ran": False, "ok": None,
                                    "degraded": False,
                                    "warnings": []}},
                         ensure_ascii=True))
        return 2
    try:
        return _run_batch(args, home, ops)
    finally:
        if lock_fd is not None:
            os.close(lock_fd)


def _run_batch(args, home, ops):
    applier = Applier(home, args.dry_run)
    results = []
    for op in ops:
        if not isinstance(op, dict):
            results.append({"opId": None, "ok": False, "error": "op 不是对象", "note": ""})
            continue
        op_id = op.get("opId", op.get("id"))
        try:
            note = applier.apply(op)
            results.append({"opId": op_id, "ok": True, "error": "", "note": note})
        except OpError as e:
            results.append({"opId": op_id, "ok": False,
                            "error": str(e)[:2000],
                            "errorCode": e.code, "note": ""})
        except PermissionError as e:
            err = permission_op_error("落盘", e)
            results.append({"opId": op_id, "ok": False, "error": str(err),
                            "errorCode": "permission", "note": ""})
        except Exception as e:  # noqa: BLE001 - receipt must still be emitted
            results.append({"opId": op_id, "ok": False,
                            "error": f"执行失败：{e}"[:2000],
                            "errorCode": "", "note": ""})
    audit = applier.run_audit()
    ok_count = sum(1 for r in results if r["ok"])
    receipt = {
        "ok": ok_count == len(results),
        "summary": f"批次 {args.batch}：{ok_count}/{len(results)} 成功"
                   + ("（dry-run）" if args.dry_run else ""),
        "results": results,
        "audit": audit,
    }
    # ensure_ascii=True is load-bearing: an opId/note/error with a
    # lone surrogate (JSON "\ud800") printed with ensure_ascii=
    # False raised UnicodeEncodeError AFTER ops had landed, so no
    # receipt was emitted and the queue wedged retrying landed
    # work. Escaped output round-trips the exact opId.
    print(json.dumps(receipt, ensure_ascii=True))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
