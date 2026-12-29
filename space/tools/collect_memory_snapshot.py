#!/usr/bin/env python3
"""Collect the real memory state on this machine into one JSON snapshot.

Run by Muse (who can read ~/MEMORY.md etc.) and pushed into the
记忆管理 space via its saveSnapshot action, because the space runtime
itself cannot read the owner's home files. Usage:

    python3 collect_memory_snapshot.py > /tmp/memory-snapshot.json

Then call saveSnapshot with stateBase64={"$file": "/tmp/memory-snapshot.json"}
and the run token from the wake message. Exits non-zero and prints no
snapshot when MEMORY.md is unreadable, so an empty state can never be
pushed as if it were real data.
"""
import argparse
import codecs
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import unicodedata
from datetime import date, datetime, timedelta, timezone

# Home override for tests: --home or $MEMORY_TOOLS_HOME (default real ~).
HOME = os.environ.get("MEMORY_TOOLS_HOME") or os.path.expanduser("~")

# Snapshot caps (shared contract): at most 2000 files, ~8MB total
# content; overflow is omitted and marked truncated. Daily logs keep
# full text only for the most recent 90 days, older ones metadata-only.
MAX_FILES = 2000
TOTAL_CONTENT_CAP = 8_000_000
DAILY_FULL_DAYS = 90
# Server snapshot-schema caps (space/server/src/actions.ts
# makeSnapshotSchema + serverLogic AUDIT_SLICE_CAPS). The collector
# truncates to these BEFORE emitting: one over-cap field makes the
# server reject the whole snapshot, so e.g. >1000 backups or a
# >20k-char audit output must degrade to a truncated snapshot,
# never to no snapshot at all.
MAX_BACKUPS = 1000
MAX_GROUP_ORDER = 80
MAX_FILE_PATH_CHARS = 300
MAX_FILE_CONTENT_CHARS = 1_000_000
MAX_BACKUP_CONTENT_CHARS = 400_000
AUDIT_OUTPUT_MAX_CHARS = 20_000
AUDIT_WARNINGS_MAX = 100
AUDIT_WARNING_MAX_CHARS = 500
AUDIT_DEGRADED_MAX = 20
AUDIT_DEGRADED_MAX_CHARS = 500
MAX_HOOKS = 10
SCOPE_FILE_MAX_BYTES = 1024 * 1024
# Set by collect_backups when the backup list / audit slice had to
# be truncated to a server cap; main() folds it into the snapshot
# "truncated" flag (collect_backups keeps returning just the list).
LAST_BACKUPS_TRUNCATED = False

# All hook formal windows and displayed times are Asia/Shanghai
# (UTC+8, no DST), matching privileged.ts. Stored capturedAt stays
# UTC ISO8601 with Z (the snapshot storage contract); fmt() below is
# display formatting only, in Shanghai wall time.
SHANGHAI = timezone(timedelta(hours=8))

HOOKS = [
    {
        "id": "side-chat-memory-daily-cleanup",
        "kind": "daily",
        "name": "旁聊默认不记忆 + 每日清理",
        "triggerDesc": "每小时纯脚本轮询 · 每天 00:30（Asia/Shanghai，UTC+8）后正式扫一次 · 无异常静默零 AI，有候选才唤醒 Muse 核实清理",
        "scriptPath": "~/hooks/scripts/side-chat-memory-daily-cleanup.sh",
        "extraPaths": [
            "~/workspace/side-chat-memory-guard/README.md",
            "~/workspace/side-chat-memory-guard/authorized-hashes.txt",
            "~/hooks/logs/side-chat-memory-daily-cleanup.jsonl",
        ],
        "formalHour": 0,
        "formalMinute": 30,
    },
    {
        "id": "memory-architecture-audit",
        "kind": "daily",
        "name": "记忆架构审计",
        "triggerDesc": "每小时纯脚本轮询 · 每天 01:10（Asia/Shanghai，UTC+8）后正式扫一次 · 跑 memory_audit.py，干净静默，有新告警才唤醒 Muse",
        "scriptPath": "~/hooks/scripts/memory-architecture-audit.sh",
        "extraPaths": [
            "~/workspace/memory-tools/memory_audit.py",
            "~/hooks/logs/memory-architecture-audit.jsonl",
        ],
        "formalHour": 1,
        "formalMinute": 10,
    },
    {
        "id": "memory-pending-push-watch",
        "kind": "push",
        "name": "待推送结论检查（每分钟）",
        "triggerDesc": "每分钟纯脚本只读待推送镜像 ~/workspace/memory-tools/pending-push.json（只含条数与 id，不含结论原文）· 空静默零 AI，有待推送才唤醒主代理领取推送到主聊天；同一批待推送 10 分钟内不重复唤醒；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底",
        "scriptPath": "~/hooks/scripts/memory-pending-push-watch.sh",
        "extraPaths": [
            "~/workspace/memory-tools/pending-push.json",
            "~/hooks/logs/memory-pending-push-watch.jsonl",
        ],
        "formalHour": 0,
        "formalMinute": 0,
    },
    {
        "id": "memory-snapshot-daily",
        "kind": "daily",
        "name": "快照采集（每小时）与每日维护（纯脚本）",
        "triggerDesc": "每小时纯脚本正式采集一次快照（Asia/Shanghai）到 ~/workspace/memory-tools/memory-snapshot.json（零 AI；打开空间时快照超过 30 分钟自动同步），备份保留与日志轮转仍每天 02:20 后跑一次：备份保留（opt-in，默认关闭：未启用时只报告本应删除数、不删任何备份；启用后每源文件留最近 5 份、超 30 天清理、最新一份永不删）与记忆钩子日志轮转（保留最近 500 行）；成功静默，失败才唤醒 Muse",
        "scriptPath": "~/hooks/scripts/memory-snapshot-daily.sh",
        "extraPaths": [
            "~/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
            "~/workspace/ts-spaces/memory-manager/tools/backup_retention.py",
            "~/hooks/logs/memory-snapshot-daily.jsonl",
        ],
        "formalHour": 2,
        "formalMinute": 20,
        # Collection is formal on EVERY hourly poll (only the
        # 02:20 maintenance is daily): nextFormalAt is the next
        # poll, never tomorrow 02:20.
        "hourlyCollect": True,
    },
    {
        "id": "memory-repo-update-check",
        "kind": "daily",
        "name": "每日仓库更新检查",
        "triggerDesc": "每小时纯脚本轮询 · 每天（Asia/Shanghai，UTC+8）首次轮询正式检查一次 · 跑 check_update.py 只比对本地与远端是否不同（不同即有更新），有更新才唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新、永不自动拉取；无克隆（archive 模式）是默认常态、不提示克隆，缺版本戳才提醒补戳，无更新或无法判定静默零 AI",
        "scriptPath": "~/hooks/scripts/memory-repo-update-check.sh",
        "extraPaths": [
            "~/workspace/memory-tools/check_update.py",
            "~/hooks/logs/memory-repo-update-check.jsonl",
        ],
        "formalHour": 0,
        "formalMinute": 0,
        # No time-of-day gate in the hook script: the first poll of
        # the Shanghai day IS the formal run, whenever it happens.
        # nextFormalAt must say so (today / next poll) instead of
        # pointing at tomorrow 00:00 all day.
        "firstPollDaily": True,
    },
]

# Mirrors SCRIPT_EXTRA in pathPolicy.ts exactly (contract test
# compares): every script/guard file is collected read-only.
SCRIPT_EXTRA = [
    "hooks/scripts/side-chat-memory-daily-cleanup.sh",
    "hooks/scripts/memory-architecture-audit.sh",
    "hooks/scripts/memory-pending-push-watch.sh",
    "hooks/scripts/memory-snapshot-daily.sh",
    "hooks/scripts/memory-repo-update-check.sh",
    "workspace/memory-tools/memory_audit.py",
    "workspace/memory-tools/apply_write_queue.py",
    "workspace/memory-tools/check_update.py",
    "workspace/memory-tools/collect_memory_snapshot.py",
    "workspace/memory-tools/backup_retention.py",
    "workspace/memory-tools/find_duplicates.py",
    "workspace/memory-tools/evidence_log.py",
    "workspace/side-chat-memory-guard/README.md",
    "workspace/side-chat-memory-guard/authorized-hashes.txt",
]

# Executable scripts are collected for display only and marked
# readonly:true (owner decision plan A: scripts are not editable in
# the space / write queue). Keep in sync with apply_write_queue.py.
SCRIPT_RELS = {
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
}


def is_evidence_rel(rel):
    """memory/evidence-<prefix>.md with the JS charset exactly
    ([\\p{L}\\p{N}\\p{M}_-]: letters, numbers, combining marks,
    "_" and "-"). Python [\\w-] excludes combining marks (category
    M), so a decomposed-accent or Devanagari evidence name would be
    inventoried/readonly in JS but invisible here; category checks
    give exact parity. Keep in sync with apply_write_queue.py,
    evidence_log.py and the side-chat cleanup hook."""
    if not isinstance(rel, str) \
            or not rel.startswith("memory/evidence-") \
            or not rel.endswith(".md"):
        return False
    prefix = rel[len("memory/evidence-"):-len(".md")]
    return bool(prefix) and all(
        c in "_-" or unicodedata.category(c)[0] in "LNM"
        for c in prefix)


def is_script_rel(rel):
    if rel in SCRIPT_RELS:
        return True
    # Per-chat evidence logs are script-written流水: readonly display.
    if is_evidence_rel(rel):
        return True
    # Guard directory: no file in the guard zone is ever writable
    # (mirrors isReadonlyScriptPath in pathPolicy.ts).
    if rel.startswith("workspace/side-chat-memory-guard/"):
        return True
    if rel.startswith("hooks/scripts/") and rel.endswith(".sh"):
        return True
    return rel.endswith((".sh", ".py")) and (
        rel.startswith("workspace/memory-tools/") or "/tools/" in rel
        or rel.startswith("hooks/")
    )


# --- Server path policy mirror (space/server/src/pathPolicy.ts) ---
# The snapshot schema rejects the WHOLE snapshot if any file path is
# outside the inventory, so the collector must only emit inventoried
# paths: routed paths, directory listings and backup sourcePaths are
# all filtered through is_inventoried(). The inventory is this static
# list adjusted by the owner scope file (inventory-scope.json, see
# load_inventory_scope below); the pathPolicy side must honour the
# same file for added paths to import. Keep these lists in sync with
# pathPolicy.ts. Filename segments are
# Unicode-aware on both sides (TS [\p{L}\p{N}_@.:-], Python \w), so
# a CJK topic filename is inventoried; only the cron.d patterns keep
# ASCII \w, exactly as in pathPolicy.ts. Evidence names are the one
# charset where \w is not enough (JS adds \p{M} combining marks):
# is_evidence_rel above matches them by Unicode category instead.
# Memory-scheme hook scripts incl. platform "-2" registration copies:
# inventoried read-only (mirror HOOK_SCRIPT_PATTERN in pathPolicy.ts).
HOOK_SCRIPT_RE = re.compile(
    r"^hooks/scripts/(?:side-chat-memory-daily-cleanup|"
    r"memory-architecture-audit|memory-pending-push-watch|"
    r"memory-snapshot-daily|memory-repo-update-check)(?:-2)?\.sh$")
POLICY_MANAGED_ROOT = {
    "MEMORY.md", "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
    "HEARTBEAT.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md",
}
POLICY_SCRIPT_EXTRA = {
    "hooks/scripts/side-chat-memory-daily-cleanup.sh",
    "hooks/scripts/memory-architecture-audit.sh",
    "hooks/scripts/memory-pending-push-watch.sh",
    "hooks/scripts/memory-snapshot-daily.sh",
    "hooks/scripts/memory-repo-update-check.sh",
    "workspace/memory-tools/memory_audit.py",
    "workspace/memory-tools/apply_write_queue.py",
    "workspace/memory-tools/check_update.py",
    "workspace/memory-tools/collect_memory_snapshot.py",
    "workspace/memory-tools/backup_retention.py",
    "workspace/memory-tools/find_duplicates.py",
    "workspace/memory-tools/evidence_log.py",
    "workspace/side-chat-memory-guard/README.md",
    "workspace/side-chat-memory-guard/authorized-hashes.txt",
}
POLICY_EXTRA_EXACT = {
    "workspace/system/system_prompt.md",
    "assets/onboarding_tour/memory_import.md",
    "hooks/definitions/side-chat-memory-daily-cleanup.json",
    "hooks/definitions/memory-architecture-audit.json",
    "hooks/definitions/memory-pending-push-watch.json",
    "hooks/definitions/memory-snapshot-daily.json",
    "hooks/definitions/memory-repo-update-check.json",
    "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
    "hooks/logs/memory-architecture-audit.jsonl",
    "hooks/logs/memory-pending-push-watch.jsonl",
    "hooks/logs/memory-snapshot-daily.jsonl",
    "hooks/logs/memory-repo-update-check.jsonl",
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
    "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
    "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
    "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
}
_SEG = r"[\w@.:-]"
POLICY_EXTRA_PATTERNS = [
    re.compile(p) for p in (
        rf"^docs/(?:{_SEG}+/)*{_SEG}+\.md$",
        rf"^dreams/(?:{_SEG}+/)*{_SEG}+\.md$",
        rf"^workspace/self_improvement/{_SEG}+/NOTES\.md$",
        rf"^workspace/custom-skills/{_SEG}+/(SKILL\.md|skill\.yaml)$",
        rf"^workspace/goals/{_SEG}+/GOAL\.md$",
        rf"^\.hermes/pending/memory/{_SEG}+\.json$",
        r"^memory/(topics|people|groups|materials)/[\w.-]+\.md$",
        r"^memory/\d{4}-\d{2}-\d{2}\.md$",
        # memory/evidence-*.md is matched by is_evidence_rel in
        # is_inventoried, not a regex here: the charset includes
        # combining marks, which Python \w cannot express.
    )
] + [
    re.compile(p, re.ASCII) for p in (
        r"^workspace/cron\.d/minutely/heartbeat[\w@.:-]*\.md$",
        r"^workspace/cron\.d/minutely/memory-pending-push-check[\w@.:-]*\.md$",
        r"^workspace/cron\.d/daily/memory-manager-[\w@.:-]*\.md$",
    )
]


def is_inventoried(rel, scope=None):
    """Mirror of pathPolicy.isInventoried for a home-relative path,
    adjusted by the owner inventory scope when one is passed:
    removed entries (exact file, glob pattern, or .md under a
    directory entry) leave the inventory — MEMORY.md excepted, it
    is always collected —
    and added entries join it. scope=None means the static inventory
    only (no scope file is read), so direct callers/tests never depend
    on the real home's scope file; collect_files/collect_backups load
    and pass the scope explicitly."""
    if not rel or ".." in rel:
        return False
    if is_secret_rel(rel):
        # Hard exclusion ahead of the static inventory and any
        # owner-added scope: a secret-named file (token/password/
        # secret/credential in any segment) is never inventoried,
        # even if a stale scope file or route names it.
        return False
    if scope and scope.get("source") == "fallback-invalid":
        # Fail closed: a present-but-corrupt scope file must not
        # silently widen collection back to the static inventory
        # (that would resurrect every removed default and leak
        # files the owner took out of scope). Only the routing
        # index itself is collected until the scope file is
        # repaired (the inventory-scope-setting op can still land:
        # it does not consult writability).
        return rel == "MEMORY.md"
    if scope:
        if rel != "MEMORY.md" and scope_matches(rel, scope["removed"]):
            return False
        if rel.lower().endswith(".md") \
                and not any(seg.startswith(".")
                            for seg in rel.split("/")) \
                and scope_matches(rel, scope["added"]):
            return True
    if rel in POLICY_MANAGED_ROOT or rel in POLICY_SCRIPT_EXTRA \
            or rel in POLICY_EXTRA_EXACT:
        return True
    if HOOK_SCRIPT_RE.match(rel):
        return True
    if is_evidence_rel(rel):
        return True
    return any(p.match(rel) for p in POLICY_EXTRA_PATTERNS)


# --- inventory scope (~/workspace/memory-tools/inventory-scope.json) ---
# Owner-adjustable盘点范围 layered on the static inventory above.
# The file (written only by apply_write_queue.py's
# inventory-scope-setting op) is:
#   {"version":1,
#    "entries":[{"path","kind","source","label","readonly"}...],
#    "added":[rel...], "removed":[rel...],
#    "removedDefaults":[defaultId...], "updatedAt":...}
# added/removed are plain string path arrays and are what collection
# applies here (and writability in apply_write_queue.py, with
# identical validation — keep the two validators in sync); entries
# and removedDefaults are metadata/provenance and are ignored when
# removed is present. removed may contain default file paths of
# any type and glob patterns (memory/topics/*.md, docs/**/*.md)
# mapped from removedDefaults by the apply side; scope_matches
# applies those patterns. Custom added entries stay strict:
# home-relative .md file or directory (all .md under it,
# recursively), never wildcards/scripts/guard/secret paths.
# Missing file -> static default; corrupt/invalid/symlink/oversize
# file -> FAIL CLOSED (only MEMORY.md collected/writable, never a
# partial scope and never a silent widening back to the static
# default). Either way the snapshot carries an "inventoryScope"
# metadata block saying which happened.
SCOPE_REL = "workspace/memory-tools/inventory-scope.json"
SCOPE_FORBIDDEN_DIRS = (
    "hooks/scripts",
    "workspace/side-chat-memory-guard",
    "workspace/memory-tools",
    "workspace/ts-spaces/memory-manager/tools",
)
SCOPE_FILE_EXTS = {
    ".txt", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".sh", ".py",
    ".js", ".ts", ".tsx", ".html", ".css", ".bak", ".log", ".env",
    ".pem", ".key",
}
SCOPE_MAX_ENTRIES = 200

# Default-scope id -> path map, mirroring DEFAULT_INVENTORY_SCOPE in
# space/server/src/pathPolicy.ts (today id == path for every entry;
# the map is explicit so removedDefaults derivation below keeps
# working if an id is ever renamed — a contract test parses the TS
# table and compares). Only used to derive removed when a scope
# file carries removedDefaults without a removed string array;
# files written by apply always carry removed.
_DEFAULT_SCOPE_PATHS = (
    "MEMORY.md",
    "IDENTITY.md",
    "USER.md",
    "SOUL.md",
    "AGENTS.md",
    "TOOLS.md",
    "workspace/system/system_prompt.md",
    "HEARTBEAT.md",
    "PROACTIVE_PREFERENCES.md",
    "memory/topics/*.md",
    "memory/people/*.md",
    "memory/groups/*.md",
    "memory/materials/*.md",
    "memory/????-??-??.md",
    "memory/evidence-*.md",
    "docs/**/*.md",
    "assets/onboarding_tour/memory_import.md",
    "dreams/**/*.md",
    "workspace/self_improvement/*/NOTES.md",
    "workspace/custom-skills/*/SKILL.md",
    "workspace/custom-skills/*/skill.yaml",
    "workspace/goals/*/GOAL.md",
    "hooks/definitions/side-chat-memory-daily-cleanup.json",
    "hooks/definitions/memory-architecture-audit.json",
    "hooks/definitions/memory-pending-push-watch.json",
    "hooks/definitions/memory-snapshot-daily.json",
    "hooks/definitions/memory-repo-update-check.json",
    "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
    "hooks/logs/memory-architecture-audit.jsonl",
    "hooks/logs/memory-pending-push-watch.jsonl",
    "hooks/logs/memory-snapshot-daily.jsonl",
    "hooks/logs/memory-repo-update-check.jsonl",
    "hooks/state/baseline-hashes.txt",
    "hooks/state/candidates.json",
    "hooks/state/last-scan-date",
    "workspace/memory-tools/pending-push.json",
    "workspace/cron.d/minutely/heartbeat*.md",
    "workspace/cron.d/minutely/memory-pending-push-check*.md",
    "workspace/cron.d/daily/memory-manager-*.md",
    ".hermes/memories/MEMORY.md",
    ".hermes/memories/USER.md",
    ".hermes/SOUL.md",
    ".hermes/pending/memory/*.json",
    "config/skills.yaml",
    "config/home.yaml",
    "config/workspace-state.json",
    "user/voice_lifecycle.json",
    ".MEMORY.md.new",
    "workspace/your_files/memory-system-reuse-guide.md",
    "hooks/scripts/side-chat-memory-daily-cleanup.sh",
    "hooks/scripts/memory-architecture-audit.sh",
    "hooks/scripts/memory-pending-push-watch.sh",
    "hooks/scripts/memory-snapshot-daily.sh",
    "hooks/scripts/memory-repo-update-check.sh",
    "workspace/memory-tools/memory_audit.py",
    "workspace/memory-tools/apply_write_queue.py",
    "workspace/memory-tools/check_update.py",
    "workspace/memory-tools/collect_memory_snapshot.py",
    "workspace/memory-tools/backup_retention.py",
    "workspace/memory-tools/find_duplicates.py",
    "workspace/memory-tools/evidence_log.py",
    "workspace/side-chat-memory-guard/README.md",
    "workspace/side-chat-memory-guard/authorized-hashes.txt",
    "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
    "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
    "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
)
DEFAULT_SCOPE_ID_TO_PATH = {p: p for p in _DEFAULT_SCOPE_PATHS}
DEFAULT_SCOPE_PATHS = frozenset(DEFAULT_SCOPE_ID_TO_PATH.values())
# Scope used by the most recent collect_files() call, for main()'s
# snapshot metadata (collect_files' return tuple stays unchanged).
LAST_SCOPE = {"source": "default", "added": [], "removed": [],
              "error": ""}


DEFAULT_COVERED_DIRS = (
    "docs", "dreams", "memory/topics", "memory/people",
    "memory/groups", "memory/materials",
)


def _is_static_inventoried(rel):
    return is_inventoried(rel)


def validate_scope_entry(raw, _for_removed=False):
    """Normalize one *added* (custom) scope entry or raise.

    Custom entries are home-relative .md files or directories, never
    wildcards, scripts/guard files, secret paths, or anything inside
    (or swallowing) a script/guard read-only zone. Mirrors the
    server validateCustomScopeEntry rejections that matter here;
    keep the apply/collector copies in sync."""
    rel = safe_rel(raw)
    if rel is None or len(rel) > 300:
        raise ValueError(f"盘点范围路径不合法（须为 home 内相对路径）：{raw!r}")
    if "*" in rel or "?" in rel:
        raise ValueError(f"自定义盘点范围不支持通配符：~/{rel}")
    if is_secret_rel(rel):
        raise ValueError(f"盘点范围路径指向密钥/凭据范围，拒绝：~/{rel}")
    if any(seg.startswith(".") for seg in rel.split("/")):
        raise ValueError(f"隐藏文件/目录（. 开头）不纳入自定义范围：~/{rel}")
    if is_script_rel(rel) or rel.endswith((".sh", ".py")):
        raise ValueError(f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    for forbidden in SCOPE_FORBIDDEN_DIRS:
        if rel == forbidden or rel.startswith(forbidden + "/") \
                or forbidden.startswith(rel + "/"):
            raise ValueError(
                f"脚本/守卫只读区不可增删盘点范围：~/{rel}")
    for script in POLICY_SCRIPT_EXTRA:
        if rel == script or script.startswith(rel + "/"):
            raise ValueError(
                f"执行类脚本/守卫文件不可增删盘点范围：~/{rel}")
    base = rel.rsplit("/", 1)[-1]
    if base.lower() == ".md" or ("." in base
                         and not base.lower().endswith(".md")
                         and "." + base.rsplit(".", 1)[-1].lower()
                         in SCOPE_FILE_EXTS):
        raise ValueError(
            f"盘点范围条目须为 .md 文件或目录：~/{rel}")
    # Default-covered paths need no custom entry (mirrors
    # validateCustomScopeEntry in pathPolicy.ts): a .md file already
    # in the static inventory, or a directory at/under a fully
    # default-covered directory.
    if _for_removed:
        pass
    elif rel.lower().endswith(".md"):
        if _is_static_inventoried(rel):
            raise ValueError(f"该文件已在默认盘点范围内，无需重复添加：~/{rel}")
    elif any(rel == d or rel.startswith(d + "/")
             for d in DEFAULT_COVERED_DIRS):
        raise ValueError(f"该目录已在默认盘点范围内，无需重复添加：~/{rel}")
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
        raise ValueError(f"盘点范围路径不合法（须为 home 内相对路径）：{raw!r}")
    if is_secret_rel(rel):
        raise ValueError(f"盘点范围路径指向密钥/凭据范围，拒绝：~/{rel}")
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
        raise ValueError("inventory-scope 需要 added/removed 数组")
    if len(added_raw) > SCOPE_MAX_ENTRIES \
            or len(removed_raw) > SCOPE_MAX_ENTRIES:
        raise ValueError(f"盘点范围条目过多（每侧上限 {SCOPE_MAX_ENTRIES}）")
    added = sorted({validate_scope_entry(e) for e in added_raw})
    removed = sorted({validate_removed_entry(e) for e in removed_raw})
    for a in added:
        for r in removed:
            if scope_matches(a, [r]) or scope_matches(r, [a]):
                raise ValueError(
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
        raise ValueError("inventory-scope.json 需要 added 数组")
    added = []
    for e in added_raw:
        if isinstance(e, str):
            added.append(e)
        elif isinstance(e, dict) and isinstance(e.get("path"), str) \
                and e.get("kind", "file") in ("file", "dir"):
            added.append(e["path"])
        else:
            raise ValueError(
                "inventory-scope.json added 条目须为路径字符串"
                "或 {path, kind} 对象")
    if "removed" in raw:
        removed_raw = raw.get("removed")
        if not isinstance(removed_raw, list) or not all(
                isinstance(e, str) for e in removed_raw):
            raise ValueError("inventory-scope.json removed 须为路径字符串数组")
        removed = list(removed_raw)
    elif "removedDefaults" in raw:
        ids = raw.get("removedDefaults")
        if not isinstance(ids, list) or not all(
                isinstance(e, str) for e in ids):
            raise ValueError(
                "inventory-scope.json removedDefaults 须为 id 字符串数组")
        removed = [DEFAULT_SCOPE_ID_TO_PATH[i] for i in ids
                   if i in DEFAULT_SCOPE_ID_TO_PATH]
    else:
        raise ValueError(
            "inventory-scope.json 需要 removed 数组"
            "（或 removedDefaults 数组）")
    # Metadata blocks, when present, must be well-formed too: a
    # scope file whose entries/removedDefaults are garbage is
    # corrupt as a whole (fail closed), not "ignore the broken
    # half and apply the rest".
    if "removedDefaults" in raw:
        ids = raw.get("removedDefaults")
        if not isinstance(ids, list) or len(ids) > SCOPE_MAX_ENTRIES \
                or not all(isinstance(e, str) and e and len(e) <= 300
                           for e in ids):
            raise ValueError(
                "inventory-scope.json removedDefaults 须为 id 字符串数组")
    if "entries" in raw:
        entries = raw.get("entries")
        if not isinstance(entries, list) or len(entries) > 500:
            raise ValueError("inventory-scope.json entries 须为数组")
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
                raise ValueError(
                    "inventory-scope.json entries 条目不合法")
    for key in ("settingId", "setAt", "updatedAt"):
        if key in raw and (not isinstance(raw[key], str)
                           or len(raw[key]) > 200):
            raise ValueError(f"inventory-scope.json {key} 不合法")
    return added, removed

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


def load_inventory_scope():
    """Read ~/workspace/memory-tools/inventory-scope.json under HOME.

    Returns {"source": "default" (file absent) |
    "inventory-scope.json" (valid, applied) | "fallback-invalid"
    (present but corrupt/invalid/symlink/oversize: FAIL CLOSED —
    is_inventoried then admits only MEMORY.md, never the static
    default the owner may have narrowed; error says why),
    "added": [...], "removed": [...], "error": str}."""
    path = os.path.join(HOME, SCOPE_REL)
    try:
        lst = os.lstat(path)
    except FileNotFoundError:
        return {"source": "default", "added": [], "removed": [],
                "error": ""}
    except OSError as e:
        return {"source": "fallback-invalid", "added": [],
                "removed": [], "error": str(e)}
    try:
        # Regular file only, no symlink, size-capped, and the
        # parent chain must resolve to its lexical home location
        # (a symlinked memory-tools dir must not redirect the
        # scope read elsewhere). FIFO/dir/oversize never opened.
        if not stat.S_ISREG(lst.st_mode) \
                or lst.st_size > SCOPE_FILE_MAX_BYTES:
            raise ValueError(
                "inventory-scope.json 不是普通文件或超过大小上限"
                f"（{SCOPE_FILE_MAX_BYTES} 字节，符号链接/FIFO/目录拒绝）")
        if os.path.realpath(os.path.dirname(path)) != os.path.join(
                os.path.realpath(HOME),
                os.path.dirname(SCOPE_REL)):
            raise ValueError(
                "inventory-scope.json 父目录经符号链接指向别处，拒绝")
        with open(path, encoding="utf8") as f:
            raw = json.load(f)
        if not isinstance(raw, dict) or raw.get("version") != 1 \
                or isinstance(raw.get("version"), bool):
            raise ValueError("inventory-scope.json version 须为 1")
        added_raw, removed_raw, dropped = _drop_secret_scope_entries(
            *_scope_file_lists(raw))
        added, removed = validate_scope_entries(added_raw, removed_raw)
    except (OSError, ValueError) as e:
        return {"source": "fallback-invalid", "added": [],
                "removed": [], "error": str(e)}
    error = ("dropped secret scope entries (never inventoried): "
             + ", ".join(dropped)) if dropped else ""
    return {"source": "inventory-scope.json", "added": added,
            "removed": removed, "error": error}

# Full VM inventory of readable memory-related files ( owner asked
# why ~/workspace/system/system_prompt.md was not in L0 and whether every
# readable memory-related file is listed). Each kind gets its own category.
# Listed files are editable in the space EXCEPT executable scripts,
# which are readonly:true (owner decision plan A). Secrets/credentials
# are never collected. Keep this list in sync with privileged.ts.
# (group, scene, [glob patterns relative to home])
EXTRA_CATEGORIES = [
    ("常驻偏好与心跳", "心跳检查清单 / 主动消息偏好（常驻文件）",
     ["HEARTBEAT.md", "PROACTIVE_PREFERENCES.md"]),
    ("系统文档", "Muse 系统文档（运行时可能覆盖，修改前自动备份）",
     ["docs/**/*.md", "assets/onboarding_tour/memory_import.md"]),
    ("对齐综合与证据", "dreams 对齐综合与证据（后台生成，可能被覆盖，修改前自动备份）",
     ["dreams/**/*.md"]),
    ("自我改进笔记", "后台自我改进笔记（可能被后台任务覆盖，修改前自动备份）",
     ["workspace/self_improvement/*/NOTES.md"]),
    ("自定义技能", "自定义技能定义（程序性记忆，修改前自动备份）",
     ["workspace/custom-skills/*/SKILL.md",
      "workspace/custom-skills/*/skill.yaml"]),
    ("目标定义", "目标 GOAL.md（修改前自动备份）",
     ["workspace/goals/*/GOAL.md"]),
    ("钩子定义与状态", "记忆钩子定义/日志/状态（运行时可能覆盖，修改前自动备份）",
     ["hooks/definitions/side-chat-memory-daily-cleanup.json",
      "hooks/definitions/memory-architecture-audit.json",
      "hooks/definitions/memory-pending-push-watch.json",
      "hooks/definitions/memory-snapshot-daily.json",
      "hooks/definitions/memory-repo-update-check.json",
      "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
      "hooks/logs/memory-architecture-audit.jsonl",
      "hooks/logs/memory-pending-push-watch.jsonl",
      "hooks/logs/memory-snapshot-daily.jsonl",
      "hooks/logs/memory-repo-update-check.jsonl",
      "workspace/memory-tools/pending-push.json",
      "hooks/state/baseline-hashes.txt",
      "hooks/state/candidates.json",
      "hooks/state/last-scan-date"]),
    ("定时任务定义（记忆相关）", "记忆相关定时任务定义（调度器可能覆盖，修改前自动备份）",
     ["workspace/cron.d/minutely/heartbeat*.md",
      "workspace/cron.d/minutely/memory-pending-push-check*.md",
      "workspace/cron.d/daily/memory-manager-*.md"]),
    ("Hermes 记忆", "Hermes 自己的记忆文件（VM 上另一套独立 agent，非 Muse 记忆层；没有 Hermes 的 VM 无此分类。可能被 Hermes 覆盖，修改前自动备份）",
     [".hermes/memories/MEMORY.md", ".hermes/memories/USER.md",
      ".hermes/SOUL.md", ".hermes/pending/memory/*.json"]),
    ("配置与状态", "运行配置与状态（运行时可能覆盖，修改前自动备份）",
     ["config/skills.yaml", "config/home.yaml",
      "config/workspace-state.json", "user/voice_lifecycle.json"]),
    ("遗留草稿", "遗留的 MEMORY 草稿（修改前自动备份）",
     [".MEMORY.md.new"]),
    ("记忆方案与采集工具", "记忆方案文档与快照采集脚本（修改前自动备份）",
     ["workspace/your_files/memory-system-reuse-guide.md",
      "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
      "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
      "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py"]),
]

# A file larger than this is listed with truncated content and cannot be
# edited in the space (editing truncated content would destroy the rest);
# everything at or under it is fully editable.
CONTENT_CAP = 950_000

# Narrowed snapshot scope: config, hook definition/log/state and
# cron definition files stay inventoried (pathPolicy lists them, so
# the space shows they exist with size/hash/mtime), but their full
# text is NOT collected — config values, hook commands/env, log
# payloads and cron prompts are exactly where tokens/passwords get
# pasted, and the snapshot is pushed into the space. Metadata-only
# (empty content, truncated=true) like >90-day daily logs; secret-
# named files are excluded entirely by is_secret_rel above. Hook
# *scripts* and memory-tools scripts remain full-text readonly
# display (canonical code, no per-user values), as do memory files.
METADATA_ONLY_PREFIXES = (
    "config/",
    "hooks/definitions/",
    "hooks/logs/",
    "hooks/state/",
    "workspace/cron.d/",
)
METADATA_ONLY_EXACT = {
    "user/voice_lifecycle.json",
}


def is_metadata_only_rel(rel):
    if not isinstance(rel, str):
        return True
    lowered = rel.lower()
    return lowered in METADATA_ONLY_EXACT or lowered.startswith(
        METADATA_ONLY_PREFIXES)


def fmt(epoch_ms):
    """Display time in Asia/Shanghai wall time, "YYYY/MM/DD HH:mm:ss"
    — same rendering as privileged.ts fmtShanghai. (capturedAt alone
    stays UTC ISO8601 with Z; see utc_now_iso.) Poisoned hook-log
    timestamps (string/bool/NaN/huge/negative) render as "" instead
    of crashing the whole collect."""
    if isinstance(epoch_ms, bool) \
            or not isinstance(epoch_ms, (int, float)):
        return ""
    try:
        if not (0 < epoch_ms < 253402300800000):  # < year 10000
            return ""
        return datetime.fromtimestamp(epoch_ms / 1000, SHANGHAI) \
            .strftime("%Y/%m/%d %H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return ""


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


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


def is_secret_rel(rel):
    return any(seg in SECRET_SEGMENTS or SECRET_NAME_RE.search(seg)
               for seg in rel.split("/"))


def safe_rel(raw):
    """Home-relative path or None. Rejects absolute paths, NUL/control
    chars, ".." segments, and any "./"/"//" normalization change."""
    if not isinstance(raw, str) or not raw:
        return None
    if any(ord(c) < 32 or ord(c) == 127 for c in raw):
        return None
    rel = raw[2:] if raw.startswith("~/") else raw
    if not rel or rel.startswith(("/", "~")) or "\\" in rel:
        return None
    if rel.endswith("/") or "//" in rel:
        return None
    if any(p in ("", ".", "..") for p in rel.split("/")):
        return None
    if is_secret_rel(rel):
        return None
    return rel


def contained_abs(rel):
    """Absolute path iff realpath stays at the lexical home location
    (symlinks redirecting elsewhere — e.g. to ~/.ssh or ~/.env — and
    escapes outside home are rejected)."""
    home_real = os.path.realpath(HOME)
    real = os.path.realpath(os.path.join(HOME, rel))
    if real != os.path.join(home_real, rel):
        return None
    if os.path.commonpath([home_real, real]) != home_real:
        return None
    return real


def read_text(rel, max_bytes=None):
    rel = safe_rel(rel)
    if rel is None:
        raise OSError(f"unsafe path: {rel!r}")
    abs_path = contained_abs(rel)
    if abs_path is None:
        raise OSError(f"path escapes home: ~/{rel}")
    lst = os.lstat(abs_path)
    if not stat.S_ISREG(lst.st_mode):
        raise OSError(f"not a regular file: ~/{rel}")
    if max_bytes is not None and lst.st_size > max_bytes:
        raise OSError(f"file too large ({lst.st_size} > {max_bytes}): "
                      f"~/{rel}")
    with open(abs_path, encoding="utf8") as f:
        return f.read() if max_bytes is None else f.read(max_bytes + 1)


def read_tail_text(rel, max_bytes=2_000_000):
    """Last max_bytes of a regular file as text (hook logs): a
    poisoned/huge log must not be read whole into memory. The
    first partial line is dropped by the caller via line parsing
    tolerance (json.loads fails on it and it is skipped)."""
    rel = safe_rel(rel)
    if rel is None:
        raise OSError(f"unsafe path: {rel!r}")
    abs_path = contained_abs(rel)
    if abs_path is None:
        raise OSError(f"path escapes home: ~/{rel}")
    lst = os.lstat(abs_path)
    if not stat.S_ISREG(lst.st_mode):
        raise OSError(f"not a regular file: ~/{rel}")
    with open(abs_path, "rb") as f:
        if lst.st_size > max_bytes:
            f.seek(lst.st_size - max_bytes)
        data = f.read(max_bytes)
    return data.decode("utf8", errors="replace")


def _daily_is_old(rel):
    m = re.match(r"^memory/(\d{4})-(\d{2})-(\d{2})\.md$", rel)
    if not m:
        return False
    try:
        d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return False
    return (datetime.now(SHANGHAI).date() - d).days > DAILY_FULL_DAYS


def file_info(rel, group, scene, readonly=False, with_content=True):
    rel = safe_rel(rel)
    if rel is None or len("~/"+rel) > MAX_FILE_PATH_CHARS:
        return None
    abs_path = contained_abs(rel)
    if abs_path is None:
        return None
    metadata_only = (not with_content) or _daily_is_old(rel) \
        or is_metadata_only_rel(rel)
    try:
        lst = os.lstat(abs_path)
        if not stat.S_ISREG(lst.st_mode):
            return None
        # Stream the file: contentHash covers the full BYTES (not a
        # lossy errors="replace" decode, whose collisions would
        # hide real changes), chars counts decoded chars, and only
        # the head (or, for .jsonl, tail) up to CONTENT_CAP is kept
        # — a multi-GB planted file is never read whole.
        digest = hashlib.sha256()
        decoder = codecs.getincrementaldecoder("utf8")("replace")
        chars = 0
        head = bytearray()
        tail = bytearray()
        keep = 0 if metadata_only else CONTENT_CAP * 4 + 1024
        with open(abs_path, "rb") as f:
            while True:
                chunk = f.read(262144)
                if not chunk:
                    break
                digest.update(chunk)
                chars += len(decoder.decode(chunk))
                if keep and len(head) < keep:
                    head += chunk[:keep - len(head)]
                if keep and rel.endswith(".jsonl"):
                    tail = (tail + chunk)[-keep:]
            chars += len(decoder.decode(b"", final=True))
    except OSError:
        return None
    truncated = metadata_only or chars > CONTENT_CAP
    if metadata_only:
        content = ""
    elif chars > CONTENT_CAP:
        marker = f"\n\n[空间快照截断：全文 {chars} 字，只带入部分内容，此文件不能在空间里编辑，以免保存时丢失其余部分。]\n"
        if rel.endswith(".jsonl"):
            content = marker + bytes(tail).decode(
                "utf8", errors="replace")[-CONTENT_CAP:]
        else:
            content = bytes(head).decode(
                "utf8", errors="replace")[:CONTENT_CAP] + marker
        content = content[:MAX_FILE_CONTENT_CHARS]
    else:
        content = bytes(head).decode("utf8", errors="replace")
    return {
        "path": "~/" + rel,
        "group": str(group)[:200],
        "scene": str(scene)[:500],
        "sizeBytes": lst.st_size,
        "chars": chars,
        "modifiedAt": fmt(lst.st_mtime * 1000),
        "readonly": readonly or is_script_rel(rel),
        "truncated": truncated,
        # sha256 of the full raw bytes: incremental import only
        # transfers files whose hash changed; the restriction scan
        # caches per hash.
        "contentHash": digest.hexdigest(),
        "content": content,
    }


def parse_routing(memory_text, scope=None):
    routes = {}
    group_order = []
    group = ""
    for raw in memory_text.split("\n"):
        line = raw.strip()
        heading = re.match(r"^##\s+(.+)$", line)
        if heading:
            group = heading.group(1).strip()[:200]
            if group not in group_order:
                group_order.append(group)
            continue
        row = re.match(r"^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|$", line)
        if not row or row.group(1) == "场景" or re.match(r"^-+$", row.group(1)):
            continue
        # Only routes the server pathPolicy inventory recognizes may
        # enter the snapshot; anything else (../, absolute, secret, or
        # simply out-of-inventory) is skipped here so one stray route
        # cannot get the whole snapshot rejected.
        for p in re.findall(r"~/([^\s`|]+\.md)", row.group(2)):
            rel = safe_rel(p)
            if rel is not None and rel not in routes \
                    and is_inventoried(rel, scope):
                routes[rel] = {"group": group,
                               "scene": row.group(1).strip()[:500]}
    return routes, group_order


def list_dir(rel, pattern=None, cap=10000):
    # Bounded directory scan: a planted huge directory must not
    # make collection sort/stat unbounded entries. Names beyond
    # the cap are dropped (snapshot caps at MAX_FILES anyway).
    names = []
    try:
        with os.scandir(os.path.join(HOME, rel)) as it:
            for entry in it:
                names.append(entry.name)
                if len(names) >= cap:
                    break
    except OSError:
        return []
    names.sort()
    if pattern:
        names = [n for n in names if re.match(pattern, n)]
    return names


def collect_files(memory_text):
    global LAST_SCOPE
    scope = load_inventory_scope()
    LAST_SCOPE = scope
    routes, group_order = parse_routing(memory_text, scope)
    files = []
    seen = set()

    def add(rel, group, scene):
        rel = safe_rel(rel)
        # Out-of-inventory paths are skipped, never emitted:
        # the server rejects the whole snapshot over one such path.
        # The inventory here is static + owner scope (added joins,
        # removed leaves; see load_inventory_scope).
        if rel is None or rel in seen or not is_inventoried(rel, scope):
            return
        seen.add(rel)
        info = file_info(rel, group, scene, readonly=is_script_rel(rel))
        if info:
            files.append(info)

    add("MEMORY.md", "路由索引", "纯路由索引：什么场景打开哪个记忆文件（不放正文）")
    # L0: standing identity/rules injected every chat, plus TOOLS.md and the
    # system base-prompt snapshot. system_prompt.md is system-generated and
    # may be restored/overwritten by the runtime, but the owner edits it, so
    # it is editable like everything else (save backs the original up first).
    for rel in ["IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md", "TOOLS.md",
                "workspace/system/system_prompt.md"]:
        route = routes.get(rel)
        add(rel, route["group"] if route else "常驻身份与守则（L0，自动注入）",
            route["scene"] if route else rel)

    topics = [n for n in list_dir("memory/topics") if n.endswith(".md")]
    for name in topics:
        rel = "memory/topics/" + name
        route = routes.get(rel)
        add(rel, route["group"] if route else "未路由主题（审计会告警）",
            route["scene"] if route else "未在 MEMORY.md 路由中出现")

    for rel, route in routes.items():
        add(rel, route["group"], route["scene"])

    people = [n for n in list_dir("memory/people") if n.endswith(".md")]
    for name in people:
        if name != "INDEX.md":
            add("memory/people/" + name, "人物页", "已联系人物（一人一页）")

    # Detail layer (materials): indexed only inside the material-library
    # topic index, never routed from MEMORY.md directly.
    materials = [n for n in list_dir("memory/materials")
                 if n.endswith(".md")]
    for name in materials:
        if name != "INDEX.md":
            add("memory/materials/" + name, "素材详情",
                "素材库详情（只经素材库索引按标签路由，不进 MEMORY.md）")

    daily = sorted(
        [n for n in list_dir("memory") if re.match(r"^\d{4}-\d{2}-\d{2}\.md$", n)],
        reverse=True,
    )
    for name in daily:
        add("memory/" + name, "每日流水", "当天事件与来源")

    # Per-chat evidence logs (evidence_log.py appends; readonly
    # display, cleaned by the daily cleanup hook when expired or
    # their chat is gone).
    evidence = sorted(
        [n for n in list_dir("memory")
         if is_evidence_rel("memory/" + n)],
        reverse=True,
    )
    for name in evidence:
        add("memory/" + name, "记忆证据流水",
            "本对话记忆证据流水（脚本写入，只读展示，最新节置顶）")

    import glob as glob_mod
    for group, scene, patterns in EXTRA_CATEGORIES:
        rels = []
        for pattern in patterns:
            for abs_path in glob_mod.iglob(
                    os.path.join(HOME, pattern), recursive=True):
                if len(rels) >= 5000:
                    break
                if os.path.isfile(abs_path) \
                        and not os.path.islink(abs_path):
                    rels.append(os.path.relpath(abs_path, HOME))
        for rel in sorted(set(rels)):
            add(rel, group, scene)

    # Owner-added scope entries: a .md file is collected directly, a
    # directory contributes every .md under it recursively (symlinked
    # dirs are not followed; secret/script/guard subtrees are pruned,
    # and file_info/contained_abs still reject symlink escapes).
    # Entries already collected via the static inventory keep their
    # original group (add() dedupes by path).
    for entry in scope["added"]:
        if entry.lower().endswith(".md"):
            add(entry, "自定义盘点范围",
                "inventory-scope.json 新增盘点（.md 文件）")
            continue
        scanned = 0
        for dirpath, dirnames, filenames in os.walk(
                os.path.join(HOME, entry)):
            scanned += len(dirnames) + len(filenames)
            if scanned > 20000:
                dirnames[:] = []
                break
            dirnames[:] = sorted(
                d for d in dirnames
                if not d.startswith(".")
                and not os.path.islink(os.path.join(dirpath, d))
                and not is_secret_rel(os.path.relpath(
                    os.path.join(dirpath, d), HOME)))
            for name in sorted(filenames):
                if name.startswith(".") \
                        or not name.lower().endswith(".md"):
                    continue
                rel = os.path.relpath(
                    os.path.join(dirpath, name), HOME)
                add(rel, "自定义盘点范围",
                    "inventory-scope.json 新增盘点（目录内 .md）")

    for rel in SCRIPT_EXTRA:
        add(rel, "脚本与守卫",
            "记忆清理/审计脚本与守卫（执行类脚本只读展示，不可编辑）")

    for rel in list(SCRIPT_EXTRA):
        if rel.startswith("hooks/scripts/") and rel.endswith(".sh"):
            variant = rel[:-3] + "-2.sh"
            if os.path.isfile(os.path.join(HOME, variant)):
                add(variant, "脚本与守卫",
                    "钩子注册副本（执行类脚本只读展示，不可编辑）")

    order = ["路由索引"] + group_order + [
        "人物页", "素材详情", "每日流水", "记忆证据流水", "未路由主题（审计会告警）",
    ] + [group for group, _scene, _patterns in EXTRA_CATEGORIES] \
        + ["自定义盘点范围", "脚本与守卫"]
    present = [g for g in order if any(f["group"] == g for f in files)]
    for f in files:
        if f["group"] not in present:
            present.append(f["group"])
    # Server groupOrder cap is 80: keep the first 80 groups in
    # display order; files in later groups still collect (their
    # group string rides on the file entry).
    present = present[:MAX_GROUP_ORDER]
    rank = {g: i for i, g in enumerate(present)}
    files.sort(key=lambda f: rank.get(f["group"], len(present)))
    # Snapshot caps: at most MAX_FILES files and ~TOTAL_CONTENT_CAP
    # bytes of content in total; overflow content is omitted and the
    # file (and snapshot) marked truncated.
    truncated = False
    if len(files) > MAX_FILES:
        files = files[:MAX_FILES]
        truncated = True
    budget = TOTAL_CONTENT_CAP
    for f in files:
        size = len(f["content"].encode("utf8"))
        if size > budget:
            f["content"] = ""
            f["truncated"] = True
            truncated = True
        else:
            budget -= size
    # Counts describe what was actually inventoried (scope-removed
    # topics/daily/people no longer count), not raw directory sizes.
    collected = [f["path"].removeprefix("~/") for f in files]
    topic_count = sum(1 for r in collected
                      if re.match(r"^memory/topics/[^/]+\.md$", r))
    daily_count = sum(1 for r in collected
                      if re.match(r"^memory/\d{4}-\d{2}-\d{2}\.md$", r))
    people_count = sum(1 for r in collected
                       if re.match(r"^memory/people/[^/]+\.md$", r)
                       and not r.endswith("/INDEX.md"))
    return (files, present, topic_count, daily_count, people_count,
            truncated, budget)


BACKUP_DIR_REL = "workspace/memory-tools/backups"
# Backup contents ride along so the space can preview/restore them, but
# capped: one huge backup must not blow the snapshot size limit.
BACKUP_CONTENT_PER_FILE = 200_000
BACKUP_CONTENT_TOTAL = 1_000_000


def guess_source_name(name):
    """Original filename guessed from a backup name, or '' if unknown.

    example-preferences.md.pre-edit.bak -> example-preferences.md
    MEMORY-backup.md -> MEMORY.md
    MEMORY-backup.md -> MEMORY.md
    """
    # New: <rel__encoded>.<YYYYMMDD-HHMMSS-ffffff>.<kind>.bak
    # Old: <rel__encoded>.<YYYYMMDD-HHMMSS>.<kind>.bak (still recognized)
    m = re.match(r"^(.+)\.\d{8}-\d{6}(?:-\d{6}|-[\w]+)?\..+$", name)
    if m:
        # New naming encodes the full relative path with "__" so same-named
        # files (NOTES.md / SKILL.md / GOAL.md ...) stay distinguishable:
        # example-file.md.pre-edit.bak
        return m.group(1).replace("__", "/")
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}(?:-\d{2}-\d{2}-\d{2})?-page-edit\.md$", name)
    if m:
        return m.group(1) + ".md"
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}-.+\.md$", name)
    if m:
        return m.group(1) + ".md"
    m = re.match(r"^(.+)-\d{4}-\d{2}-\d{2}\.md$", name)
    if m:
        return m.group(1) + ".md"
    return ""


def _backup_content_allowed(guessed, scope):
    """Fail-closed backup-content gate.

    Backup content rides into the snapshot ONLY when the guessed
    source is a positively inventoried, full-text file. Unknown
    origin (""), a non-inventoried guess, a metadata-only source
    (config/hook/cron/state, any case), a secret-named source, an
    old daily log, or an evidence log all list metadata only.
    The previous rule (deny only metadata/secret guesses) let any
    innocuously-named backup — "x.md.<ts>.pre-edit.bak",
    "home-2026-01-01.yaml", "CONFIG__HOME.YAML..." — carry full
    config/hook text through the backups side door."""
    if not guessed or safe_rel(guessed) != guessed:
        return False
    if is_secret_rel(guessed) or is_metadata_only_rel(guessed):
        return False
    if _daily_is_old(guessed) or is_evidence_rel(guessed):
        return False
    # State files under memory-tools are never full-text backups,
    # even where the file itself is inventoried (pending-push).
    if guessed.startswith("workspace/memory-tools/"):
        return False
    return is_inventoried(guessed, scope)


def _hash_file_bounded(abs_path, cap=8_000_000):
    """sha256 of file bytes, reading at most cap bytes; oversize
    files hash (prefix + size) so the fingerprint still moves
    when the prefix or size changes without reading unbounded."""
    digest = hashlib.sha256()
    total = 0
    try:
        with open(abs_path, "rb") as f:
            while total < cap:
                chunk = f.read(min(262144, cap - total))
                if not chunk:
                    break
                digest.update(chunk)
                total += len(chunk)
            size = os.fstat(f.fileno()).st_size
    except OSError:
        return ""
    if size > cap:
        digest.update(f"\0oversize\0{size}".encode())
    return digest.hexdigest()


def collect_backups(managed_paths, content_budget=None, scope=None):
    """List ~/workspace/memory-tools/backups/ newest first.

    Backups are created before every page edit / organize / modify.
    Retention is OPT-IN (default off): tools/backup_retention.py, run
    by the memory-snapshot-daily hook, only reports unless the owner
    enables it (retention-config.json / MEMORY_RETENTION_ENABLED=1);
    when enabled: per source file keep the newest 5, delete
    older-than-30-days, never delete the newest copy. This collector
    itself never deletes backups. At most MAX_BACKUPS (server cap)
    newest backups are emitted; overflow sets
    LAST_BACKUPS_TRUNCATED instead of rejecting the snapshot.
    """
    global LAST_BACKUPS_TRUNCATED
    LAST_BACKUPS_TRUNCATED = False
    if scope is None:
        scope = load_inventory_scope()
    if scope.get("source") == "fallback-invalid":
        # Fail closed with the rest of collection (see
        # is_inventoried): no backup names/contents either.
        return []
    backup_dir = os.path.join(HOME, BACKUP_DIR_REL)
    # Backup dir itself must be the lexical directory, not a
    # symlink elsewhere.
    if os.path.islink(backup_dir) or os.path.realpath(backup_dir) != \
            os.path.join(os.path.realpath(HOME), BACKUP_DIR_REL):
        return []
    names = []
    try:
        with os.scandir(backup_dir) as it:
            for entry in it:
                names.append(entry.name)
                if len(names) >= 50000:
                    LAST_BACKUPS_TRUNCATED = True
                    break
    except OSError:
        return []
    by_basename = {}
    by_rel = {}
    for p in managed_paths:
        if not isinstance(p, str):
            continue
        by_basename.setdefault(os.path.basename(p), []).append(p)
        by_rel[p.removeprefix("~/")] = p
    entries = []
    for name in names:
        # Unicode letters/digits allowed; ".." and separators rejected.
        if len(name) > 255 or not re.match(r"^\.?[\w][\w.-]*$", name) \
                or ".." in name or "/" in name or "\\" in name:
            continue
        if is_secret_rel(name):
            # Backup of a secret-named file (token/password/secret/
            # credential in the encoded source name): not listed at
            # all, so neither name nor content reaches the snapshot.
            continue
        abs_path = os.path.join(backup_dir, name)
        try:
            st = os.lstat(abs_path)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue  # symlink/FIFO/dir: never followed or listed
        guessed = guess_source_name(name)
        matches = ([by_rel[guessed]] if guessed in by_rel
                   else by_basename.get(guessed, []))
        # A sourcePath outside the server inventory rejects the whole
        # snapshot; unknown origin ("") is the honest fallback. The
        # scope-adjusted inventory applies here too: a backup of a
        # scope-removed file loses its sourcePath, one of a
        # scope-added file keeps it.
        matches = [m for m in matches
                   if len(m) <= MAX_FILE_PATH_CHARS
                   and is_inventoried(m.removeprefix("~/"), scope)]
        entries.append({
            "name": name,
            "sizeBytes": st.st_size,
            "modifiedAt": fmt(st.st_mtime * 1000),
            "sourcePath": matches[0] if len(matches) == 1 else "",
            "_mtime": st.st_mtime,
            "_abs": abs_path,
            "_guessed": guessed,
        })
    entries.sort(key=lambda e: (-e["_mtime"], e["name"]))
    if len(entries) > MAX_BACKUPS:
        entries = entries[:MAX_BACKUPS]
        LAST_BACKUPS_TRUNCATED = True
    budget = BACKUP_CONTENT_TOTAL if content_budget is None \
        else min(BACKUP_CONTENT_TOTAL, max(0, content_budget))
    backups = []
    for e in entries:
        content = ""
        truncated = False
        # Content hash for the fingerprint: same-size content
        # changes must move it (name+size alone did not).
        content_hash = _hash_file_bounded(e["_abs"])
        if not _backup_content_allowed(e["_guessed"], scope):
            backups.append({
                "name": e["name"],
                "sizeBytes": e["sizeBytes"],
                "modifiedAt": e["modifiedAt"],
                "sourcePath": e["sourcePath"],
                "content": "",
                "contentHash": content_hash,
                "truncated": True,
            })
            continue
        # Bounded read: only read when the file can actually fit
        # the per-file and total budgets (chars <= bytes, so a
        # byte size over the cap can never fit).
        if e["sizeBytes"] <= BACKUP_CONTENT_PER_FILE \
                and e["sizeBytes"] <= budget:
            try:
                with open(e["_abs"], "rb") as f:
                    raw = f.read(BACKUP_CONTENT_PER_FILE + 1)
                text = raw.decode("utf8", errors="replace")
            except OSError:
                text = ""
            if len(text) <= BACKUP_CONTENT_PER_FILE \
                    and len(text) <= budget \
                    and len(text) <= MAX_BACKUP_CONTENT_CHARS:
                content = text
                budget -= len(text)
            else:
                truncated = True
        else:
            truncated = True
        backups.append({
            "name": e["name"],
            "sizeBytes": e["sizeBytes"],
            "modifiedAt": e["modifiedAt"],
            "sourcePath": e["sourcePath"],
            "content": content,
            "contentHash": content_hash,
            "truncated": truncated,
        })
    return backups


def _cap_str_list(items, max_items, max_chars):
    items = [str(i)[:max_chars] for i in (items or [])]
    if len(items) > max_items:
        omitted = len(items) - (max_items - 1)
        items = items[:max_items - 1] + [
            f"…其余 {omitted} 条省略（服务端上限 {max_items} 条）"[:max_chars]]
    return items


def cap_audit_slice(ok, output, warnings, degraded):
    """Truncate an audit result to the server AUDIT_SLICE_CAPS.

    auditOutput keeps its TAIL (the WARNINGS/OK conclusion lives
    at the end) with an explicit truncation marker, within
    AUDIT_OUTPUT_MAX_CHARS; warning/degraded lists are capped in
    count and per-item length with an omitted-count tail item."""
    output = str(output or "")
    if len(output) > AUDIT_OUTPUT_MAX_CHARS:
        marker = "[审计输出已截断，只保留尾部]\n"
        output = marker + output[-(AUDIT_OUTPUT_MAX_CHARS - len(marker)):]
    return (ok, output,
            _cap_str_list(warnings, AUDIT_WARNINGS_MAX,
                          AUDIT_WARNING_MAX_CHARS),
            _cap_str_list(degraded, AUDIT_DEGRADED_MAX,
                          AUDIT_DEGRADED_MAX_CHARS))


def resolve_stamp_repo_dir(home, repo_dir_value, default,
                           warnings=None):
    """Stamp repoDir -> path inside home, else default.

    Only "~"/"~/" expand (against home); "~user/..." is a plain
    relative path. The resolved realpath must stay inside home:
    a stamp pointing at /etc, ~/.. or another tree must not
    redirect the deployed-vs-repo hash comparison at an
    attacker-chosen "repo" that trivially matches. An escaping
    repoDir falls back to default AND appends one warning to
    `warnings` (when given): the fallback must never be silent,
    or a legitimate outside-home repo degrades forever with no
    hint that it has to be declared via MEMORY_REPO_DIR."""
    if not isinstance(repo_dir_value, str) or not repo_dir_value \
            or len(repo_dir_value) > 500 \
            or any(ord(c) < 32 for c in repo_dir_value):
        return default
    if repo_dir_value == "~":
        candidate = home
    elif repo_dir_value.startswith("~/"):
        candidate = os.path.join(home, repo_dir_value[2:])
    elif os.path.isabs(repo_dir_value):
        candidate = repo_dir_value
    else:
        candidate = os.path.join(home, repo_dir_value)
    home_real = os.path.realpath(home)
    real = os.path.realpath(candidate)
    if real != home_real and os.path.commonpath(
            [home_real, real]) != home_real:
        if warnings is not None:
            warnings.append(
                "WARNING: stamp repoDir escapes home "
                f"({repo_dir_value!r}); ignored, using default "
                "repo path (degraded); a repo outside home must "
                "be declared explicitly via MEMORY_REPO_DIR "
                "(operator setting), not via stamp repoDir")
        return default
    return real



def _run_audit_uncapped():
    # Resolve the stamp repoDir first so an escaping repoDir's
    # one warning rides every audit result below (including
    # script-missing/empty early returns), not just a clean run:
    # this collector passes --repo explicitly, so the audit
    # subprocess itself never sees the stamp and cannot warn.
    repo_dir = os.path.join(HOME, "workspace/muse-layered-memory")
    stamp_warnings = []
    try:
        # Stamp acceptance + repoDir resolution are unified with
        # the TS privileged channel (serverLogic.resolveRepoDir):
        # regular file only, no symlink, <= 64 KiB, JSON object;
        # only "~"/"~/" expand, against this collector's HOME
        # (--home / $MEMORY_TOOLS_HOME) — "~user/..." is a plain
        # relative path under HOME, never another user's home.
        _stamp_path = os.path.join(
            HOME, "workspace/memory-tools/scheme-version.json")
        _lst = os.lstat(_stamp_path)
        # S_ISREG on the lstat (symlink/FIFO/dir never open()ed:
        # a FIFO open would block the collect forever).
        if stat.S_ISREG(_lst.st_mode) and _lst.st_size <= 64 * 1024:
            with open(_stamp_path, encoding="utf8") as f:
                _stamp = json.load(f)
            _rd = _stamp.get("repoDir") if isinstance(_stamp, dict) else None
            repo_dir = resolve_stamp_repo_dir(
                HOME, _rd, repo_dir, stamp_warnings)
    except Exception:
        pass

    def finish(ok, output, warnings, degraded):
        if stamp_warnings:
            # One warning per collect, UI-visible via
            # auditDegradedReasons + audit output; a clean
            # verdict against the fallback repo is degraded,
            # never a pass.
            output = "\n".join(
                stamp_warnings + ([output] if output else []))
            degraded = stamp_warnings + [
                d for d in degraded if d not in stamp_warnings]
            if ok:
                ok = False
        return ok, output, warnings, degraded

    script = os.path.join(HOME, "workspace/memory-tools/memory_audit.py")
    try:
        _slst = os.lstat(script)
        if not stat.S_ISREG(_slst.st_mode) or _slst.st_size > 4_000_000:
            return finish(None, "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", [], [])
    except OSError:
        return finish(None, "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", [], [])
    try:
        with open(script, encoding="utf8", errors="replace") as f:
            script_text = f.read(4_000_001)
    except OSError as e:
        return finish(None, f"审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）：{e}", [], [])
    if not script_text.strip():
        # An empty/whitespace-only audit script exits 0 silently;
        # that must never read as auditOk=true.
        msg = "错误：审计脚本为空（~/workspace/memory-tools/memory_audit.py），未运行审计"
        return finish(False, msg, [msg], [])
    # Lock the audit to this collector's HOME: pass --home/--repo
    # explicitly and pin HOME/MEMORY_TOOLS_HOME/MEMORY_REPO_DIR in
    # the child env, so residual env vars from the caller's shell
    # cannot redirect the audit at another home or clone.
    # Archive deployments record their extract dir as repoDir in
    # the deploy stamp (env is deliberately not consulted here:
    # residual MEMORY_REPO_DIR must not redirect the audit).
    env = dict(os.environ, HOME=HOME, MEMORY_TOOLS_HOME=HOME,
               MEMORY_REPO_DIR=repo_dir)
    try:
        proc = subprocess.run(
            [sys.executable, script, "--home", HOME,
             "--repo", repo_dir],
            capture_output=True, text=True, timeout=30, env=env,
        )
    except Exception as e:  # noqa: BLE001
        return finish(None, f"审计脚本运行失败：{e}", [], [])
    output = (proc.stdout + proc.stderr).strip()
    warnings = [l.strip()[2:] for l in output.split("\n") if l.strip().startswith("- ")]
    # Degraded (exit 2, or a legacy audit that still exits 0 with a
    # WARNING downgrade): verification was incomplete — e.g. no repo
    # clone, so deployed-vs-repo hashes were never compared. That
    # is not a health pass, but it is also not a warning: auditOk=false,
    # auditWarnings stays empty (告警 0) and the downgrade reasons ride
    # separately in auditDegradedReasons so the UI shows 验证不完整,
    # never 审计告警 N 条. The WARNING/DEGRADED lines are stable text (no
    # dates/counts), so they can also feed the fingerprint.
    degraded = [l.strip() for l in output.split("\n")
                if l.strip().startswith(("WARNING:", "DEGRADED:"))]
    if proc.returncode == 0 and warnings:
        return finish(False, output, warnings + [
            "错误：审计 exit 0 但输出含告警行，结论不一致，未报通过"], degraded)
    if proc.returncode == 2 and degraded and not warnings:
        return finish(False, output, [], degraded)
    if proc.returncode == 0 and degraded:
        # Legacy deployed audit (pre-degraded exit code): same
        # verdict, never auditOk=true on a skipped hash check.
        return finish(False, output, [], degraded)
    if proc.returncode == 0 and "\nOK:" not in "\n" + output:
        # Exit 0 with no recognizable audit conclusion (empty or
        # truncated script, wrong file deployed): not a pass.
        tail = output.split("\n")[-1][:300] if output else "无输出"
        return finish(False, output, warnings + [
            f"错误：审计 exit 0 但无 OK 结论（{tail}），未报通过"], degraded)
    if proc.returncode not in (0, 1) or (proc.returncode == 1 and not warnings):
        tail = output.split("\n")[-1][:300] if output else f"exit {proc.returncode}"
        return finish(False, output, warnings + [f"错误：审计执行失败（exit {proc.returncode}）：{tail}"], degraded)
    # Exit 1 with warnings (degraded notes appended when the hash
    # check was also skipped), or exit 0 verified clean.
    return finish(proc.returncode == 0, output, warnings, degraded)


def run_audit():
    return cap_audit_slice(*_run_audit_uncapped())


def _is_count(value):
    """Hook payload count: a real int (bool is not a count),
    non-negative and sane — poisoned rows must not crash or
    fabricate formal-scan results."""
    return isinstance(value, int) and not isinstance(value, bool) \
        and 0 <= value <= 1_000_000_000


def classify(hook_id, row):
    # Poisoned log rows (non-dict row/payload/script_logs, wrong
    # types everywhere) degrade to an unclassified record, never
    # crash the collect: one bad line in a hook log must not take
    # the whole snapshot down.
    if not isinstance(row, dict):
        row = {}
    payload = row.get("payload")
    if not isinstance(payload, dict):
        payload = {}
    logs = row.get("script_logs")
    messages = [str(l.get("message", ""))[:500]
                for l in logs[:50] if isinstance(l, dict)] \
        if isinstance(logs, list) else []
    is_formal_log = any(re.search(r"daily scan|daily audit|baseline established|daily snapshot|snapshot collected|snapshot collect|daily repo update check", m) for m in messages)
    has_candidates = _is_count(payload.get("candidates")) \
        or isinstance(payload.get("candidates"), list)
    has_warnings = _is_count(payload.get("warnings"))
    has_update_check = isinstance(payload.get("update_available"), bool) \
        or isinstance(payload.get("clone_exists"), bool) \
        or isinstance(payload.get("needs_deploy_stamp"), bool)
    formal = is_formal_log or has_candidates or has_warnings \
        or has_update_check or row.get("outcome") == "wake"

    result = ""
    if hook_id == "side-chat-memory-daily-cleanup":
        cands = payload.get("candidates")
        count = len(cands) if isinstance(cands, list) else cands if _is_count(cands) else None
        if _is_count(payload.get("baselined_candidates")):
            result = f"建立基线 {payload['baselined_candidates']} 条（部署前条目不回溯清理）"
        elif count is not None:
            result = ("无疑似未授权旁聊记忆候选" if count == 0
                      else f"发现 {count} 条候选，已唤醒 Muse 核实（结果见任务记录/主聊天，只报数量与位置）")
        if payload.get("rule_ok") is False:
            result += "；AGENTS.md 规则节丢失"
        elif payload.get("rule_ok") is True and formal:
            result += "；规则节在位"
    elif hook_id == "memory-snapshot-daily":
        if _is_count(payload.get("files")):
            # Retention is opt-in (default off): the hook payload
            # carries backupsDeleted=0 plus backupsWouldDelete when
            # disabled/dry-run, so never claim deletions that did
            # not happen. Old payloads without backupsWouldDelete
            # keep the plain wording.
            would = payload.get("backupsWouldDelete")
            if _is_count(would) and would > 0:
                retention_desc = (f"备份保留未启用/试运行（opt-in），"
                                  f"本应删除 {would} 个（未删）")
            elif payload.get("retentionEnabled") is False:
                retention_desc = "备份保留未启用（opt-in），删除 0 个"
            else:
                retention_desc = (f"备份保留删除 "
                                  f"{payload.get('backupsDeleted') if _is_count(payload.get('backupsDeleted')) else 0} 个")
            result = (f"已采集快照 {payload['files']} 个文件"
                      f" · {retention_desc}"
                      f" · 日志轮转 {payload.get('logsRotated') if _is_count(payload.get('logsRotated')) else 0} 个（纯脚本零 AI）")
        elif payload.get("error"):
            result = f"快照采集/维护失败，已唤醒 Muse：{str(payload['error'])[:300]}"
    elif hook_id == "memory-pending-push-watch":
        if _is_count(payload.get("count")):
            result = ("无待推送，静默零 AI" if payload["count"] == 0
                      else f"待推送 {payload['count']} 条" + ("，已唤醒主代理推送到主聊天" if row.get("outcome") == "wake" else ""))
    elif hook_id == "memory-repo-update-check":
        # Archive mode (no clone) is the ordinary default:
        # clone_exists False alone is normal and falls through to
        # the update/inconclusive/up-to-date wording — never prompt
        # to clone. Only a missing deploy stamp (needs_deploy_stamp,
        # or legacy needs_clone) gets the stamp reminder. Mirrors
        # privileged.ts classifyRecord.
        # Broken .git + successful stamp fallback: error still carries
        # the "ignored broken .git" note, but the verdict succeeded —
        # never classify that as 更新检查失败 (mirror privileged.ts).
        broken_git_note = (
            "（已忽略损坏的 .git，回退版本戳比对）"
            if isinstance(payload.get("error"), str)
            and "broken .git" in payload["error"]
            and not payload.get("inconclusive")
            and not payload.get("needs_deploy_stamp")
            else "")
        if payload.get("needs_deploy_stamp") or payload.get("needs_clone"):
            result = "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）"
        elif payload.get("diverged"):
            result = "本地与远端不同（分叉也只按不同计），已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）" + broken_git_note
        elif payload.get("update_available"):
            result = "本地与远端不同、有更新，已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）" + broken_git_note
        elif payload.get("error") == "check_update.py missing":
            result = "更新检查脚本缺失，已唤醒 Muse 重新部署（只提醒一次）"
        elif payload.get("inconclusive"):
            result = "远端检查无结论（网络/远端不可达），当天不再重试"
        elif payload.get("update_available") is False:
            result = "已是最新版本，无更新" + broken_git_note
        elif payload.get("error"):
            result = f"更新检查失败：{str(payload['error'])[:300]}"
    else:
        if payload.get("degraded") is True \
                or payload.get("status") == "degraded":
            # Degraded audit (no clone: hash check skipped): ran,
            # no warnings, but NOT clean — never "审计干净".
            result = "审计降级（无克隆，未做部署哈希比对），告警 0，未报干净"
        elif _is_count(payload.get("warnings")):
            result = ("审计干净，告警 0" if payload["warnings"] == 0
                      else f"审计告警 {payload['warnings']} 条，已唤醒 Muse 处理")

    if row.get("outcome") == "admission_refused":
        label = "触发被拒"
    elif hook_id == "memory-pending-push-watch":
        if row.get("dry_run"):
            label = "手动测试（会唤醒）" if row.get("outcome") == "wake" else "手动测试检查"
        else:
            label = "检查 · 已唤醒主代理" if row.get("outcome") == "wake" else "自动检查（静默）"
    elif row.get("dry_run"):
        label = "手动测试（正式扫描逻辑）" if formal else "手动测试轮询"
    elif formal:
        label = "正式扫描 · 已唤醒 Muse" if row.get("outcome") == "wake" else "正式扫描"
    else:
        label = "自动轮询"

    if not result:
        reason_map = {
            "already scanned today": "今天已正式扫过，本轮跳过",
            "before daily scan window": "未到正式扫描时间，本轮跳过",
            "baseline established; pre-existing entries not retroactively cleaned": "已建立基线，部署前条目不回溯清理",
            "no unauthorized side-chat memory candidates": "无疑似未授权旁聊记忆候选",
            "memory architecture audit clean": "审计干净，告警 0",
            "memory architecture audit degraded": "审计降级（无克隆，未做部署哈希比对），告警 0，未报干净",
            "side-chat memory cleanup candidates found": "发现候选，已唤醒 Muse 核实",
            "memory architecture audit warnings": "审计有告警，已唤醒 Muse 处理",
            "no pending pushes": "无待推送，静默零 AI",
            "pending-push mirror missing": "待推送镜像不存在，已唤醒主代理自愈同步（每天至多一次）",
            "memory pending pushes waiting": "有待推送，已唤醒主代理推送到主聊天",
            "daily snapshot collected": "快照已采集（纯脚本零 AI）",
            "snapshot collected": "快照已采集（纯脚本零 AI）",
            "pending-push mirror self-heal": "待推送镜像缺失/损坏/过期，已唤醒主代理自愈同步",
            "daily snapshot failed": "快照采集失败，已唤醒 Muse",
            "snapshot collect failed": "快照采集失败，已唤醒 Muse",
            "already collected today": "今天已采集过，本轮跳过",
            "before daily snapshot window": "未到维护时间，本轮跳过维护",
            "pending pushes already woken within 10 minutes": "同一批待推送 10 分钟内已唤醒过，本轮静默不重复唤醒",
            "already checked today": "今天已正式查过，本轮跳过",
            "no update": "已是最新版本，无更新",
            "remote check inconclusive": "远端检查无结论（网络/远端不可达），当天不再重试",
            "memory repo update available": "本地与远端不同、有更新，已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）",
            "memory repo diverged from remote": "本地与远端不同（分叉也只按不同计），已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）",
            "memory scheme deploy stamp missing": "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）",
            "memory scheme deploy stamp missing (already notified)": "缺版本戳（无克隆为默认常态，不提示克隆），已提醒过，本轮静默不重复唤醒",
            "check_update.py missing (already notified)": "更新检查脚本缺失，已提醒过，本轮静默不重复唤醒",
            # Legacy reason from the pre-archive hook; same stamp reminder.
            "memory repo clone missing": "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）",
            "memory repo update check failed": "更新检查脚本缺失，已唤醒 Muse（只提醒一次）",
            "repo update already notified": "该新版本已提醒过，本轮静默",
        }
        reason = row.get("reason")
        reason = reason if isinstance(reason, str) else ""
        outcome = row.get("outcome")
        outcome = outcome if isinstance(outcome, str) else ""
        result = reason_map.get(reason, reason or outcome)
        if outcome == "admission_refused" and reason:
            result = reason
    return label[:100], str(result)[:500], formal


def next_formal(hour, minute, last_formal_ms, now_ms=None,
                first_poll=False, poll_secs=3600, hourly=False):
    # Formal windows in HOOKS are Asia/Shanghai wall time; the day
    # boundary and the rendered result are Shanghai too (privileged.ts
    # nextFormalAt does the same with a fixed +8 offset).
    if isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) \
            or not (0 < now_ms < 253402300800000):
        now_ms = None
    now = (datetime.fromtimestamp(now_ms / 1000, SHANGHAI)
           if now_ms else datetime.now(SHANGHAI))
    hour = hour if isinstance(hour, int) and 0 <= hour <= 23 else 0
    minute = minute if isinstance(minute, int) and 0 <= minute <= 59 else 0
    if isinstance(poll_secs, bool) \
            or not isinstance(poll_secs, (int, float)):
        poll_secs = 3600
    poll_secs = min(86400, max(60, int(poll_secs)))
    candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    formal_today = bool(
        isinstance(last_formal_ms, (int, float))
        and not isinstance(last_formal_ms, bool)
        and 0 < last_formal_ms < 253402300800000
        and datetime.fromtimestamp(
            last_formal_ms / 1000, SHANGHAI).date() == now.date()
    )
    if hourly:
        # Snapshot collect: formal on every hourly poll, so the
        # next formal run is simply the next poll (maintenance
        # keeps its own daily 02:20 gate inside the hook script).
        return (now + timedelta(seconds=poll_secs)) \
            .strftime("%Y/%m/%d %H:%M:%S")
    if first_poll:
        # memory-repo-update-check has no time-of-day gate: the
        # first poll of the day is the formal run. Not run yet
        # today -> the next poll today (now + poll interval), never
        # tomorrow 00:00. Already run today -> tomorrow's first
        # poll, whose earliest boundary is tomorrow 00:00.
        if formal_today:
            candidate += timedelta(days=1)
            return candidate.strftime("%Y/%m/%d %H:%M:%S")
        return (now + timedelta(seconds=poll_secs)) \
            .strftime("%Y/%m/%d %H:%M:%S")
    if candidate <= now or formal_today:
        candidate += timedelta(days=1)
    return candidate.strftime("%Y/%m/%d %H:%M:%S")


def collect_hook(defn):
    enabled = None
    poll = 3600
    try:
        raw = json.loads(read_text(
            f"hooks/definitions/{defn['id']}.json", max_bytes=262144))
        if isinstance(raw, dict):
            if isinstance(raw.get("enabled"), bool):
                enabled = raw["enabled"]
            raw_poll = raw.get("poll_interval_secs")
            if isinstance(raw_poll, int) \
                    and not isinstance(raw_poll, bool):
                poll = min(86400, max(60, raw_poll))
    except (OSError, ValueError):
        pass

    rows = []
    try:
        # Bounded tail read + per-line cap: poisoned/huge log
        # lines are skipped, never crash or bloat the collect.
        lines = read_tail_text(
            f"hooks/logs/{defn['id']}.jsonl").split("\n")
        for line in lines[-300:]:
            if not line.strip() or len(line) > 65536:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                rows.append(row)
    except OSError:
        rows = []

    classified = []
    for row in rows:
        label, result, formal = classify(defn["id"], row)
        classified.append({"row": row, "label": label, "result": result, "formal": formal})
    auto = [c for c in classified if not c["row"].get("dry_run") and c["row"].get("outcome") != "admission_refused"]
    last_poll = auto[-1] if auto else None
    formal_rows = [c for c in auto if c["formal"]]
    last_formal = formal_rows[-1] if formal_rows else None

    return {
        "id": defn["id"],
        "kind": defn.get("kind", "daily"),
        "name": defn["name"],
        "enabled": enabled,
        "pollIntervalSecs": poll,
        "triggerDesc": defn["triggerDesc"],
        "scriptPath": defn["scriptPath"],
        "extraPaths": defn["extraPaths"],
        "lastPollAt": fmt(last_poll["row"].get("started_at_ms")) if last_poll else "",
        "lastFormalAt": fmt(last_formal["row"].get("started_at_ms")) if last_formal else "",
        "lastFormalResult": last_formal["result"] if last_formal else "",
        "nextFormalAt": "" if enabled is False else (
            (datetime.now(SHANGHAI) + timedelta(seconds=poll))
            .strftime("%Y/%m/%d %H:%M:%S")
            if defn.get("kind") == "push" else next_formal(
                defn["formalHour"], defn["formalMinute"],
                last_formal["row"].get("started_at_ms", 0) if last_formal else 0,
                first_poll=bool(defn.get("firstPollDaily")),
                poll_secs=poll,
                hourly=bool(defn.get("hourlyCollect")),
            )
        ),
        "records": [
            {
                "at": fmt(c["row"].get("started_at_ms")),
                "label": c["label"],
                "result": c["result"],
                "dryRun": c["row"].get("dry_run") is True,
            }
            for c in reversed(classified[-30:])
        ],
    }


def snapshot_fingerprint(files, backups, audit_ok=None,
                         audit_warnings=None, audit_degraded=None):
    """Content fingerprint of a collected snapshot: sha256 over the
    sorted (path, contentHash, sizeBytes) file set plus backup
    (name, contentHash, sizeBytes) plus the audit status. Backup
    content hashes are included so a same-size backup rewrite
    still moves the fingerprint (name+size alone missed it);
    legacy backup dicts without contentHash fall back to hashing
    their carried content. Deliberately NOT
    time-based: unchanged memory re-collected an hour (or a week)
    later yields the identical fingerprint, so click-sync can tell
    "already latest" from the fingerprint alone instead of
    capturedAt age.

    hooks/logs/* files are excluded: hook logs append on every
    poll (the pending-push watch logs every minute), so including
    them would churn the fingerprint — and re-trigger collection —
    without memory changing. Hook records are likewise excluded.
    The audit *status* is included instead (auditOk tri-state plus
    the warning texts with digit runs normalized, so an age/count
    inside a warning does not churn it): a clean<->degraded<->
    warnings transition changes the fingerprint, so click-sync
    imports the fresh audit verdict instead of reporting "already
    latest" over a stale one. Raw audit output text stays excluded
    (it carries snapshot age and other churn)."""
    h = hashlib.sha256()
    for f in sorted(files, key=lambda f: f.get("path", "")):
        rel = f.get("path", "").removeprefix("~/")
        if rel.startswith("hooks/logs/"):
            continue
        h.update("{}\0{}\0{}\n".format(
            f.get("path", ""), f.get("contentHash", ""),
            f.get("sizeBytes", 0)).encode())
    for b in sorted(backups, key=lambda b: b.get("name", "")):
        b_hash = b.get("contentHash") or hashlib.sha256(
            str(b.get("content", "")).encode()).hexdigest()
        h.update("backup\0{}\0{}\0{}\n".format(
            b.get("name", ""), b_hash,
            b.get("sizeBytes", 0)).encode())
    status = {True: "ok", False: "not-ok"}.get(audit_ok, "unknown")
    h.update(f"audit\0{status}\n".encode())
    for warning in sorted(audit_warnings or []):
        h.update("audit-warning\0{}\n".format(
            re.sub(r"\d+", "#", str(warning))).encode())
    for reason in sorted(audit_degraded or []):
        h.update("audit-degraded\0{}\n".format(
            re.sub(r"\d+", "#", str(reason))).encode())
    return h.hexdigest()


def main(argv=None):
    global HOME
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", default="")
    ap.add_argument("--fingerprint", action="store_true",
                    help="print only the content fingerprint "
                         "(runs the audit too: audit status is "
                         "part of the fingerprint)")
    args = ap.parse_args(argv)
    if args.home:
        HOME = os.path.expanduser(args.home)
    try:
        # Bounded: MEMORY.md is an index (audit warns >4000 chars);
        # a planted multi-MB file must not be read whole. Routing
        # beyond the cap is lost, which the audit surfaces.
        memory_text = read_text("MEMORY.md", max_bytes=4_000_000)
    except OSError as e:
        print(f"读不到 ~/MEMORY.md（{e}），拒绝生成空快照。", file=sys.stderr)
        return 1
    if not memory_text.strip():
        print("~/MEMORY.md 为空，拒绝生成空快照。", file=sys.stderr)
        return 1

    (files, group_order, topic_count, daily_count, people_count,
     truncated, content_budget) = collect_files(memory_text)
    backups = collect_backups([f["path"] for f in files],
                              content_budget, scope=LAST_SCOPE)
    # Audit runs before the fingerprint in every mode: the audit
    # status is part of the fingerprint (see snapshot_fingerprint),
    # so --fingerprint must agree with a full collect.
    audit_ok, audit_output, audit_warnings, audit_degraded = \
        cap_audit_slice(*run_audit())
    fingerprint = snapshot_fingerprint(files, backups, audit_ok,
                                       audit_warnings, audit_degraded)
    if args.fingerprint:
        print(fingerprint)
        return 0
    snapshot = {
        "files": files,
        "groupOrder": group_order[:MAX_GROUP_ORDER],
        "memoryChars": len(memory_text),
        "topicCount": topic_count,
        "dailyCount": daily_count,
        "peopleCount": people_count,
        "auditOk": audit_ok,
        "auditOutput": audit_output,
        "auditWarnings": audit_warnings,
        "auditDegradedReasons": audit_degraded,
        "hooks": [collect_hook(h) for h in HOOKS[:MAX_HOOKS]],
        "backups": backups[:MAX_BACKUPS],
        "fingerprint": fingerprint,
        # Which inventory scope produced this snapshot: "default"
        # (no inventory-scope.json), "inventory-scope.json" (valid
        # file applied, added/removed as listed), or
        # "fallback-invalid" (file present but corrupt/invalid ->
        # fail closed, only MEMORY.md collected; error says why).
        "inventoryScope": LAST_SCOPE,
        "truncated": truncated or LAST_BACKUPS_TRUNCATED,
        "backupDir": "~/" + BACKUP_DIR_REL + "/",
        "capturedAt": utc_now_iso(),
    }
    json.dump(snapshot, sys.stdout, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
