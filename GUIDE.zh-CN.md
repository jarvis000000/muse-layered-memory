# Muse 通用分层记忆方案

> 用途：把这份文件交给任何一位用户的 Muse，它就能为该用户部署一套通用的分层记忆系统：逐层记忆、纯索引 `MEMORY.md`、旁聊默认不记忆与每日清理、每日记忆审计、面板型「记忆管理」空间。
> 本方案不预设任何业务：不要求人物管理、不要求运营/客户系统、不要求特定工具。核心只有一件事——**逐层记忆**：越常驻的越小、越靠上，越详细的越靠下、按需打开。人物页、项目工作区等只是可选扩展，有才建、没有不建。
> 来源：在真实环境中建成并逐项实测的方案，已去除个人业务特例，泛化为通用版。本文不含任何人的记忆内容。

---

## 0. 总览：一句话架构

```text
L0 身份与守则（自动注入）   ~/IDENTITY.md  ~/USER.md  ~/SOUL.md  ~/AGENTS.md  ~/TOOLS.md
L1 路由索引（自动注入）     ~/MEMORY.md        ← 只写「什么场景打开哪个文件」，不存正文
L2 主题详细（按需打开）     ~/memory/topics/<slug>.md   ← 一主题一文件，相关内容合并
L3 每日流水（搜索召回）     ~/memory/YYYY-MM-DD.md

可选扩展（有需求才建，不是方案的一部分）：
  人物/群组页  ~/memory/people/  ~/memory/groups/
  项目工作区   ~/workspace/...（任务文件、数据表、脚本状态，属于工作文件而非记忆层）

守卫层（纯脚本，零 AI 静默；全部时刻均为 Asia/Shanghai，存储统一 UTC、展示统一 Asia/Shanghai）：
  钩子 side-chat-memory-daily-cleanup   每小时轮询，每天 00:30 后正式扫一次
  钩子 memory-architecture-audit        每小时轮询，每天 01:10 后正式扫一次
  钩子 memory-pending-push-watch        每分钟只读待推送镜像（count/ids + updatedAt 陈旧判定），有待推送才唤醒
  钩子 memory-snapshot-daily            每小时轮询，每小时采集快照（维护每日 02:20 后） + 备份保留（opt-in 默认关，只报告）+ 日志轮转
  钩子 memory-repo-update-check         每小时轮询，每天首次轮询正式查一次更新（见 §3.4）
  工具 ~/workspace/memory-tools/ 下七脚本（见 §3.5）

管理层：
  「记忆管理」空间（全栈 web artifact）  面板型文件管理 + 弹窗唤醒 Muse + 定时任务管理 + 「关于」更新卡片
  进空间即最新：每小时脚本兜底采集 + 每分钟指纹检测、变化纯脚本采集更新快照文件（不唤醒 AI）+ 打开时快照 >30 分钟自动同步（只映射导入已采集文件，失败唤醒推送兜底）；无变化不采集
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
| L0 身份与守则 | `~/IDENTITY.md`、`~/USER.md`、`~/SOUL.md`、`~/AGENTS.md`、`~/TOOLS.md` | 是 | 助手身份、用户称呼、长期规则、记忆核心规则 | 事件流水、状态快照 |
| L1 路由索引 | `~/MEMORY.md` | 是 | 场景 → 文件 的路由表 | 记忆正文、摘要、状态快照、事实 |
| L2 主题详细 | `~/memory/topics/<slug>.md` | 否，按需打开 | 某主题的规则细节、当前状态、历史、文件入口 | 与主题无关的内容 |
| L3 每日流水 | `~/memory/YYYY-MM-DD.md` | 否，搜索召回 | 当天事件、来源、授权标记 | 已提炼进 L2 的长篇重复 |

判断一条记忆放哪层，只问两个问题：**每次对话都要知道吗？**（是→L0/L1 路由）**是长期主题还是当天事件？**（主题→L2，事件→L3）。越往上越小、越稳定；越往下越详细、越易变。

### 1.2 可选扩展（按需，不预设）

- **人物/群组页**：用户确实需要长期记住具体的人/群时才建 `~/memory/people/`、`~/memory/groups/`，一人一页 + INDEX.md，并在 L1 加一条路由（只路由 INDEX.md，不路由单页）。没有这个需求就不要建空目录凑层数。
- **素材库详情**：提示词/素材条目详情放 `~/memory/materials/<id>.md`（详情层），由素材库主题文件（L2 索引）按标签/条目路由；L1 只路由到素材库索引，**不得把每个素材详情再单独索引进 MEMORY.md**。新增素材：详情进 `materials/`、素材库索引加一行带标签，MEMORY.md 不动。
- **项目工作区文件**：任务数据、表格、脚本状态放 `~/workspace/`，它们是工作文件不是记忆；L2 主题文件只记入口与口径，行动前读工作区最新文件，不凭记忆快照。
- **派生文件**（如 alignment synthesis）：不是事实源，只作行为校准；与 L1/L2 冲突时以更新、更接近来源的记录为准。
- **夸奖记忆**（opt-in，默认关，§1.9）：开关状态文件 `~/workspace/memory-tools/praise-memory.json`（不存在即关，部署不创建）；用户开启后，明确夸奖才记入 L2 主题文件 `~/memory/topics/praise-memory.md` 并在 L1 路由，首次写入时建文件+路由。没开启就不建文件、不记录。

### 1.3 MEMORY.md 纯索引规范（核心）

- 只写「什么场景使用/打开哪个记忆文件」，**不写记忆正文、摘要或状态快照**。
- 按场景分组的路由表：`| 场景 | 打开文件 |`，路径用 `~/memory/topics/<slug>.md` 全路径。
- 每个 L2 主题文件必须在索引中至少出现一次；新增主题文件必须同批加路由行。
- **逐层加载、不重复索引**：MEMORY.md 只路由到主题/索引文件；索引类主题（素材库、人物/群组 INDEX）内部按标签/条目路由到详情文件；详情文件（`~/memory/materials/*.md`、people/groups 单页）不得再单独出现在 MEMORY.md 路由中，同一文件不得被 MEMORY.md 重复路由。审计脚本对此告警。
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
2. 场景命中时**先打开对应 L2 再行动**，不凭索引猜细节；L2 是索引类主题时先在索引内按标签/条目搜索，只打开命中的详情文件，逐层加载、不全量加载详情层。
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

### 1.9 夸奖记忆（opt-in，默认关）

开关在空间 About 卡（默认关，经写队列落盘到状态文件后才生效）；记录靠 AGENTS 核心规则（§2.2）+ memory-management skill 执行。

- **开关默认关**：状态文件 `~/workspace/memory-tools/praise-memory.json` 是唯一生效状态源（空间开关只是期望状态，经写队列落盘到该文件后才对 Muse 生效，待落盘期间仍按旧文件执行）；文件不存在、或 `enabled` 不为 `true`，即为关。部署不预建该文件；用户在空间开启/关闭后由写队列原子写 `{"version": 1, "enabled": true|false, "updatedAt": "<ISO8601>"}`（关闭也会写 `enabled=false`）。聊天里要求开关时引导用空间 About 开关，不直接改该文件，避免双源不一致。空间对账显示：期望状态与 `settingId` 单键原子持久化、写队列 op 携带同一 `settingId`；`getPraiseMemorySetting` 返回 `desiredEnabled` + `pendingFlush`/`pendingStatus`（期望与队列行对账）；只有 done op 的 settingId+enabled 与期望一致才显示「期望：开/关（已生效）」（从未切换的默认关除外），pending/flushing 显示待落盘（轮询等待，无重试按钮），failed/enqueue-failed/unconfirmed 显示落盘失败/入队失败/未确认并提供「重试同步」；旧版裸 "1"/"0" 期望状态首次读取时自动迁移（补 settingId 并同状态入队同步）；「已生效」只证明 done 时刻写入，落盘后手动改本机文件空间无法识别（审计只校验形状），读取失败显示「状态未知」，轮询只在 pending/flushing 且有上限；禁止只显示当前开/关、禁止凭无队列行推断已生效。
- **开启后记录**：用户明确夸奖/表扬时，把被夸的内容、被夸的做法、场景、用户原话、日期记入 `~/memory/topics/praise-memory.md`；首次写入时同批创建该文件，并在 `~/MEMORY.md` 加且只加一条路由行（如「夸奖记忆：被夸做法，同类任务先读 | `~/memory/topics/praise-memory.md`」）。
- **只记被夸部分**：不夸大、不延伸成用户没夸过的结论；客套寒暄（道谢、问候、例行礼貌）不算夸奖，不记。
- **旁聊**：旁聊里的夸奖只有用户明确授权命名该内容才记；旁聊默认不记忆不变，开关开启本身不构成旁聊授权。
- **使用**：做同类任务前先经 MEMORY.md 路由打开夸奖记忆记录，照被夸的做法做；与用户当次明确要求冲突时以当次要求为准（§1.7）。
- **写入汇报**：走证据流水 + 导航卡（§1.5、§2.2 证据规则）：证据经 `evidence_log.py append` 入本对话流水并附一张 `memory.item` 导航卡，正文只留结论。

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
| 本地工具备注（设备昵称、主机别名等） | `~/TOOLS.md` |

## <按用户实际主题分组，如：生活与偏好 / 工作与项目 / 工具与自动化>

| 场景 | 打开文件 |
|---|---|
| <场景描述> | `~/memory/topics/<slug>.md` |

## 记忆系统本身

| 场景 | 打开文件 |
|---|---|
| 记忆架构规范、写入/读取流程、审计规则、记忆管理空间（空间一节） | `~/memory/topics/memory-architecture.md` |
| 旁聊默认不记忆：钩子机制与清理历史 | `~/memory/topics/side-chat-no-memory.md` |
| 每日流水（当天事件与来源） | `~/memory/YYYY-MM-DD.md`（按日期打开） |
```

注意上表每个文件只出现一次：记忆管理空间不单独再路由一行，它是 `memory-architecture.md` 的一节——同一文件在 MEMORY.md 路由两次会被审计告警（§1.3）。模板来源：本节即唯一模板原文，仓库里没有单独的 MEMORY.md 模板文件，部署时从这里复制后按用户实际主题增删分组，不要从某个已部署用户的 MEMORY.md 照抄分组。

### 2.2 写入 ~/AGENTS.md 的核心规则（英文原文，可直接粘贴）

部署/更新合并时逐条 diff 本模板与已部署 `~/AGENTS.md`，不要只看标题/标记在不在：逐层加载（layered loading）、夸奖记忆（praise memory，状态文件为唯一生效源）、审计条（audit，含部署健康与 fail-closed 干净判定）是最常漂移的三条，缺哪条补哪条（改前备份、经用户同意合并，不整文件覆盖）。

```markdown
## Memory architecture — layered memory, index-only MEMORY.md

Full design: `~/memory/topics/memory-architecture.md` — open it before changing memory structure, write rules, or audit rules. Core rules:

- Layered memory: L0 identity/rules (`IDENTITY.md`/`USER.md`/`SOUL.md`/`AGENTS.md`/`TOOLS.md`), L1 routing index (`~/MEMORY.md`, injected), L2 topic detail (`~/memory/topics/<slug>.md`, opened on trigger), L3 daily log (`~/memory/YYYY-MM-DD.md`). Optional extensions only when the user actually needs them (people/group pages, project workspace files); do not create empty layers.
- `MEMORY.md` is a routing index only: it states which scenario opens which file, and holds no memory content, summaries, status snapshots, or facts. Related content is merged into one topic file per theme. Every L2 topic file must be routed from `MEMORY.md` at least once; new topic files get a routing row in the same change.
- Layered loading, no duplicate indexing: `MEMORY.md` routes only to topic/index files. Index topics (material library, people/groups INDEX) route internally by tag/entry to detail files (`~/memory/materials/<id>.md`, people/group pages); detail files must never be routed from `MEMORY.md` directly, and no file is routed twice. Load layer by layer: MEMORY route → search the index by tag → open only the matching detail, never bulk-load the detail layer. New material: detail into `materials/`, one tagged row in the library index, `MEMORY.md` untouched.
- Write detail into the topic file first; touch `MEMORY.md` only when routing changes. Read back and verify references before telling the user something is remembered; memory write/edit/delete reports: main reply keeps only the conclusion; evidence (each changed file's full path, line number, key sentence; deletions: re-check result) goes via `evidence_log.py append` into the per-chat log plus ONE `memory.item` navigation card — never inline the evidence list in the reply (card toggle off in evidence-card.json = one-line brief, still append). Never just say "记好了". Update existing entries instead of duplicating; dated snapshots older than 7 days get re-verified before acting.
- HARD RULE — load the skill first: before ANY memory work (write/edit/delete/organize/audit/evidence report), you MUST load the memory-management skill (`~/workspace/custom-skills/memory-management/SKILL.md`) and follow its scheme; without loading it, do not start. AGENTS summaries never substitute for the skill.
- Evidence presentation (navigation card): the reply body keeps only the conclusion; evidence is appended via `python3 ~/workspace/memory-tools/evidence_log.py append --chat-id <this chat id> --chat-title "<chat title>" --request "<user request>" --evidence "<full path:line — key sentence>"` to the per-chat log `~/memory/evidence-<chat-id first 8>.md` (newest section on top), and the report attaches ONE native navigation card (`ui.create_navigation_widget`, target `memory.item`, path = evidence file without `~/`, title 「记忆证据（N 条）」). Before reporting, read `~/workspace/memory-tools/evidence-card.json`: `enabled=true` or file missing = append + navigation card; `enabled=false` = one-line brief evidence (still append). No HTML iframe foldable cards, no Markdown `<details>` for evidence.
- Duplicate/conflict gate on record & activation: before writing a new memory entry, and when activating/opening memory for a task, check the target topic file and related routed files for duplicates and conflicts (same fact stated twice, contradictory values/rules, or an entry conflicting with the user's current explicit requirement). Semantic duplicates/conflicts cannot be found by static scanning; they surface only when memory is loaded/activated, so this gate lives in the agent rules, not a script. If a clear duplicate or conflict is found, do not silently add or act on it: show the user the conflicting entries (file/line) and ask; only after the user allows it, delete/merge the duplicate or superseded entry (backup first, update in place, keep one canonical entry). If the user declines, keep both and note the conflict. The restriction-copy whitelist only excludes entries from scans; it never exempts an entry from this gate — a whitelisted entry that duplicates/conflicts on activation is still shown to the user and, with permission, deleted/merged like any other, and once modified or deleted it leaves the whitelist (stale whitelist hashes are pruned, not kept).
- When a routing row's scenario matches the current task, open that file before acting; never make detail decisions from the index alone.
- Side-chat authorization rules still govern every layer; secrets never enter any memory layer.
- Praise memory (opt-in, OFF by default): state file `~/workspace/memory-tools/praise-memory.json` is the single effective source (the space toggle is desired state only, effective once flushed to that file; until then the old file governs); missing file or `enabled` not `true` means off — deployment never pre-creates it; toggling in the space atomically writes `{"version":1,"enabled":true|false,"updatedAt":"<ISO8601>"}` via the write queue (OFF also writes `enabled=false`). Chat requests to toggle go through the space switch, never direct file edits. When on and the user explicitly praises something, record only the praised part — what was praised, the practice, the scenario, the user's verbatim words, and the date — in `~/memory/topics/praise-memory.md`, creating that file and its single `MEMORY.md` routing row on first write; never inflate it, and polite small talk is not praise. Praise in a side chat is recorded only with the user's explicit named authorization (side-chat no-memory default unchanged). Before a similar task, read the record and follow the praised practice. Writes follow the evidence rule (evidence log + navigation card).
- Audit with `~/workspace/memory-tools/memory_audit.py` (script-only): index size/content leakage, broken references, unrouted topic files, index/directory mismatch, detail-layer files routed from `MEMORY.md`, duplicate routing, plus deployment health (five hook definitions present/enabled, deployed-vs-repo byte hash + mode 444, snapshot freshness/permissions, whitelist/pending-push/praise-memory shape, skill slug-normalized compare). Exit 0 with an OK line and zero warnings is the only clean verdict (fail-closed); exit 1 is warnings, exit 2 + DEGRADED is incomplete verification, never clean. The memory management space mirrors this structure for click-to-open/edit, wake-Muse actions, and memory cleanup/audit task trigger records.
```

### 2.3 旁聊默认不记忆规则（写入 ~/AGENTS.md，标记 side-chat-no-memory:v1）

下面是可整段粘贴进 `~/AGENTS.md` 的原文（标记字符串 `side-chat-no-memory:v1` 必须保留，清理脚本靠它检测规则是否丢失；粘贴前备份 AGENTS.md、经用户同意合并，不整文件覆盖）：

```markdown
## Side chats: no memory by default + daily cleanup (side-chat-no-memory:v1)

- All personal side chats are no-memory by default: do not write side-chat content into `~/MEMORY.md`, `~/memory/*.md` (daily), `~/memory/topics/`, `~/USER.md`, proactivity preferences, or any cross-chat memory (optional extension layers included). The user does not need to declare this in each side chat.
- Sole exception: content the user explicitly authorizes by name in that side chat (or in the main chat for specific content). Authorization covers only the named scope; it does not cross side chats and does not extend to later content. Silence or ambiguity is not authorization.
- A side chat task's own working files (deliverables, scripts, task state) may be created, but they are not memory and must not be read back in other chats as remembered facts.
- Do not announce this rule at the start of each side chat; apply it silently and confirm only when asked.
- Daily backstop: hook `side-chat-memory-daily-cleanup` scans by script only for suspected unauthorized side-chat memory and wakes Muse only when there are candidates; reports carry counts and file locations only, never the cleaned content.
- Stop condition: when the user says stop, remove this section, disable/remove the hook, update the automation management page, and confirm.
```

### 2.4 主题文件模板（L2，来源 §1.4）

仓库里没有单独的主题模板文件；唯一来源是 §1.4 规范，部署时复制下面骨架、按主题删节（五节按需省略），不要照抄别人的主题清单或内容：

```markdown
# <主题名>

> 打开触发：<什么场景打开本文件>。最近整理：<YYYY-MM-DD>。索引：`~/MEMORY.md`「<分组>」路由到本文件。

## 当前状态
<只留最新版，整段替换；易变数据带核实日期>

## 规则与偏好
- <规则>（来源：<YYYY-MM-DD> 用户明确要求/实测）

## 历史记录
- <YYYY-MM-DD> <事件；纠正加更正说明，不删痕迹>

## 文件与入口
- <工作区文件/脚本/空间入口；行动前读最新文件，不凭本节快照>

## 待核实
- <未证实项，标明缺什么证据>
```

新建主题文件的同批动作：文件落 `~/memory/topics/<slug>.md` + MEMORY.md 加且只加一条路由行（§1.3）；从旧 MEMORY.md 迁出的原文逐字保留在该文件「原始完整记录」节。

## 3. 定时任务与脚本（原文）

共 5 个钩子，全部纯脚本、干净时静默零 AI、有异常才唤醒 Muse，时刻全部 Asia/Shanghai：旁聊清理（每小时轮询、00:30 后正式扫）、架构审计（每小时轮询、01:10 后正式扫）、待推送检查（每分钟只读镜像）、快照采集与每日维护（每小时正式采集、维护 02:20 后每日一次；采集失败仍跑维护、保留失败仍跑日志轮转，错误合并报告）、仓库更新检查（每小时轮询、每天首次轮询正式查，§3.4）。钩子脚本以仓库 `space/hooks/*.sh` 为唯一原文，部署时整文件复制到 `~/hooks/scripts/` 并 `chmod 444` 只读（平台以 bash 运行、不需执行位；444 是防旧快照批量回写的硬封堵），再注册启用，不要从本指南的节选/旧版片段拼脚本；本节只写契约与要点，脚本与本文冲突时以仓库脚本为准并同批修本文。钩子运行时由平台注入 `$HATCH_HOOK_RUNTIME`，脚本必须以 `silent "原因" '{json}'` 或 `wake "原因" '{json}'` 结尾；状态存 `$HATCH_HOOK_STATE_DIR`；`HATCH_HOOK_DRY_RUN=1` 为手动测试（dry-run 只验证、不写状态/不唤醒的口径以各脚本为准）。依赖缺失（date/jq/python3；更新检查无 git 时回退 GitHub API，git 不是钩子依赖）不静默：记录并唤醒报告缺哪个工具。五钩子统一 wake 记账：平台 wake()/silent() 成功即退出进程（成功后代码不执行），last-wake/last-scan/notified 等抑制状态在 wake 前预置、由 EXIT trap 在 wake 发出时写入；wake 返回失败则解除预置、只记日志、下轮重试，绝不先记账把提醒吞掉；状态写失败同样记日志不静默。

### 3.1 审计程序 ~/workspace/memory-tools/memory_audit.py

原文在仓库 `tools/memory_audit.py`（唯一原文，整文件部署到 `~/workspace/memory-tools/memory_audit.py`，不要从指南节选拼）。检查分两组：①架构：MEMORY.md 体量（>4000 字告警）、正文泄漏行（非路由的长散文行）、引用路径存在、每个主题文件至少被路由一次、路由集合与 topics 目录一致、索引中引用到的 L0/可选层文件存在（人物/群组索引仅在索引引用时才检查）；②部署健康：5 个钩子定义文件存在且可解析（`~/hooks/definitions/<id>.json`；enabled=false 是用户合法停用、只记 note 不告警，enabled 缺失/非布尔才告警）、私有目录（memory-tools/backups/守卫目录）权限恰为 700（创建方即 700：钩子 mkdir -m 700、apply/evidence_log 私有目录创建，不事后告警新部署）、部署脚本/钩子/skill 与仓库版 sha256 一致（仓库路径 `$MEMORY_REPO_DIR`，默认 `~/workspace/muse-layered-memory`；仓库缺失时跳过并注明，不假装通过）、快照新鲜度（`memory-snapshot.json` 的 `capturedAt` 在 26 小时内）与权限（须 600，组/其他可读告警——快照含记忆全文）；部署 skill 与仓库版比对先做 slug 归一化（仓库版唯一一处 `<your-space-slug>` 占位与部署版真实 slug 视为一致，其余漂移仍告警）、`restriction-whitelist.json` 存在且可解析、`pending-push.json` 可解析、`praise-memory.json` 缺失只记 note（默认关）、存在则须 version=1 + 布尔 enabled，形状不对/不可解析告警。退出码 0 且含 OK 行且告警 0 已验证干净（钩子 fail-closed：退出 0 无 OK 行/空输出按执行失败处理、绝不记干净）、1 有告警（每条 `- ...` 一行）、2 降级（无告警但验证不完整，如无克隆仅跳过部署哈希比对；不阻塞部署，但明确不算通过、不算干净）。`--repo` 相对路径与 `~/...` 一律按 `--home` 解析（不按当前工作目录，`~user/...` 不展开、按 home 下相对路径）；版本戳只认非符号链接父目录下的单链接普通文件（符号链接/硬链接/FIFO/目录/超 64KB 一律不 open、不跟随，读后复核 inode）：空间/collector/apply/审计做 repoDir 解析时视为无戳、回退默认克隆路径；但自愈钩子对「存在但损坏」的版本戳（解析失败、非 JSON 对象、符号链接、非普通文件或超限）口径不同——阻断内容自愈覆盖（fail-closed，因部署版本无法证明，只允许 mode-only 444 修复），只有版本戳真正不存在（戳前部署）才允许内容自愈。修复办法是按 §5/§8 把版本戳重写为普通文件（或删除损坏戳），自愈才恢复。

### 3.2 钩子一：旁聊每日清理 side-chat-memory-daily-cleanup

- 触发：每小时轮询（poll_interval_secs=3600），每天 00:30（Asia/Shanghai）后首轮正式扫一次，当天已扫则静默跳过。
- 扫描范围：`~/MEMORY.md` 与 `~/memory/**/*.md` 中含「旁聊/side chat」标记的新条目（证据流水 `~/memory/evidence-*.md` 永不扫描、不入候选也不入基线）。**行内授权字样不再直接放行**：条目保留只认两处登记——与空间共用的白名单文件 `~/workspace/memory-tools/restriction-whitelist.json`（空间白名单增删经写队列同步完整行 hash（cyrb53，见下），清理钩子每次扫描读该文件并按同一算法复算）与已授权哈希 `authorized-hashes.txt`；行内写了「用户授权/已确认」但未登记的一律作候选唤醒核实（部署前已有条目首扫做基线、不回溯删除；已登记哈希不重复唤醒）；`~/side-chats/**/MEMORY.md` 与 `~/side-chats/**/memory/**/*.md` 新建/变更；`~/AGENTS.md` 中 `side-chat-no-memory:v1` 规则节是否还在。
- 载荷只含类型/文件/行号/哈希，**绝不含记忆原文**。
- 相关文件：脚本 `~/hooks/scripts/side-chat-memory-daily-cleanup.sh`；说明 `~/workspace/side-chat-memory-guard/README.md`；授权哈希 `~/workspace/side-chat-memory-guard/authorized-hashes.txt`；日志 `~/hooks/logs/side-chat-memory-daily-cleanup.jsonl`。
- 唤醒后 Muse 的处理指令（钩子 prompt 要点）：逐候选打开文件行与上下文，能定位原旁聊用 chat.read_messages 核实授权原话，查不到明确授权即未授权并删除整条（不复制内容到报告/日志/记忆）；已授权保留并把哈希追加到 authorized-hashes.txt；side_chat_memory_file 未授权删除内容；rule_missing 按 README 恢复规则节并回读验证；报告只写数量与文件位置，全已授权也简短报一句。

脚本原文：仓库 `space/hooks/side-chat-memory-daily-cleanup.sh`（整文件部署，勿抄旧版片段）。其契约要点：行内授权字样不放行；白名单命中按与空间服务端完全一致的算法判定——cyrb53 双种子、输入为 `~/<相对路径>\n<空白折叠后的完整行文本>`（UTF-16 code units），snippet 为完整未截断行文本、仅作归一化比对与展示（截断 snippet 只作前缀兼容）；白名单排除数计入每条日志载荷（`excluded_whitelist`）。授权哈希、基线与白名单三处登记任一命中才排除；候选载荷只含类型/文件/行号/哈希。毒化容错：单个文件不可读/超 8MiB/非普通文件（FIFO 等）/符号链接越界、白名单或哈希表损坏超限，只把该文件记为 `scan_error` 候选、其余照常扫，整扫失败（超时/崩溃）每日至多唤醒一次且不记已扫；dry-run 候选走 stdout、不写状态目录/候选文件/基线/扫描日；有候选时唤醒成功后才记当天已扫，唤醒失败下轮重试不吞。

守卫说明 `~/workspace/side-chat-memory-guard/README.md` 原文（**口径以本节模板为准**：已部署的守卫 README 须随每次部署/更新整份刷新为本节现行原文并回读核对，旧口径不得残留；审计与 bootstrap 目前只查守卫目录/文件存在与权限类事项、**不查守卫 README 内容**，审计通过或 bootstrap 待办清零都不能代替这一步刷新核对）：

```markdown
# 旁聊默认不记忆 + 每日清理

- 部署：用户明确授权后部署，长期有效，直到用户叫停。
- 规则本体：`~/AGENTS.md` 的 “Side chats: no memory by default + daily cleanup (side-chat-no-memory:v1)” 一节。
- 每日清理：钩子 `side-chat-memory-daily-cleanup`，每小时纯脚本轮询、每天只正式扫一次（00:30 Asia/Shanghai 后首轮），无异常静默零 AI；发现疑似未授权的旁聊来源记忆条目、旁聊记忆文件、规则丢失或 scan_error（文件不可读/超限/非普通文件被毒化容错跳过）才唤醒 Muse 核实清理；唤醒成功后才记当天已扫，唤醒失败下轮重试。
- 扫描范围：`~/MEMORY.md`、`~/memory/**/*.md` 中含旁聊标记且未在限制白名单（`~/workspace/memory-tools/restriction-whitelist.json`，cyrb53 完整行 hash）/授权哈希/基线登记的新条目（行内授权字样不算登记；部署前已有条目已做基线，不回溯删除），以及 `~/side-chats/**/MEMORY.md`、`~/side-chats/**/memory/**/*.md` 的新建/变更。证据流水 `~/memory/evidence-*.md` 永不扫描；超 7 天证据流水由本钩子纯脚本删除。
- 清理报告只记数量与文件位置，不复制被清理内容。dry-run 只验证、不写任何状态。
- 叫停方式：用户说停后，删除 AGENTS.md 该节、停用/移除钩子、同步自动化任务管理页面与跟踪项。
```

### 3.3 钩子二：记忆架构审计 memory-architecture-audit

- 触发：每小时轮询，每天 01:10（Asia/Shanghai）后正式扫一次，跑 §3.1 审计程序。
- 干净静默；有告警且为新/变化告警才唤醒（同一告警 7 天内不重复提醒）；载荷只含告警类型与位置，不含记忆原文。
- 唤醒后 Muse 处理要点：先重跑审计复核；机械问题（索引缺失、路径写错）可直接修并回读验证；拆分长条目/移动内容不擅自删改，先向用户汇报告警、影响与修复方案等确认；汇报只说类型、数量、位置。

脚本原文：仓库 `space/hooks/memory-architecture-audit.sh`（整文件部署）。契约要点：审计退出码 0 且含 OK 行且告警 0=已验证干净（fail-closed）、1 且带 `- ...` 告警行=有告警、2 且带 `DEGRADED:` 行=降级（无告警但验证不完整，如无克隆仅跳过部署哈希比对，不算通过；钩子记录 degraded、不写干净，无克隆是默认常态故静默不唤醒）；其余（退出码 ≥3、退出 2 无 DEGRADED 行、退出 1 无告警行、退出 0 无 OK 行、审计脚本缺失、输出含「错误:」）一律是执行失败，与告警分开报告唤醒，不许把脚本坏了报成「有告警」或静默。

### 3.4 每日更新检查 memory-repo-update-check（第 5 个钩子）— 简化模型：只比对不同

更新模型只有一条判定：**本地与远端是否不同**。不做祖先/分叉判定，不分维护者/普通模式，空间内没有两步确认拉取、没有 archive 部署派发。不同即「有更新」，用户在空间点「复制更新提示词」粘贴到主聊天后，由 Muse 在主聊天按 §8 拉取/合并并保证本地修改不变。

- 程序：仓库 `tools/check_update.py`，部署时拷贝到 `~/workspace/memory-tools/check_update.py`；纯脚本零 AI。有本地克隆时比本地 `HEAD` 与远端 `main`（`git ls-remote` 取新鲜远端 SHA，不 fetch、不读可能过期的 `origin/main`）；无克隆时比版本戳 `~/workspace/memory-tools/scheme-version.json` 的 `commit` 与远端 `main`。相同（或短 SHA 前缀匹配）= 已是最新；不同 = `update_available=true`（本地领先、已合并、历史分叉都只是「不同」，统一显示有更新，由主聊天更新时 merge 保本地改动）；远端不可达/无网络 = `inconclusive=true`（无法判定，不是「有更新」也不是「已是最新」，汇报必须明说原因）；无克隆且无版本戳 = `needs_deploy_stamp=true`（提示按 §5 第 0 步写戳，不误报更新）。输出永远是一行 JSON、绝不 traceback；所有 git 子进程带 `GIT_TERMINAL_PROMPT=0`；`diverged`/`needs_clone` 字段仅为兼容旧消费者保留、恒为 `false`。
- 版本戳规范格式（脚本与空间派发同字段，跨端契约测试钉住）：`{"version":1,"commit":"<远端 SHA>","deployedAt":"<ISO8601>","source":"archive"|"clone","repoDir":"<归档解压目录；归档部署必填，克隆可省略>"}`。`version` 必须是严格整数 1（布尔 `true` 不放行）；`commit` 是本次部署源码的 SHA（归档=远端 SHA，克隆=HEAD），`deployedAt` 带时区的 ISO8601，`source` 只能是 `archive`/`clone` 字面值，`repoDir` 归档必填、克隆可省略或写克隆路径；版本戳原子写、普通文件（非符号链接/FIFO、≤64 KiB），写完回读校验。旧格式兼容读取并归一化：`{"version":"<SHA>","deployedAt":...,"mode":"maintainer"|"normal"}`（maintainer→`source:"clone"`，其余→`"archive"`）与 `{"repo":...,"version":...,"commitSha":"<SHA>",...}`；迁移方式是下次部署/更新时按规范格式原子重写，不需手工改。部署时（§5 第 0 步）就写戳，之后每次主聊天更新成功都重写。
- **版本戳三方对账（戳 commit / 克隆 HEAD / 远端 main）**：三者不是同一个量，不要混报。归档部署：戳 commit = 部署来源 SHA，远端与之不同 = 有更新（正常状态，不是戳坏了）。克隆部署：戳 commit 应等于部署那一刻的 HEAD；此后克隆 HEAD 前进（本地提交/merge）而未重新部署、未重写戳，戳就会落后于 HEAD，此时已部署文件可能已与 HEAD 一致（审计哈希比对为准）而戳仍是旧值。**三方全不同时禁止只把戳改写成 HEAD 或远端 SHA 凑一致**——先核已部署文件实际与哪份源码一致（审计部署哈希 vs `repoDir`/克隆 HEAD）、备份，再从选定源码增量部署，最后把戳原子重写为实际部署的 commit 并复跑 `check_update.py`。注意各检查的覆盖面：审计对版本戳**只验形状**（`version` 为整数 1、`commit` 为 7–64 位 hex、`deployedAt` 带时区、`source` 为 archive/clone、archive 带 `repoDir`），不比对戳 commit 与 HEAD/远端是否一致，审计退出 0 不证明三方一致；`check_update.py` 有克隆时只比 HEAD 与远端（戳仅随结果带出、不参与判定），无克隆时只比戳与远端；bootstrap 只报戳是否存在/合格式。三方是否一致须按本条人工对账并在汇报中分开写三个值。
- 钩子 `memory-repo-update-check`（仓库 `space/hooks/memory-repo-update-check.sh`）：每小时轮询、每天（Asia/Shanghai）首次轮询正式查一次；相同或无法判定静默（无法判定记入状态，当天不每小时重试）；不同按远端 SHA 只唤醒一次报告「有更新」（引导去空间「关于」点「复制更新提示词」粘贴到主聊天，或复制卡片上的提示词粘贴到主聊天发送更新），**永不自动拉取**；无克隆（archive 模式）是默认常态、钩子记录不提示克隆，只有缺版本戳（唤醒 reason `memory scheme deploy stamp missing`，已提醒过则静默记录 `...(already notified)`）才唤醒补戳；`check_update.py` 缺失/缺版本戳只唤醒一次（直到它重新出现），不是每天唤醒。状态文件原子写（tmp+rename），已通知 SHA 在唤醒成功后才记录，唤醒失败下轮重试、不吞提醒。
- 空间接入：「关于」卡片 + 四个 action——`getAbout` 打开时先经特权通道读本地版本戳 `scheme-version.json` 自动刷新（主聊天更新后版本戳已变则覆盖旧检查状态、按已知远端重算，不必等下次检查；读不到保留已持久化状态），其余只读已持久化的检查状态与快照里的钩子记录（本地/远端版本、版本戳规范字段、状态、上次检查、钩子启停与上次正式检查），不唤醒 AI、不联网；`checkUpdate` 唤醒 Muse 运行 `check_update.py` 并经 `saveUpdateCheckResult` 回写规范字段（只检查，绝不拉取/合并/部署，已有检查在跑不重复唤醒）；不同时卡片显示「有更新」与本地/远端版本，并提供「复制更新提示词」按钮（`getUpdatePrompt`）：空间没有直达主聊天的导航 API，按钮把预填更新指令（仓库 URL、本地/远端版本、复核→备份本地改动→merge/归档增量部署保本地修改→同步部署副本→绝不覆盖记忆数据→原子重写版本戳→测试/审计/复查→回滚与汇报、不自行推送，见 §8）只返回提示词供用户复制、粘贴到主聊天发送，不建任务、不入队、不自动派发执行；提示词要求主聊天先展示变更清单等用户确认，确认后才备份、保留本地修改部署并验证汇报。为什么空间不直接拉取：空间运行时是隔离沙箱、没有也不应持有仓库凭据与真实 home 写权限；拉取会改脚本/钩子/skill 并可能与本地改动冲突，属于部署动作，必须由有真实文件权限的 Muse 在主聊天备份本地改动、确认不覆盖记忆数据后执行——空间只负责检查、显示有更新与提供可复制提示词。
- 部署验收：钩子已注册启用、dry-run 能跑通比对（相同静默退出）、「关于」卡片版本与本地克隆 HEAD 或版本戳 commit 一致、定时任务列表含该项。

### 3.5 七个工具脚本（部署到 ~/workspace/memory-tools/，缺一即对应流程不存在）

| 脚本 | 仓库来源 | 用途 |
|---|---|---|
| `memory_audit.py` | `tools/memory_audit.py` | 架构审计 + 部署健康：索引体量/泄漏/引用/路由，钩子定义存在、部署与仓库哈希一致、快照新鲜度、白名单/待推送镜像可解析 |
| `collect_memory_snapshot.py` | `space/tools/collect_memory_snapshot.py` | 采集真实记忆状态为快照 JSON（每小时钩子与兜底采集共用） |
| `backup_retention.py` | `space/tools/backup_retention.py` | 备份保留（**opt-in，默认关**：只报告不删；`retention-config.json` 显式启用后每源留最近 5 份、超 30 天清理、最新一份永不删） |
| `apply_write_queue.py` | `space/tools/apply_write_queue.py` | 写队列落盘执行器（`--ops` 临时文件喂入，逐项回执） |
| `find_duplicates.py` | `tools/find_duplicates.py` | 重复候选快扫（归一化完全重复 + 4-gram 高相似，纯脚本） |
| `check_update.py` | `tools/check_update.py` | 每日更新检查（只比对本地与远端是否不同，见 §3.4） |
| `evidence_log.py` | `tools/evidence_log.py` | 证据流水：append 写本对话证据文件（最新置顶）/ cleanup 删过期与已删会话流水 / list |

第八个工具 `tools/bootstrap.py`（只读部署盘点）不在上表七脚本之列：它从源码目录（归档解压目录/克隆）直接运行、不部署到 `~/workspace/memory-tools/`，审计的部署哈希清单与 bootstrap 自身的工具清单都不含它。若某部署的 memory-tools 里另有一份 bootstrap.py 副本，那是表外额外文件——保持与仓库同版并 `chmod 444`，或删除；不要因为它在而把「七脚本」报成八个，也不要指望审计校验它的版本。

快照钩子优先用 `~/workspace/memory-tools/` 的采集器/保留脚本，旧部署的 `~/workspace/ts-spaces/<实际slug>/tools/` 副本仅作 fallback；老部署升级迁移：先把七脚本更新到 memory-tools 并实测，再删或同步 ts-spaces 旧副本——审计会校验 ts-spaces 副本哈希，漂移告警，不要留旧副本遮蔽新脚本。

执行位说明：仓库内 git 模式不统一（5 个钩子与部分 .py 为 755、其余 .py 为 644），这不是部署判据——部署副本一律 `chmod 444`，钩子由平台以 bash 运行、工具以 `python3 <路径>` 运行，都不需执行位；不要给部署副本加执行位，也不要凭执行位有无判断漂移，判据是内容哈希 + mode 444。

七脚本部署后逐个验证（安全命令，已实测；`--home` 指向临时空目录的命令不碰真实数据）：

```bash
python3 ~/workspace/memory-tools/memory_audit.py --help          # 退出 0；正式验收在 §5 最后一步跑无参版
python3 ~/workspace/memory-tools/collect_memory_snapshot.py --help
python3 ~/workspace/memory-tools/backup_retention.py --dry-run    # 只报告不删，输出一行 JSON
printf '{"ops":[]}' > /tmp/ops-verify.json
MEMORY_WRITE_QUEUE_TOKEN=verify-only python3 ~/workspace/memory-tools/apply_write_queue.py --batch verify --ops /tmp/ops-verify.json --dry-run --home /tmp/mm-verify-home
python3 ~/workspace/memory-tools/find_duplicates.py --help        # 只打印用法不扫描；无参直接运行才是全量扫描
python3 ~/workspace/memory-tools/check_update.py --help
python3 ~/workspace/memory-tools/evidence_log.py list             # 输出 JSON 文件清单
```

### 3.6 钩子注册表（5 个钩子的 id / 间隔 / 完整 prompt / dry-run）

注册时每个钩子都要齐四样：`id`、脚本整文件复制到 `~/hooks/scripts/<id>.sh`、`poll_interval_secs`、下面对应的完整 prompt（唤醒后做什么全写在 prompt 里，payload 只带类型/文件/行号/哈希/计数，不带记忆原文）。下表间隔与超时取自现部署口径；prompt 按现行方案口径整理——旧部署里若残留引用已废止 action、旧 slug 或空间内直接拉取按钮的 prompt，不要照抄，以本节为准。**部署/更新时脚本与 prompt 必须同批整段替换**（只换脚本、留旧 prompt 等于没部署完）；替换后回读平台钩子定义，逐个核对 id/poll_interval_secs/script_timeout_secs/prompt 与本表一致。脚本内部另有预算超时（`run_limited`：有 `timeout(1)` 用它，无则 python3 进程组限时，永不无界运行）：审计 240s、更新检查 180s、快照采集 300s/保留 60s/锁等待 60s、待推送自愈 25s/指纹 15s/采集 35s、旁聊扫描 180s/证据清理 60s，均小于注册的 script_timeout_secs，挂死会变成已报告的失败而不是被平台静默杀掉。审计逐项核对定义 id/script_path/poll/timeout/delivery/未知键与 prompt 的 sha256（中英 GUIDE prompt 任一），漂移即告警。

| id | poll_interval_secs | script_timeout_secs | 正式时刻（Asia/Shanghai） | 脚本原文 |
|---|---|---|---|---|
| `side-chat-memory-daily-cleanup` | 3600 | 300 | 每天 00:30 后首轮 | `space/hooks/side-chat-memory-daily-cleanup.sh` |
| `memory-architecture-audit` | 3600 | 300 | 每天 01:10 后首轮 | `space/hooks/memory-architecture-audit.sh` |
| `memory-pending-push-watch` | 60 | 120 | 每分钟（镜像/指纹） | `space/hooks/memory-pending-push-watch.sh` |
| `memory-snapshot-daily` | 3600 | 600 | 每小时采集；维护 02:20 后每日一次 | `space/hooks/memory-snapshot-daily.sh` |
| `memory-repo-update-check` | 3600 | 600 | 每天首次轮询 | `space/hooks/memory-repo-update-check.sh` |

**dry-run 平台操作说明**：钩子脚本依赖平台注入的 `$HATCH_HOOK_RUNTIME`（提供 `silent`/`wake`/`log` 与状态目录）。在普通 shell 里直接 `bash ~/hooks/scripts/<id>.sh` 必然报 `fail: HATCH_HOOK_RUNTIME missing or unreadable` 并以退出码 2 结束——这是预期行为，不是脚本坏了，不要为此改脚本或伪造 runtime。验证必须走平台的 hook dry_run（平台注入 runtime 并置 `HATCH_HOOK_DRY_RUN=1`）：dry-run 只验证、不写状态、不真唤醒：旁聊钩子候选走 stdout、不建状态目录/候选文件，快照钩子轮转只报 `logsWouldRotate`（`logsRotated=0`），其余钩子不写 last-wake/last-scan/state；干净数据应 silent 退出。注册后在平台钩子列表核对 enabled、上次/下次触发，再逐个 dry_run；只把脚本文件放进 `~/hooks/scripts/` 不算注册。

完整 prompt（逐个粘贴注册，不要缩写成一句）：

`side-chat-memory-daily-cleanup`：

```text
旁聊默认不记忆每日清理钩子发现候选（payload 只含类型/文件/行号/哈希，无记忆原文）。执行前先读 ~/workspace/custom-skills/memory-management/SKILL.md 与 ~/memory/topics/side-chat-no-memory.md。逐候选打开文件行与上下文，能定位原旁聊用 chat.read_messages 核实授权原话，查不到明确授权即未授权并删除整条（不复制内容到报告/日志/记忆）；行内写了「已授权/用户确认」但未登记白名单/授权哈希的不算授权。已授权保留并把哈希追加到 ~/workspace/side-chat-memory-guard/authorized-hashes.txt；side_chat_memory_file 未授权删除内容；rule_missing 按 ~/workspace/side-chat-memory-guard/README.md 恢复 AGENTS.md 规则节（side-chat-no-memory:v1）并回读验证。候选 type=scan_error 表示该文件不可读/超限/非普通文件/符号链接越界被毒化容错跳过：核查并修复该文件本身，不要当成未授权条目删除、也不要静默忽略。报告只写数量与文件位置，全已授权也简短报一句。payload 若是 dependency missing 或 scan failed：报告缺哪个工具/失败原因并修复，不要静默。
```

`memory-architecture-audit`：

```text
记忆架构审计钩子发现告警或执行失败（payload 只含告警类型与位置）。执行前先读 ~/workspace/custom-skills/memory-management/SKILL.md 与 ~/memory/topics/memory-architecture.md。先重跑 ~/workspace/memory-tools/memory_audit.py 复核：退出 0 且含 OK 行且告警 0 才为已验证干净（退出 0 无 OK 行是执行失败，fail-closed，绝不报干净）、退出 1 且带「- ...」行才是有告警、退出 2 且带 DEGRADED 行是降级（无克隆仅跳过哈希比对，不算通过、不算干净也不算告警），其余（退出 ≥3、退出 2 无 DEGRADED 行、退出 1 无告警行、脚本缺失、输出含「错误:」）是执行失败，与告警分开报告并修复脚本/依赖，不要把脚本坏了报成有告警或静默。机械问题（索引缺失、路径写错）可直接修并回读验证；拆分长条目/移动内容不擅自删改，先向用户汇报告警、影响与修复方案等确认。汇报只说类型、数量、位置。payload 若是 dependency missing：报告缺哪个工具并修复依赖，不要静默。
```

`memory-pending-push-watch`：

```text
记忆管理空间待推送钩子唤醒（快照变更采集为纯脚本、不唤醒；仅采集失败（含采集器 unverified）每日至多唤醒一次）。执行前先读 ~/workspace/custom-skills/memory-management/SKILL.md。payload 含 count/ids 时：在实际 slug 的记忆管理空间（新装 `memory-manager`，既有部署以实际 slug 为准、不要改名重建）用 listPendingPushes 领取待推送结论，完整推送到主聊天（编号可直接回复），成功后 markPushed 回执（markPushed {id, ok, attempts:<领取返回>}）并必须回传领取返回的 attempts（领取代次，必填；失败回执同样回传 attempts。代次不一致分两种：条目仍 claimed（领取过期被他人重新领取）时旧回执拒绝、须重新领取新代次再推；条目已 pushed 且由其他代次推送成功时旧回执同样拒绝，但 pushed 不在可领取集（listPendingPushes 排除 pushed）、领不回来，不要重推、不要再回执，按已由其他代次推送成功处理）；手工同步待推送镜像时 count、ids、setAt、updatedAt 一并写（setAt/updatedAt 写当前时间；镜像只含这四字段、不含结论原文，钩子只读 count/ids 判待推送、读 updatedAt 判空镜像是否超 24 小时陈旧（无 updatedAt 回落文件 mtime），setAt 是落盘防回滚栅栏、不参与钩子唤醒判定）；存量 update-main-chat 条目已退役、不可领取、永不自动执行（更新只走空间「关于」复制更新提示词粘贴到主聊天，GUIDE §8），不要执行也不要转发。payload 含 collectFailed=true 时：变更触发的纯脚本采集失败（含采集器校验门未通过 collector unverified——未验证的采集器不导入、不执行，与采集失败同走 collectFailed 每日至多唤醒一次，不静默跳过），核查采集器并手动重跑验证快照文件更新，无法修复向用户报告；正常变更采集不唤醒、不会收到 memoryChanged 成功 payload。mirrorState 自愈（镜像缺失/损坏/超 24 小时）时：用 listPendingPushes 重新同步镜像并推送队列项。payload 若是 dependency missing：报告缺哪个工具并修复依赖，不要静默。不要用 AI 定时轮询替代本钩子。
```

`memory-snapshot-daily`：

```text
记忆快照采集钩子失败（payload 只含日期与错误摘要；成功时本钩子静默、不会唤醒）。执行前先读 ~/workspace/custom-skills/memory-management/SKILL.md。核查采集脚本（优先 ~/workspace/memory-tools/collect_memory_snapshot.py）与 ~/workspace/memory-tools/memory-snapshot.json 状态，修复可修复的问题并手动重跑采集验证快照文件数 >0、权限 600；备份保留默认关只报告，payload 里的保留报告不要当成已删除。采集失败时每日维护（保留/日志轮转）仍会照常跑，payload 的 maintenance/logsRotated 如实反映，不要因为采集失败就假设维护没跑。无法修复时向用户报告失败原因与影响，不要把空快照或旧快照说成成功。payload 若是 dependency missing：报告缺哪个工具并修复依赖，不要静默。
```

`memory-repo-update-check`：

```text
记忆方案仓库 jarvis000000/muse-layered-memory 更新检查钩子唤醒（payload 含 local/remote SHA 或缺失状态）。只比对本地与远端是否不同：不同即有更新，向用户报告本地/远端版本并提示去空间「关于」点「复制更新提示词」粘贴到主聊天或在主聊天确认更新；绝不自动拉取/合并/部署，用户确认后才按 GUIDE §8 在主聊天执行（备份本地改动、保留本地修改、不覆盖记忆数据、重写版本戳）。payload 为 deploy stamp missing 时：按 GUIDE §5 第 0 步补写版本戳，不要误报有更新。payload 为 check_update.py missing 或 dependency missing 时：重新部署缺失脚本/修复依赖并验证，不要每天重复报告。无法判定（无网络）时脚本本应静默记录，若被唤醒如实说明原因，不要报成有更新或已是最新。
```


---

## 4. 「记忆管理」空间规格（最终版，含全部 UI 迭代结论）

全栈 web artifact（带存储与 actions），仅用户可查看编辑。按 MEMORY.md 路由结构管理该用户实际存在的记忆文件，并管理记忆钩子（含每日更新检查）。**分类从 MEMORY.md 路由与实际文件自动生成，不预设业务分组、不预设人物页等可选层**：有哪层显示哪层，没有的不显示空分类。

### 4.1 数据层（关键坑，先读）

- **空间运行时通常读不到 home 目录文件**。不要假设页面能直接读 `~/MEMORY.md`；实测第一版因此返回 0 个文件且误报刷新成功。
- 正确模式：**Muse 推送快照**。Muse 采集真实数据（文件清单/内容/大小/修改时间、审计输出、钩子触发记录）经 `saveSnapshot` action 写入空间存储；页面读快照并显示快照时间。空数据快照必须被拒绝。
- 刷新机制（点击同步先比指纹、不看时间）：待推送钩子每分钟指纹检测盘点范围（L0、memory、docs/dreams、自定义技能/目标、钩子定义/脚本、配置、备份清单与自定义范围条目，经采集器 is_inventoried 判定；**排除 `hooks/logs/`**——日志每轮追加、含指纹会每分钟自触发采集，采集器快照指纹同样排除日志并改含审计状态，日志记录靠每小时兜底采集刷新），变化即纯脚本重采（与每小时快照钩子/手动采集共用 ~/workspace/memory-tools/.collect.lock 采集锁防并发：每分钟钩子锁忙跳过下分钟重试、每小时钩子等待） `~/workspace/memory-tools/memory-snapshot.json`（不唤醒 AI）；采集器校验门未通过（collector unverified）时不导入、不执行该采集器，与采集失败同走 collectFailed 每日至多唤醒一次（不静默跳过、指纹不推进、下分钟重试）；快照钩子每小时兜底正式采集（维护每日 02:20 后）。所以指纹快照基本就是最新真实数据。空间 `refreshMemory`（页面「同步快照」`mode=manual`；`mode=auto` 预留给外部定时调用方——客户端与钩子默认都不调用它、没有内置每日定时器，被调用时强制检查写队列落盘）先比指纹：采集器在快照文件内嵌内容指纹 `fingerprint`（盘点文件路径+contentHash+大小集合——排除 `hooks/logs/`——加备份清单与审计状态的哈希，记忆与审计状态不变则恒等、与采集时间无关）；与空间已存快照指纹一致时返回「当前已是最新（指纹一致）」并提供「强制重新同步」选项（`force=true` 唤醒 Muse 当场重采再导入），不采集、不导入、不唤醒；指纹不一致直接增量导入脚本已采集的最新快照；脚本快照缺失/损坏/导入失败才唤醒 Muse 当场运行采集器重采再导入。旧快照无指纹不算一致，唤醒重采一次补齐。已有同步任务在跑不重复唤醒，任务记录可见（每条会话「查看详情」逐轮看输入/输出摘要/时间/状态）。同步进行中总览显示「正在同步最新记忆…」提示条，任务结束自动消失（成功短暂显示「同步完成」后关闭）；同步没能启动/失败时原因持久化为 `refreshError` 明示、可手动关闭，不静默。`saveSnapshot` 返回失败不得声称刷新成功。快照里已不在盘点范围的条目导入时过滤并计数报告，不整份拒绝；删除的自定义条目在空间校验侧保留 7 天窗口。成本：指纹采集与点击比对/导入纯脚本零 AI；只有强制或缺失/失败唤醒时才一轮短任务（重采+一次动作调用+汇总，量级约数万 token、数分钟内，随快照大小浮动，这是估算不是实测计费）。
- 读取失败明确报错，**不得把空数据报告为刷新成功或审计无告警**。
- 编辑保存与只读口径（统一口径，全文以此为准）：**记忆文本可编辑；执行类脚本只读展示、不可保存，修改走宿主机/运维通道**（脚本包括 .py/.sh/.js/.ts 等会被钩子、审计、采集或落盘实际执行的文件；system_prompt.md 等文本快照仍可编辑并标注可能被运行时恢复）。`saveFile` 先把内容存入空间快照并入**写队列**（见下），真实落盘前自动备份到 `~/workspace/memory-tools/backups/`（备份名保留 Unicode 原名 + 微秒后缀防同秒覆盖）；快照中标记 `readonly`（脚本）或 `truncated`（超大截断）的文件，`saveFile` 直接拒绝保存。只读判定（`isReadonlyScriptPath`，与落盘脚本 `is_script_rel`、采集器三边一致）覆盖 `~/hooks/scripts/*.sh`（含平台 `-2` 注册副本与清单外钩子脚本）、`~/workspace/memory-tools/*.py`、ts-spaces 空间副本 tools、守卫目录与证据流水，且比展示盘点清单更宽——只读不等于入盘点，清单外脚本仍不可打开/保存。**全路径封堵**：入口（save/delete/delete-lines）拒绝之外，`enqueueWriteOp` 中央守卫对只读目标抛错不入队，`flushWriteQueue` 派发前把存量只读 op 终态取消（`cancelled`，注明只读不可落盘、永不重试、不派发给 Muse），`getWriteQueueBatch` 不下发只读 op，`saveWriteQueueResult` 拒绝只读 op 的 ok=true 回执（防伪造/误报已落盘），快照导入叠加 `applyPendingWriteOpsToSnapshot` 对 save/delete/delete-lines 只读目标一律跳过——旧快照里的脚本内容仅展示、永不回写磁盘。**部署方向固定 repo→deployed**：部署脚本只能从仓库源码同步到 `~/hooks/scripts` 与 `~/workspace/memory-tools`，禁止从空间快照、ts-spaces 空间副本或备份恢复脚本；审计 drift（deployed 与 repo 不一致）修复方向固定 repo→deployed，禁止反向覆盖仓库。派发提示词第二步半明示：只读脚本/工具文件永不用文件工具兜底、永不从快照内容回写，permission 兜底仅 L0 白名单文件。**文件系统硬封堵**：部署钩子/工具脚本一律 `chmod 444` 只读（钩子平台 bash 运行、工具 `python3 <路径>` 运行，均不需执行位）；审计校验部署脚本 mode 恰为 444、bootstrap 盘点同查，部署/更新同步顺序固定 chmod 644→复制仓库源码→chmod 444；apply/采集不改脚本 mode。444 报错不要 chmod 放宽绕写；shell 同样禁止改部署脚本（chmod/cp/mv/rm/重定向）。存量只读 op 在打开空间/同步时即终态取消（purge），不等落盘。drift 由 pending-push 钩子每分钟纯脚本自愈（repo→deployed 原子同步+chmod 444，无 clone 时至少修 mode，不唤醒 AI；字节校验与校验门 canonical 信任模型：克隆时 canonical 字节锚定 git HEAD blob（以 HEAD 中该路径 blob 为准，脏工作区未提交字节不作数、绝不覆盖部署、只修 mode），版本再与版本戳 commit 对账（repo commit 与戳相同、或戳为 HEAD 祖先，才视为同版/更新；无法证明则不覆盖、不放行未验证字节）；archive 解压目录无 git 对象可锚，属降级信任（只凭版本戳 commit/repoDir 声明 + 目录内文件哈希 + 444/普通文件/无符号链接封印，不等同 HEAD blob 锚定，汇报不得称已按 git 锚定验证）；仓库不在默认克隆位、版本戳无 repoDir 或 repoDir 逃逸 home/指向已删目录时，须显式设 `MEMORY_REPO_DIR` 指向真实仓库/归档目录（声明后 canonical 必须存在且匹配、缺失即 fail-closed 不执行；未声明且默认位无仓库时只剩 444 封印一层、按降级口径报告；执行校验门 fail-closed 与 seal-only 的分界：版本戳存在但损坏（含合法 JSON 但无有效 commit，如 {}；legacy commitSha/版本里带 SHA 仍算有效）、或已声明/克隆来源的锚与部署不一致（戳 commit 不在已声明克隆中、戳 commit 下无该路径、已声明 canonical 缺失、clone 来源戳的克隆/.git 已被删，带 repoDir 声明也一样——archive+repoDir 才保留已声明 canonical 锚；内容自愈同理阻断）一律拒绝执行（退出码 126、日志写明原因），破坏本地状态不能关掉内容校验；seal-only 降级只适用于从未声明过锚的情形（无戳无仓库的首装、archive 戳无 repoDir 且无克隆、archive 戳旁有未声明的旧默认克隆/副本）；另外无 git 二进制时 git 锚根本读不了，已声明的 git 锚也降级 seal-only（已声明的无 git canonical 仍比对）；.git 为文件（linked worktree / separate-git-dir）指向仓外是合法部署，gitdir 结构合法（HEAD、commondir 含 objects/refs、回链存在时须指回）即放行，内容锚仍是戳 commit 的 blob；校验器以 python3 -I 隔离运行，进程内执行时把工具装为 __main__）；部署/备份父目录任一组件是符号链接则跳过该文件、绝不穿透写到 home 外；写入后回读逐字节+mode 校验才算 healed；例外：版本戳存在但损坏/符号链接/非普通文件时内容覆盖被 fail-closed 阻断、只修 mode，见上），人/agent 不要亲自动手改脚本。
- **路径白名单三层 + 静态盘点清单三边一致**（任一层拒绝即不落盘）：①服务端 `pathPolicy.ts`——只接受静态盘点清单内的路径，拒绝 `..`、绝对路径与密钥类路径（`~/.ssh`、`.env`、`*secret*`、`*.pem`/`*.key` 等读写都拦截）；②快照采集器 `collect_memory_snapshot.py`——镜像同一静态清单，只发出清单内路径（清单外条目导入时被过滤计数、不整份拒绝，采集器仍先过滤），密钥凭据永不进快照；③落盘执行脚本 `apply_write_queue.py`——同一清单 + 落盘前 realpath 校验（解析后仍须落在 home 管理范围内且与词法路径一致，防符号链接越界）。**路由盘点口径**：`MEMORY.md` 路由指向静态清单外的路径时，该文件不收录、不进快照、空间内不可见也不可写（不是报错、更不是自动扩清单）；要收录新类别必须同批改三边清单（pathPolicy / 采集器 / 落盘脚本）并补测试，三边不一致即视为 bug。因此「唯一不纳入的是密钥」是旧口径，现口径是：密钥凭据 + 静态清单外路径都不纳入，盘点范围面板逐条列明。
- **写队列语义与落盘派发链**：空间运行时是隔离沙箱、不是真实 home，所有写操作（保存/删除文件、删限制文案行、白名单同步、待推送镜像、钩子启停、删备份）先入写队列、界面原地热更新；用户离开空间/页面隐藏时 `flushWriteQueue` 一次批量唤醒落盘（客户端 visibilitychange 与 pagehide 1 秒内去重、只发一次），手动「立即落盘」同理；点待落盘计数可打开落盘预览弹窗，逐项查看将要落盘的类型、目标文件、摘要、入队时间与状态（`listWriteQueue` 只读明细，不含 payload/token），弹窗内也可立即落盘；队列为空或已在落盘时不重复唤醒（并发抢占原子化）。派发是固定三步机械链，被唤醒的 Muse 不逐项手工执行：①调用 `getWriteQueueBatch(batchId, token)` 取本批 ops 数组（归属校验在服务端，batchId+token 必须与本批 flushing 操作匹配）；②把 ops JSON 原样写入 mktemp 建的临时文件并 chmod 600（`OPS_FILE=$(mktemp /tmp/memory-write-queue-XXXXXX.json) && chmod 600 "$OPS_FILE"`，ops 可能含文件全文；`{"ops": [...]}` 或数组本身），运行 `MEMORY_WRITE_QUEUE_TOKEN=<token> python3 ~/workspace/memory-tools/apply_write_queue.py --batch <batchId> --ops "$OPS_FILE"`（token 只走环境变量、绝不进 argv——进程列表任何人可读）——脚本不自己取数、不校验归属，`--batch`/token 只是回执标识，用完立即 `rm -f "$OPS_FILE"`；③把脚本输出 JSON 原样传给 `saveWriteQueueResult` 逐项回执并 `saveTaskResult`。同一文件多次保存只保留最新一份待落盘（继承最初的 base，见恢复口径）；入队后文件被 AI/手动改动则冲突不覆盖、保留队列等用户决定；落盘失败项保留队列重试，界面显示待落盘/落盘中/失败计数。**受保护文件兜底（L0 落盘）**：AGENTS/MEMORY/TOOLS/IDENTITY/USER/SOUL 等 L0 常驻文件常为 root 所有，落盘脚本（普通 shell）写它们会 `Operation not permitted`——脚本对这类项回执 `ok=false, errorCode="permission"`（冲突为 `errorCode="conflict"`），派发提示词随即让被唤醒的 Muse 直接用文件工具（muse.write/muse.edit 等）落盘：先核对当前 hash 与 baseHash 一致（不一致即冲突、不得强写），原文件备份到 `~/workspace/memory-tools/backups/`（cp 可读即可，备份名同脚本格式），文件工具写目标内容，回读验证，回执 note 含 `backups/<备份名>.bak` 过服务端校验，补跑审计。不要绕：能用文件工具直接改的受保护文件就直接改，脚本主链只负责其余项与回执契约。兜底范围仅 L0 白名单（MEMORY/IDENTITY/USER/SOUL/AGENTS/HEARTBEAT/TOOLS/PROACTIVE_PREFERENCES 与 `workspace/system/system_prompt.md`）；只读脚本/工具文件永不用文件工具兜底、永不从快照内容回写磁盘，白名单外 permission 失败保持失败回执。
- **回执 note 契约（服务端校验防造假，缺失按失败保留重试）**：`saveWriteQueueResult` 的 results 必须覆盖本批全部 opId，漏项保持落盘中不置完成。实际改动的 save-file/delete-file/delete-lines，note 必须含 `backups/<合法备份名>`（即 `~/workspace/memory-tools/backups/<name>.bak` 形式的真实备份）；delete-backups 的 note 必须含被删的合法 `.bak` 备份名；真 no-op 必须明说 no-op 文案（已是目标内容/文件已不存在/原文已不存在等）；save-file 新建文件 note 必须含「新建」标记并说明原文件已不存在（无原文件可备份，这是如实的无备份证据）。镜像/设置类同样要可验证证据：whitelist-sync note 须含 `restriction-whitelist.json` + `entries=<条目数>`（与载荷一致）+ 旧文件 `backups/<备份名>` 或新建标记；pending-mirror 须含 `pending-push.json` + `count=<N>` + `ids=<N>`（与载荷一致）；hook-toggle 须含 `hooks/definitions/<hookId>.json` + `enabled=true/false`（与载荷一致）；evidence-card-setting/inventory-scope-setting 同理（文件名+状态/计数）。伪造的裸 `ok=true`、dry-run note 一律拒绝、保留队列重试。`ok=false` 保留在队列重试，不许假装成功。**版本核对**：save-file 覆盖已存在文件必须带与当前内容一致的 baseHash，缺失/为空/不合法一律冲突拒绝、绝不无版本盲覆盖（空 base 只表示「文件不存在」的重建语义）；delete-file 同样带 baseHash，文件入队后被改动或 baseHash 缺失即冲突保留、不删新版。**原子写保权限**：落盘/证据流水原子写保留原文件权限位（600 不放宽），新建文件 600；快照文件 chmod 600，审计校验其权限（组/其他可读告警）。**备份保留下限**：`backup_retention.py` 的 keep≥1、maxAgeDays≥1（CLI 与配置都校验，布尔不算数字），不合规拒绝运行、不删任何备份（不静默钳制）；`--dir` 只能指向备份目录 `~/workspace/memory-tools/backups/` 内。**威胁模型**：能在本机以用户身份跑 shell 的人已在信任边界内（可直接读写记忆文件），落盘脚本的路径/备份/回执守卫防的是队列通道的事故与伪造，不是防本机 shell 用户；token 只把回执绑回本批，不是对本机进程的凭据——正因如此 token 不进 argv、ops 临时文件 mktemp+600。**证据流水排除扫描**：`~/memory/evidence-*.md` 不入旁聊清理候选、不入限制文案扫描命中（它引用汇报原文，含旁聊/限制字样是正常的）；evidence cleanup 顺带删过期/孤儿 `.evidence-*.lock`（被活 append 持有时不删）。
- **队列滞留兜底（P0-3）**：离开落盘可能永远不来（页面被杀、keepalive 丢失、此前落盘失败），所以 pending/failed 操作最早入队超过 2 分钟后，由 `getRuns`/`getOverview` 轮询在后台落盘（页面开着也落）；新操作仍攒到离开时批量落。`refreshMemory(mode=auto)` 被外部定时调用方调用时强制检查落盘（不等满 2 分钟；默认无此调用方，靠轮询兜底），手动同步只落已滞留超 2 分钟的。轮询/总览本身不得因队列自愈失败而报错。
- **超时统一 12 分钟**：任务运行超时、写队列落盘回执窗口、`getWriteQueueBatch`/`saveWriteQueueResult` 的 batchId+token 有效期、`saveUpdateCheckResult` 回写有效期全部是同一个 12 分钟，避免落盘执行方先被任务超时杀掉而回执窗口还开着（或反之）；迟到回写一律拒绝并标记超时失败。
- **恢复已删除文件（base=不存在）**：从备份恢复一个已被删除的原文件时，入队 save-file 的 base 是「文件不存在」——`baseHash=""` 并带 `baseMissing/createIfMissing` 标记，**不是** `sha256("")`（空内容文件的 hash 与不存在是两回事，混用会让落盘脚本拒绝重建）。落盘时目标仍不存在则直接重建、回执带「新建/原文件已不存在」；目标已被别人重建且内容与 base/new 都不符则冲突不覆盖；base 非空又无 create 标记而文件不存在时拒绝重建（防把误删当恢复）。同一文件多次保存合并时继承最初 base，恢复后又编辑也不会丢「不存在」语义。
- **删行重复出现次数语义**：delete-lines 每条 item 只删一处出现（并连带删其下属 quote/claim/sources 等元数据行）；items 里有几条相同文本就删几处，不是一条删光全部副本。payload 按 stages 携带每文件 baseHash/afterHash 与每条上下文哈希（prev/目标/next），落盘脚本先全量规划校验：文件 hash 与 baseHash 不符且无已删证据（afterHash 或 prev/next 相邻）即冲突拒绝、不动任何文件；重试已删报已删除过，绝不删第二处相同行；无哈希校验的旧 payload 拒绝、重新扫描生成。删备份同理只删 payload.names（all=true 是入队时展开清单，绝不重扫目录），预检任一非法/子目录/不存在整批拒绝、不部分删除。
- **快照上限**：单次快照最多 2000 个文件、总量 8MB cap；超限文件以 `truncated` 标记截断带入（界面明示「快照已截断」），截断文件在空间内不可编辑、截断备份不可一键恢复（恢复按钮不展示，需在本机从备份目录处理），避免保存/恢复时丢失未带入部分。
- **时区**：全部 Asia/Shanghai 口径——钩子正式时刻（清理 00:30、审计 01:10、快照每小时采集且维护 02:20 后每日一次、更新检查每天首次轮询）均为 Asia/Shanghai 墙钟；时间戳存储统一 UTC（ISO8601 Z），界面与文档展示统一换算 Asia/Shanghai，不混用本地时区猜测。
- **备份管理与保留策略**：每次覆盖/删除前自动备份到 `~/workspace/memory-tools/backups/`（备份失败中止该操作、不动原文件），备份名保留 Unicode 原名 + 微秒后缀防同秒覆盖。左侧「记忆备份」卡列出全部备份（来源文件、时间、大小、数量与总大小），支持只读预览、多选/单条删除、清空全部、一键恢复到原文件（原文件还在时恢复前先再备份当前文件；原文件已删除时按上「base=不存在」重建），删除/清空/恢复先弹确认、真实作用于备份目录，文件名白名单防越界。**自动保留清理默认关闭（opt-in）**：快照钩子每日维护（02:20 后）跑 `backup_retention.py`，但默认只报告「本会删几份」、不删任何备份；只有用户显式启用（`~/workspace/memory-tools/retention-config.json` 写 `{"enabled": true, "keep": 5, "maxAgeDays": 30}`，或环境变量 `MEMORY_RETENTION_ENABLED=1`，或手动 `--enable`）后才真删：按来源分组每源留最近 5 份、超 30 天清理、每源最新一份永不删；只碰备份目录内备份形状的文件名，记忆文件本身永不被保留策略触碰。删用户的备份永不做静默默认。备份清单随快照同步进空间。

Actions 清单（与 `space/server/src/actions.ts` 实际定义逐一核对，共 38 个；新增/改名 action 必须同批更新本表）：

| action | 作用 |
|---|---|
| `getOverview` | 总览：按路由分组的文件盘点、审计结果、钩子触发记录、最近唤醒任务、写队列状态、快照版本（仅用户） |
| `getRuns` | 轻量轮询（只读 DB）：任务状态、写队列计数、快照版本；版本变化时页面增量热合并、不整页刷新；热合并连续失败指数退避，切视图或页面回前台时退避重置并立即重试 |
| `listWriteQueue` | 写队列落盘预览（只读、仅用户）：列未落盘操作的类型/目标文件/摘要/入队时间/状态，点待落盘计数弹窗查看；不返回 payload/token |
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
| `listPendingPushes` | 主代理领取待推送队列（结论推送到主聊天，pushText 为可原样推送全文，领取返回 attempts 代次、回执必须回传；可领取集只含 pending/failed/claimed、排除已 pushed，存量 `update-main-chat` 条目不可领取、永不自动执行） |
| `markPushed` | 主代理推送回执（必须回传领取的 attempts 代次、只有 claimed 同代回执生效；已 pushed 的条目同代回执幂等成功、异代回执拒绝且不可重新领取（pushed 不在可领取集，视为已由其他代次推送成功、不要重推）；只有仍 claimed 但领取过期被重新领取的异代回执才须重新领取；成功显示已推送与时间，失败保留待重试） |
| `getEvidenceCardSetting` | 读证据导航卡片开关（关于区） |
| `setEvidenceCardSetting` | 写证据卡片开关并入写队列同步 `evidence-card.json` |
| `getPraiseMemorySetting` | 读夸奖记忆开关（关于区，默认关） |
| `setPraiseMemorySetting` | 写夸奖记忆开关并入写队列同步 `praise-memory.json` |
| `getInventoryScope` | 读盘点范围（默认条目/已移除默认/自定义条目） |
| `setInventoryScope` | 保存盘点范围全量清单并入写队列同步 `inventory-scope.json`；删默认需确认；删自定义保留 7 天校验窗口；草稿与已保存范围不一致（含未添加的输入/编辑中条目）即 dirty 并提示未保存、离开或放弃须确认，改回与已保存一致则 dirty 清除 |
| `getAbout` | 「关于」卡片数据：打开时读本地版本戳自动刷新覆盖旧状态；仓库/克隆路径、本地/远端版本、检查状态、更新检查钩子启停与上次正式检查；不唤醒 AI、不联网 |
| `checkUpdate` | 唤醒 Muse 运行 `check_update.py` 检查更新并回写；只检查，绝不拉取/合并/部署 |
| `getUpdatePrompt` | 「复制更新提示词」：只读返回更新提示词供复制粘贴到主聊天（§8），不自动派发；无更新/无法判定时拒绝 |
| `saveUpdateCheckResult` | 更新检查回写（runId+sessionId+token 校验，12 分钟过期；规范字段 version/commit/deployedAt/source；无法判定时 updateAvailable 传 null 并写明原因） |
| `refreshMemory` | 同步快照（先比指纹不看时间）：指纹一致返回已最新+强制重新同步选项（force 唤醒当场重采），不一致直接导入脚本快照，缺失/失败才唤醒重采；提示条随任务结束自动消失，失败持久化 refreshError 可手动关闭；auto 预留外部定时调用方（默认无调用方），被调用时强制检查写队列落盘，manual 只落滞留超 2 分钟的 |

### 4.2 管理范围（自动发现）

- 核心层：`~/MEMORY.md`、L0 文件（IDENTITY/USER/SOUL/AGENTS/TOOLS 及系统提示词快照 `~/workspace/system/system_prompt.md`）、全部 `~/memory/topics/*.md`、`~/memory/YYYY-MM-DD.md` 每日流水。
- 可选层有则纳入：人物/群组页、其他常驻文件；没有不显示。
- **VM 全量盘点（重要）**：不要只收路由表里的文件。部署时实扫该用户 VM 上全部可读的记忆相关文件，逐类单独成组，典型分类：常驻偏好与心跳（PROACTIVE_PREFERENCES/HEARTBEAT）、系统文档（~/docs）、对齐综合与证据（~/dreams/alignment）、自我改进笔记、自定义技能 SKILL.md、目标定义 GOAL.md、钩子定义与状态、定时任务定义、其他 agent 记忆（可选，如 Hermes——那是部分用户在 VM 上自建的另一套 agent 系统，并非 Muse 自带、也非人人都有；有才收录成组并在页面说明其来源与可能被该系统覆盖的风险，没有就整类跳过，不要为它建空分类）、配置与状态、遗留草稿、记忆方案与采集工具、脚本与守卫。左侧设「盘点范围」面板逐条列明未收录项与原因；不纳入的是密钥凭据（.ssh/.env 等，读写都拦截）与静态盘点清单外路径（路由指向清单外也不收录，扩清单须三边同批改，见 §4.1）。
- **可编辑范围**：记忆文本可编辑（包括 system_prompt.md）；**执行类脚本只读展示、不可保存，修改走宿主机/运维通道**。可能被运行时/后台自动恢复或覆盖的文本文件，在分类与详情页标注该风险、修改前自动备份。
- 每文件显示路径、大小、字数、最后修改时间、场景说明（取自 MEMORY.md 路由行）。

### 4.3 界面布局（面板型文件管理，不是日志流）

- 顶部紧凑条：标题、审计状态、各钩子上次正式扫描、唤醒按钮组（整理/修改/检索/运行审计/立即清理扫描）、同步快照按钮与快照时间。**不要顶部统计块**；高度压缩、去掉无效说明、能并行排一行就并行。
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
- 扫描限制文案（拒绝/限制话术清理）：旁聊钩子只扫旁聊标记、旧版见行内授权字样就保留、助手拒绝/限制话术被记成「用户确认保留」后会漏网，现已改：行内授权字样不再放行，保留只认白名单文件登记（见下条），用户自定义记忆也不扫。空间提供全量逐行扫描（拒绝话术/禁止/不得/不要/不能/限制/边界/合规/审核/英文模式，模式库界面可查看，脚本默认不扫可勾选），命中按文件分组（路径/行号/原文/模式标签，带模式筛选与原文过滤），用户勾选后「删除选中」（确认→逐文件备份→真实删行→验证→刷新快照自动重扫，失败保留列表）或「加入白名单」。白名单只认用户在 UI 主动确认（行内授权字样不算），只排除扫描、不豁免激活冲突处理；以 cyrb53 完整行 hash 持久化（输入 `~/<相对路径>\n<空白折叠后的完整行文本>`，与旁聊清理钩子同一算法，snippet 存完整未截断行文本），下次扫描自动排除并显示排除数，条目修改后哈希失效、失效记录自动清理；左侧「限制文案白名单」卡管理（单条移除/清空/跳文件），手机底部标签同步。扫描是启发式，命中量大，必须勾选确认才删、永不自动删除。
- 旁聊钩子与方案强关联：钩子扫描范围扩到全部记忆文件（L0+索引+memory 全目录+side-chats）；行内授权字样不再直接放行，保留只认与空间共用的白名单文件 `restriction-whitelist.json`（空间白名单增删经写队列同步完整行 hash 到共用文件）与已授权哈希；存量条目入基线防全量唤醒；钩子候选结果以来源前缀进空间任务记录。
- 页面说明悬浮化：常驻说明收进悬浮说明，挂在对应文本/按钮本身、每个单独一份（不用 ? 图标）；桌面悬停停住 1 秒显示、移开 0.5 秒延迟消失且可移入说明框滚动；手机端不长按，关键处点按小字「说明」展开。页面只保留确认弹窗、空状态、计数与结果反馈。
- memory-management skill：方案配套技能（仓库 `skills/memory-management/SKILL.md`），装到 `~/workspace/custom-skills/memory-management/` 后，任何聊天说整理/审计/记录/激活记忆都会先加载它，按方案协议执行；skill 只管记忆方案本身。
- 回复结构化可审核：结论先行，重复/冲突待决/过时/其他变更/待你决定分节，每条文件+行号，待决事项编号给 1A/1B 选项、回复编号即可执行，禁止原始日志倾倒。对话框可勾选「结论推送到主聊天」（默认不勾、按会话保持），勾选后结论存入待推送队列（pending_push，含全部待决项原文），由有发送能力的主代理领取推送主聊天并回执——唤醒任务环境无 chat.send_message，不得让任务自己推送；纯脚本钩子每分钟只读待推送镜像（count/ids + updatedAt 陈旧判定），空且新鲜静默零AI、有才唤醒AI领取推送（不要AI定时检查；skill 本身不会让主聊天定时读），用户无需手动重试，空间显示待推送/已推送/失败状态。
- 唤醒任务真正派发 Muse 执行并回写结果，不要只记录意愿无下文；执行遵守旁聊不记忆规则，清理报告只报数量与位置。

### 4.7 移动端适配（手机宽度，约 ≤640px）

- 不要把桌面侧栏压缩堆到顶部。改为拇指可达的**底部标签栏**（文件/脚本/定时/记录/备份/盘点，带计数与底部安全区），文件列表拿回大半屏。
- 记忆文件分类通过标题旁「分类」按钮打开**底部抽屉**选择，不占常驻高度。
- 详情页面包屑与路径单行截断；编辑时隐藏路径与警告条给编辑器让高；备份说明等长文手机上折叠；钩子记录不嵌套滚动。
- 触控目标 ≥44px；输入框字号强制 16px 防 iOS 聚焦缩放；Markdown 表格适配屏宽不横向溢出；对话弹窗标题栏单行、确认弹窗限高滚动。
- 桌面端左侧栏与布局保持不变；验收在 390px 宽度无横向溢出、无不可达控件，并请用户在真机实看底部导航、分类抽屉与编辑页手感。

### 4.8 定时任务管理区

- 5 个钩子各一张卡（旁聊清理、架构审计、待推送检查、快照采集、每日更新检查 memory-repo-update-check，见 §3.4）：启用状态、触发方式（每小时轮询+每天正式扫时间）、脚本路径、相关文件、上次自动触发时间、上次正式扫描时间与结果、下次预计正式扫描、最近约 30 条触发记录（区分自动轮询/正式扫描/手动 dry-run，实时读日志生成不写死，Asia/Shanghai 显示）。
- 启停开关记录意愿并入写队列落盘到钩子定义（`setHookDesired`），生效前显示待生效，不假装已生效；「关于」卡片（本地/远端版本、「检查更新」与有更新时的「复制更新提示词」按钮）与定时任务同区呈现，空间只检查并提供提示词、永不直接拉取（理由见 §3.4）。


### 4.9 空间 slug、构建路径与 SDK（复刻必读）

- **新装 slug 定版 `memory-manager`；既有部署以实际 slug 为准，不要改名/重建去凑定版**（例如已部署为 `ji-yi-guan-li` 就继续用它，路径是 `~/workspace/ts-spaces/ji-yi-guan-li/...`）。运行代码已按实际 slug 解析（盘点清单/只读校验接受任意 `ts-spaces/<slug>/tools/`，采集/特权/审计/钩子以 `$MEMORY_SPACE_SLUG` > 定版 `memory-manager`（存在时）> 唯一 `ts-spaces/*/tools/collect_memory_snapshot.py` 候选 > 定版回落解析实际 slug），部署不再需要逐处改硬编码路径；skill 占位 `<your-space-slug>` 仍替换为实际 slug（见 §5）。**不要**只改 `space.json` 就换 slug；新装不要自创 slug，真要换 slug 是全硬编码+测试+指南同批替换的代码工程。
- **构建路径只有平台流水线**：把 `space/` 源码交给 Muse 平台的空间构建/更新流水线（建造者按 `space/space.json`：`slug=memory-manager`、`runtime=typescript`、`platformVersion=33`、`entry=client/dist/index.html`），由平台装依赖、构建 client（`space/client/build.mjs` 只是转调 SDK 的 `buildClient()`，打包配置归 SDK 所有）并部署 server actions。**不要**把在本机 shell 里跑 `bun run build` 当部署步骤：`space/package.json` 里虽有 `build`/`build:client`/`build:server` 脚本定义，但 client 产物只能由平台流水线构建发布，本机手动 build 不会把空间上线，缺 SDK 时还会直接失败。本地可跑的只有检查类命令：`bun run typecheck`（client+server 类型检查）与 `bun run test` / `python3 -m unittest discover -s space/tests`（需先在宿主机装好依赖）。
- **SDK 版本与来源**：`space/package.json` 依赖 `@hatch/space-sdk` 写的是宿主机绝对路径 `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`，没有 semver 版本号；该 tarball 内的实际版本为 **0.21.1**（宿主机现行版，`space/bun.lock` 记录其 sha512 完整性哈希）。也就是说 SDK 只存在于 Muse 宿主机、版本随宿主机走，公开 CI 与他人机器装不上（CI 是否已在远端生效以远端分支/Actions 真实 run 为准、见文末「构建可复现」，不要凭本地 workflow 文件宣称；workflow 生效后，CI 对 install/typecheck/build 容错跳过并打 warning）。复刻时不要去 npm 找同名包替代；构建后把平台实际用的 SDK 版本记进部署记录，SDK 大版本变化时先跑 typecheck+测试再更新空间。

### 4.10 token 用途绑定与平台鉴权假设

空间里所有 token 都是**单用途、短时、绑定的回执凭据**，不是账号凭据、不能跨用途复用：

| token | 绑定对象 | 用途 | 时效 |
|---|---|---|---|
| 任务回写 token（`saveTaskResult`/`saveSnapshot`/`saveUpdateCheckResult`） | 单个 runId（+sessionId） | 被唤醒的 Muse 把结果写回该次运行 | 12 分钟，超时/停止后清空，迟到回写拒绝 |
| 写队列 token（`getWriteQueueBatch`/`saveWriteQueueResult`，经 `MEMORY_WRITE_QUEUE_TOKEN` 环境变量喂落盘脚本） | 单个 batchId | 取本批 ops + 逐项回执；脚本侧只要求非空、归属在服务端校验 | 12 分钟 |
| 图片预览 token（`saveImagePreview`） | 单个图片 path 的待送记录 | 被唤醒的 Muse 送回该图字节 | 12 分钟 |

平台鉴权假设（部署成立的前提，任一不成立都要停下来核对、不要绕）：①空间 action 只对空间 owner 与平台派发的被唤醒任务开放，`isOwner(ctx)` 判定的 viewer 身份由平台注入、客户端不可伪造；非 owner 调用 `saveSnapshot` 等写动作时还必须带一个正在运行的 run 的 token。②特权通道（`readCollectedSnapshot` 等 privileged handler）由平台以受限权限执行，只读白名单路径。③钩子 runtime（`$HATCH_HOOK_RUNTIME` 的 `wake`/`silent`）由平台注入，脚本本身没有唤醒权限。④能在本机以用户身份跑 shell 的人已在信任边界内（见 §4.1 威胁模型），token 防的是队列/回写通道的事故与伪造，不是防本机 shell 用户——所以 token 只走环境变量/派发消息、绝不进 argv、日志与记忆文件。

### 4.11 密钥排除的确切口径（与实现一致）

三边实现（`pathPolicy.ts` / `collect_memory_snapshot.py` / `apply_write_queue.py`）共用同一套密钥判定，逐路径段检查（大小写不敏感）：段名恰为 `.ssh`、`.aws`、`.gnupg`、`.netrc` 之一，或段名匹配正则 `(\.env($|\.)|^\.envrc($|\.)|credentials?|secret|token|password|passwd|\.(pem|key|p12|pfx|keystore|jks)($|\.)|^id_(rsa|ed25519|ecdsa|dsa)($|[._-])|^\.netrc($|\.)|(^|[-_.])keys?($|[-_.]))`（与三边实现 `SECRET_NAME_RE` 逐字一致，改一处三处同批改）。也就是说文件名/目录名任一段含 `token`、`password`、`passwd`、`secret`、`credential`/`credentials`，或为 `.env`/`.env.*`/`.envrc`、`*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.keystore`/`*.jks`、`id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`（含后缀变体）、独立的 `key`/`keys` 段，即命中——不采集、不可读、不可写、不可加入自定义盘点范围，静态清单与用户 added 范围都绕不过（判定在清单之前），密钥命名文件的备份也不进快照清单。例：`notes/api-token.md`、`config/db-password.yaml` 永不进快照。

边界也要说清：判定只看路径名、不扫文件内容。名字普通的文件（如 `memory/topics/notes.md`）里若粘了 token/密码原文，仍会按记忆文本采集——秘密永不写入记忆文件（§1.5），部署验收时向用户明说，不要把文件名排除说成内容级脱敏。

### 4.12 快照范围口径（快照到底含什么）

快照 = 静态盘点清单（`pathPolicy.ts` 与采集器镜像一致）∩ 实际存在的文件，再叠加用户盘点范围（`inventory-scope.json` 的 added/removed，缺失或损坏时回落静态默认并在快照 `inventoryScope` 元数据里注明来源）。默认清单包括：L0/L1（`MEMORY.md`、IDENTITY/USER/SOUL/AGENTS/TOOLS、系统提示词快照）、`memory/topics|people|groups|materials/*.md`、每日流水与证据流水、`docs/**/*.md`、`dreams/**/*.md`、自定义技能/目标定义、5 个钩子的定义/日志与部分状态、七个工具脚本与 ts-spaces 工具副本（只读）、守卫 README/授权哈希、配置与状态类文件、Hermes 记忆（有才收）。快照同时带审计结果、钩子触发记录、备份清单与盘点范围元数据。**不含**：快照文件本身（防递归）、密钥判定命中的路径（§4.11）、静态清单外路径（哪怕 MEMORY.md 路由指向它）、自定义范围里被 removed 的默认项。单文件超内容上限（采集器 `CONTENT_CAP`）以 `truncated` 截断带入且不可编辑；整份快照上限 2000 文件/8MB（§4.1）。自定义 added 只能是 home 内 .md 文件/目录，通配符、隐藏段、脚本/守卫区、密钥路径一律拒绝。**收窄口径**：`config/`、钩子定义/日志/状态（`hooks/definitions|logs|state/`）、`workspace/cron.d/` 与 `user/voice_lifecycle.json` 只带元数据（路径/大小/hash/时间，content 为空、truncated 标记），全文不进快照——这些文件最容易粘 token/密码；超 90 天每日流水同样只带元数据；这两类文件的备份也只带元数据、密钥命名备份整条不列。钩子脚本与 memory-tools 脚本是规范代码、仍全文只读展示。

---

## 5. 给复用者 Muse 的建造指令（可直接粘贴）

> **先说清一个实测坑：只建空间不算部署完成。** 本仓库的 skill、钩子脚本、审计程序都是文件和说明，没有任何自安装机制；用 `space/` 源码建出空间，不会自动安装 `memory-management` skill，不会自动注册/启用 5 个钩子（旁聊清理、架构审计、待推送检查、快照采集、每日更新检查），不会部署七个工具脚本，也不会把规则写进 `AGENTS.md`。如果用户只说「创建一个记忆空间」，得到的是一个空间壳子：唤醒整理引用的 skill 路径不存在、定时任务卡后面没有钩子、快照采集不会自己跑，却很容易误以为部署完了。部署必须走完下面第 0 步加五步，且以 §6 验收清单为完成门：skill 未装、钩子未注册启用并 dry-run 验证、审计未通过（唯一例外：无克隆降级退出码 2、告警 0、仅哈希比对跳过——不阻塞部署，但不算通过、不报干净）、规则未进 `AGENTS.md`，任何一项缺失都不许报告部署完成，只能报告「空间已建、方案未装完」并列出缺项。

```text
请按附件《Muse 通用分层记忆方案》为我部署整套记忆系统，先做第 0 步再分五步，每步实测验证再汇报，审计验收放最后一步。方案是通用的，不要预设我的业务：主题划分按我实际的生活与工作来，可选层（人物页等）我没需求就不要建。新装空间 slug 用定版 memory-manager（见 §4.9），不要自创 slug；若已有部署空间（如 slug 为 ji-yi-guan-li），保留实际 slug、不要改名重建，所有路径/skill 占位按实际 slug 适配。

0. 先查 SHA、再按 SHA 下载源码（顺序不能反，避免下载途中 main 移动导致版本戳与源码对不上）：先查远端 main 的完整 SHA——`git ls-remote https://github.com/jarvis000000/muse-layered-memory.git refs/heads/main`，无 git 时用 GitHub API `https://api.github.com/repos/jarvis000000/muse-layered-memory/commits/main` 取 sha 字段；记下这个 SHA。然后下载该 SHA 的归档（无需 GitHub 账号、无需克隆）：`curl -fL -o /tmp/muse-layered-memory-<SHA>.tar.gz https://github.com/jarvis000000/muse-layered-memory/archive/<SHA>.tar.gz`。校验：`tar -tzf` 能完整列出、顶层目录是 `muse-layered-memory-<SHA>/`、且 GUIDE.zh-CN.md、space/space.json、skills/memory-management/SKILL.md、space/hooks/ 五个 .sh、tools/ 与 space/tools/ 七个部署脚本加第八个工具 bootstrap.py 都在；任一缺失就停下报告，不要拿残缺源码继续。源码去向：归档顶层目录是 muse-layered-memory-<完整 SHA>/，解压后**改名**为 ~/workspace/muse-layered-memory-<SHA 前 12 位>/（如 `tar -xzf <归档> -C ~/workspace && mv ~/workspace/muse-layered-memory-<完整 SHA> ~/workspace/muse-layered-memory-<SHA 前 12 位>`；不改名则下面 repoDir/MEMORY_REPO_DIR 的 12 位路径指向不存在的目录）作为本次部署的只读参考源码保留，并把该路径写入版本戳的 repoDir 字段（第 5 步）、当前 shell 里 export MEMORY_REPO_DIR=~/workspace/muse-layered-memory-<SHA 前 12 位>（更新比对与审计哈希校验都以它为准；脚本默认路径是克隆位 ~/workspace/muse-layered-memory，不写 repoDir/不 export 时归档部署会一直降级、自愈只修 mode，不要解压进记忆目录、不要与记忆数据混放）；若我已有克隆 ~/workspace/muse-layered-memory，则以克隆 HEAD 为准并确认它与上面 SHA 的关系。最后在源码目录跑只读盘点 `python3 tools/bootstrap.py`，把已就位/待办清单发我确认再动手（它不改任何文件）。
1. 整理记忆：盘点 MEMORY.md、memory/topics、每日流水、L0 文件与现有记忆相关任务；备份原 MEMORY.md；把正文按主题合并迁入主题文件（无归属的按我的实际主题新建，骨架用 §2.4）；MEMORY.md 改成纯路由索引（模板 §2.1，每文件只路由一次）；把 §2.2 核心规则与 §2.3 旁聊规则原文合并进 AGENTS.md（改前备份、经我同意，不整文件覆盖）；建 memory/topics/memory-architecture.md 规范与 side-chat-no-memory.md。此时不要跑审计验收——钩子与空间还没装，审计的部署健康检查必然告警；可以先跑一次看架构类告警作参考，但不以退出码判定成败。
2. 部署七脚本到 ~/workspace/memory-tools/（memory_audit.py、find_duplicates.py、check_update.py、evidence_log.py 来自仓库 tools/；collect_memory_snapshot.py、backup_retention.py、apply_write_queue.py 来自 space/tools/，全部整文件复制后 `chmod 444` 只读；以 `python3 <路径>` 运行、不需执行位），按 §3.5 的七条安全验证命令逐个实测（find_duplicates.py 用 --help 验证、只打印用法不扫描，不要无参直接运行验证）。
3. 部署守卫与钩子：建 ~/workspace/side-chat-memory-guard/README.md（整份按 §3.2 模板原文，口径以仓库模板为准；既有部署更新时同样整份刷新为 §3.2 现行原文并回读与模板逐字核对，旧版口径如正式扫描时刻、白名单/授权哈希/基线登记、证据流水不扫描、scan_error 容错不得残留；审计/bootstrap 不查守卫 README 内容，不能以审计通过代替刷新核对）与 authorized-hashes.txt（授权哈希/基线/白名单是状态数据，刷新 README 时绝不覆盖）；主题文件（如 ~/memory/topics/side-chat-no-memory.md、memory-architecture.md）里的现行口径同批核对更新（历史记录原文保留、另加带日期的现行口径，不改写历史）；5 个钩子按 §3.6 注册表逐个注册启用——脚本整文件复制到 ~/hooks/scripts/<id>.sh 并 `chmod 444` 只读、poll_interval_secs 与完整 prompt 照表粘贴；逐个走平台 hook dry_run 验证（普通 shell 直跑报 HATCH_HOOK_RUNTIME missing 是预期、不是故障，不要改脚本）；在平台钩子列表核对 enabled 与上次/下次触发。时刻均为 Asia/Shanghai。
4. 创建「记忆管理」空间：新装 slug 定版 memory-manager（已有部署保留实际 slug），经平台空间构建流水线用 space/ 源码构建（不要在本机跑 bun run build 当部署，client 只能平台构建，见 §4.9），规格严格按 §4。建好后做首次手动同步快照，确认空间显示真实文件数（点击同步先比指纹：不一致导入脚本快照、缺失/失败当场重采，失败明示不静默）；把快照范围与密钥排除口径（§4.11/§4.12）向我说明，尤其密钥命名文件排除与「判定只看路径名不扫内容」这一条。
5. 收尾与验收（顺序固定，审计最后）：空间建好、实际 slug 确定之后，才把 skill 装到 ~/workspace/custom-skills/memory-management/SKILL.md 并把其中 <your-space-slug> 占位替换为实际 slug（新装 memory-manager，既有部署如 ji-yi-guan-li 就填它；提前替换会与实际空间对不上；skill 里占位只有一处字面出现，替换后回读确认无占位残留、且填入的正是实际 slug）；原子写版本戳 ~/workspace/memory-tools/scheme-version.json，格式 {"version":1,"commit":"<第 0 步查到的 SHA>","deployedAt":"<当前带时区 ISO8601 时间，如 2026-12-29T10:00:00+08:00>","source":"archive","repoDir":"~/workspace/muse-layered-memory-<SHA 前 12 位>"}（repoDir 记归档解压目录，审计/采集/自愈钩子据此找参考源码；克隆部署可省略或写克隆路径）（克隆部署写 "clone"，commit 写克隆 HEAD）；再跑一次 `python3 tools/bootstrap.py` 对照待办清零（**清零只是 bootstrap 盘点项清零，不等于部署完整**：bootstrap 不盘点 ts-spaces 空间是否存在、守卫 README 内容、主题文件是否齐全、praise 状态文件是否被误预建，这些按 §6 完整验收清单另行逐项实测）；最后跑审计验收 `python3 ~/workspace/memory-tools/memory_audit.py` 要求退出码 0 已验证干净才算通过（无克隆部署降级退出码 2、告警 0、仅哈希比对跳过时不阻塞部署，但不算通过、如实报降级不报干净；退出 1 告警必须处理），并按 §6 清单逐项实测（getOverview 真实数据、落盘链一笔含 L0 文件工具兜底、关于卡片版本与版本戳一致）；把空间入口发我，请我亲自点击验证。证据规矩此后生效：记忆写入汇报给文件路径+行号+关键原句，经 evidence_log.py 入本对话流水并附导航卡片（见下）。
```

建造空间时给建造者的补充数据要求：把真实文件清单（分组、路径、大小、修改时间）、5 个钩子的启用状态/脚本路径/上次自动触发/上次正式扫描与结果（读日志核实，Asia/Shanghai）写进建造要求，明确「以本机实时读取为准，不要编造」。

---

## 6. 验收清单

完整验收以本清单为准：`bootstrap.py` 待办清零只是它盘点到的那部分（MEMORY.md、topics 目录、AGENTS.md 规则、skill、七脚本、钩子定义、快照、版本戳）清零，**不等于部署完整**——bootstrap 不盘点 ts-spaces 空间是否存在、守卫文件与守卫 README 内容、主题文件是否齐全、praise 状态文件是否被误预建；下面标「bootstrap 不盘点」的条目必须另行实测，不能以清零代替。

- [ ] （bootstrap 不盘点）ts-spaces 空间真实存在：`~/workspace/ts-spaces/<实际 slug>/` 目录与其中的 `tools/` 三脚本副本（collect/backup_retention/apply）在位且与 `~/workspace/memory-tools/` 同版，空间经平台流水线构建、能打开（不只是源码在仓库里）。
- [ ] （bootstrap 不盘点）守卫在位且口径现行：`~/workspace/side-chat-memory-guard/README.md` 已整份刷新为 §3.2 模板现行原文并回读核对（审计/bootstrap 不查其内容），`authorized-hashes.txt` 存在且未被刷新覆盖。
- [ ] （bootstrap 不盘点）主题文件齐全：`~/memory/topics/memory-architecture.md` 与 `~/memory/topics/side-chat-no-memory.md` 存在、内容为现行口径且各在 MEMORY.md 路由一次（bootstrap 只查 topics 目录存在）。
- [ ] （bootstrap 不盘点）praise 未误预建：`~/workspace/memory-tools/praise-memory.json` 不存在、`~/memory/topics/praise-memory.md` 与其路由未预建（详见下面夸奖记忆条）。

- [ ] MEMORY.md 纯索引 <4000 字，审计脚本退出码 0 已验证干净才算通过（或无克隆降级退出码 2、告警 0、仅哈希比对跳过：不阻塞部署，但不算通过、明确不报干净），主题全部被路由。
- [ ] AGENTS.md 含分层核心规则（逐层加载/不重复索引、证据规则、证据流水+导航卡片、先加载 skill 硬规则、夸奖记忆默认关规则 §1.9）与 side-chat-no-memory:v1 标记（`tools/bootstrap.py` 逐项盘点，缺项只报告、经同意备份后合并，不整文件覆盖）。
- [ ] 夸奖记忆默认关：部署后 `~/workspace/memory-tools/praise-memory.json` 不存在（未被创建、更没有预置 `enabled=false`），`~/memory/topics/praise-memory.md` 与其 MEMORY.md 路由也不预建；只有用户在空间开启并落盘后才建开关文件，首次记录夸奖时才建主题文件+路由（§1.9）。
- [ ] `memory-management` skill 已安装到 `~/workspace/custom-skills/memory-management/SKILL.md` 且能被加载（空间唤醒派发引用此路径，未装则整理/审计协议不存在）。只建空间、未装 skill = 未部署完成。
- [ ] 全部钩子已按 §3.6 注册表注册并启用（id/间隔/完整 prompt 齐全），平台 dry_run 正常（shell 直跑报 HATCH_HOOK_RUNTIME missing 是预期，不算验证），日志有自动轮询与正式扫描记录，载荷不含记忆原文。钩子脚本文件存在于仓库不等于已注册启用，必须在平台钩子列表里实测到。空间 slug 为定版 `memory-manager`（或既有部署的实际 slug，未为凑定版改名重建）、经平台流水线构建（§4.9）；skill 的 slug 占位已在空间建好后替换为实际 slug；bootstrap 待办清零；审计验收最后跑，退出码口径与上一项一致：0 已验证干净才算通过，或无克隆降级 2（告警 0、仅哈希比对跳过）不阻塞部署但不算通过、不报干净。
- [ ] 空间 getOverview 返回真实数据（文件数、审计、钩子时间与日志一致），非空、非误报成功；分类与该用户实际层一致，无空分类、无业务预设。
- [ ] 文件点击进详情、编辑保存回原文件且有备份、system_prompt 等记忆文本可编辑且标注可能被恢复、执行类脚本只读不可保存、密钥路径读写被拒；备份卡能列出真实备份，预览/恢复/删除/清空经确认后真实生效且列表刷新。
- [ ] 双搜索框同时生效且真过滤列表；正文命中标记与详情高亮定位正常。
- [ ] 弹窗对话：新建聊天、历史 2 行摘要、恢复对话、回复路径点击跳转、返回栈逐级返回；会话口径实测——同一对话框连发 3 次历史只 +1、统计按会话数、详情与恢复含全部 3 轮，新建聊天再发才再 +1；指代追问实测——先确立指代对象再发只含指代词的追问（含恢复旧会话后发送），回复应正确承接上文，证明派发带上下文而非只恢复 UI。
- [ ] 滚动都在容器内；左侧卡片层级清楚；无方形激活外框；详情默认只有编辑按钮，脏退出有确认。
- [ ] 每小时快照钩子与自动刷新存在且启用；手动同步后快照时间更新、提示条自动消失；模拟同步失败时总览显示 refreshError 且可手动关闭（auto/manual 都不静默）。
- [ ] 七脚本已部署到 `~/workspace/memory-tools/` 且逐个可运行：`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`、`evidence_log.py`（ts-spaces 旧副本已删或同版，审计无漂移告警）。
- [ ] 落盘链实测：保存一文件后离开空间，派发走 getWriteQueueBatch 取 ops→临时文件→`apply_write_queue.py --ops`→saveWriteQueueResult 回执，note 含 `backups/<name>.bak`；新建/恢复已删除文件 note 含「新建」；no-op 明说 no-op；滞留超 2 分钟的操作被轮询落盘、外部定时调用 refreshMemory(mode=auto) 时强制落盘（默认无此调用方）；超时口径 12 分钟；另测一笔 L0 受保护文件（如 TOOLS.md）保存落盘：脚本 permission 回执后文件工具兜底成功、真实文件已改、备份在 backups/、队列归零。
- [ ] 5 个钩子全部注册启用并 dry-run 通过（清理 00:30/审计 01:10/待推送每分钟/快照每小时/更新检查每天首次轮询，Asia/Shanghai）；「关于」卡片 getAbout 显示本地/远端版本，checkUpdate 只比对不同并回写规范字段，有更新时显示「有更新」+「复制更新提示词」（复制提示词粘贴主聊天、空间永不自动拉取）；check_update 的 inconclusive/needs_deploy_stamp 如实呈现、不误报更新。
- [ ] 路由指向静态清单外路径不收录已验证；白名单 cyrb53 完整行 hash 与清理钩子一致（加白名单后钩子排除计数正确）；重复行删行只删指定处数、回读计数正确；备份保留默认关已验证（无 opt-in 时只报告不删；`--enable`/配置文件启用后每源最近 5 份/超 30 天清理/最新永不删，dry-run 核对）。
- [ ] 记忆写入汇报遵守证据规矩（文件路径+行号+关键原句，删除给复查结果；证据经 `evidence_log.py append` 入本对话流水，汇报附一张原生导航卡片直达证据文件，正文只留结论）。证据卡片可在空间「关于」区开关（默认开=附导航卡片，关=一行简版证据），状态经写队列同步到 `~/workspace/memory-tools/evidence-card.json`，汇报前读该文件，缺失默认开。每日清理钩子纯脚本删超 7 天证据流水，会话已删的靠 keep 列表对照删。
- [ ] 盘点范围可在空间内增删改（自定义路径经写队列同步 `~/workspace/memory-tools/inventory-scope.json`，collector 下次采集生效；路径须 home 内 .md/目录，脚本/守卫只读区拒绝，删默认范围需确认）。改范围只影响采集收录与空间展示，不影响审计路由检查与记忆文件本身。
- [ ] 更新模型（简化版）：只比对本地与远端是否不同——有克隆比 HEAD、无克隆比版本戳 commit（部署时按 §5 第 0 步写规范版本戳 `{"version":1,"commit":...,"deployedAt":...,"source":...,"repoDir":...}（repoDir 为归档解压目录，克隆可省略）`，公开仓库只读、无需 GitHub 账号）；不同则关于卡片显示「有更新」+本地/远端版本+「复制更新提示词」，复制提示词粘贴到主聊天，由 Muse 按 §8 拉取合并/归档增量部署、备份并保留本地修改、不动记忆数据、重写版本戳。无网络查不到远端如实显示无法判定。
- [ ] GitHub 更新是可选功能：没关联 GitHub/无本地克隆/无 git 也能完整使用记忆方案（分层、钩子、空间、落盘都不依赖 GitHub，空间由本地源码构建），只是没有自动更新检查——关于卡片相关按钮禁用并说明原因，更新检查钩子不反复唤醒报错，升级靠手动下载新版按 §8 增量部署。
- [ ] 关于卡片在页面最下面；有更新时卡片显示双 SHA 与「复制更新提示词」入口，提示词可复制；空间内无两步确认拉取、无分叉处理入口。
- [ ] 用户亲自打开空间逐项点击确认手感（探针/沙箱非用户身份无法代替）。

## 7. 已知坑（实测）

1. 空间运行时读不到 home 文件却报刷新成功 → 快照模式 + 空数据拒绝 + 接口实测。
2. 审计探针非用户身份只能看到隐私门禁页 → 界面手感必须用户实测，建造者自测不算数。
3. 历史卡片 line-clamp 被 block 类覆盖导致全文展示 → 内联 clamp + 文本硬截断 + 高度封顶三重保险。
4. 过滤只改标题不改列表 → 验收时真输入关键词看列表变化。
5. 整页滚动而非容器滚动 → 固定高度壳 + 列表区 overflow，逐页检查。
6. 跳转后返回列表断链 → 导航历史栈恢复视图/对话/搜索/滚动。
7. 规则只写进计划没落到执行层（钩子 prompt、审计脚本、AGENTS）→ 三处同步并在下一周期真跑验证。
8. 把某个用户的业务结构当通用方案照抄（人物管理、运营层、固定主题清单）→ 核心只保留逐层记忆，其余按新用户实际需求增减。
9. 授权正则否定词优先：`用户[^，。；]*授权` 会匹配「用户未授权」，否定词（未授权/没有授权/未经授权）必须最先检查并直接判未授权；状态文件字段进 Python 一律走 sys.argv 传参，禁止字符串拼接进 `python3 -c` 代码。
10. 历史/统计按每次发送计数、恢复只恢复单条 → 以 session_id 为基准建模：发送是会话下的轮次，历史与统计按会话，恢复恢复整段会话。
11. 落盘只靠离开事件 → 页面被杀/keepalive 丢失时队列永远滞留；滞留超 2 分钟轮询落盘兜底（refreshMemory mode=auto 预留外部定时调用、默认无调用方，被调用时强制落盘）。自动刷新导入失败静默 → 快照悄悄变旧；失败必须持久化显示并唤醒兜底。回执 note 不校验 → 假成功；note 契约（backups/<name>.bak / 新建标记 / no-op 文案）服务端校验，缺失按失败重试。恢复已删除文件用 sha256("") 当 base → 与空文件混淆被拒重建；base 必须是「不存在」（baseHash="" + 标记）。删重复行用「全文无此行」校验 → 副本语义下假失败/假成功；按出现次数回读计数。路由指向静态清单外还以为会收录 → 三边清单（pathPolicy/采集器/落盘脚本）不一致或清单外一律不收，扩清单三边同批改。check_update 读旧 origin/main、做祖先/分叉判定、或把 inconclusive/needs_deploy_stamp 报成有更新/已最新 → 都是误报；只比对不同，无法判定就明说。空间按钮直接 pull → 沙箱无凭据、绕过本地改动备份；按钮只转交预填指令到主聊天，按 §8 执行。L0 常驻文件（root 所有）指望落盘脚本写 → Operation not permitted、队列反复重试；脚本回执 errorCode=permission，派发改走文件工具直接落盘（备份+回读+note 契约不变），冲突 errorCode=conflict 永不强写。备份保留默认自动删 → 删用户备份成静默默认；默认关只报告，opt-in 显式启用才删。`*.tsbuildinfo` / `*.tsbuildinfo.*` / `.tsbuildinfo.*` 已 gitignore，且存量跟踪副本 `space/client/.tsbuildinfo.client` 与 `space/server/.tsbuildinfo.server` 已从仓库删除/取消跟踪（`git ls-files` 无 tsbuildinfo）；加 gitignore 本身不会删存量跟踪副本，这两份是单独删除的，不要以为加了 gitignore 就等于没了，也不要把本地 ignored 的生成文件重新 add/提交。
12. 只建空间就以为部署完成 → 仓库文件不会自安装：skill、钩子、审计脚本、AGENTS 规则都是独立部署步骤，空间建好只是第 0 步加五步之一；以 §6 清单为完成门，缺项只许报告「空间已建、方案未装完」。

---

*方案版本：通用分层记忆（L0–L3 核心 + 可选扩展）+ 记忆管理空间。*

## 8. 主聊天更新 runbook（拉取 / 合并 / 回滚 / 增量部署）

适用：空间「关于」显示「有更新」、用户点「复制更新提示词」粘贴到主聊天携带预填提示词到主聊天时，或复制卡片提示词粘贴到主聊天发送时（或用户直接在主聊天要求更新）。空间只检查并提供提示词，以下步骤由有真实文件权限的 Muse 在主聊天执行；粘贴提示词后主聊天先只读核查并展示变更清单（文件变更、本地改动保留方案、冲突、备份计划、不动数据清单），停下等用户确认；确认后才备份并部署、验证后汇报。目标：引入远端新内容，同时保证本地修改不变、绝不覆盖记忆数据。

1. **复核**：运行 `python3 ~/workspace/memory-tools/check_update.py` 确认本地与远端仍不同并记下三方值（版本戳 commit、克隆 HEAD（如有）、远端 SHA，三者分开报，见 §3.4 三方对账；三方全不同先按该条判定已部署文件实际对应的源码，不许只改戳凑一致）；已相同只报告已是最新并结束；无法判定（无网络/远端不可达）如实报告停手。缺版本戳先按 §5 第 0 步补写再比对。
2. **备份本地改动**：动手前完整备份——克隆的未提交改动另存 patch/拷贝、本地独有提交记 SHA 并建备份分支或 bundle；将被覆盖的已部署文件（`~/workspace/memory-tools/` 七脚本、钩子脚本、skill、空间源码）先备份到备份目录并列明位置。备份失败停手报告，绝不直接丢弃本地改动。
3. **拉取并引入新内容、保证本地修改不变**：有本地克隆就 `fetch` 后 merge 远端 main（不用 rebase 改写本地历史，绝不 `reset --hard`/`checkout` 硬盖、绝不 force push）；冲突逐个解，本地部署相关改动（部署配置、本地适配、slug 替换、三边契约一致性）保留本地版并逐项报告保留了什么、远端改动如何兼容。无本地克隆就按复核步已固定的远端 SHA 下载归档（`curl -fL -o /tmp/muse-layered-memory-<远端SHA>.tar.gz https://github.com/jarvis000000/muse-layered-memory/archive/<远端SHA>.tar.gz`，不要下载 `archive/main.tar.gz` 再事后查 SHA，竞态会让版本戳与源码对不上）到临时目录，`tar -tzf` 校验顶层目录 `muse-layered-memory-<远端SHA>/` 与关键文件齐全后增量部署，源码保留在 `~/workspace/muse-layered-memory-<SHA 前 12 位>/` 作参考（归档顶层是完整 SHA 目录名，解压后先改名为 12 位目录再部署/写 repoDir，不改名 12 位路径不存在）并在第 6 步把版本戳 repoDir 更新为该路径（否则审计/自愈仍指旧归档目录）：被覆盖文件先备份、检测到的本地改动默认保留不覆盖并逐项报告。
4. **增量部署（只部署变更部分）**：工具脚本同步到 `~/workspace/memory-tools/`、钩子脚本同步到 `~/hooks/scripts/`（同步顺序固定：`chmod 644` 目标 → 复制仓库源码 → `chmod 444` 只读；ts-spaces 旧副本同批更新或删除，防遮蔽）并确认注册/启用状态不变（新钩子要注册启用 + dry-run）；skill 同步到 `~/workspace/custom-skills/memory-management/SKILL.md` 并保留本地 slug 替换；守卫说明 `~/workspace/side-chat-memory-guard/README.md` 整份刷新为 §3.2 现行原文（授权哈希/基线/白名单等状态文件不覆盖），主题文件中的现行守卫口径同批核对（历史原文保留、带日期更新现行口径）；空间源码同步到已部署空间副本（保留本地 slug/名称替换）并按平台方式重建/更新空间；`AGENTS.md` 规则变更只合并规则段、不整文件覆盖用户自己的规则。未变更的部分不重装、不重启。
5. **不覆盖记忆数据**：部署只动代码/脚本/钩子/skill/指南，绝不覆盖 `~/MEMORY.md`、`~/memory/**`、L0 文件、备份目录、白名单/授权哈希/基线、盘点范围与证据开关等用户数据与状态；指南模板与用户实际文件冲突时以用户文件为准、只报告差异。
6. **更新版本戳**：部署成功后原子写 `~/workspace/memory-tools/scheme-version.json`，格式固定 `{"version":1,"commit":"<远端SHA>","deployedAt":"<当前带时区 ISO8601 时间，如 2026-12-29T10:00:00+08:00>","source":"archive","repoDir":"~/workspace/muse-layered-memory-<远端SHA 前 12 位>"}`（克隆部署写 "clone"、repoDir 可省略或写克隆路径；source 只能是这两个字面值之一，不要把说明文字写进值里；归档部署必须带新 repoDir，否则审计/采集/自愈仍指旧归档目录）；旧格式版本戳就此迁移为规范格式。
7. **验证**：跑仓库测试（`space` 下 `bun run typecheck` 与 `bun test tests/`、`python3 -m unittest discover -s space/tests`）、审计 `memory_audit.py`（退出码 0 已验证干净才算通过；无克隆降级 2 只接受告警 0 且「仅哈希比对跳过」，不阻塞更新收尾但不算通过、不报干净）、七脚本逐个可运行、5 个钩子逐个 dry-run、复跑 `check_update.py` 确认本地与远端已相同（或说明本地领先的提交）、空间 `getAbout` 显示已是最新、`getOverview` 实测真实数据。任一失败先用第 2 步备份回滚被覆盖文件并如实报告，不带病宣称完成。
8. **回滚**：代码回滚用 `git revert` 合并提交或切回更新前 commit 后按第 4 步反向增量部署旧版脚本/钩子/skill（用第 2 步备份恢复已部署文件）；钩子异常先停用对应钩子再回滚；记忆数据从未被部署触碰，无需回滚，若误触用备份目录恢复并报告。回滚后重跑第 7 步并报告回滚到哪个版本、哪些文件恢复。
9. **汇报与推送**：汇报更新前/后版本、备份位置、merge/部署了什么、冲突与保留本地改动的清单、记忆数据未动、版本戳已更新、测试与审计结果。本地合并提交如需推送等用户另行确认，不自行推送；CI 现状：本地跟踪 `.github/workflows/ci.yml`，但远端 main 无 `.github/`（无该 workflow），远端 CI 未生效、无真实 run，不要宣称 CI 已运行（复核：`git ls-files .github/workflows/ci.yml` 看本地、远端分支/Actions 看远端）；推送 workflow 文件可能因 token 无 workflow 权限被拒——被拒时保留本地文件、改用有权限凭据或网页提交，推送后到远端 Actions 确认真实 run 后才宣称 CI 生效；tsbuildinfo（`*.tsbuildinfo` / `*.tsbuildinfo.*` / `.tsbuildinfo.*`）已 gitignore，存量跟踪副本 `space/client/.tsbuildinfo.client` 与 `space/server/.tsbuildinfo.server` 已从仓库删除/取消跟踪（`git ls-files` 无 tsbuildinfo），本地 ignored 生成文件勿重新提交。

### 空间源码与 skill 复用

仓库 `space/` 为记忆管理空间脱敏源码（个人示例、称呼、日期已替换为通用占位；时区口径固定 Asia/Shanghai 展示/UTC 存储），`skills/memory-management/SKILL.md` 为配套 skill。复用步骤按 §5 步序走（先查 SHA 再下载归档、bootstrap 盘点、整理记忆、七脚本验证、§3.6 注册表注册钩子并平台 dry_run、平台流水线以定版 slug `memory-manager` 建空间（既有部署保留实际 slug）、空间建好后才装 skill 并把占位替换为实际 slug、写版本戳、审计验收放最后）；新装不要自创 slug，硬编码与可配置边界见 §4.9。装好后任何聊天说整理/审计/记录/激活记忆都会先加载 skill 按协议执行。空间建好后必须做**首次手动同步快照**（点击同步比指纹导入、确认空间显示真实文件数才算通）；验收落盘链时专测一笔 L0 文件（如 TOOLS.md）走文件工具兜底。


## 构建可复现与工程化

- 依赖锁定：`space/bun.lock` 已随仓库提交（在 Muse 宿主机上 `cd space && bun install --lockfile-only` 生成）；换机/更新依赖后重新生成并同批提交。注意 lockfile 里 `@hatch/space-sdk` 一条记录的是宿主机绝对路径（见下），其余依赖版本由 lockfile 锁定。
- `@hatch/space-sdk` 绝对路径依赖：`space/package.json` 里是 `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`（无 semver；tarball 内实际版本 0.21.1，lockfile 记其 sha512，见 §4.9），只在 Muse 宿主机上存在，公开 CI 与他人机器上装不上。替换办法（二选一，不要把大文件擅自 vendor 进仓库前先确认体积与授权）：①vendored——把 tarball 放到仓库内如 `space/vendor/space-sdk.tgz`，依赖改相对路径 `file:./vendor/space-sdk.tgz`，并在 CI 恢复真实 install/typecheck/build；②相对路径指向本机 SDK 拷贝——把 tarball 拷到克隆旁固定位置，依赖改 `file:../space-sdk.tgz` 之类相对路径。改完重跑 `bun install --lockfile-only` 更新 lockfile。
- 常用脚本（`space/package.json`，以其实际脚本为准）：类型检查统一用 `bun run typecheck`（在 `space/` 下跑；脚本内部是对 client 与 server 两套 tsconfig 跑 `bun x tsc --noEmit`，只查类型不产出）——不要裸跑 `tsc`/`bunx tsc` 或只查一套 tsconfig，口径与 workflow 的 typecheck 步骤一致（远端 CI 是否生效见下，以真实 run 为准）；`bun run test` = `bun test tests/`，只跑 `space/tests/*.test.ts` 的 TS 单测（pathPolicy 行为单测 import 服务端模块，actions/client/privileged 以源码钉子覆盖），不含 Python 测试——全量验证 = `bun run typecheck` + `bun run test`（或 `bun test tests/`）+ 仓库根 `python3 -m unittest discover -s space/tests`，只跑 `bun run test` 不等于跑完全部测试（§8 第 7 步同口径）。`build`/`build:client`/`build:server` 脚本定义虽在 package.json 里，但**不是部署命令**：client 只能由平台空间流水线构建发布（§4.9），本机跑 build 不上线、缺 SDK 还会失败，不要写进部署/更新步骤。
- CI 现状：本地跟踪 `.github/workflows/ci.yml`，但远端 main 无 `.github/`（无该 workflow），远端 CI 未生效、无真实 run，不要宣称 CI 已运行（复核：`git ls-files .github/workflows/ci.yml` 看本地跟踪，远端分支与 Actions 页看远端文件/真实 run）；该 workflow（推送生效后）跑 Python unittest（`space/tests`，测试已随仓库跟踪、每次必跑，无测试文件即失败而非跳过）、shipped Python 工具语法检查、TS 单测（bun 版本钉死与 `space/package.json` 的 `packageManager` 一致，现 1.3.10，升级两处同批改）；install/typecheck/build 在 SDK tarball 不可用的环境里容错跳过并打 warning（不是假绿），import `App.tsx`/react/`@hatch/*` 的 TS 测试文件（无 install 时连加载都做不到）同样按 import 扫描排除并逐个 warning 点名、其余只依赖 bun 内置模块与相对路径的 TS 测试照常必跑，宿主机或 vendored 后自动真跑全量。注意：推送 `.github/workflows/` 下文件可能受 workflow 权限限制（token 无 workflow scope 时远端拒绝该文件），文件在仓库里不等于 CI 已在远端运行——推送后必须到远端 Actions 确认有真实 run 才能宣称 CI 生效；被拒时保留本地文件，改用有 workflow 权限的凭据或网页端提交，不要删文件假装没这回事。
- 构建产物不入仓：根 `.gitignore` 覆盖 `node_modules/`、`.bun-cache/`、`dist/`、`*.tsbuildinfo`、`*.tsbuildinfo.*`、`.tsbuildinfo.*`，新生成的 tsbuildinfo 不会被跟踪（本地生成文件，勿提交）；存量跟踪副本 `space/client/.tsbuildinfo.client` 与 `space/server/.tsbuildinfo.server` 已从仓库删除/取消跟踪（`git ls-files` 无 tsbuildinfo；本地 ignored 生成文件保留与否不影响仓库，勿重新提交）；`space/server/.generated/` 是构建生成物（可重建）已入 `.gitignore`，但存量文件仍被 git 跟踪，待构建流水线能在 CI 重建后再 `git rm --cached` 取消跟踪。
- `space/client/src/App.tsx` 体量拆分评估（后置，不强拆）：单文件数千行，含面板/详情/备份/白名单/弹窗等全部视图与大量共享状态（导航栈、热合并、写队列补丁）。强拆需先抽共享 hooks 与类型、逐视图迁移并逐项回归移动端与热更新行为，风险与收益不成比例；结论是后置——待下一次大改 UI 时按视图分文件（panel/detail/backup/whitelist/dialog）顺带拆，本轮只做小改（flush 去重、只读口径文案）。

## 性能与 token 优化

- 定时检查一律纯脚本钩子，空静默零AI，有事才唤醒；禁止AI定时轮询。
- 快照每小时脚本采集、增量导入（contentHash只传变化文件）；大文件服务端 `readFile` 支持 offset/limit 字符切片分段取（返回 totalChars/hasMore），客户端无分页懒加载 UI。
- skill分级读取：小任务只读路由+目标主题；整理先哈希只读变化文件。
- 限制文案扫描索引缓存；备份每源留5份/30天；钩子日志轮转500行；待推送镜像时间戳自愈。
- 规则单一真相源在架构规范，skill与指南只引用不复述。

- 唤醒AI入口盘点：定时与事件触发全部列出，脚本能做的（白名单同步、文件增删、计数）绝不唤醒AI、不刷新页面。

- 任务停止与超时：执行中任务可单个/全部停止，超时统一 12 分钟（任务运行/落盘回执窗口/token 有效期同一口径），超时未回写自动标记失败，迟到回写拒绝。

- 重复检查先跑 tools/find_duplicates.py 脚本候选，AI只确认合并。
- 编辑/白名单原地更新不刷新；文件删除二次确认先备份；图片路径可点击预览。

- 热更新：文件变更原地补丁，不整页重拉/不改路由；离开页面才后台获取合并。文件详情默认预览，预览编辑双态命中高亮。

- 写队列：空间服务端是隔离沙箱非真实home，写操作入队、离开空间统一批量落盘真实home；操作期间热更新不刷新。

- 落盘派发链：getWriteQueueBatch 取 ops→写临时文件→apply_write_queue.py --ops 落盘→saveWriteQueueResult 逐项回执（note 契约服务端校验）；Muse 不逐项手工执行。滞留超 2 分钟轮询落盘、外部定时调用 refreshMemory(mode=auto) 时强制落盘（默认无此调用方）。任务记录可展开详情。

- 落盘冲突不覆盖、保留队列：baseHash 不符即冲突拒绝、原文件不动，操作保留在队列等用户决定（重新同步后重试或放弃），不做三方自动合并，禁止反复重试强写。

- 系统提示词与安全分类：平台内部文件纳入扫描盘点只读，限制扫描覆盖。

刷新策略（进空间即最新）：待推送钩子每分钟指纹检测，记忆变化即纯脚本重采快照文件（不唤醒 AI），指纹快照基本就是最新真实数据；快照钩子每小时兜底采集（备份保留/日志轮转每日 02:20 后）。点击「同步快照」先比指纹不看时间：指纹一致提示已最新并提供强制重新同步，不一致直接导入脚本快照，缺失/失败才唤醒当场重采；打开空间导入最新采集，指纹一致永不唤醒。同步提示条随任务结束自动消失（成功短暂显示后关闭、失败保留可手动关闭），页面原地热更新、不刷新。
