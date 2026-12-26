#!/usr/bin/env python3
"""Apply a batch of queued memory-management write ops (zero AI).

Interface:
    apply_write_queue.py --batch <id> --token <token> [--ops file]
                         [--dry-run] [--home DIR]
Ops come from --ops file or stdin: a JSON list
    [{"opId": ..., "kind": ..., "summary": ..., "payloadJson": ...}]
(payloadJson may be a JSON string or an inline object; a top-level
{"ops": [...]} wrapper is also accepted.)

--batch/--token semantics: this script does NOT verify that the batch
or token belongs to a real flush, and it never contacts the server.
Ownership is validated server-side: getWriteQueueBatch checks
batchId+token (12-minute expiry) before handing out the ops, and the
receipt action re-checks them before marking ops done. Here --batch
is only echoed into the receipt summary and --token only has to be
non-empty, so the dispatch shape stays explicit and a missing token
fails fast instead of silently applying an unauthenticated batch.
Prints exactly one JSON receipt line:
    {"ok": bool, "summary": str,
     "results": [{"opId": ..., "ok": bool, "error": str, "note": str}],
     "audit": {"ran": bool, "ok": bool|null, "warnings": [str]}}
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
    -> readback verification. Ops are idempotent where possible
    (already-saved content, already-deleted file/lines succeed).
  - Receipt note contract (server backupNoteOk): an ok save-file /
    delete-file / delete-lines note names its backup as
    ~/workspace/memory-tools/backups/<legal backup name> (parenthesized
    so the name is captured cleanly), delete-backups names at least
    one deleted .bak file, and a genuine no-op says so explicitly
    (已是目标内容 / 文件已不存在 / 原文已不存在 / no-op). A newly
    created file has no original to back up: its note carries the
    新建 marker and states the file did not exist before
    (原文件已不存在), which is the truthful no-backup evidence.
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
    evidence-card.json + enabled=true|false); inventory-scope-setting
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
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

BACKUP_DIR_REL = "workspace/memory-tools/backups"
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
    "hooks/state/baseline-hashes.txt",
    "hooks/state/candidates.json",
    "hooks/state/last-scan-date",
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
    re.compile(r"^workspace/cron\.d/daily/memory-manager-[\w@.:-]*\.md$"),
    re.compile(rf"^\.hermes/pending/memory/{_SEG}\.json$"),
]
MANAGED_PATTERNS = [
    re.compile(r"^memory/(topics|people|groups|materials)/[\w.-]+\.md$"),
    re.compile(r"^memory/\d{4}-\d{2}-\d{2}\.md$"),
    re.compile(r"^memory/evidence-[\w-]+\.md$"),
]

SECRET_SEGMENTS = {".ssh", ".aws", ".gnupg", ".netrc"}
SECRET_NAME_RE = re.compile(
    r"(^\.env($|\.)|credentials|secret|\.(pem|key)$|^id_(rsa|ed25519|ecdsa|dsa)($|\.))",
    re.I,
)
# Backup names: Unicode letters/digits (via \w), dot, underscore, hyphen;
# ".." and path separators are rejected separately.
BACKUP_NAME_RE = re.compile(r"^\.?[\w][\w.-]*$")


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_backup_name(name) -> bool:
    return (
        isinstance(name, str)
        and bool(name)
        and "/" not in name
        and "\\" not in name
        and ".." not in name
        and not any(ord(c) < 32 or ord(c) == 127 for c in name)
        and bool(BACKUP_NAME_RE.match(name))
    )


def is_script_rel(rel: str) -> bool:
    if rel in SCRIPT_EXTRA:
        return True
    # Per-chat evidence logs are script-written流水: never queue-edited.
    if re.match(r"^memory/evidence-[\w-]+\.md$", rel):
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
SCOPE_REL =SCOPE_REL = "workspace/memory-tools/inventory-scope.json"
EVIDENCE_CARD_REL = "workspace/memory-tools/evidence-card.json"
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
    {"id": "hooks/state/baseline-hashes.txt", "path": "hooks/state/baseline-hashes.txt", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/candidates.json", "path": "hooks/state/candidates.json", "kind": "file", "label": "钩子定义与状态", "readonly": False},
    {"id": "hooks/state/last-scan-date", "path": "hooks/state/last-scan-date", "kind": "file", "label": "钩子定义与状态", "readonly": False},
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


def validate_scope_entry(raw):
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
    if is_script_rel(rel) or rel.endswith((".sh", ".py")):
        raise OpError(f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    for forbidden in SCOPE_FORBIDDEN_DIRS:
        if rel == forbidden or rel.startswith(forbidden + "/") \
                or forbidden.startswith(rel + "/"):
            raise OpError(
                f"脚本/守卫只读区不可增删盘点范围：~/{rel}")
    for script in SCRIPT_EXTRA:
        if rel == script or script.startswith(rel + "/"):
            raise OpError(
                f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    base = rel.rsplit("/", 1)[-1]
    if base == ".md" or ("." in base and not base.endswith(".md")
                         and "." + base.rsplit(".", 1)[-1].lower()
                         in SCOPE_FILE_EXTS):
        raise OpError(
            f"盘点范围条目须为 .md 文件或目录：~/{rel}")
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
    return validate_scope_entry(raw)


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
        if rel.startswith(entry + "/") and rel.endswith(".md"):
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


def load_inventory_scope(home: Path):
    """Read the scope file; missing/corrupt/invalid -> static default.

    Returns {"source": "default"|"inventory-scope.json"|
    "fallback-invalid", "added": [...], "removed": [...], "error": str}
    — same shape the collector stamps into snapshot metadata."""
    path = home / SCOPE_REL
    if not path.is_file():
        return {"source": "default", "added": [], "removed": [],
                "error": ""}
    try:
        raw = json.loads(path.read_text(encoding="utf8"))
        if not isinstance(raw, dict) or raw.get("version") != 1 \
                or isinstance(raw.get("version"), bool):
            raise OpError("inventory-scope.json version 须为 1")
        added, removed = validate_scope_entries(*_scope_file_lists(raw))
    except (OSError, ValueError, OpError) as e:
        return {"source": "fallback-invalid", "added": [], "removed": [],
                "error": str(e)}
    return {"source": "inventory-scope.json", "added": added,
            "removed": removed, "error": ""}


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
    if rel != "MEMORY.md" and scope_matches(rel, scope["removed"]):
        return False
    if rel in MANAGED_ROOT or rel in EXTRA_EXACT:
        return True
    if any(p.match(rel) for p in MANAGED_PATTERNS + EXTRA_PATTERNS):
        return True
    return rel.endswith(".md") and scope_matches(rel, scope["added"])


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

    def atomic_write(self, abs_path: Path, data: bytes):
        abs_path.parent.mkdir(parents=True, exist_ok=True)
        # Re-check parent containment after mkdir (symlink swap guard).
        if Path(os.path.realpath(abs_path.parent)) != self.home_real / abs_path.parent.relative_to(self.home) \
                and abs_path.parent != self.home:
            raise OpError("目标目录经符号链接指向别处，拒绝写入")
        tmp = abs_path.parent / f".{abs_path.name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
        try:
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.rename(tmp, abs_path)
            dir_fd = os.open(abs_path.parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except PermissionError as e:
            raise permission_op_error(f"写入 ~/{abs_path.relative_to(self.home)}", e)
        finally:
            try:
                tmp.unlink()
            except OSError:
                pass

    def backup(self, rel: str, original: bytes, kind: str) -> str:
        """Write a backup; raise OpError on any failure (abort the op)."""
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        name = f"{rel.replace('/', '__')}.{stamp}.{kind}.bak"
        if not is_backup_name(name):
            raise OpError(f"生成的备份名不合法：{name}")
        backup_dir = self.home / BACKUP_DIR_REL
        try:
            backup_dir.mkdir(parents=True, exist_ok=True)
            if Path(os.path.realpath(backup_dir)) != self.home_real / BACKUP_DIR_REL:
                raise OpError("备份目录经符号链接指向别处，中止")
            self.atomic_write(backup_dir / name, original)
            back = (backup_dir / name).read_bytes()
        except OpError:
            raise
        except OSError as e:
            raise OpError(f"备份失败，已中止（原文件未动）：{e}")
        if sha256_hex(back) != sha256_hex(original):
            raise OpError("备份回读校验不一致，已中止（原文件未动）")
        self.batch_backups.add(name)
        return name

    # ---------- ops ----------
    def op_whitelist_sync(self, p):
        entries_in = p.get("entries")
        if entries_in is None and isinstance(p.get("hashes"), list):
            entries_in = [{"hash": h} for h in p["hashes"]]
        if not isinstance(entries_in, list):
            raise OpError("whitelist-sync 需要 entries 数组")
        entries = []
        for e in entries_in:
            if not isinstance(e, dict) or not isinstance(e.get("hash"), str) or not e["hash"]:
                raise OpError("whitelist 条目缺少 hash")
            entries.append({
                "hash": e["hash"],
                "path": e.get("path", "") if isinstance(e.get("path", ""), str) else "",
                "line": e.get("line", 0) if isinstance(e.get("line", 0), int) else 0,
                "snippet": e.get("snippet", "") if isinstance(e.get("snippet", ""), str) else "",
            })
        payload = {
            "version": 1,
            "source": "memory-manager restriction whitelist (user-confirmed in UI)",
            "count": len(entries),
            "hashes": [e["hash"] for e in entries],
            "entries": entries,
            "updatedAt": utc_now_iso(),
        }
        target = self.home / "workspace/memory-tools/restriction-whitelist.json"
        # Anti-wipe guard: an empty/stale space DB once exported count=0
        # over 78 user-confirmed entries. Refuse a sudden drop (old>0 and
        # new < old/2) unless the payload explicitly says all=true (the
        # UI "clear all" action); the old file stays untouched so the
        # owner can recover instead of silently losing the whitelist.
        old_bytes = target.read_bytes() if target.is_file() else None
        old_count = 0
        if old_bytes:
            try:
                old = json.loads(old_bytes.decode("utf8"))
                if isinstance(old, dict):
                    if isinstance(old.get("entries"), list):
                        old_count = len(old["entries"])
                    elif isinstance(old.get("hashes"), list):
                        old_count = len(old["hashes"])
                    elif isinstance(old.get("count"), int):
                        old_count = old["count"]
            except (ValueError, UnicodeDecodeError):
                old_count = 0  # unparseable old file: backup still taken
        if old_count > 0 and len(entries) * 2 < old_count \
                and p.get("all") is not True:
            raise OpError(
                f"白名单条数骤降（旧 {old_count} 条 → 新 {len(entries)} 条），"
                "疑似空间 DB 空导出覆盖，已拒绝落盘、旧文件未动；"
                "确要清空请在界面用「清空全部」（payload all=true）")
        if self.dry_run:
            return f"dry-run：将同步白名单 {len(entries)} 条"
        backup_note = ""
        if old_bytes:
            backup_name = self.backup(
                "workspace/memory-tools/restriction-whitelist.json",
                old_bytes, "pre-edit")
            backup_note = f"（旧白名单备份 backups/{backup_name}）"
        self.atomic_write(target, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode())
        back = json.loads(target.read_text(encoding="utf8"))
        if back.get("count") != len(entries) or back.get("hashes") != payload["hashes"] \
                or len(back.get("entries", [])) != len(entries):
            raise OpError("白名单文件回读验证不一致")
        return f"白名单已同步 {len(entries)} 条{backup_note}"

    def op_pending_mirror(self, p):
        ids = p.get("ids", [])
        if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
            raise OpError("pending-mirror 需要整数 ids 数组")
        count = p.get("count", len(ids))
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            raise OpError("pending-mirror count 不合法")
        if ids:
            count = len(ids)
        payload = {"count": count, "ids": ids, "updatedAt": utc_now_iso()}
        if self.dry_run:
            return f"dry-run：将写待推送镜像 count={count}"
        target = self.home / "workspace/memory-tools/pending-push.json"
        self.atomic_write(target, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode())
        back = json.loads(target.read_text(encoding="utf8"))
        if back.get("count") != count or back.get("ids") != ids:
            raise OpError("待推送镜像回读验证不一致")
        return f"待推送镜像已写 count={count}"

    # ---------- setting ops (deterministic mirror channel) ----------
    @staticmethod
    def validate_setting_payload(p, kind):
        """Strict {version:1, settingId:str, setAt:ISO8601} validation.

        version must be the int 1 (bool True == 1 in Python, so a plain
        == check would wrongly accept it); settingId/setAt make every
        payload unique so toggle A->B->A is never deduped away."""
        version = p.get("version")
        if not isinstance(version, int) or isinstance(version, bool) \
                or version != 1:
            raise OpError(f"{kind} 需要 version=1")
        setting_id = p.get("settingId")
        if not isinstance(setting_id, str) or not setting_id.strip():
            raise OpError(f"{kind} 需要非空字符串 settingId")
        set_at = p.get("setAt")
        if not isinstance(set_at, str) or not set_at.strip():
            raise OpError(f"{kind} 需要 ISO8601 字符串 setAt")
        try:
            datetime.fromisoformat(set_at.replace("Z", "+00:00"))
        except ValueError:
            raise OpError(f"{kind} setAt 不是合法 ISO8601：{set_at!r}")

    def write_setting_file(self, rel, payload):
        target = self.home / rel
        self.atomic_write(
            target,
            (json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
            .encode())
        return json.loads(target.read_text(encoding="utf8"))

    def op_evidence_card_setting(self, p):
        self.validate_setting_payload(p, "evidence-card-setting")
        enabled = p.get("enabled")
        # Strict bool: isinstance(1, bool) is False, so int 0/1 and
        # "true" are all rejected here.
        if not isinstance(enabled, bool):
            raise OpError("evidence-card-setting 需要布尔 enabled")
        enabled_str = "true" if enabled else "false"
        if self.dry_run:
            return (f"dry-run：将写 ~/{EVIDENCE_CARD_REL} "
                    f"enabled={enabled_str}（no-op，未写入）")
        payload = {"version": 1, "enabled": enabled,
                   "updatedAt": utc_now_iso()}
        back = self.write_setting_file(EVIDENCE_CARD_REL, payload)
        if back != payload:
            raise OpError("evidence-card.json 回读验证不一致")
        return (f"证据卡片开关已写 ~/{EVIDENCE_CARD_REL} "
                f"enabled={enabled_str}")

    def op_inventory_scope_setting(self, p):
        self.validate_setting_payload(p, "inventory-scope-setting")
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
            shown = ", ".join(unmapped[:10])
            if len(unmapped) > 10:
                shown += f" 等 {len(unmapped)} 条"
            unmapped_note = (
                f"；未映射 removedDefaults {len(unmapped)} 条"
                f"（保留在 removedDefaults、未计入 removed）：{shown}")
        if self.dry_run:
            return (f"dry-run：将写 ~/{SCOPE_REL} {counts}"
                    f"{unmapped_note}（no-op，未写入）")
        payload = {"version": 1, "entries": entries, "added": added,
                   "removed": removed,
                   "removedDefaults": removed_defaults,
                   "updatedAt": utc_now_iso()}
        back = self.write_setting_file(SCOPE_REL, payload)
        if back != payload:
            raise OpError("inventory-scope.json 回读验证不一致")
        return f"盘点范围已写 ~/{SCOPE_REL} {counts}{unmapped_note}"

    def op_save_file(self, p):
        rel, abs_path = self.resolve(p.get("path", ""))
        content = p.get("content")
        if not isinstance(content, str):
            raise OpError("save-file 需要字符串 content")
        new_bytes = content.encode("utf8")
        new_hash = p.get("newHash") or p.get("contentHash") or sha256_hex(new_bytes)
        if new_hash != sha256_hex(new_bytes):
            raise OpError("newHash 与 content 的 sha256 不一致，拒绝保存")
        base_hash = p.get("baseHash") or ""
        current = abs_path.read_bytes() if abs_path.is_file() else None
        if current is not None and sha256_hex(current) == new_hash:
            return f"~/{rel} 已是目标内容，无需保存（no-op）"
        if current is not None and base_hash and sha256_hex(current) != base_hash:
            raise OpError("冲突：文件已被其他修改（当前 hash 既非 baseHash 也非 newHash），未覆盖", code="conflict")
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
        self.atomic_write(abs_path, new_bytes)
        if sha256_hex(abs_path.read_bytes()) != new_hash:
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
        if not abs_path.exists() and not abs_path.is_symlink():
            return f"~/{rel} 文件已不存在，无需删除（no-op）"
        if not abs_path.is_file():
            raise OpError("目标不是文件，未删除")
        original = abs_path.read_bytes()
        if self.dry_run:
            return f"dry-run：将删除 ~/{rel}（no-op，未写入）"
        name = self.backup(rel, original, "pre-delete")
        try:
            abs_path.unlink()
        except PermissionError as e:
            raise permission_op_error(f"删除 ~/{rel}", e)
        if abs_path.exists():
            raise OpError("删除后回读发现文件仍在")
        self.memory_changed = True
        return f"已删除 ~/{rel}（备份 ~/{BACKUP_DIR_REL}/{name}）"

    def op_delete_lines(self, p):
        items = p.get("items")
        if not isinstance(items, list) or not items:
            raise OpError("delete-lines 需要非空 items 数组")
        by_path = {}
        for it in items:
            if not isinstance(it, dict) or not isinstance(it.get("text"), str) or not it["text"]:
                raise OpError("delete-lines 条目缺少 text")
            path = it.get("path") or p.get("path") or ""
            by_path.setdefault(path, []).append(it)
        total_deleted = total_not_found = 0
        notes = []
        for path, file_items in by_path.items():
            rel, abs_path = self.resolve(path)
            if not abs_path.is_file():
                total_not_found += len(file_items)
                notes.append(f"~/{rel} 不存在，{len(file_items)} 条未找到")
                continue
            original = abs_path.read_bytes()
            text = original.decode("utf8", errors="replace")
            lines = text.split("\n")
            remove = set()
            deleted = not_found = 0
            for it in file_items:
                target = it["text"].strip()
                want_line = it.get("line") if isinstance(it.get("line"), int) else 0
                best, best_dist = -1, None
                for i, line in enumerate(lines):
                    if i in remove:
                        continue
                    stripped = line.strip()
                    match = stripped == target or (
                        len(target) >= 2000 and stripped[:len(target)] == target)
                    if not match:
                        continue
                    dist = abs(i + 1 - want_line) if want_line else i
                    if best_dist is None or dist < best_dist:
                        best, best_dist = i, dist
                if best < 0:
                    not_found += 1
                    continue
                remove.add(best)
                deleted += 1
                for j in range(best + 1, len(lines)):
                    if re.match(r"\s+(quote|claim|sources?|原文|来源)\s*[:：]",
                                lines[j], re.I):
                        remove.add(j)
                    else:
                        break
            total_deleted += deleted
            total_not_found += not_found
            if deleted == 0:
                notes.append(f"~/{rel} 无匹配行，原文已不存在")
                continue
            if self.dry_run:
                notes.append(f"dry-run：~/{rel} 将删 {deleted} 条（no-op，未写入）")
                continue
            name = self.backup(rel, original, "pre-delete-lines")
            kept = [l for i, l in enumerate(lines) if i not in remove]
            self.atomic_write(abs_path, "\n".join(kept).encode("utf8"))
            back_lines = abs_path.read_text(encoding="utf8", errors="replace").split("\n")

            def matches(line, target):
                # Same predicate as the deletion match above, so the
                # readback really verifies long-line (>=2000 chars)
                # prefix deletions instead of counting exact lines.
                stripped = line.strip()
                return stripped == target or (
                    len(target) >= 2000 and stripped[:len(target)] == target)

            # Per distinct target text: the number of matching lines
            # that disappeared must equal the number of matching lines
            # actually removed (duplicate identical items may remove
            # several occurrences, so gone can equal the request count;
            # subordinate quote/claim lines removed with an entry are
            # counted in `remove` and therefore in the expectation).
            for target in {it["text"].strip() for it in file_items}:
                before = sum(1 for l in lines if matches(l, target))
                after = sum(1 for l in back_lines if matches(l, target))
                expected_gone = sum(
                    1 for i in remove if matches(lines[i], target))
                if before - after != expected_gone:
                    raise OpError(
                        f"~/{rel} 删行回读计数异常：目标行应减少 "
                        f"{expected_gone} 条，实际减少 {before - after} 条"
                        f"（备份 ~/{BACKUP_DIR_REL}/{name}）")
            self.memory_changed = True
            notes.append(
                f"~/{rel} 已删 {deleted} 条"
                f"（备份 ~/{BACKUP_DIR_REL}/{name}）")
        if total_deleted == 0 and not self.dry_run:
            return (f"删行 0 条，未找到 {total_not_found} 条，"
                    f"原文已不存在（no-op）；" + "；".join(notes))
        return f"删行 {total_deleted} 条，未找到 {total_not_found} 条；" + "；".join(notes)

    def op_hook_toggle(self, p):
        hook_id = p.get("hookId") or p.get("id") or ""
        enabled = p.get("enabled")
        if hook_id not in HOOK_IDS:
            raise OpError(f"hookId 不在白名单：{hook_id!r}")
        if not isinstance(enabled, bool):
            raise OpError("hook-toggle 需要布尔 enabled")
        rel = f"hooks/definitions/{hook_id}.json"
        _, abs_path = self.resolve(rel)
        if not abs_path.is_file():
            raise OpError(f"钩子定义不存在：~/{rel}")
        try:
            raw = json.loads(abs_path.read_text(encoding="utf8"))
        except ValueError as e:
            raise OpError(f"钩子定义不是合法 JSON，未改动：{e}")
        if not isinstance(raw, dict) or (raw.get("id") not in (None, hook_id)):
            raise OpError("钩子定义 id 不匹配，未改动")
        if self.dry_run:
            return f"dry-run：将{'启用' if enabled else '停用'} {hook_id}"
        raw["enabled"] = enabled
        raw["updated_at_ms"] = int(datetime.now(timezone.utc).timestamp() * 1000)
        self.atomic_write(abs_path, (json.dumps(raw, ensure_ascii=False, indent=2) + "\n").encode())
        back = json.loads(abs_path.read_text(encoding="utf8"))
        if back.get("enabled") != enabled or back.get("updated_at_ms") != raw["updated_at_ms"]:
            raise OpError("钩子定义回读验证不一致")
        return f"{hook_id} 已{'启用' if enabled else '停用'}"

    def op_delete_backups(self, p):
        backup_dir = self.home / BACKUP_DIR_REL
        if p.get("all") is True:
            names = sorted(os.listdir(backup_dir)) if backup_dir.is_dir() else []
            names = [n for n in names if is_backup_name(n)]
        else:
            names = p.get("names")
            if not isinstance(names, list):
                raise OpError("delete-backups 需要 names 数组或 all=true")
            for n in names:
                if not is_backup_name(n):
                    raise OpError(f"备份名不合法：{n!r}")
        deleted, skipped_new, absent = [], [], []
        for name in names:
            if name in self.batch_backups:
                skipped_new.append(name)
                continue
            target = backup_dir / name
            if not target.exists() and not target.is_symlink():
                absent.append(name)
                continue
            if target.is_symlink() or not target.is_file() \
                    or Path(os.path.realpath(target)).parent != self.home_real / BACKUP_DIR_REL:
                raise OpError(f"备份目标异常（符号链接/非文件），未删：{name}")
            if not self.dry_run:
                target.unlink()
                if target.exists():
                    raise OpError(f"删除备份后回读仍在：{name}")
            deleted.append(name)
        # Receipt evidence for delete-backups is naming the deleted
        # .bak files themselves (no new backup is created).
        def name_list(ns):
            shown = "、".join(ns[:10])
            return shown + (f" 等 {len(ns)} 个" if len(ns) > 10 else "")

        if deleted:
            note = (f"{'dry-run：将删' if self.dry_run else '已删'}"
                    f"备份 {len(deleted)} 个： {name_list(deleted)}")
            if self.dry_run:
                note += "（no-op，未写入）"
        else:
            note = "已删备份 0 个（no-op，无备份可删）"
        if skipped_new:
            note += f"；保留本批新备份 {len(skipped_new)} 个： {name_list(skipped_new)}"
        if absent:
            note += f"；目标备份文件已不存在 {len(absent)} 个： {name_list(absent)}"
        return note

    def run_audit(self):
        if not self.memory_changed or self.dry_run:
            return {"ran": False, "ok": None, "warnings": []}
        script = self.home / "workspace/memory-tools/memory_audit.py"
        if not script.is_file():
            return {"ran": False, "ok": None,
                    "warnings": ["审计脚本不存在（~/workspace/memory-tools/memory_audit.py），未运行审计"]}
        env = dict(os.environ, HOME=str(self.home))
        try:
            proc = subprocess.run([sys.executable, str(script)],
                                  capture_output=True, text=True, timeout=60, env=env)
        except Exception as e:  # noqa: BLE001
            return {"ran": True, "ok": False, "warnings": [f"错误：审计运行失败：{e}"]}
        output = (proc.stdout + proc.stderr).strip()
        warnings = [l.strip()[2:] for l in output.split("\n") if l.strip().startswith("- ")]
        if proc.returncode == 0:
            return {"ran": True, "ok": True, "warnings": warnings}
        if proc.returncode == 1 and warnings:
            return {"ran": True, "ok": False, "warnings": warnings}
        tail = output.split("\n")[-1][:300] if output else f"exit {proc.returncode}"
        return {"ran": True, "ok": False,
                "warnings": warnings + [f"错误：审计执行失败（exit {proc.returncode}）：{tail}"]}

    def apply(self, op):
        kind = op.get("kind", "")
        payload = op.get("payloadJson", op.get("payload", {}))
        if isinstance(payload, str):
            payload = json.loads(payload) if payload.strip() else {}
        if not isinstance(payload, dict):
            raise OpError("payloadJson 不是 JSON 对象")
        handlers = {
            "whitelist-sync": self.op_whitelist_sync,
            "pending-mirror": self.op_pending_mirror,
            "evidence-card-setting": self.op_evidence_card_setting,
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


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Apply one queued write batch and print a JSON receipt. "
                    "--batch/--token ownership is validated server-side "
                    "(getWriteQueueBatch / receipt action, 12-minute expiry); "
                    "this script does not verify the token against the "
                    "server, it only requires both to be present.")
    ap.add_argument("--batch", required=True,
                    help="batch id from the dispatch (echoed in the receipt "
                         "summary; validated by the server, not here)")
    ap.add_argument("--token", required=True,
                    help="flush token from the dispatch (must be non-empty; "
                         "validated by the server, not here)")
    ap.add_argument("--ops", default="",
                    help="ops JSON file (default: read ops JSON from stdin)")
    ap.add_argument("--dry-run", action="store_true",
                    help="validate only, write nothing")
    ap.add_argument("--home", default=os.environ.get("MEMORY_TOOLS_HOME", ""),
                    help="home override for tests (default: real home)")
    args = ap.parse_args(argv)
    if not args.batch or not args.token:
        print(json.dumps({"ok": False, "summary": "缺少 --batch/--token",
                          "results": [], "audit": {"ran": False, "ok": None, "warnings": []}},
                         ensure_ascii=False))
        return 2
    try:
        raw = Path(args.ops).read_text(encoding="utf8") if args.ops else sys.stdin.read()
        if not raw.strip():
            source = f"--ops 文件 {args.ops}" if args.ops else "stdin"
            raise ValueError(
                f"{source} 为空，未收到 ops JSON；请通过 stdin 传入 ops "
                f"数组（或 {{\"ops\": [...]}}），或用 --ops 指定 ops 文件")
        data = json.loads(raw)
        ops = data.get("ops") if isinstance(data, dict) else data
        if not isinstance(ops, list):
            raise ValueError("ops 不是数组")
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "summary": f"读取 ops 失败：{e}",
                          "results": [], "audit": {"ran": False, "ok": None, "warnings": []}},
                         ensure_ascii=False))
        return 2
    home = Path(args.home).expanduser() if args.home else Path.home()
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
            results.append({"opId": op_id, "ok": False, "error": str(e),
                            "errorCode": e.code, "note": ""})
        except PermissionError as e:
            err = permission_op_error("落盘", e)
            results.append({"opId": op_id, "ok": False, "error": str(err),
                            "errorCode": "permission", "note": ""})
        except Exception as e:  # noqa: BLE001 - receipt must still be emitted
            results.append({"opId": op_id, "ok": False, "error": f"执行失败：{e}",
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
    print(json.dumps(receipt, ensure_ascii=False))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
