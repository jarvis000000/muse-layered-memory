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
    (hooks/scripts/*.sh, *.py tools) are read-only: collect/display
    only, never edited through the queue (owner decision, plan A).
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
# Executable scripts: collected/displayed read-only, never queue-edited.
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
    "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
    "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
    "workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
]
EXTRA_EXACT = [
    "workspace/system/system_prompt.md",
    "assets/onboarding_tour/memory_import.md",
    "workspace/side-chat-memory-guard/README.md",
    "workspace/side-chat-memory-guard/authorized-hashes.txt",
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
    re.compile(r"^memory/(topics|people|groups)/[\w.-]+\.md$"),
    re.compile(r"^memory/\d{4}-\d{2}-\d{2}\.md$"),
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


def is_writable_rel(rel: str, home: Path) -> bool:
    # Static inventory only (pathPolicy.ts contract): a path routed
    # from MEMORY.md but outside this inventory is NOT writable
    # through the queue; routing alone never expands the set.
    if is_secret_rel(rel) or is_script_rel(rel):
        return False
    if rel in MANAGED_ROOT or rel in EXTRA_EXACT:
        return True
    return any(p.match(rel) for p in MANAGED_PATTERNS + EXTRA_PATTERNS)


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
            raise OpError(f"执行类脚本只读不可编辑：~/{rel}")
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
        if self.dry_run:
            return f"dry-run：将同步白名单 {len(entries)} 条"
        target = self.home / "workspace/memory-tools/restriction-whitelist.json"
        self.atomic_write(target, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode())
        back = json.loads(target.read_text(encoding="utf8"))
        if back.get("count") != len(entries) or back.get("hashes") != payload["hashes"] \
                or len(back.get("entries", [])) != len(entries):
            raise OpError("白名单文件回读验证不一致")
        return f"白名单已同步 {len(entries)} 条"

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
