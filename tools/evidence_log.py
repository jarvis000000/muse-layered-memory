#!/usr/bin/env python3
"""Per-chat memory-evidence log (script-only, zero AI).

Canonical copy: repo tools/evidence_log.py, deployed to
~/workspace/memory-tools/evidence_log.py.

Evidence for memory write/edit/delete reports is appended here
instead of being hand-formatted by the agent: one file per chat,
~/memory/evidence-<chat-id first 8 chars>.md, newest section on
top (the client has no anchor/line jump into a memory file, so
opening the file must show the latest evidence first). Each section
title is "## YYYY-MM-DD HH:MM <first sentence of the user's request,
first 20 chars>" (Asia/Shanghai). Two-level titles: the file's top
heading is "# 记忆证据 · <chat title>" when --chat-title is passed
(updated on every append that passes it, so a renamed chat syncs;
without it the existing heading is kept, defaulting to
"# 记忆证据（本对话）"). The report then attaches ONE
native navigation card (memory.item -> this file, title
「记忆证据（N 条）」, subtitle = section title); the toggle in the
space About card (evidence-card.json) controls whether the card is
attached at all.

Subcommands (all print one JSON object):
  append --chat-id <id> [--chat-title "<chat title>"]
         --request "<user request>"
         --evidence "<path:line — key sentence>" [--evidence ...]
      -> {"file": "~/memory/evidence-xxxxxxxx.md",
          "title": "YYYY-MM-DD HH:MM <...>", "count": N}
  cleanup [--days 7] [--keep-chat-ids id1,id2] [--dry-run]
      Delete evidence-*.md whose mtime is older than --days, plus
      (when --keep-chat-ids is given) any whose chat prefix is not
      in the keep list — the daily cleanup hook runs the expiry
      half script-only; chat-existence comparison is done by Muse
      passing the live chat ids. -> {"deleted": [...], "kept": N,
      "days": D, "dryRun": bool}
  list -> {"files": [{"file", "chatPrefix", "sizeBytes",
                      "modifiedAt"}...]}

Writes are atomic (tmp + rename + fsync) under a per-file flock so
concurrent appends cannot interleave; a file over 200KB drops its
oldest sections. Home override for tests: --home or
$MEMORY_TOOLS_HOME.
"""
import argparse
import fcntl
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
    SHANGHAI = ZoneInfo("Asia/Shanghai")
except Exception:  # pragma: no cover - zoneinfo data missing
    SHANGHAI = timezone(timedelta(hours=8))

HEADER = "# 记忆证据（本对话）\n\n"
_HEADER_RE = re.compile(r"^# 记忆证据(?:（本对话）| · .*)\n\n?")
MAX_BYTES = 200 * 1024
EVIDENCE_RE = re.compile(r"^evidence-([A-Za-z0-9_-]+)\.md$")
_SENTENCE_END = re.compile(r"[。！？.!?\n]")


def home_dir(args_home=None):
    if args_home:
        return Path(args_home)
    env = os.environ.get("MEMORY_TOOLS_HOME")
    return Path(env) if env else Path.home()


def chat_prefix(chat_id):
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", str(chat_id or ""))
    if not cleaned:
        raise ValueError("chat-id 为空或不合法")
    return cleaned[:8]


def section_title(request, now=None):
    """'YYYY-MM-DD HH:MM <first sentence, first 20 chars>'."""
    text = str(request or "").strip()
    first = _SENTENCE_END.split(text, maxsplit=1)[0].strip() if text else ""
    first = re.sub(r"\s+", " ", first)[:20] or "记忆证据"
    stamp = (now or datetime.now(SHANGHAI)).strftime("%Y-%m-%d %H:%M")
    return f"{stamp} {first}"


def header_for(chat_title=None, existing=""):
    """Top heading: chat title wins, else keep existing, else default."""
    title = re.sub(r"\s+", " ", str(chat_title or "")).strip().lstrip("#").strip()
    if title:
        return f"# 记忆证据 · {title}\n\n"
    m = _HEADER_RE.match(existing or "")
    return (m.group(0).rstrip("\n") + "\n\n") if m else HEADER


def _sections(body):
    """Split an evidence file body into sections (newest first)."""
    body = _HEADER_RE.sub("", body, count=1)
    parts = re.split(r"(?m)^(?=## )", body.strip("\n"))
    return [p.rstrip("\n") for p in parts if p.strip()]


def _render(sections, header=HEADER):
    text = header + "\n\n".join(sections) + "\n"
    # Over the cap: drop oldest sections (tail) until it fits; a
    # single oversized section is truncated line-wise from the end.
    while len(text.encode("utf8")) > MAX_BYTES and len(sections) > 1:
        sections = sections[:-1]
        text = header + "\n\n".join(sections) + "\n"
    if len(text.encode("utf8")) > MAX_BYTES:
        lines = text.splitlines()
        while lines and len(("\n".join(lines) + "\n").encode("utf8")) > MAX_BYTES:
            lines.pop()
        text = "\n".join(lines) + "\n"
    return text


def _atomic_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
    try:
        with open(tmp, "w", encoding="utf8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.rename(tmp, path)
        dir_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if tmp.exists():
            tmp.unlink()


def append_evidence(home, chat_id, request, evidence, now=None,
                    chat_title=None):
    prefix = chat_prefix(chat_id)
    lines = []
    for item in evidence or []:
        line = re.sub(r"\s*\n\s*", " ", str(item)).strip()
        if not line:
            continue
        lines.append(line if line.startswith("- ") else f"- {line}")
    if not lines:
        raise ValueError("至少需要一条 --evidence")
    title = section_title(request, now)
    section = f"## {title}\n" + "\n".join(lines)
    mem_dir = home / "memory"
    mem_dir.mkdir(parents=True, exist_ok=True)
    path = mem_dir / f"evidence-{prefix}.md"
    lock_path = mem_dir / f".evidence-{prefix}.lock"
    with open(lock_path, "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            existing = path.read_text(encoding="utf8", errors="replace") \
                if path.is_file() else ""
            _atomic_write(path, _render(
                [section] + _sections(existing),
                header_for(chat_title, existing)))
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
    return {"file": f"~/memory/evidence-{prefix}.md",
            "title": title, "count": len(lines)}


def list_evidence(home):
    mem_dir = home / "memory"
    files = []
    if mem_dir.is_dir():
        for path in sorted(mem_dir.glob("evidence-*.md")):
            m = EVIDENCE_RE.match(path.name)
            if not m or not path.is_file():
                continue
            st = path.stat()
            files.append({
                "file": f"~/memory/{path.name}",
                "chatPrefix": m.group(1),
                "sizeBytes": st.st_size,
                "modifiedAt": datetime.fromtimestamp(
                    st.st_mtime, timezone.utc).isoformat()
                .replace("+00:00", "Z"),
            })
    return {"files": files}


def cleanup_evidence(home, days=7, keep_chat_ids=None, dry_run=False,
                     now_ts=None):
    mem_dir = home / "memory"
    cutoff = (now_ts if now_ts is not None else time.time()) - days * 86400
    keep = None
    if keep_chat_ids is not None:
        keep = {chat_prefix(c) for c in keep_chat_ids if str(c).strip()}
    deleted, kept = [], 0
    if mem_dir.is_dir():
        for path in sorted(mem_dir.glob("evidence-*.md")):
            m = EVIDENCE_RE.match(path.name)
            if not m or not path.is_file():
                continue
            expired = path.stat().st_mtime < cutoff
            orphaned = keep is not None and m.group(1) not in keep
            if expired or orphaned:
                deleted.append(f"~/memory/{path.name}")
                if not dry_run:
                    path.unlink()
            else:
                kept += 1
    return {"deleted": deleted, "kept": kept, "days": days,
            "dryRun": bool(dry_run)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=None,
                        help="home override (tests)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_append = sub.add_parser("append")
    p_append.add_argument("--chat-id", required=True)
    p_append.add_argument("--chat-title", default=None,
                          help="chat title for the file's top heading "
                               "(updated on every append that passes it)")
    p_append.add_argument("--request", required=True)
    p_append.add_argument("--evidence", action="append", required=True)
    p_cleanup = sub.add_parser("cleanup")
    p_cleanup.add_argument("--days", type=int, default=7)
    p_cleanup.add_argument("--keep-chat-ids", default=None,
                           help="comma-separated live chat ids; evidence "
                                "files outside this list are deleted")
    p_cleanup.add_argument("--dry-run", action="store_true")
    sub.add_parser("list")
    args = parser.parse_args(argv)
    home = home_dir(args.home)
    try:
        if args.cmd == "append":
            result = append_evidence(home, args.chat_id, args.request,
                                     args.evidence,
                                     chat_title=args.chat_title)
        elif args.cmd == "cleanup":
            keep = args.keep_chat_ids.split(",") \
                if args.keep_chat_ids is not None else None
            result = cleanup_evidence(home, days=args.days,
                                      keep_chat_ids=keep,
                                      dry_run=args.dry_run)
        else:
            result = list_evidence(home)
    except (ValueError, OSError) as e:
        print(json.dumps({"ok": False, "error": str(e)},
                         ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
