#!/usr/bin/env python3
"""重复候选脚本：归一化行文本+字符n-gram相似，输出候选对供AI确认。纯脚本零AI。"""
import pathlib, re, sys, hashlib
from collections import defaultdict

ROOTS = [pathlib.Path.home()/"MEMORY.md", pathlib.Path.home()/"AGENTS.md",
         pathlib.Path.home()/"SOUL.md", pathlib.Path.home()/"IDENTITY.md",
         pathlib.Path.home()/"USER.md"]
MEM = pathlib.Path.home()/"memory"
files = [p for p in ROOTS if p.exists()] + sorted(MEM.rglob("*.md"))

def norm(s):
    s = re.sub(r"[`*_>#\-\|\[\]()（）:：,，.。;；/\\]", "", s)
    s = re.sub(r"\d{4}-\d{2}-\d{2}", "", s)
    return re.sub(r"\s+", "", s.lower())

def grams(s, n=4):
    return {s[i:i+n] for i in range(max(0, len(s)-n+1))}

rows = []
for p in files:
    try: lines = p.read_text(errors="ignore").splitlines()
    except Exception: continue
    for i, l in enumerate(lines, 1):
        t = l.strip(" -|")
        if len(t) < 12: continue
        rows.append((str(p).replace(str(pathlib.Path.home()), "~"), i, t, norm(t)))

exact = defaultdict(list)
for r in rows: exact[hashlib.md5(r[3].encode()).hexdigest()].append(r)
print("## 逐字/归一化完全重复")
n = 0
for v in exact.values():
    if len(v) > 1 and len({x[0] for x in v}) > 1:
        n += 1
        for x in v: print(f"- {x[0]}:{x[1]} {x[2][:90]}")
        print()
print(f"完全重复组: {n}\n")

print("## 高相似候选 (Jaccard>=0.75, 跨文件)")
# 快速版(2026-12-26): gram 集合预计算 + 高频 gram 截断(df>20 不建索引)
# + 长度比预过滤, 避免旧版逐对重算 grams 的 O(n^2) 卡顿
gsets = [grams(r[3]) for r in rows]
idx = defaultdict(list)
for j, gs in enumerate(gsets):
    for g in gs: idx[g].append(j)
idx = {g: v for g, v in idx.items() if len(v) <= 20}
cand = []
for j, r in enumerate(rows):
    gs = gsets[j]
    if not gs: continue
    hits = defaultdict(int)
    for g in gs:
        for k in idx.get(g, ()):
            if k > j: hits[k] += 1
    for k, c in hits.items():
        if rows[k][0] == r[0]: continue
        ks = gsets[k]
        # Jaccard>=0.75 要求长度比 >=0.75 且交集 >= 0.75*并集下界
        if min(len(gs), len(ks)) < 0.75 * max(len(gs), len(ks)): continue
        inter = len(gs & ks)
        union = len(gs) + len(ks) - inter
        sim = inter / union if union else 0
        if sim >= 0.75:
            cand.append((sim, r, rows[k]))
for sim, a, b in sorted(cand, reverse=True)[:80]:
    print(f"- [{sim:.2f}] {a[0]}:{a[1]} {a[2][:70]}")
    print(f"       {b[0]}:{b[1]} {b[2][:70]}")
print(f"高相似候选: {len(cand)} (显示前80)")
