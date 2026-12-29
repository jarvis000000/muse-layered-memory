#!/usr/bin/env python3
"""重复候选脚本：归一化行文本+字符n-gram相似，输出候选对供AI确认。纯脚本零AI。

有界读取：文件数/单文件大小/单行长度/总行数均有上限，符号链接与
非普通文件跳过、目录遍历不跟随 symlink——毒化或海量记忆文件不能
拖垮扫描或把扫描带到 home 外。--home 供测试（默认真实 home，
输出路径仍以 ~/ 表示）。
"""
import argparse
import hashlib
import os
import pathlib
import re
import stat
import sys
from collections import defaultdict


def _emit(text=""):
    """Safe output: a surrogateescape filename in a candidate
    line must not crash print() mid-report."""
    data = (str(text) + "\n").encode(
        "utf8", errors="backslashreplace")
    buffer = getattr(sys.stdout, "buffer", None)
    if buffer is not None:
        buffer.write(data)
    else:  # redirected StringIO in tests
        sys.stdout.write(data.decode("utf8"))

MAX_FILES = 5000
MAX_FILE_BYTES = 2_000_000
MAX_LINE_CHARS = 10000
MAX_ROWS = 200000
MAX_TOTAL_GRAMS = 2_000_000
MAX_TOTAL_BYTES = 64_000_000


def norm(s):
    # Dates first: stripping punctuation first would destroy the
    # YYYY-MM-DD shape and leave bare digit runs that never
    # match the date pattern (and group as false duplicates).
    s = re.sub(r"\d{4}-\d{2}-\d{2}", "", s)
    s = re.sub(r"[`*_>#\-\|\[\]()（）:：,，.。;；/\\]", "", s)
    return re.sub(r"\s+", "", s.lower())


def grams(s, n=4):
    return {s[i:i + n] for i in range(max(0, len(s) - n + 1))}


def collect_files(home):
    roots = [home / name for name in
             ("MEMORY.md", "AGENTS.md", "SOUL.md", "IDENTITY.md",
              "USER.md")]
    files = [p for p in roots if p.exists() and not p.is_symlink()]
    mem = home / "memory"
    found = []
    if mem.is_dir() and not mem.is_symlink():
        for dirpath, dirnames, filenames in os.walk(mem):
            # Never descend into symlinked directories.
            dirnames[:] = sorted(
                d for d in dirnames
                if not os.path.islink(os.path.join(dirpath, d)))
            for name in sorted(filenames):
                if name.endswith(".md"):
                    found.append(pathlib.Path(dirpath) / name)
                if len(found) >= MAX_FILES:
                    break
            if len(found) >= MAX_FILES:
                break
    return files + sorted(found)[:MAX_FILES]


def collect_rows(home, files):
    rows = []
    total_bytes = 0
    for p in files:
        if total_bytes > MAX_TOTAL_BYTES:
            break
        try:
            # Fd-pinned read: O_NOFOLLOW + regular + single-link
            # on the inode actually read (hardlink to a secret
            # must not leak its lines as duplicate candidates).
            fd = os.open(p, os.O_RDONLY
                         | getattr(os, "O_NOFOLLOW", 0)
                         | getattr(os, "O_NONBLOCK", 0))
            try:
                lst = os.fstat(fd)
                if not stat.S_ISREG(lst.st_mode) \
                        or lst.st_nlink > 1 \
                        or lst.st_size > MAX_FILE_BYTES:
                    continue
                chunks, total = [], 0
                while total <= MAX_FILE_BYTES:
                    chunk = os.read(
                        fd, min(262144, MAX_FILE_BYTES + 1 - total))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    total += len(chunk)
                if total > MAX_FILE_BYTES:
                    continue
                total_bytes += total
                text = b"".join(chunks).decode(
                    "utf8", errors="ignore")
            finally:
                os.close(fd)
        except OSError:
            continue
        # Prefix-bound display: a bare str.replace would also
        # rewrite a sibling path sharing the home string prefix
        # (/home/user2/... with home=/home/user -> ~2/...).
        try:
            display = "~/" + p.relative_to(home).as_posix()
        except ValueError:
            display = str(p)
        for i, line in enumerate(text.splitlines(), 1):
            if len(line) > MAX_LINE_CHARS:
                continue
            t = line.strip(" -|")
            if len(t) < 12:
                continue
            n = norm(t)
            # Punctuation/date-only lines normalize to (near-)
            # empty and would all group as exact duplicates of
            # each other across files — false candidates.
            if len(n) < 8:
                continue
            rows.append((display, i, t, n))
            if len(rows) >= MAX_ROWS:
                return rows
    return rows


def main(argv=None):
    # --help/-h is supported and exits before any scan (argparse
    # default); the epilog says so explicitly because deployment
    # guides long claimed this script had no --help and warned
    # never to verify it that way.
    ap = argparse.ArgumentParser(
        description=__doc__,
        epilog="--help 只打印本说明、不扫描任何文件；"
               "无参数运行才做全量重复候选扫描。")
    ap.add_argument("--home", default="",
                    help="home override (tests)")
    args = ap.parse_args(argv)
    home = pathlib.Path(args.home).expanduser() if args.home \
        else pathlib.Path.home()
    if not home.is_dir():
        _emit(f"错误: home 不存在或不是目录：{home}")
        return 2
    rows = collect_rows(home, collect_files(home))

    exact = defaultdict(list)
    for r in rows:
        exact[hashlib.md5(r[3].encode()).hexdigest()].append(r)
    _emit("## 逐字/归一化完全重复")
    n = 0
    for v in exact.values():
        if len(v) > 1 and len({x[0] for x in v}) > 1:
            n += 1
            if n <= 80:
                for x in v[:20]:
                    _emit(f"- {x[0]}:{x[1]} {x[2][:90]}")
                _emit()
    _emit(f"完全重复组: {n} (显示前80组)\n")

    _emit("## 高相似候选 (Jaccard>=0.75, 跨文件)")
    # 快速版(2026-12-26): gram 集合预计算 + 高频 gram 截断(df>20 不建索引)
    # + 长度比预过滤, 避免旧版逐对重算 grams 的 O(n^2) 卡顿
    # Bounded gram index: cap total gram entries up front (rows
    # past the budget still get exact-duplicate detection above,
    # just no similarity candidates), and count document
    # frequency before building posting lists so high-frequency
    # grams never materialize huge lists.
    gsets = []
    gram_budget = MAX_TOTAL_GRAMS
    for r in rows:
        gs = grams(r[3])
        if len(gs) > gram_budget:
            gsets.append(set())
            continue
        gram_budget -= len(gs)
        gsets.append(gs)
    df = defaultdict(int)
    for gs in gsets:
        for g in gs:
            df[g] += 1
    idx = defaultdict(list)
    for j, gs in enumerate(gsets):
        for g in gs:
            if df[g] <= 20:
                idx[g].append(j)
    cand = []
    cand_total = 0
    for j, r in enumerate(rows):
        gs = gsets[j]
        if not gs:
            continue
        hits = defaultdict(int)
        for g in gs:
            for k in idx.get(g, ()):
                if k > j:
                    hits[k] += 1
        for k, c in hits.items():
            if rows[k][0] == r[0]:
                continue
            ks = gsets[k]
            # Jaccard>=0.75 要求长度比 >=0.75 且交集 >= 0.75*并集下界
            if min(len(gs), len(ks)) < 0.75 * max(len(gs), len(ks)):
                continue
            inter = len(gs & ks)
            union = len(gs) + len(ks) - inter
            sim = inter / union if union else 0
            if sim >= 0.75:
                cand_total += 1
                cand.append((sim, r, rows[k]))
                if len(cand) > 10000:
                    cand = sorted(cand, reverse=True)[:80]
    for sim, a, b in sorted(cand, reverse=True)[:80]:
        _emit(f"- [{sim:.2f}] {a[0]}:{a[1]} {a[2][:70]}")
        _emit(f"       {b[0]}:{b[1]} {b[2][:70]}")
    _emit(f"高相似候选: {cand_total} (显示前80)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
