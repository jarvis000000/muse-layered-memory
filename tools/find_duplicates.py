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
idx = defaultdict(list)
for j, r in enumerate(rows):
    for g in grams(r[3]): idx[g].append(j)
seen = set(); cand = []
for j, r in enumerate(rows):
    gs = grams(r[3])
    if not gs: continue
    hits = defaultdict(int)
    for g in gs:
        for k in idx[g]:
            if k > j: hits[k] += 1
    for k, c in hits.items():
        if rows[k][0] == r[0]: continue
        union = len(gs | grams(rows[k][3]))
        sim = c / union if union else 0
        if sim >= 0.75 and (j, k) not in seen:
            seen.add((j, k)); cand.append((sim, r, rows[k]))
for sim, a, b in sorted(cand, reverse=True)[:80]:
    print(f"- [{sim:.2f}] {a[0]}:{a[1]} {a[2][:70]}")
    print(f"       {b[0]}:{b[1]} {b[2][:70]}")
print(f"高相似候选: {len(cand)} (显示前80)")
