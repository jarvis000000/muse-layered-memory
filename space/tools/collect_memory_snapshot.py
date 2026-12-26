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
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone

# Home override for tests: --home or $MEMORY_TOOLS_HOME (default real ~).
HOME = os.environ.get("MEMORY_TOOLS_HOME") or os.path.expanduser("~")

# Snapshot caps (shared contract): at most 2000 files, ~8MB total
# content; overflow is omitted and marked truncated. Daily logs keep
# full text only for the most recent 90 days, older ones metadata-only.
MAX_FILES = 2000
TOTAL_CONTENT_CAP = 8_000_000
DAILY_FULL_DAYS = 90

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
        "name": "每日快照采集与维护（纯脚本）",
        "triggerDesc": "每小时纯脚本轮询 · 每天 02:20（Asia/Shanghai，UTC+8）后采集一次快照到 ~/workspace/memory-tools/memory-snapshot.json（零 AI，打开空间/手动同步时增量导入，只传变化文件），同时执行备份保留（每源文件留最近 5 份、超 30 天清理、最新一份永不删）与记忆钩子日志轮转（保留最近 500 行）；成功静默，失败才唤醒 Muse",
        "scriptPath": "~/hooks/scripts/memory-snapshot-daily.sh",
        "extraPaths": [
            "~/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
            "~/workspace/ts-spaces/memory-manager/tools/backup_retention.py",
            "~/hooks/logs/memory-snapshot-daily.jsonl",
        ],
        "formalHour": 2,
        "formalMinute": 20,
    },
    {
        "id": "memory-repo-update-check",
        "kind": "daily",
        "name": "每日仓库更新检查",
        "triggerDesc": "每小时纯脚本轮询 · 每天（Asia/Shanghai，UTC+8）首次轮询正式检查一次 · 跑 check_update.py 比对本地/远端版本，有新版本才唤醒 Muse 询问、永不自动拉取，无更新或无法判定静默零 AI",
        "scriptPath": "~/hooks/scripts/memory-repo-update-check.sh",
        "extraPaths": [
            "~/workspace/memory-tools/check_update.py",
            "~/hooks/logs/memory-repo-update-check.jsonl",
        ],
        "formalHour": 0,
        "formalMinute": 0,
    },
]

SCRIPT_EXTRA = [
    "hooks/scripts/side-chat-memory-daily-cleanup.sh",
    "hooks/scripts/memory-architecture-audit.sh",
    "hooks/scripts/memory-pending-push-watch.sh",
    "hooks/scripts/memory-snapshot-daily.sh",
    "hooks/scripts/memory-repo-update-check.sh",
    "workspace/memory-tools/memory_audit.py",
    "workspace/memory-tools/apply_write_queue.py",
    "workspace/memory-tools/check_update.py",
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
    "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
    "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
    "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
}


def is_script_rel(rel):
    if rel in SCRIPT_RELS:
        return True
    if rel.startswith("hooks/scripts/") and rel.endswith(".sh"):
        return True
    return rel.endswith((".sh", ".py")) and (
        rel.startswith("workspace/memory-tools/") or "/tools/" in rel
        or rel.startswith("hooks/")
    )


# --- Server path policy mirror (space/server/src/pathPolicy.ts) ---
# The snapshot schema rejects the WHOLE snapshot if any file path is
# outside this static inventory, so the collector must only emit
# inventoried paths: routed paths, directory listings and backup
# sourcePaths are all filtered through is_inventoried(). Keep these
# lists in sync with pathPolicy.ts. Filename segments are
# Unicode-aware on both sides (TS [\p{L}\p{N}_@.:-], Python \w), so
# a CJK topic filename is inventoried; only the cron.d patterns keep
# ASCII \w, exactly as in pathPolicy.ts.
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
        r"^memory/(topics|people|groups)/[\w.-]+\.md$",
        r"^memory/\d{4}-\d{2}-\d{2}\.md$",
    )
] + [
    re.compile(p, re.ASCII) for p in (
        r"^workspace/cron\.d/minutely/heartbeat[\w@.:-]*\.md$",
        r"^workspace/cron\.d/minutely/memory-pending-push-check[\w@.:-]*\.md$",
        r"^workspace/cron\.d/daily/memory-manager-[\w@.:-]*\.md$",
    )
]


def is_inventoried(rel):
    """Mirror of pathPolicy.isInventoried for a home-relative path."""
    if not rel or ".." in rel:
        return False
    if rel in POLICY_MANAGED_ROOT or rel in POLICY_SCRIPT_EXTRA \
            or rel in POLICY_EXTRA_EXACT:
        return True
    return any(p.match(rel) for p in POLICY_EXTRA_PATTERNS)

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


def fmt(epoch_ms):
    """Display time in Asia/Shanghai wall time, "YYYY/MM/DD HH:mm:ss"
    — same rendering as privileged.ts fmtShanghai. (capturedAt alone
    stays UTC ISO8601 with Z; see utc_now_iso.)"""
    if not epoch_ms:
        return ""
    return datetime.fromtimestamp(epoch_ms / 1000, SHANGHAI) \
        .strftime("%Y/%m/%d %H:%M:%S")


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


SECRET_SEGMENTS = {".ssh", ".aws", ".gnupg", ".netrc"}
SECRET_NAME_RE = re.compile(
    r"(^\.env($|\.)|credentials|secret|\.(pem|key)$|^id_(rsa|ed25519|ecdsa|dsa)($|\.))",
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


def read_text(rel):
    rel = safe_rel(rel)
    if rel is None:
        raise OSError(f"unsafe path: {rel!r}")
    abs_path = contained_abs(rel)
    if abs_path is None:
        raise OSError(f"path escapes home: ~/{rel}")
    with open(abs_path, encoding="utf8") as f:
        return f.read()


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
    if rel is None:
        return None
    abs_path = contained_abs(rel)
    if abs_path is None:
        return None
    try:
        st = os.stat(abs_path)
        if not os.path.isfile(abs_path):
            return None
        with open(abs_path, encoding="utf8", errors="replace") as f:
            raw = f.read()
    except OSError:
        return None
    # Daily logs older than 90 days: metadata only (empty content).
    metadata_only = (not with_content) or _daily_is_old(rel)
    truncated = metadata_only or len(raw) > CONTENT_CAP
    if metadata_only:
        content = ""
    elif len(raw) > CONTENT_CAP:
        marker = f"\n\n[空间快照截断：全文 {len(raw)} 字，只带入部分内容，此文件不能在空间里编辑，以免保存时丢失其余部分。]\n"
        content = marker + raw[-CONTENT_CAP:] if rel.endswith(".jsonl") \
            else raw[:CONTENT_CAP] + marker
    else:
        content = raw
    return {
        "path": "~/" + rel,
        "group": group,
        "scene": scene,
        "sizeBytes": st.st_size,
        "chars": len(raw),
        "modifiedAt": fmt(st.st_mtime * 1000),
        "readonly": readonly or is_script_rel(rel),
        "truncated": truncated,
        # sha256 of the full raw text: incremental import only transfers
        # files whose hash changed; the restriction scan caches per hash.
        "contentHash": hashlib.sha256(raw.encode("utf8")).hexdigest(),
        "content": content,
    }


def parse_routing(memory_text):
    routes = {}
    group_order = []
    group = ""
    for raw in memory_text.split("\n"):
        line = raw.strip()
        heading = re.match(r"^##\s+(.+)$", line)
        if heading:
            group = heading.group(1).strip()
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
            if rel is not None and rel not in routes and is_inventoried(rel):
                routes[rel] = {"group": group, "scene": row.group(1).strip()}
    return routes, group_order


def list_dir(rel, pattern=None):
    try:
        names = sorted(os.listdir(os.path.join(HOME, rel)))
    except OSError:
        return []
    if pattern:
        names = [n for n in names if re.match(pattern, n)]
    return names


def collect_files(memory_text):
    routes, group_order = parse_routing(memory_text)
    files = []
    seen = set()

    def add(rel, group, scene):
        rel = safe_rel(rel)
        # Out-of-inventory paths are skipped, never emitted:
        # the server rejects the whole snapshot over one such path.
        if rel is None or rel in seen or not is_inventoried(rel):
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

    daily = sorted(
        [n for n in list_dir("memory") if re.match(r"^\d{4}-\d{2}-\d{2}\.md$", n)],
        reverse=True,
    )
    for name in daily:
        add("memory/" + name, "每日流水", "当天事件与来源")

    import glob as glob_mod
    for group, scene, patterns in EXTRA_CATEGORIES:
        rels = []
        for pattern in patterns:
            for abs_path in glob_mod.glob(os.path.join(HOME, pattern),
                                          recursive=True):
                if os.path.isfile(abs_path):
                    rels.append(os.path.relpath(abs_path, HOME))
        for rel in sorted(set(rels)):
            add(rel, group, scene)

    for rel in SCRIPT_EXTRA:
        add(rel, "脚本与守卫",
            "记忆清理/审计脚本与守卫（执行类脚本只读展示，不可编辑）")

    order = ["路由索引"] + group_order + [
        "人物页", "每日流水", "未路由主题（审计会告警）",
    ] + [group for group, _scene, _patterns in EXTRA_CATEGORIES] + ["脚本与守卫"]
    present = [g for g in order if any(f["group"] == g for f in files)]
    for f in files:
        if f["group"] not in present:
            present.append(f["group"])
    files.sort(key=lambda f: present.index(f["group"]))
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
    return (files, present, len(topics), len(daily),
            len([n for n in people if n != "INDEX.md"]), truncated, budget)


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


def collect_backups(managed_paths, content_budget=None):
    """List ~/workspace/memory-tools/backups/ newest first.

    Backups are created before every page edit / organize / modify.
    Retention is OPT-IN (default off): tools/backup_retention.py, run
    by the memory-snapshot-daily hook, only reports unless the owner
    enables it (retention-config.json / MEMORY_RETENTION_ENABLED=1);
    when enabled: per source file keep the newest 5, delete
    older-than-30-days, never delete the newest copy. This collector
    itself never deletes backups.
    """
    backup_dir = os.path.join(HOME, BACKUP_DIR_REL)
    try:
        names = os.listdir(backup_dir)
    except OSError:
        return []
    by_basename = {}
    by_rel = {}
    for p in managed_paths:
        by_basename.setdefault(os.path.basename(p), []).append(p)
        by_rel[p.removeprefix("~/")] = p
    entries = []
    for name in names:
        # Unicode letters/digits allowed; ".." and separators rejected.
        if not re.match(r"^\.?[\w][\w.-]*$", name) or ".." in name \
                or "/" in name or "\\" in name:
            continue
        abs_path = os.path.join(backup_dir, name)
        if os.path.islink(abs_path):
            continue  # never follow a backup symlink out of the dir
        try:
            st = os.stat(abs_path)
        except OSError:
            continue
        if not os.path.isfile(abs_path):
            continue
        if os.path.realpath(abs_path) != os.path.join(
                os.path.realpath(HOME), BACKUP_DIR_REL, name):
            continue
        guessed = guess_source_name(name)
        matches = ([by_rel[guessed]] if guessed in by_rel
                   else by_basename.get(guessed, []))
        # A sourcePath outside the server inventory rejects the whole
        # snapshot; unknown origin ("") is the honest fallback.
        matches = [m for m in matches if is_inventoried(m.removeprefix("~/"))]
        entries.append({
            "name": name,
            "sizeBytes": st.st_size,
            "modifiedAt": fmt(st.st_mtime * 1000),
            "sourcePath": matches[0] if len(matches) == 1 else "",
            "_mtime": st.st_mtime,
            "_abs": abs_path,
        })
    entries.sort(key=lambda e: -e["_mtime"])
    budget = BACKUP_CONTENT_TOTAL if content_budget is None \
        else min(BACKUP_CONTENT_TOTAL, max(0, content_budget))
    backups = []
    for e in entries:
        content = ""
        truncated = False
        try:
            with open(e["_abs"], encoding="utf8", errors="replace") as f:
                raw = f.read()
        except OSError:
            raw = ""
        if len(raw) <= BACKUP_CONTENT_PER_FILE and len(raw) <= budget:
            content = raw
            budget -= len(raw)
        else:
            truncated = True
        backups.append({
            "name": e["name"],
            "sizeBytes": e["sizeBytes"],
            "modifiedAt": e["modifiedAt"],
            "sourcePath": e["sourcePath"],
            "content": content,
            "truncated": truncated,
        })
    return backups


def run_audit():
    script = os.path.join(HOME, "workspace/memory-tools/memory_audit.py")
    if not os.path.isfile(script):
        return None, "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", []
    try:
        proc = subprocess.run(
            [sys.executable, script], capture_output=True, text=True, timeout=30,
            env=dict(os.environ, HOME=HOME),
        )
    except Exception as e:  # noqa: BLE001
        return None, f"审计脚本运行失败：{e}", []
    output = (proc.stdout + proc.stderr).strip()
    warnings = [l.strip()[2:] for l in output.split("\n") if l.strip().startswith("- ")]
    if proc.returncode not in (0, 1) or (proc.returncode == 1 and not warnings):
        tail = output.split("\n")[-1][:300] if output else f"exit {proc.returncode}"
        return False, output, warnings + [f"错误：审计执行失败（exit {proc.returncode}）：{tail}"]
    return proc.returncode == 0, output, warnings


def classify(hook_id, row):
    payload = row.get("payload") or {}
    messages = [str(l.get("message", "")) for l in (row.get("script_logs") or [])]
    is_formal_log = any(re.search(r"daily scan|daily audit|baseline established|daily snapshot|daily repo update check", m) for m in messages)
    has_candidates = isinstance(payload.get("candidates"), (int, list))
    has_warnings = isinstance(payload.get("warnings"), int)
    has_update_check = isinstance(payload.get("update_available"), bool) \
        or isinstance(payload.get("clone_exists"), bool)
    formal = is_formal_log or has_candidates or has_warnings \
        or has_update_check or row.get("outcome") == "wake"

    result = ""
    if hook_id == "side-chat-memory-daily-cleanup":
        cands = payload.get("candidates")
        count = len(cands) if isinstance(cands, list) else cands if isinstance(cands, int) else None
        if isinstance(payload.get("baselined_candidates"), int):
            result = f"建立基线 {payload['baselined_candidates']} 条（部署前条目不回溯清理）"
        elif count is not None:
            result = ("无疑似未授权旁聊记忆候选" if count == 0
                      else f"发现 {count} 条候选，已唤醒 Muse 核实（结果见任务记录/主聊天，只报数量与位置）")
        if payload.get("rule_ok") is False:
            result += "；AGENTS.md 规则节丢失"
        elif payload.get("rule_ok") is True and formal:
            result += "；规则节在位"
    elif hook_id == "memory-snapshot-daily":
        if isinstance(payload.get("files"), int):
            result = (f"已采集快照 {payload['files']} 个文件"
                      f" · 备份保留删除 {payload.get('backupsDeleted', 0)} 个"
                      f" · 日志轮转 {payload.get('logsRotated', 0)} 个（纯脚本零 AI）")
        elif payload.get("error"):
            result = f"每日采集/维护失败，已唤醒 Muse：{payload['error']}"
    elif hook_id == "memory-pending-push-watch":
        if isinstance(payload.get("count"), int):
            result = ("无待推送，静默零 AI" if payload["count"] == 0
                      else f"待推送 {payload['count']} 条" + ("，已唤醒主代理推送到主聊天" if row.get("outcome") == "wake" else ""))
    elif hook_id == "memory-repo-update-check":
        if payload.get("clone_exists") is False or payload.get("needs_clone"):
            result = "本地无仓库克隆，已唤醒 Muse 提示克隆（只提醒一次）"
        elif payload.get("diverged"):
            result = "本地与远端已分叉，已唤醒 Muse 确认处理（不自动拉取）"
        elif payload.get("update_available"):
            result = "远端有新版本，已唤醒 Muse 确认后再拉取"
        elif payload.get("inconclusive"):
            result = "远端检查无结论（网络/远端不可达），当天不再重试"
        elif payload.get("error"):
            result = f"更新检查失败：{payload['error']}"
        elif isinstance(payload.get("update_available"), bool):
            result = "已是最新版本，无更新"
    else:
        if isinstance(payload.get("warnings"), int):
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
            "side-chat memory cleanup candidates found": "发现候选，已唤醒 Muse 核实",
            "memory architecture audit warnings": "审计有告警，已唤醒 Muse 处理",
            "no pending pushes": "无待推送，静默零 AI",
            "pending-push mirror missing": "待推送镜像不存在，已唤醒主代理自愈同步（每天至多一次）",
            "memory pending pushes waiting": "有待推送，已唤醒主代理推送到主聊天",
            "daily snapshot collected": "每日快照已采集（纯脚本零 AI）",
            "pending-push mirror self-heal": "待推送镜像缺失/损坏/过期，已唤醒主代理自愈同步",
            "daily snapshot failed": "每日快照采集失败，已唤醒 Muse",
            "already collected today": "今天已采集过，本轮跳过",
            "before daily snapshot window": "未到每日采集时间，本轮跳过",
            "pending pushes already woken within 10 minutes": "同一批待推送 10 分钟内已唤醒过，本轮静默不重复唤醒",
            "already checked today": "今天已正式查过，本轮跳过",
            "no update": "已是最新版本，无更新",
            "remote check inconclusive": "远端检查无结论（网络/远端不可达），当天不再重试",
            "memory repo update available": "远端有新版本，已唤醒 Muse 确认后再拉取",
            "memory repo diverged from remote": "本地与远端已分叉，已唤醒 Muse 确认处理（不自动拉取）",
            "memory repo clone missing": "本地无仓库克隆，已唤醒 Muse 提示克隆（只提醒一次）",
            "memory repo update check failed": "更新检查脚本缺失，已唤醒 Muse（只提醒一次）",
            "repo update already notified": "该新版本已提醒过，本轮静默",
        }
        result = reason_map.get(row.get("reason", ""), row.get("reason") or row.get("outcome") or "")
        if row.get("outcome") == "admission_refused" and row.get("reason"):
            result = row["reason"]
    return label, result, formal


def next_formal(hour, minute, last_formal_ms, now_ms=None):
    # Formal windows in HOOKS are Asia/Shanghai wall time; the day
    # boundary and the rendered result are Shanghai too (privileged.ts
    # nextFormalAt does the same with a fixed +8 offset).
    now = (datetime.fromtimestamp(now_ms / 1000, SHANGHAI)
           if now_ms else datetime.now(SHANGHAI))
    candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    formal_today = (
        last_formal_ms
        and datetime.fromtimestamp(last_formal_ms / 1000, SHANGHAI).date() == now.date()
    )
    if candidate <= now or formal_today:
        candidate += timedelta(days=1)
    return candidate.strftime("%Y/%m/%d %H:%M:%S")


def collect_hook(defn):
    enabled = None
    poll = 3600
    try:
        raw = json.loads(read_text(f"hooks/definitions/{defn['id']}.json"))
        if isinstance(raw.get("enabled"), bool):
            enabled = raw["enabled"]
        if isinstance(raw.get("poll_interval_secs"), int):
            poll = raw["poll_interval_secs"]
    except (OSError, ValueError):
        pass

    rows = []
    try:
        lines = read_text(f"hooks/logs/{defn['id']}.jsonl").strip().split("\n")
        for line in lines[-300:]:
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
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


def main(argv=None):
    global HOME
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", default="")
    args = ap.parse_args(argv)
    if args.home:
        HOME = os.path.expanduser(args.home)
    try:
        memory_text = read_text("MEMORY.md")
    except OSError as e:
        print(f"读不到 ~/MEMORY.md（{e}），拒绝生成空快照。", file=sys.stderr)
        return 1
    if not memory_text.strip():
        print("~/MEMORY.md 为空，拒绝生成空快照。", file=sys.stderr)
        return 1

    (files, group_order, topic_count, daily_count, people_count,
     truncated, content_budget) = collect_files(memory_text)
    audit_ok, audit_output, audit_warnings = run_audit()
    snapshot = {
        "files": files,
        "groupOrder": group_order,
        "memoryChars": len(memory_text),
        "topicCount": topic_count,
        "dailyCount": daily_count,
        "peopleCount": people_count,
        "auditOk": audit_ok,
        "auditOutput": audit_output,
        "auditWarnings": audit_warnings,
        "hooks": [collect_hook(h) for h in HOOKS],
        "backups": collect_backups([f["path"] for f in files], content_budget),
        "truncated": truncated,
        "backupDir": "~/" + BACKUP_DIR_REL + "/",
        "capturedAt": utc_now_iso(),
    }
    json.dump(snapshot, sys.stdout, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
