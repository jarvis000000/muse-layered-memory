# Muse 通用分层记忆方案

> 用途：把这份文件交给任何一位用户的 Muse，它就能为该用户部署一套通用的分层记忆系统：逐层记忆、纯索引 `MEMORY.md`、旁聊默认不记忆与每日清理、每日记忆审计、面板型「记忆管理」空间。
> 本方案不预设任何业务：不要求人物管理、不要求运营/客户系统、不要求特定工具。核心只有一件事——**逐层记忆**：越常驻的越小、越靠上，越详细的越靠下、按需打开。人物页、项目工作区等只是可选扩展，有才建、没有不建。
> 来源：2026-12-25 在真实环境中建成并逐项实测的方案，已去除原用户的业务特例，泛化为通用版。本文不含任何人的记忆内容。

---

## 0. 总览：一句话架构

```text
L0 身份与守则（自动注入）   ~/IDENTITY.md  ~/USER.md  ~/SOUL.md  ~/AGENTS.md
L1 路由索引（自动注入）     ~/MEMORY.md        ← 只写「什么场景打开哪个文件」，不存正文
L2 主题详细（按需打开）     ~/memory/topics/<slug>.md   ← 一主题一文件，相关内容合并
L3 每日流水（搜索召回）     ~/memory/YYYY-MM-DD.md

可选扩展（有需求才建，不是方案的一部分）：
  人物/群组页  ~/memory/people/  ~/memory/groups/
  项目工作区   ~/workspace/...（任务文件、数据表、脚本状态，属于工作文件而非记忆层）

守卫层（纯脚本，零 AI 静默；时刻均为 Asia/Shanghai，存储统一 UTC、展示统一 Asia/Shanghai）：
  钩子 side-chat-memory-daily-cleanup   每小时轮询，每天 00:30 后正式扫一次
  钩子 memory-architecture-audit        每小时轮询，每天 01:10 后正式扫一次
  钩子 memory-repo-update-check         每小时轮询，每天正式查一次更新（见 §3.4）
  审计程序 ~/workspace/memory-tools/memory_audit.py

管理层：
  「记忆管理」空间（全栈 web artifact）  面板型文件管理 + 弹窗唤醒 Muse + 定时任务管理
  每日刷新 cron（约 02:20）             唤醒 Muse 采集真实数据推送快照进空间
```

三条核心原则：

1. **逐层记忆、索引与正文分离**：自动注入的只有 L0 与小而准的 L1 路由索引，细节在 L2 按需打开，流水在 L3 搜索召回。省上下文且不丢细节。
2. **脚本守卫、AI 只处理异常**：定时检查全部纯脚本，无异常静默零消耗；发现候选/告警才唤醒 Muse。
3. **旁聊默认不记忆**：个人旁聊内容未经用户明确授权命名，绝不写入任何记忆层；每日清理兜底。

---

## 1. 分层记忆设计

### 1.1 四层核心（人人适用）

| 层 | 文件 | 自动注入 | 放什么 | 不放什么 |
|---|---|---|---|---|
| L0 身份与守则 | `~/IDENTITY.md`、`~/USER.md`、`~/SOUL.md`、`~/AGENTS.md` | 是 | 助手身份、用户称呼、长期规则、记忆核心规则 | 事件流水、状态快照 |
| L1 路由索引 | `~/MEMORY.md` | 是 | 场景 → 文件 的路由表 | 记忆正文、摘要、状态快照、事实 |
| L2 主题详细 | `~/memory/topics/<slug>.md` | 否，按需打开 | 某主题的规则细节、当前状态、历史、文件入口 | 与主题无关的内容 |
| L3 每日流水 | `~/memory/YYYY-MM-DD.md` | 否，搜索召回 | 当天事件、来源、授权标记 | 已提炼进 L2 的长篇重复 |

判断一条记忆放哪层，只问两个问题：**每次对话都要知道吗？**（是→L0/L1 路由）**是长期主题还是当天事件？**（主题→L2，事件→L3）。越往上越小、越稳定；越往下越详细、越易变。

### 1.2 可选扩展（按需，不预设）

- **人物/群组页**：用户确实需要长期记住具体的人/群时才建 `~/memory/people/`、`~/memory/groups/`，一人一页 + INDEX.md，并在 L1 加一条路由。没有这个需求就不要建空目录凑层数。
- **项目工作区文件**：任务数据、表格、脚本状态放 `~/workspace/`，它们是工作文件不是记忆；L2 主题文件只记入口与口径，行动前读工作区最新文件，不凭记忆快照。
- **派生文件**（如 alignment synthesis）：不是事实源，只作行为校准；与 L1/L2 冲突时以更新、更接近来源的记录为准。

### 1.3 MEMORY.md 纯索引规范（核心）

- 只写「什么场景使用/打开哪个记忆文件」，**不写记忆正文、摘要或状态快照**。
- 按场景分组的路由表：`| 场景 | 打开文件 |`，路径用 `~/memory/topics/<slug>.md` 全路径。
- 每个 L2 主题文件必须在索引中至少出现一次；新增主题文件必须同批加路由行。
- 体量目标 < 4000 字。超过说明正文泄漏进索引。
- 开头保留 3–4 行用法说明：先按场景找文件、打开再行动、状态以文件内日期为准、超 7 天重新核实、秘密永不入记忆。
- 模板见 §2.1。

### 1.4 主题文件规范

- 一主题一文件，英文 slug；**相关内容合并到同一文件**，不要一个事实一个文件。
- 文件头：标题、打开触发条件、最近整理日期、与索引的关系。
- 正文建议五节（按需省略）：当前状态（只留最新版，整段替换）/ 规则与偏好（注来源日期）/ 历史记录（按日期追加，纠正加更正说明）/ 文件与入口 / 待核实。
- 从旧 MEMORY.md 迁出的原文逐字保留在「原始完整记录」节，含授权标记。
- 单文件超过约 30000 字再按子主题拆，文件头互引。
- 主题怎么分完全看用户自己的生活与工作，例如：个人偏好、健康与生活、工作项目、学习、创作、工具与账号、自动化、记忆系统本身。不要照抄别人的主题清单。

### 1.5 写入流程

1. 先分类：身份/规则→L0，主题细节→L2，当天事件→L3；分不清先写 L3 标待提炼。
2. 查授权：旁聊内容无明确授权不写任何一层；有授权只写授权命名的范围，授权标记随内容存。
3. 先查旧记录：已有同主题就更新原条目，不新建重复。
4. **先写主题文件，路由变化时才改 MEMORY.md**。
5. 写后回读验证引用存在，再向用户汇报写到哪里；没验证不声称已记住。
6. 秘密（密码/API Key/验证码/卡号）永不写入任何层，只可记存放位置。

### 1.6 读取流程

1. 先用 L1 路由判断场景与文件。
2. 场景命中时**先打开对应 L2 再行动**，不凭索引猜细节。
3. 易变状态读最新来源文件，L2 快照只作参考。
4. 找不到用记忆搜索跨层查找；仍找不到明说没有，不编造。

### 1.7 冲突与时效

- 优先级：用户当次明确说法 > 最新实测 > L2 当前状态 > L3 旧流水 > 派生文件。
- 冲突当场修正低优先级记录；历史节保留更正痕迹。
- 相对日期换算绝对日期；易变数据必须带核实日期；状态超 7 天行动前重新核实。

### 1.8 整理既有记忆的迁移步骤（实测流程）

1. 盘点：`MEMORY.md` 字数行数、`~/memory/topics/`、`~/memory/*.md`、L0 文件、现有记忆相关钩子/cron/脚本与触发日志；可选扩展（人物页等）有则一并盘点，没有跳过。
2. 备份原 `MEMORY.md` 到 `~/workspace/memory-tools/backups/`。
3. 把 MEMORY.md 独有内容按主题迁入已有主题文件；无归属的按用户实际主题合并新建。
4. MEMORY.md 重写为纯路由索引。
5. 同步执行层三处：`~/AGENTS.md` 核心规则（§2.2）、架构规范文件 `~/memory/topics/memory-architecture.md`、审计脚本（§3.1），防止以后写回正文。
6. 跑审计脚本验证：索引体量、无正文泄漏、引用存在、主题全部被路由。

---

## 2. 模板与守则原文

### 2.1 MEMORY.md 路由索引模板

```markdown
# MEMORY.md — 记忆路由索引

本文件只做索引，不存记忆正文。用法：先按下面场景找到文件，打开对应文件再行动，不要凭本索引猜细节；状态类信息以文件内日期为准，超过 7 天行动前重新核实。写入新记忆时先写主题文件，再回来更新本索引的路由（如需新增）；秘密（密码/令牌/验证码）永不写入任何记忆文件。旁聊默认不记忆的规则在 `~/AGENTS.md`，本索引不重复。

## 常驻身份与守则（L0，自动注入）

| 场景 | 打开文件 |
|---|---|
| 助手身份、称呼 | `~/IDENTITY.md` |
| 用户姓名、称呼、背景概要 | `~/USER.md` |
| 助手人格与工作原则 | `~/SOUL.md` |
| 操作守则、旁聊不记忆规则、记忆架构核心规则 | `~/AGENTS.md` |

## <按用户实际主题分组，如：生活与偏好 / 工作与项目 / 工具与自动化>

| 场景 | 打开文件 |
|---|---|
| <场景描述> | `~/memory/topics/<slug>.md` |

## 记忆系统本身

| 场景 | 打开文件 |
|---|---|
| 记忆架构规范、写入/读取流程、审计规则 | `~/memory/topics/memory-architecture.md` |
| 旁聊默认不记忆：钩子机制与清理历史 | `~/memory/topics/side-chat-no-memory.md` |
| 每日流水（当天事件与来源） | `~/memory/YYYY-MM-DD.md`（按日期打开） |
| 记忆管理空间 | 见 `~/memory/topics/memory-architecture.md` 的空间一节 |
```

### 2.2 写入 ~/AGENTS.md 的核心规则（英文原文，可直接粘贴）

```markdown
## Memory architecture — layered memory, index-only MEMORY.md

Full design: `~/memory/topics/memory-architecture.md` — open it before changing memory structure, write rules, or audit rules. Core rules:

- Layered memory: L0 identity/rules (`IDENTITY.md`/`USER.md`/`SOUL.md`/`AGENTS.md`), L1 routing index (`~/MEMORY.md`, injected), L2 topic detail (`~/memory/topics/<slug>.md`, opened on trigger), L3 daily log (`~/memory/YYYY-MM-DD.md`). Optional extensions only when the user actually needs them (people/group pages, project workspace files); do not create empty layers.
- `MEMORY.md` is a routing index only: it states which scenario opens which file, and holds no memory content, summaries, status snapshots, or facts. Related content is merged into one topic file per theme. Every L2 topic file must be routed from `MEMORY.md` at least once; new topic files get a routing row in the same change.
- Write detail into the topic file first; touch `MEMORY.md` only when routing changes. Read back and verify references before telling the user something is remembered. Update existing entries instead of duplicating; dated snapshots older than 7 days get re-verified before acting.
- Duplicate/conflict gate on record & activation: before writing a new memory entry, and when activating/opening memory for a task, check the target topic file and related routed files for duplicates and conflicts (same fact stated twice, contradictory values/rules, or an entry conflicting with the user's current explicit requirement). Semantic duplicates/conflicts cannot be found by static scanning; they surface only when memory is loaded/activated, so this gate lives in the agent rules, not a script. If a clear duplicate or conflict is found, do not silently add or act on it: show the user the conflicting entries (file/line) and ask; only after the user allows it, delete/merge the duplicate or superseded entry (backup first, update in place, keep one canonical entry). If the user declines, keep both and note the conflict. The restriction-copy whitelist only excludes entries from scans; it never exempts an entry from this gate — a whitelisted entry that duplicates/conflicts on activation is still shown to the user and, with permission, deleted/merged like any other, and once modified or deleted it leaves the whitelist (stale whitelist hashes are pruned, not kept).
- When a routing row's scenario matches the current task, open that file before acting; never make detail decisions from the index alone.
- Side-chat authorization rules still govern every layer; secrets never enter any memory layer.
- Audit with `~/workspace/memory-tools/memory_audit.py` (script-only): index size/content leakage, broken references, unrouted topic files, index/directory mismatch. The memory management space mirrors this structure for click-to-open/edit, wake-Muse actions, and memory cleanup/audit task trigger records.
```

### 2.3 旁聊默认不记忆规则（写入 ~/AGENTS.md，标记 side-chat-no-memory:v1）

要点（部署时写全，标记字符串必须存在，清理脚本靠它检测规则是否丢失）：

- 所有个人旁聊默认不写入 `~/MEMORY.md`、`~/memory/*.md`（daily）、topics、`~/USER.md`、proactivity 偏好或任何跨聊记忆（可选扩展层同样适用）；用户不必再逐个旁聊声明。
- 唯一例外：用户在该旁聊（或主聊天针对具体内容）明确授权命名的范围；授权只覆盖命名内容，不跨旁聊、不延及后续内容；沉默/含糊不算授权。
- 旁聊任务自身的工作文件（交付物、脚本、任务状态）可创建，但不是记忆，不得在其他聊天当作记住的事实读回。
- 不在每个旁聊开头宣布此规则，静默执行，用户问起才确认。
- 每日兜底：钩子 `side-chat-memory-daily-cleanup` 纯脚本扫描疑似未授权旁聊记忆，有候选才唤醒核实清理，报告只记数量与位置。
- 停止条件：用户叫停时删除本节、停用/移除钩子、更新管理页面并确认。

## 3. 定时任务与脚本（原文）

两个钩子都是「每小时纯脚本轮询 + 每天正式扫一次 + 无异常静默零 AI + 有异常才唤醒 Muse」。钩子脚本运行时由平台注入 `$HATCH_HOOK_RUNTIME`，脚本必须以 `silent "原因" '{json}'` 或 `wake "原因" '{json}'` 结尾；状态存 `$HATCH_HOOK_STATE_DIR`；`HATCH_HOOK_DRY_RUN=1` 为手动测试。

### 3.1 审计程序 ~/workspace/memory-tools/memory_audit.py

检查：MEMORY.md 体量（>4000 字告警）、正文泄漏行（非路由的长散文行）、引用路径存在、每个主题文件至少被路由一次、路由集合与 topics 目录一致、索引中引用到的 L0/可选层文件存在（人物/群组索引仅在索引引用时才检查，没建可选层不会报错）。退出码 0 干净、1 有告警。

```python
#!/usr/bin/env python3
"""Memory architecture v3 audit (script-only, zero AI).

Per ~/memory/topics/memory-architecture.md v3 (2026-12-25):
- MEMORY.md is a routing index only: no memory content/summaries/snapshots.
- Checks: index size, content-leakage lines, broken references,
  every topic file routed at least once, routed set == topics directory.
Exit 0 = clean, 1 = warnings found.
"""
import re
import sys
from pathlib import Path

home = Path.home()
mem_path = home / "MEMORY.md"
topics_dir = home / "memory" / "topics"
mem = mem_path.read_text()
lines = mem.splitlines()
warnings = []

total = len(mem)
print(f"MEMORY.md: {total} chars, {len(lines)} lines (index-only, target <4000)")
if total > 4000:
    warnings.append(f"MEMORY.md over 4000 chars ({total}); content may have leaked into the index")

# Content leakage: long prose lines that are not routing rows / headings.
# Routing rows are table lines containing a file path; the intro paragraph is allowed.
for i, line in enumerate(lines, 1):
    s = line.strip()
    if not s or s.startswith(("#", "|", "<!--")):
        continue
    if i <= 4:
        continue  # title + how-to-use intro
    if len(s) > 120:
        warnings.append(f"line {i}: non-routing prose {len(s)} chars in index (move content to a topic file)")

refs = re.findall(r"~/memory/topics/([\w.-]+\.md)", mem)
for name in sorted(set(refs)):
    if not (topics_dir / name).exists():
        warnings.append(f"broken reference: ~/memory/topics/{name} does not exist")

topic_files = sorted(p.name for p in topics_dir.glob("*.md"))
for name in topic_files:
    count = mem.count(name)
    print(f"topic {name}: routed {count}x in MEMORY.md")
    if count < 1:
        warnings.append(f"unrouted topic: {name} not in MEMORY.md routing index")

routed = sorted(set(refs))
if routed != topic_files:
    warnings.append(f"routed topics {routed} != topics dir {topic_files}")

# Other managed files referenced by the index must exist.
for rel in ["IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md",
            "memory/people/INDEX.md", "memory/groups/INDEX.md"]:
    if rel in mem and not (home / rel).exists():
        warnings.append(f"broken reference: ~/{rel} does not exist")

if warnings:
    print("\nWARNINGS:")
    for w in warnings:
        print(" -", w)
    sys.exit(1)
print("\nOK: memory structure conforms to architecture v3 (index-only MEMORY.md)")
```

### 3.2 钩子一：旁聊每日清理 side-chat-memory-daily-cleanup

- 触发：每小时轮询（poll_interval_secs=3600），每天 00:30（Asia/Shanghai）后首轮正式扫一次，当天已扫则静默跳过。
- 扫描范围：`~/MEMORY.md` 与 `~/memory/**/*.md` 中含「旁聊/side chat」标记的新条目。**行内授权字样不再直接放行**：条目保留只认两处登记——与空间共用的白名单文件 `~/workspace/memory-tools/restriction-whitelist.json`（空间白名单增删经写队列同步哈希，清理钩子每次扫描读该文件）与已授权哈希 `authorized-hashes.txt`；行内写了「用户授权/已确认」但未登记的一律作候选唤醒核实（部署前已有条目首扫做基线、不回溯删除；已登记哈希不重复唤醒）；`~/side-chats/**/MEMORY.md` 与 `~/side-chats/**/memory/**/*.md` 新建/变更；`~/AGENTS.md` 中 `side-chat-no-memory:v1` 规则节是否还在。
- 载荷只含类型/文件/行号/哈希，**绝不含记忆原文**。
- 相关文件：脚本 `~/hooks/scripts/side-chat-memory-daily-cleanup.sh`；说明 `~/workspace/side-chat-memory-guard/README.md`；授权哈希 `~/workspace/side-chat-memory-guard/authorized-hashes.txt`；日志 `~/hooks/logs/side-chat-memory-daily-cleanup.jsonl`。
- 唤醒后 Muse 的处理指令（钩子 prompt 要点）：逐候选打开文件行与上下文，能定位原旁聊用 chat.read_messages 核实授权原话，查不到明确授权即未授权并删除整条（不复制内容到报告/日志/记忆）；已授权保留并把哈希追加到 authorized-hashes.txt；side_chat_memory_file 未授权删除内容；rule_missing 按 README 恢复规则节并回读验证；报告只写数量与文件位置，全已授权也简短报一句。

脚本原文：

```bash
#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

# Side-chat no-memory daily cleanup backstop (side-chat-no-memory:v1).
# Polls hourly, formally scans once per Asia/Shanghai calendar day.
# Silent + zero AI when clean; wakes an agent only on new candidates.
# Candidates carry file/line/hash only, never line content.

TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/side-chat-memory-daily-cleanup}"
mkdir -p "$STATE_DIR"
LAST_SCAN_FILE="$STATE_DIR/last-scan-date"
BASELINE_FILE="$STATE_DIR/baseline-hashes.txt"
CANDIDATES_FILE="$STATE_DIR/candidates.json"
AUTH_FILE="$HOME/workspace/side-chat-memory-guard/authorized-hashes.txt"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE")" = "$TODAY" ]; then
    silent "already scanned today" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
  if [ "$NOW_HM" -lt 0030 ]; then
    silent "before daily scan window" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
fi

BASELINE_EXISTS=0
[ -f "$BASELINE_FILE" ] && BASELINE_EXISTS=1

python3 - "$BASELINE_FILE" "$AUTH_FILE" "$CANDIDATES_FILE" <<'PY'
import hashlib, json, pathlib, re, sys
baseline_file, auth_file, out_file = map(pathlib.Path, sys.argv[1:4])
home = pathlib.Path.home()
known = set()
for f in (baseline_file, auth_file):
    if f.exists():
        known |= {l.strip() for l in f.read_text(errors="ignore").splitlines() if l.strip()}
marker = re.compile(r"旁聊|旁路聊天|side[ -]?chat", re.I)
auth = re.compile(r"授权|明确.*记|同意.*记|可以记|记到 daily|记到长期|authorized", re.I)
no_auth = re.compile(r"未授权|未经授权|无授权|没有授权|未获授权|unauthorized", re.I)

strong_auth = re.compile(r"明确授权|授权部署|授权记录|用户[^，。；]*授权|已授权", re.I)

def is_authorized(line):
    if no_auth.search(line):  # 否定词优先：用户未授权/没有授权绝不能被 strong_auth 误判
        return False
    if strong_auth.search(line):
        return True
    return bool(auth.search(line))
candidates, all_hashes = [], []

def consider(kind, rel, line_no, text):
    h = hashlib.sha256(f"{rel}\n{text.strip()}".encode()).hexdigest()
    all_hashes.append(h)
    if h not in known:
        candidates.append({"type": kind, "file": rel, "line": line_no, "hash": h})

files = [home / "MEMORY.md"]
mem = home / "memory"
if mem.exists():
    files += sorted(mem.rglob("*.md"))
for f in files:
    if not f.exists():
        continue
    rel = str(f.relative_to(home))
    for i, line in enumerate(f.read_text(errors="ignore").splitlines(), 1):
        if re.match(r"\s+- (quote|claim|sources|supersedes):", line):
            continue  # metadata sub-line; the entry line itself is judged
        if marker.search(line) and not is_authorized(line):
            consider("memory_entry", rel, i, line)

sc = home / "side-chats"
if sc.exists():
    for pat in ("*/MEMORY.md", "*/memory/**/*.md"):
        for f in sorted(sc.glob(pat)):
            if f.stat().st_size > 0:
                rel = str(f.relative_to(home))
                consider("side_chat_memory_file", rel, 0, f"{rel}:{f.stat().st_size}:{int(f.stat().st_mtime)}")

agents = home / "AGENTS.md"
rule_ok = agents.exists() and "side-chat-no-memory:v1" in agents.read_text(errors="ignore")
if not rule_ok:
    candidates.append({"type": "rule_missing", "file": "AGENTS.md", "line": 0, "hash": "rule_missing"})

pathlib.Path(out_file).write_text(json.dumps(
    {"candidates": candidates, "all_hashes": all_hashes, "rule_ok": rule_ok}, ensure_ascii=False))
PY

COUNT="$(jq '.candidates | length' "$CANDIDATES_FILE")"
RULE_OK="$(jq -r '.rule_ok' "$CANDIDATES_FILE")"

if [ "$BASELINE_EXISTS" = "0" ]; then
  # First scan: pre-existing entries are baselined, never retroactively deleted.
  if [ "$DRY" != "1" ]; then
    jq -r '.all_hashes[]' "$CANDIDATES_FILE" > "$BASELINE_FILE"
    printf '%s' "$TODAY" > "$LAST_SCAN_FILE"
  fi
  log "baseline established" "{\"date\":\"$TODAY\",\"baselined\":$COUNT,\"rule_ok\":$RULE_OK}"
  silent "baseline established; pre-existing entries not retroactively cleaned" "{\"date\":\"$TODAY\",\"baselined_candidates\":$COUNT,\"rule_ok\":$RULE_OK}"
  exit 0
fi

if [ "$DRY" != "1" ]; then
  printf '%s' "$TODAY" > "$LAST_SCAN_FILE"
fi
log "daily scan" "{\"date\":\"$TODAY\",\"candidates\":$COUNT,\"rule_ok\":$RULE_OK}"

if [ "$COUNT" -gt 0 ]; then
  PAYLOAD="$(jq -c "{date:\"$TODAY\",candidates:.candidates}" "$CANDIDATES_FILE")"
  wake "side-chat memory cleanup candidates found" "$PAYLOAD"
else
  silent "no unauthorized side-chat memory candidates" "{\"date\":\"$TODAY\",\"candidates\":0,\"rule_ok\":$RULE_OK}"
fi
```

守卫说明 `~/workspace/side-chat-memory-guard/README.md` 原文：

```markdown
# 旁聊默认不记忆 + 每日清理

- 部署：2026-12-23，用户在主聊天明确授权部署，长期有效，直到用户叫停。
- 规则本体：`~/AGENTS.md` 的 “Side chats: no memory by default + daily cleanup (side-chat-no-memory:v1)” 一节。
- 每日清理：钩子 `side-chat-memory-daily-cleanup`，每小时纯脚本轮询、每天只正式扫一次（约 00:40 Asia/Shanghai 后首轮），无异常静默零 AI；发现疑似未授权的旁聊来源记忆条目、旁聊记忆文件或规则丢失才唤醒 Muse 核实清理。
- 扫描范围：`~/MEMORY.md`、`~/memory/**/*.md` 中明确标注旁聊来源但无授权标记的新条目（部署前已有条目已做基线，不回溯删除），以及 `~/side-chats/**/MEMORY.md`、`~/side-chats/**/memory/**/*.md` 的新建/变更。
- 清理报告只记数量与文件位置，不复制被清理内容。
- 叫停方式：用户说停后，删除 AGENTS.md 该节、停用/移除钩子、同步自动化任务管理页面与跟踪项。
```

### 3.3 钩子二：记忆架构审计 memory-architecture-audit

- 触发：每小时轮询，每天 01:10（Asia/Shanghai）后正式扫一次，跑 §3.1 审计程序。
- 干净静默；有告警且为新/变化告警才唤醒（同一告警 7 天内不重复提醒）；载荷只含告警类型与位置，不含记忆原文。
- 唤醒后 Muse 处理要点：先重跑审计复核；机械问题（索引缺失、路径写错）可直接修并回读验证；拆分长条目/移动内容不擅自删改，先向用户汇报告警、影响与修复方案等确认；汇报只说类型、数量、位置。

脚本原文：

```bash
#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

# Memory architecture v2 daily audit (2026-12-24, user approved).
# Polls hourly, formally scans once per Asia/Shanghai calendar day after 01:10.
# Script-only, zero AI when clean; wakes an agent only on new/changed warnings,
# or as a 7-day repeat reminder for unchanged warnings.
# Payload carries warning types/locations only, never memory line content.

TODAY="$(TZ=Asia/Shanghai date +%F)"
NOW_HM="$(TZ=Asia/Shanghai date +%H%M)"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state/memory-architecture-audit}"
mkdir -p "$STATE_DIR"
LAST_SCAN_FILE="$STATE_DIR/last-scan-date"
LAST_WAKE_FILE="$STATE_DIR/last-wake.json"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

if [ "$DRY" != "1" ]; then
  if [ -f "$LAST_SCAN_FILE" ] && [ "$(cat "$LAST_SCAN_FILE")" = "$TODAY" ]; then
    silent "already scanned today" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
  if [ "$NOW_HM" -lt 0110 ]; then
    silent "before daily scan window" "{\"date\":\"$TODAY\"}"
    exit 0
  fi
fi

AUDIT="$HOME/workspace/memory-tools/memory_audit.py"
set +e
OUTPUT="$(python3 "$AUDIT" 2>&1)"
STATUS=$?
set -e

if [ "$DRY" != "1" ]; then
  printf '%s' "$TODAY" > "$LAST_SCAN_FILE"
fi

if [ "$STATUS" -eq 0 ]; then
  log "daily audit clean" "{\"date\":\"$TODAY\",\"status\":\"ok\"}"
  silent "memory architecture audit clean" "{\"date\":\"$TODAY\",\"warnings\":0}"
  exit 0
fi

# Extract warning lines only (types/locations, no memory content).
WARNINGS_JSON="$(printf '%s\n' "$OUTPUT" | python3 -c '
import json, sys
lines = [l.strip()[2:] for l in sys.stdin if l.strip().startswith("- ")]
print(json.dumps(lines, ensure_ascii=False))
')"
COUNT="$(printf '%s' "$WARNINGS_JSON" | jq 'length')"
HASH="$(printf '%s' "$WARNINGS_JSON" | sha256sum | cut -d" " -f1)"
log "daily audit warnings" "{\"date\":\"$TODAY\",\"warnings\":$COUNT,\"hash\":\"$HASH\"}"

# Wake on new/changed warnings; repeat at most every 7 days if unchanged.
SHOULD_WAKE=1
if [ -f "$LAST_WAKE_FILE" ]; then
  PREV_HASH="$(jq -r '.hash // ""' "$LAST_WAKE_FILE")"
  PREV_DATE="$(jq -r '.date // ""' "$LAST_WAKE_FILE")"
  if [ "$PREV_HASH" = "$HASH" ] && [ -n "$PREV_DATE" ]; then
    DAYS="$(python3 -c "
import sys
from datetime import date
print((date.fromisoformat(sys.argv[1]) - date.fromisoformat(sys.argv[2])).days)
" "$TODAY" "$PREV_DATE")"
    if [ "$DAYS" -lt 7 ]; then
      SHOULD_WAKE=0
    fi
  fi
fi

if [ "$SHOULD_WAKE" = "1" ]; then
  if [ "$DRY" != "1" ]; then
    printf '{"date":"%s","hash":"%s"}' "$TODAY" "$HASH" > "$LAST_WAKE_FILE"
  fi
  PAYLOAD="$(jq -cn --arg date "$TODAY" --argjson warnings "$WARNINGS_JSON" '{date:$date,warnings:$warnings}')"
  wake "memory architecture audit warnings" "$PAYLOAD"
else
  silent "same warnings as last wake, within 7-day repeat window" "{\"date\":\"$TODAY\",\"warnings\":$COUNT}"
fi
```

### 3.4 每日更新检查 memory-repo-update-check

- 程序：仓库 `tools/check_update.py`，部署时拷贝到 `~/workspace/memory-tools/check_update.py`；纯脚本用 `git ls-remote` 比对本地克隆与远端版本，零 AI。
- 钩子 `memory-repo-update-check`：每小时轮询、每天正式查一次（Asia/Shanghai）；无更新静默；有更新才唤醒 Muse 报告并询问用户是否拉取，**永不自动拉取**（拉取与否、拉取后如何合并由用户决定）。
- 空间呈现：「方案内置管理」里有「关于」卡片，显示本地/远端版本与检查/拉取按钮；定时任务列表含每日更新检查一项，与其他钩子同卡管理启停与触发记录。
- 部署验收：钩子已注册启用、dry-run 能跑通比对（无更新静默退出）、「关于」卡片版本与本地克隆实际 commit 一致。

---

## 4. 「记忆管理」空间规格（最终版，含全部 UI 迭代结论）

全栈 web artifact（带存储与 actions），仅主人可查看编辑。按 MEMORY.md 路由结构管理该用户实际存在的记忆文件，并管理记忆钩子（含每日更新检查）。**分类从 MEMORY.md 路由与实际文件自动生成，不预设业务分组、不预设人物页等可选层**：有哪层显示哪层，没有的不显示空分类。

### 4.1 数据层（关键坑，先读）

- **空间运行时通常读不到 home 目录文件**。不要假设页面能直接读 `~/MEMORY.md`；实测第一版因此返回 0 个文件且误报刷新成功。
- 正确模式：**Muse 推送快照**。Muse 采集真实数据（文件清单/内容/大小/修改时间、审计输出、钩子触发记录）经 `saveSnapshot` action 写入空间存储；页面读快照并显示快照时间。空数据快照必须被拒绝。
- 刷新机制：每日 cron（约 02:20 Asia/Shanghai）调用空间 `refreshMemory` action 唤醒 Muse 重新采集推送；页面顶部「同步快照」按钮手动触发同一流程（不要再设一个只重读快照的「刷新」按钮，二者合并）。
- 读取失败明确报错，**不得把空数据报告为刷新成功或审计无告警**。
- 编辑保存与只读口径（统一口径，全文以此为准）：**记忆文本可编辑；执行类脚本只读展示、不可保存，修改走宿主机/运维通道**（脚本包括 .py/.sh/.js/.ts 等会被钩子、审计、采集或落盘实际执行的文件；system_prompt.md 等文本快照仍可编辑并标注可能被运行时恢复）。`saveFile` 先把内容存入空间快照并入**写队列**（见下），真实落盘前自动备份到 `~/workspace/memory-tools/backups/`（备份名保留 Unicode 原名 + 微秒后缀防同秒覆盖）；快照中标记 `readonly`（脚本）或 `truncated`（超大截断）的文件，`saveFile` 直接拒绝保存。
- **路径白名单三层**（任一层拒绝即不落盘）：①服务端 pathPolicy——只接受快照盘点范围内的路径，拒绝 `..`、绝对路径与密钥类路径（`~/.ssh`、`.env`、`*secret*`、`*.pem`/`*.key` 等读写都拦截）；②快照采集器——只收录盘点分类内的文件，密钥凭据永不进快照；③落盘执行脚本 `apply_write_queue.py`——落盘前对目标路径做 realpath 校验，解析后仍须落在 home 管理范围内（防符号链接越界）。
- **写队列语义**：空间运行时是隔离沙箱、不是真实 home，所有写操作（保存/删除文件、删限制文案行、白名单同步、待推送镜像、钩子启停、删备份）先入写队列、界面原地热更新；用户离开空间/页面隐藏时 `flushWriteQueue` 一次批量唤醒落盘（客户端 visibilitychange 与 pagehide 1 秒内去重、只发一次），手动「立即落盘」同理。落盘已脚本化：`space/tools/apply_write_queue.py` 部署到 `~/workspace/memory-tools/`，flush 只派发机械指令让 Muse 运行该脚本并回传逐项 receipt（`saveWriteQueueResult`），不让 AI 逐项读内容手工落盘。同一文件多次保存只保留最新一份待落盘；入队后文件被 AI/手动改动则冲突不覆盖、保留队列等用户决定（三方合并：不重叠自动合并，重叠停为冲突）；落盘失败项保留队列、下次离开/手动重试，界面显示待落盘/落盘中/失败计数。队列为空或已在落盘时 flush 不重复唤醒。
- **快照上限**：单次快照最多 2000 个文件、总量 8MB cap；超限文件以 `truncated` 标记截断带入（界面明示「快照已截断」），截断文件在空间内不可编辑、截断备份不可一键恢复（恢复按钮不展示，需在本机从备份目录处理），避免保存/恢复时丢失未带入部分。
- **时区**：所有时间戳统一以 UTC 存储，界面与文档展示统一换算 Asia/Shanghai；钩子正式扫描时刻（00:30/01:10/02:20 等）均为 Asia/Shanghai。
- **备份管理**：备份默认只增不减、**不会自动清空**，必须有管理入口——左侧「记忆备份」卡列出全部备份（来源文件、时间、大小、数量与总大小统计），支持只读预览、多选/单条删除、清空全部、一键恢复到原文件（恢复前当前文件先再备份一份，可撤销）；删除/清空/恢复先弹确认，真实作用于备份目录与原文件，操作后列表立即刷新，文件名白名单防越界；自动清理策略默认关闭，用户选定保留策略（如每文件最近 N 份）后才生效。备份清单随快照同步进空间。

Actions 清单（与 `space/server/src/actions.ts` 实际定义逐一核对，共 27 个；新增/改名 action 必须同批更新本表）：

| action | 作用 |
|---|---|
| `getOverview` | 总览：按路由分组的文件盘点、审计结果、钩子触发记录、最近唤醒任务、写队列状态、快照版本（仅主人） |
| `getRuns` | 轻量轮询（只读 DB）：任务状态、写队列计数、快照版本；版本变化时页面增量热合并、不整页刷新 |
| `flushWriteQueue` | 统一落盘写队列（reason=leave/manual）；空队列/已在落盘不重复唤醒；落盘走 `apply_write_queue.py` 脚本 + receipt |
| `getWriteQueueBatch` | 被唤醒的落盘执行方凭 batchId+token 取本批全部操作载荷 |
| `saveWriteQueueResult` | 落盘逐项回执（ok 标记已落盘，失败保留队列重试） |
| `readFile` | 打开盘点范围内文件全文（记忆文本可编辑；执行类脚本只读展示） |
| `saveFile` | 保存记忆文本：存快照 + 入写队列，落盘前自动备份；`readonly`/`truncated` 文件拒绝保存（见上路径白名单三层） |
| `deleteFile` | 删除文件：移出快照 + 入写队列，落盘先备份、备份失败中止删除 |
| `readImageFile` | 预览路径引用的用户图片（限 your_files/user/media_library 下 jpg/png/gif/webp，≤10MB）；未缓存时唤醒 Muse 送字节 |
| `getImagePreview` | 轮询图片预览状态（ready/pending/failed） |
| `saveImagePreview` | 被唤醒的 Muse 把图片字节写入空间缓存（token 校验） |
| `readBackup` | 打开备份全文只读查看；`truncated` 备份内容不完整、不可一键恢复 |
| `deleteBackups` | 删除选中备份或清空全部（入写队列落盘） |
| `searchFiles` | 全文检索关键词，返回命中文件/行号/片段（以快照叠加未落盘编辑为准） |
| `wakeMuse` | 唤醒 Muse 整理/修改/检索/审计/立即清理扫描，结果回写任务记录 |
| `setHookDesired` | 记录钩子启停意愿并入写队列落盘生效，生效前显示待生效 |
| `stopRuns` | 停止执行中任务（按 sessionId/runId/全部） |
| `saveTaskResult` | 唤醒任务回写结果（带 sessionId 归入会话；勾选推送主聊天时只存待推送队列、不自推） |
| `saveSnapshot` | 保存 Muse 采集的真实快照，空数据拒绝，contentHash 增量合并 |
| `scanRestrictions` | 限制文案全量逐行扫描（脚本默认不扫、可勾选），命中供勾选删除/加白名单 |
| `listWhitelist` | 列限制文案白名单（打开时自动清理原文已改/已删的失效条目） |
| `addToWhitelist` | 勾选确认保留的条目入白名单，并同步钩子共用白名单文件（入写队列） |
| `removeFromWhitelist` | 移除白名单条目或清空，并同步钩子共用白名单文件（入写队列） |
| `deleteRestrictionLines` | 删除勾选的限制文案行：快照删行 + 入写队列真实删行（先备份） |
| `listPendingPushes` | 主代理领取待推送队列（结论推送到主聊天，pushText 为可原样推送全文） |
| `markPushed` | 主代理推送回执（成功显示已推送与时间，失败保留待重试） |
| `refreshMemory` | 同步记忆快照：优先增量导入每日纯脚本采集，必要时唤醒 Muse 重新采集推送（每日 cron 与手动同步共用） |

### 4.2 管理范围（自动发现）

- 核心层：`~/MEMORY.md`、L0 文件（IDENTITY/USER/SOUL/AGENTS/TOOLS 及系统提示词快照 `~/workspace/system/system_prompt.md`）、全部 `~/memory/topics/*.md`、`~/memory/YYYY-MM-DD.md` 每日流水。
- 可选层有则纳入：人物/群组页、其他常驻文件；没有不显示。
- **VM 全量盘点（重要）**：不要只收路由表里的文件。部署时实扫该用户 VM 上全部可读的记忆相关文件，逐类单独成组，典型分类：常驻偏好与心跳（PROACTIVE_PREFERENCES/HEARTBEAT）、系统文档（~/docs）、对齐综合与证据（~/dreams/alignment）、自我改进笔记、自定义技能 SKILL.md、目标定义 GOAL.md、钩子定义与状态、定时任务定义、其他 agent 记忆（可选，如 Hermes——那是部分用户在 VM 上自建的另一套 agent 系统，并非 Muse 自带、也非人人都有；有才收录成组并在页面说明其来源与可能被该系统覆盖的风险，没有就整类跳过，不要为它建空分类）、配置与状态、遗留草稿、记忆方案与采集工具、脚本与守卫。左侧设「盘点范围」面板逐条列明未收录项与原因；唯一不纳入的是密钥凭据（.ssh/.env 等，读写都拦截）。
- **可编辑范围**：记忆文本可编辑（包括 system_prompt.md）；**执行类脚本只读展示、不可保存，修改走宿主机/运维通道**。可能被运行时/后台自动恢复或覆盖的文本文件，在分类与详情页标注该风险、修改前自动备份。
- 每文件显示路径、大小、字数、最后修改时间、场景说明（取自 MEMORY.md 路由行）。

### 4.3 界面布局（面板型文件管理，不是日志流）

- 顶部紧凑条：标题、审计状态、两钩子上次正式扫描、唤醒按钮组（整理/修改/检索/运行审计/立即清理扫描）、同步快照按钮与快照时间。**不要顶部统计块**；高度压缩、去掉无效说明、能并行排一行就并行。
- 左侧导航独立卡片：
  1. 「全部文件」卡：下一级列记忆文件分组（按 MEMORY.md 路由分组自动生成），**默认展开**，点击分组过滤列表；全部文件只含记忆文件，不混脚本。
  2. 「脚本与守卫」独立卡（只读展示、不可保存，修改走宿主机/运维通道）。
  3. 「记忆备份」独立卡（带数量与总大小）。
  4. 「定时任务」独立卡。
  5. 「任务记录」独立卡。
  后三者与文件明确分开，不与文件同层平铺。选中态用柔和背景，**不要方形粗外框激活态**；聚焦光晕贴合圆角。
- 主区：分类标题栏（显示当前分类统计：文件数、总字数、总大小、最近修改，随分类/搜索结果变化）+ 双搜索框 + 文件列表。
- 按钮小圆角（约 6px，卡片 8px），不要大胶囊圆角；边距紧凑。
- **侧边栏分组与限高**：分类做成树状结构：两个根节点加小标题——「方案内置」在上（L0/L1 路由/记忆系统本身/每日流水/常驻偏好与心跳/钩子与定时定义/脚本守卫/备份/盘点范围等方案必有项），「我的记忆」在下（用户自有主题分组、人物、目标、技能、其他 agent、系统文档、对齐证据、自我改进、配置等实际存在的内容分类）；组内保持顺序与计数；两根节点可收起/展开（箭头指示）、默认展开，收起只剩带分类数与文件数计数的根节点行，子节点缩进带树状引导线，展开状态页面内保持、刷新恢复默认。「全部文件」卡内分组列表限高（约 min(40dvh, 18rem)），滚动条只在卡内，侧边栏整体不滚动，管理卡始终完整可见；移动端分类抽屉同步同样分组。侧边导航长文本换行（overflow-wrap:anywhere，英文长词与路径可断行），容器 overflow-x hidden，绝不出现横向滚动条，不用省略号截断代替换行，计数徽标不被挤压；导航行用 grid minmax(0,1fr) 可收缩列，防 flex 长标签撑宽后被卡片裁切（实测根因）。
- **滚动规则**：主页整页不滚动，顶部/导航/搜索栏固定，滚动条只在搜索栏下方的文件列表容器内；详情页整页不滚动，面包屑与操作区固定，下方内容容器独立滚动；命中/历史等列表各自容器内滚动。

### 4.4 搜索（双框同时生效）

- 左框「文件名」：按文件名/路径/场景/分组**真正过滤下方文件列表**（不能只改标题），显示匹配数。
- 右框「文件内容」：正文全文检索**直接筛选文件列表**（与左框叠加），命中行带「正文命中 N 处 · 首行 X」标记；**不要单独的命中列表容器**。
- 两框各自可清除，互不覆盖。点进命中文件详情打开高亮视图：关键词标红、自动滚动到首处命中，顶部有「上一处/下一处」与「第 N / 共 M 处」计数逐处循环跳转（Enter/Shift+Enter，当前处实心高亮描边、其余淡色，编辑态选中命中文本并滚到中部）。

### 4.5 文件列表与详情页

- 列表每行独立完整四边边框卡片（含明确下边框），单文件分类也紧贴收边，下方不留大片无框空白。
- 点击进详情子页面：返回上一页箭头 icon + 返回主页 home icon + 可点击面包屑（每级可点）；**导航历史栈**保留来路，从对话/检索/文件内链连续跳转可逐级返回，并恢复对话原样、搜索与滚动位置——记忆链路不断。
- 详情默认预览，面包屑行最右侧**只显示「编辑」一个按钮**（预览/编辑互斥显示，不并排展示）；点编辑后右侧显示「保存」在左、「退出」在右；退出时有未保存修改先弹确认，保存走保存逻辑成功后回预览只显示编辑；只读文件不显示编辑按钮；编辑 MEMORY.md 时提醒它只应放路由索引。
- 预览 Markdown 渲染（标题/列表/粗体/代码/表格）；正文中的文件路径可点击跳转到对应文件详情。

### 4.6 唤醒 Muse 弹窗对话

- 整理/修改/检索/审计/立即清理扫描按钮点击**弹出对话框**，不是页面上裸露输入框。
- 弹窗内气泡对话：用户气泡、Muse 回复气泡、发送中/执行中状态、历史保留可滚动；修改与检索在弹窗内输入；检索发送后立刻给即时命中。
- 回复 Markdown 渲染；回复中提到的文件路径（`~/MEMORY.md`、`~/memory/topics/xxx.md`、`memory/YYYY-MM-DD.md`、裸文件名、带 `:行号`）自动识别为可点击链接，点击关闭弹窗并跳转文件详情；重名文件与管理范围外路径不误链接。
- 弹窗顶部「新建聊天」按钮（清空当前对话开新一轮，旧回复不删）与「历史记录」按钮。
- **会话口径以 session_id 为基准（重要）**：每个对话框打开/新建聊天时生成一个 `session_id`，会话内每次发送与回复都是该会话下的一轮，不新建历史条目；点「新建聊天」才生成新 `session_id`；恢复历史后继续发送仍追加到被恢复的 `session_id`。历史记录、任务记录与所有统计（条数、标题栏、左侧计数）都按**会话数**算，不按发送次数——同一对话框连发 3 次只新增 1 条历史、统计只 +1。
- 历史记录列表以会话为单位，每条只展示**标题（首条用户输入）+ 最后更新时间 + 最多 2 行小字摘要（最近一轮回复）+「共 N 轮」**（line-clamp 2 行真截断 + 文本硬截断 + 卡片高度封顶，绝不展示全部正文；注意 CSS 类覆盖 line-clamp 是实测踩过的坑）；点击进详情看该 `session_id` 下**全部轮次**的完整对话（路径可跳转）；详情底部「返回对话」旁有「恢复当前对话」按钮，恢复该会话**全部记录**（全部气泡与顺序）为当前对话可继续发送，当前有内容时先确认。任务记录同样按会话合并、只展示 2 行摘要，「打开对话」整段恢复。
- 存量迁移：没有 `session_id` 的旧记录每条视为一个单轮会话（回填 `legacy-<id>`），不丢失、不重复计数；新数据一律带 `session_id`。
- **恢复必须同时恢复派发上下文（重要，实测踩坑）**：只恢复 UI 气泡是假恢复——每次唤醒都是独立任务，若派发内容只带当前一条，指代词（「刚才那个」「那几处」）必然断裂。服务端每次发送前必须按 `session_id` 查出该会话此前轮次（用户输入 + Muse 回复，含状态与时间），作为「仅供理解指代、勿重复执行已完成指令」段落拼进派发内容，本次要求单独标明、冲突时以本次为准；从历史恢复旧会话后的第一句发送同样带上下文。上下文上限最近 20 轮、约 30000 字，超出从最旧轮次省略并在派发内容中声明省略轮数；执行中/失败轮次如实标注状态。历史只限同一 `session_id`，不带其他会话内容。
- 整理记忆内置重复/冲突/过时整理：「整理记忆」派发指令逐文件查重复（同事实多处，备份后合并为一份正本）、冲突（数值/规则矛盾、与当前要求冲突，先列清单请用户在同一会话确认、允许后才删/合并，白名单不豁免）与过时（状态快照超 7 天未复核、已完成/已取消仍写进行中、被取代旧结论、过期提醒、与当前日期不符的「最新/目前」；能核实备份后原地更新标注日期，无法核实或需删除先列清单确认，历史流水不因旧而删）；「整理记忆」与「运行审计」弹窗均支持用户补充提示词（可选输入，拼入派发指令并在气泡/历史显示，审计按补充要求重点核查）。
- 扫描限制文案（拒绝/限制话术清理）：旁聊钩子只扫旁聊标记、旧版见行内授权字样就保留、助手拒绝/限制话术被记成「用户确认保留」后会漏网，现已改：行内授权字样不再放行，保留只认白名单文件登记（见下条），用户自定义记忆也不扫。空间提供全量逐行扫描（拒绝话术/禁止/不得/不要/不能/限制/边界/合规/审核/英文模式，模式库界面可查看，脚本默认不扫可勾选），命中按文件分组（路径/行号/原文/模式标签，带模式筛选与原文过滤），用户勾选后「删除选中」（确认→逐文件备份→真实删行→验证→刷新快照自动重扫，失败保留列表）或「加入白名单」。白名单只认用户在 UI 主动确认（行内授权字样不算），只排除扫描、不豁免激活冲突处理；以路径+行文本哈希持久化，下次扫描自动排除并显示排除数，条目修改后哈希失效、失效记录自动清理；左侧「限制文案白名单」卡管理（单条移除/清空/跳文件），手机底部标签同步。扫描是启发式，命中量大，必须勾选确认才删、永不自动删除。
- 旁聊钩子与方案强关联：钩子扫描范围扩到全部记忆文件（L0+索引+memory 全目录+side-chats）；行内授权字样不再直接放行，保留只认与空间共用的白名单文件 `restriction-whitelist.json`（空间白名单增删唤醒 Muse 同步哈希）与已授权哈希；存量条目入基线防全量唤醒；钩子候选结果以来源前缀进空间任务记录。
- 页面说明悬浮化：常驻说明收进悬浮说明，挂在对应文本/按钮本身、每个单独一份（不用 ? 图标）；桌面悬停停住 1 秒显示、移开 0.5 秒延迟消失且可移入说明框滚动；手机端不长按，关键处点按小字「说明」展开。页面只保留确认弹窗、空状态、计数与结果反馈。
- memory-management skill：方案配套技能（仓库 `skills/memory-management/SKILL.md`），装到 `~/workspace/custom-skills/memory-management/` 后，任何聊天说整理/审计/记录/激活记忆都会先加载它，按方案协议执行；skill 只管记忆方案本身。
- 回复结构化可审核：结论先行，重复/冲突待决/过时/其他变更/待你决定分节，每条文件+行号，待决事项编号给 1A/1B 选项、回复编号即可执行，禁止原始日志倾倒。对话框可勾选「结论推送到主聊天」（默认不勾、按会话保持），勾选后结论存入待推送队列（pending_push，含全部待决项原文），由有发送能力的主代理领取推送主聊天并回执——唤醒任务环境无 chat.send_message，不得让任务自己推送；纯脚本钩子每分钟读待推送镜像（条数/id），空静默零AI、有才唤醒AI领取推送（不要AI定时检查；skill 本身不会让主聊天定时读），用户无需手动重试，空间显示待推送/已推送/失败状态。
- 唤醒任务真正派发 Muse 执行并回写结果，不要只记录意愿无下文；执行遵守旁聊不记忆规则，清理报告只报数量与位置。

### 4.7 移动端适配（手机宽度，约 ≤640px）

- 不要把桌面侧栏压缩堆到顶部。改为拇指可达的**底部标签栏**（文件/脚本/定时/记录/备份/盘点，带计数与底部安全区），文件列表拿回大半屏。
- 记忆文件分类通过标题旁「分类」按钮打开**底部抽屉**选择，不占常驻高度。
- 详情页面包屑与路径单行截断；编辑时隐藏路径与警告条给编辑器让高；备份说明等长文手机上折叠；钩子记录不嵌套滚动。
- 触控目标 ≥44px；输入框字号强制 16px 防 iOS 聚焦缩放；Markdown 表格适配屏宽不横向溢出；对话弹窗标题栏单行、确认弹窗限高滚动。
- 桌面端左侧栏与布局保持不变；验收在 390px 宽度无横向溢出、无不可达控件，并请主人在真机实看底部导航、分类抽屉与编辑页手感。

### 4.8 定时任务管理区

- 各钩子一张卡（含每日更新检查 memory-repo-update-check，见 §3.4）：启用状态、触发方式（每小时轮询+每天正式扫时间）、脚本路径、相关文件、上次自动触发时间、上次正式扫描时间与结果、下次预计正式扫描、最近约 30 条触发记录（区分自动轮询/正式扫描/手动 dry-run，实时读日志生成不写死，Asia/Shanghai 显示）。
- 启停开关记录意愿并唤醒 Muse 真正启停（hooks.enable/disable），生效前显示待生效，不假装已生效。

---

## 5. 给复用者 Muse 的建造指令（可直接粘贴）

> **先说清一个实测坑：只建空间不算部署完成。** 本仓库的 skill、钩子脚本、审计程序都是文件和说明，没有任何自安装机制；用 `space/` 源码建出空间，不会自动安装 `memory-management` skill，不会自动注册/启用钩子（旁聊清理、架构审计、待推送检查、每日快照采集），不会部署审计脚本，也不会把规则写进 `AGENTS.md`。如果用户只说「创建一个记忆空间」，得到的是一个空间壳子：唤醒整理引用的 skill 路径不存在、定时任务卡后面没有钩子、快照采集不会自己跑，却很容易误以为部署完了。部署必须走完下面四步，且以 §6 验收清单为完成门：skill 未装、钩子未注册启用并 dry-run 验证、审计未通过、规则未进 `AGENTS.md`，任何一项缺失都不许报告部署完成，只能报告「空间已建、方案未装完」并列出缺项。

```text
请按附件《Muse 通用分层记忆方案》为我部署整套记忆系统，分四步，每步实测验证再汇报。方案是通用的，不要预设我的业务：主题划分按我实际的生活与工作来，可选层（人物页等）我没需求就不要建。

1. 整理记忆：盘点 MEMORY.md、memory/topics、每日流水、L0 文件与现有记忆相关任务；备份原 MEMORY.md；把正文按主题合并迁入主题文件（无归属的按我的实际主题新建），MEMORY.md 改成纯路由索引（只写什么场景打开哪个文件）；同步 AGENTS.md 核心规则、memory/topics/memory-architecture.md 规范；部署审计程序 memory_audit.py 并实跑通过；同时把仓库三脚本拷贝到 ~/workspace/memory-tools/ 并实测可运行：tools/find_duplicates.py（重复候选快扫，约 1 秒）、space/tools/apply_write_queue.py（写队列落盘执行，flush 只派发机械指令运行它回传 receipt）、tools/check_update.py（每日更新检查）。
2. 部署守卫：按方案原文创建旁聊默认不记忆规则（AGENTS.md 含 side-chat-no-memory:v1 标记）、守卫 README 与授权哈希文件、三个钩子（side-chat-memory-daily-cleanup 每小时轮询每天00:30后正式扫；memory-architecture-audit 每小时轮询每天01:10后正式扫；memory-repo-update-check 每小时轮询每天正式查一次更新、无更新静默、有更新唤醒报告询问、永不自动拉取），脚本与唤醒指令用方案原文；dry-run 测试后启用，报告上次/下次触发。时刻均为 Asia/Shanghai。
3. 创建「记忆管理」全栈空间：严格按方案 §4 规格——面板型文件管理、左侧独立卡导航（分类从我的 MEMORY.md 路由自动生成）、双搜索框同时过滤列表、详情子页与返回栈、编辑/预览互斥单按钮、唤醒弹窗对话（新建聊天/历史记录2行摘要/恢复对话/路径可点击跳转）、定时任务管理区（含每日更新检查）、「方案内置管理」的「关于」卡片（本地/远端版本与检查/拉取按钮）、容器内滚动、小圆角紧凑布局。数据层用 Muse 推送快照模式（空间运行时读不到 home 文件时），空数据拒绝、失败明确报错；每日约02:20刷新 cron。
4. 证据规矩：此后一切记忆写入/修改/删除的汇报必须给证据——每个变更文件的完整路径+行号+所写关键原句，删除给复查结果；只说「记好了」不算完成（skill 的 Evidence rule 同口径）。验收：调用空间 getOverview 实测返回真实文件数与钩子记录（不要只听建造者自测）；实测打开文件、全文检索、保存备份；把空间入口发我，并请我亲自点击验证界面手感（探针非主人身份进不了页面）。
```

建造空间时给建造者的补充数据要求：把真实文件清单（分组、路径、大小、修改时间）、两个钩子的启用状态/脚本路径/上次自动触发/上次正式扫描与结果（读日志核实，Asia/Shanghai）写进建造要求，明确「以本机实时读取为准，不要编造」。

---

## 6. 验收清单

- [ ] MEMORY.md 纯索引 <4000 字，审计脚本退出码 0，主题全部被路由。
- [ ] AGENTS.md 含分层核心规则与 side-chat-no-memory:v1 标记。
- [ ] `memory-management` skill 已安装到 `~/workspace/custom-skills/memory-management/SKILL.md` 且能被加载（空间唤醒派发引用此路径，未装则整理/审计协议不存在）。只建空间、未装 skill = 未部署完成。
- [ ] 全部钩子已注册并启用（旁聊清理、架构审计、每日更新检查，以及空间依赖的待推送检查、每日快照采集），dry-run 正常，日志有自动轮询与正式扫描记录，载荷不含记忆原文。钩子脚本文件存在于仓库不等于已注册启用，必须在平台钩子列表里实测到。
- [ ] 空间 getOverview 返回真实数据（文件数、审计、钩子时间与日志一致），非空、非误报成功；分类与该用户实际层一致，无空分类、无业务预设。
- [ ] 文件点击进详情、编辑保存回原文件且有备份、system_prompt 等记忆文本可编辑且标注可能被恢复、执行类脚本只读不可保存、密钥路径读写被拒；备份卡能列出真实备份，预览/恢复/删除/清空经确认后真实生效且列表刷新。
- [ ] 双搜索框同时生效且真过滤列表；正文命中标记与详情高亮定位正常。
- [ ] 弹窗对话：新建聊天、历史 2 行摘要、恢复对话、回复路径点击跳转、返回栈逐级返回；会话口径实测——同一对话框连发 3 次历史只 +1、统计按会话数、详情与恢复含全部 3 轮，新建聊天再发才再 +1；指代追问实测——先确立指代对象再发只含指代词的追问（含恢复旧会话后发送），回复应正确承接上文，证明派发带上下文而非只恢复 UI。
- [ ] 滚动都在容器内；左侧卡片层级清楚；无方形激活外框；详情默认只有编辑按钮，脏退出有确认。
- [ ] 每日刷新 cron 存在且启用；同步快照手动触发后快照时间更新。
- [ ] 三脚本已拷贝到 `~/workspace/memory-tools/` 且可运行：`find_duplicates.py`、`apply_write_queue.py`、`check_update.py`；写队列 flush 实测走脚本落盘并回传 receipt。
- [ ] 每日更新检查钩子 `memory-repo-update-check` 已注册启用并 dry-run 通过；空间「关于」卡片显示本地/远端版本与检查/拉取按钮，定时任务列表含该项；有更新只报告询问、永不自动拉取。
- [ ] 记忆写入汇报遵守证据规矩（文件路径+行号+关键原句，删除给复查结果）。
- [ ] 主人亲自打开空间逐项点击确认手感（探针/沙箱非主人身份无法代替）。

## 7. 已知坑（实测）

1. 空间运行时读不到 home 文件却报刷新成功 → 快照模式 + 空数据拒绝 + 接口实测。
2. 审计探针非主人身份只能看到隐私门禁页 → 界面手感必须主人实测，建造者自测不算数。
3. 历史卡片 line-clamp 被 block 类覆盖导致全文展示 → 内联 clamp + 文本硬截断 + 高度封顶三重保险。
4. 过滤只改标题不改列表 → 验收时真输入关键词看列表变化。
5. 整页滚动而非容器滚动 → 固定高度壳 + 列表区 overflow，逐页检查。
6. 跳转后返回列表断链 → 导航历史栈恢复视图/对话/搜索/滚动。
7. 规则只写进计划没落到执行层（钩子 prompt、审计脚本、AGENTS）→ 三处同步并在下一周期真跑验证。
8. 把某个用户的业务结构当通用方案照抄（人物管理、运营层、固定主题清单）→ 核心只保留逐层记忆，其余按新用户实际需求增减。
9. 授权正则否定词优先：`用户[^，。；]*授权` 会匹配「用户未授权」，否定词（未授权/没有授权/未经授权）必须最先检查并直接判未授权；状态文件字段进 Python 一律走 sys.argv 传参，禁止字符串拼接进 `python3 -c` 代码。
10. 历史/统计按每次发送计数、恢复只恢复单条 → 以 session_id 为基准建模：发送是会话下的轮次，历史与统计按会话，恢复恢复整段会话。
11. 只建空间就以为部署完成 → 仓库文件不会自安装：skill、钩子、审计脚本、AGENTS 规则都是独立部署步骤，空间建好只是四步之一；以 §6 清单为完成门，缺项只许报告「空间已建、方案未装完」。

---

*方案版本：通用分层记忆（L0–L3 核心 + 可选扩展）+ 记忆管理空间最终版，2026-12-25。*
### 空间源码与 skill 复用

仓库 `space/` 为记忆管理空间脱敏源码（个人示例、称呼、日期、时区已替换为通用值），`skills/memory-management/SKILL.md` 为配套 skill。复用步骤：1) 把 skill 复制到 `~/workspace/custom-skills/memory-management/SKILL.md`（空间 slug 在 skill 里是可配置占位，替换为自己空间的 slug）；2) 按本指南建分层文件与守则；3) 用 `space/` 源码建空间（改 slug、钩子时刻为自己的；时区口径固定 UTC 存储、Asia/Shanghai 展示），或按 §4 规格让 Muse 重建；4) 部署审计/清理/每日更新检查钩子与每日快照刷新；5) 把三脚本拷贝到 `~/workspace/memory-tools/`：`tools/find_duplicates.py`、`space/tools/apply_write_queue.py`、`tools/check_update.py`，逐个实测可运行；6) 确认空间「方案内置管理」的「关于」卡片（本地/远端版本+检查/拉取按钮）与定时任务列表含每日更新检查；7) 证据规矩生效：记忆写入汇报给文件路径+行号+关键原句。装好后任何聊天说整理/审计/记录/激活记忆都会先加载 skill 按协议执行。


## 构建可复现与工程化

- 依赖锁定：`space/bun.lock` 已随仓库提交（在 Muse 宿主机上 `cd space && bun install --lockfile-only` 生成）；换机/更新依赖后重新生成并同批提交。注意 lockfile 里 `@hatch/space-sdk` 一条记录的是宿主机绝对路径（见下），其余依赖版本由 lockfile 锁定。
- `@hatch/space-sdk` 绝对路径依赖：`space/package.json` 里是 `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`，只在 Muse 宿主机上存在，公开 CI 与他人机器上装不上。替换办法（二选一，不要把大文件擅自 vendor 进仓库前先确认体积与授权）：①vendored——把 tarball 放到仓库内如 `space/vendor/space-sdk.tgz`，依赖改相对路径 `file:./vendor/space-sdk.tgz`，并在 CI 恢复真实 install/typecheck/build；②相对路径指向本机 SDK 拷贝——把 tarball 拷到克隆旁固定位置，依赖改 `file:../space-sdk.tgz` 之类相对路径。改完重跑 `bun install --lockfile-only` 更新 lockfile。
- 常用脚本（`space/package.json`）：`bun run typecheck` = 对 client 与 server 两套 tsconfig 跑 `tsc --noEmit`（只查类型不产出）；`bun run build` = 构建 server actions + client；`bun run test` = `bun test tests/`（独立逻辑单测，不 import 服务端模块）。
- CI：`.github/workflows/ci.yml` 跑 Python unittest（`space/tests`，无 py 测试时跳过并明示）、 shipped Python 工具语法检查、TS 单测；install/typecheck/build 在 SDK tarball 不可用的环境里容错跳过并打 warning（不是假绿），宿主机或 vendored 后自动真跑。
- 已提交的构建产物已取消跟踪：`.tsbuildinfo.*` 用 `git rm --cached` 只取消跟踪不删本地文件，根 `.gitignore` 覆盖 `node_modules/`、`.bun-cache/`、`dist/`、`*.tsbuildinfo`；`space/server/.generated/` 是构建生成物（可重建）已入 `.gitignore`，但存量文件仍被 git 跟踪，待构建流水线能在 CI 重建后再 `git rm --cached` 取消跟踪。
- `space/client/src/App.tsx` 体量拆分评估（后置，不强拆）：单文件约 6300 行，含面板/详情/备份/白名单/弹窗等全部视图与大量共享状态（导航栈、热合并、写队列补丁）。强拆需先抽共享 hooks 与类型、逐视图迁移并逐项回归移动端与热更新行为，风险与收益不成比例；结论是后置——待下一次大改 UI 时按视图分文件（panel/detail/backup/whitelist/dialog）顺带拆，本轮只做小改（flush 去重、只读口径文案）。

## 性能与 token 优化

- 定时检查一律纯脚本钩子，空静默零AI，有事才唤醒；禁止AI定时轮询。
- 每日快照脚本采集、增量导入（contentHash只传变化文件），大文件分页懒加载。
- skill分级读取：小任务只读路由+目标主题；整理先哈希只读变化文件。
- 限制文案扫描索引缓存；备份每源留5份/30天；钩子日志轮转500行；待推送镜像时间戳自愈。
- 规则单一真相源在架构规范，skill与指南只引用不复述。

- 唤醒AI入口盘点：定时与事件触发全部列出，脚本能做的（白名单同步、文件增删、计数）绝不唤醒AI、不刷新页面。

- 任务停止与超时：执行中任务可单个/全部停止，超10分钟未回写自动标记超时失败，迟到回写拒绝。

- 重复检查先跑 tools/find_duplicates.py 脚本候选，AI只确认合并。
- 编辑/白名单原地更新不刷新；文件删除二次确认先备份；图片路径可点击预览。

- 热更新：文件变更原地补丁，不整页重拉/不改路由；离开页面才后台获取合并。文件详情默认预览，预览编辑双态命中高亮。

- 写队列：空间服务端是隔离沙箱非真实home，写操作入队、离开空间统一批量落盘真实home；操作期间热更新不刷新。

- 落盘脚本：队列生成自包含脚本，Muse只运行不读内容，逐项JSON回执。任务记录可展开详情。

- 落盘冲突三方合并：不重叠自动合并，重叠停为冲突待处理给差异选择，禁止反复重试。

- 系统提示词与安全分类：平台内部文件纳入扫描盘点只读，限制扫描覆盖。
