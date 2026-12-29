# Muse Layered Memory · Muse 通用分层记忆方案

**English** | [中文](#中文介绍) · [中文完整指南](GUIDE.zh-CN.md) · [English guide](GUIDE.en.md)

> **One line:** a layered memory system for [Muse](https://muse.ai) personal agents — a tiny routing index always injected, detail loaded on demand, script-only guards that cost zero AI when clean, and a management space that mirrors the real files.

Designed, built and battle-tested in a real daily-use environment, then generalized (no personal business structure) so any user's Muse can deploy it. **The complete memory space can be replicated quickly:** hand the guide to your Muse and it follows the deployment order and acceptance checklist to rebuild the same space, guards, hooks and tools in your own environment. Nothing in this repo self-installs; deployment is a guided, verified procedure (see [Quick start](#quick-start)).

![Layered memory architecture](docs/images/architecture.svg)

## Why

A personal agent's memory rots in two directions: everything dumped into one giant injected file (burning context every turn, contradicting itself), or details scattered so the agent guesses instead of reading. This scheme fixes both with one idea: **layered memory** — the more permanent, the smaller and higher; the more detailed, the lower and loaded on demand. Three principles run through everything:

1. **Index and content are separate** — only identity/rules and a small routing index are auto-injected.
2. **Scripts guard, AI handles exceptions** — every scheduled check is a pure script, silent and zero-cost when clean.
3. **Side chats are no-memory by default** — nothing crosses into memory without explicit, named authorization.

## Feature map

Everything below is implemented in this repo; the core contracts (path policy, write queue, update/stamp, hook shell behavior) carry Python + TypeScript tests, while deployment steps, platform interactions and UI feel are verified by the guide §6 acceptance checklist on a real host, not by CI. Details live in the guides.

### Memory model

| Feature | What it does |
|---|---|
| Four layers (L0–L3) | L0 identity & rules and L1 routing index auto-injected; L2 one topic file per theme, opened on demand; L3 daily log for search recall |
| Pure-index `MEMORY.md` | Routes "which scenario opens which file" only — no content, summaries or status snapshots; audit enforces size and routing |
| Layered loading, no duplicate indexing | Index topics (material library, people/groups INDEX) route internally by tag/entry; detail files are never routed from `MEMORY.md` twice |
| Optional extensions | People/group pages, material detail files, project workspaces — created only when actually needed, never empty layers |
| Record/activate gate | Before writing or acting on memory, check for duplicates/conflicts; show conflicts to the user, merge only with permission |
| Evidence rule | Main reply keeps only the conclusion; evidence (path + line + key sentence, deletions: re-check) is logged via evidence_log.py with one memory.item navigation card, never inlined (toggle off = one-line brief) — "saved" alone is not completion |
| Per-chat evidence log | `evidence_log.py` appends to `~/memory/evidence-<chat>.md` (two-level titles, newest on top); the reply attaches ONE native navigation card (`memory.item`) — no iframe cards, no anchors. Toggle in the space About card; logs older than 7 days auto-cleaned |
| Praise memory (opt-in, default off) | About-card toggle (default off) synced via write queue to switch `~/workspace/memory-tools/praise-memory.json` (missing = off, never created by deployment); when the user turns it on, explicit praise is recorded — praised content/practice/scenario/verbatim words/date, nothing inflated, small talk excluded, side-chat praise only with explicit named authorization — in `~/memory/topics/praise-memory.md` (file + `MEMORY.md` route created on first write), read before similar tasks, writes via evidence log + navigation card (guide §1.9) |

### Guards (script-only, zero AI when clean)

| Feature | What it does |
|---|---|
| Side-chat no-memory | Daily script scan for unauthorized side-chat memory; wakes the agent only with candidates. Retention only via shared whitelist (cyrb53 full-line hash, same algorithm in space and hook), authorized hashes, or baseline — inline authorization wording never passes |
| Restriction whitelist | Space UI to review restriction-wording hits, whitelist lines, delete lines; sync is content-addressed and idempotent, anti-wipe guard rejects empty-export overwrites while user-initiated deletions (force/all) pass |
| Architecture audit | `memory_audit.py`: index purity, routing completeness, deployed-vs-repo drift (repo→deployed direction), hook definitions enabled/parseable, snapshot freshness, directory permissions; honest in no-clone mode (missing pieces fail; no clone = explicit DEGRADED exit 2, zero warnings, only the hash check skipped — does not block deployment, but is not a pass and never false-clean) |
| Duplicate detection | `find_duplicates.py` script-first candidates (exact + high-similarity); AI only confirms merges |
| Bootstrap inventory | `tools/bootstrap.py` read-only done/to-do inventory before deployment; show the list and get owner confirmation before changing anything. Empty to-dos only clear bootstrap's own inventory — not a complete deployment (space existence, guard README, topic files, praise pre-creation are checked per guide §6) |
| Hook registry | Guide §3.6 tables all five hooks: id, interval, timeout, formal time, full wake prompt, platform `dry_run` (plain-shell `HATCH_HOOK_RUNTIME missing` is expected); deploy/update replaces script + prompt together and reads back the platform definitions |

Five hooks, all Asia/Shanghai (stored UTC, displayed Asia/Shanghai): side-chat cleanup (hourly poll, formal after 00:30), architecture audit (hourly, after 01:10), pending-push watch (every minute), snapshot collect + maintenance (hourly collect; backup retention/log rotation daily after 02:20), repo update check (hourly, first poll each day).

Seven tools deploy to `~/workspace/memory-tools/`: `memory_audit.py`, `collect_memory_snapshot.py`, `backup_retention.py`, `apply_write_queue.py`, `find_duplicates.py`, `check_update.py`, `evidence_log.py`.

### Snapshot & sync (enter the space, see the latest)

| Feature | What it does |
|---|---|
| Fingerprint-triggered collect | Every minute the pending-push hook fingerprints the collector inventory except `hooks/logs/` (log appends churn every poll and must not self-trigger collection); on change a pure script re-collects the snapshot file — no AI wake. Hourly collect as backstop |
| Click-to-sync fingerprint verdict | "Sync snapshot" compares fingerprints, never age: collected-snapshot content fingerprint (inventory files except `hooks/logs/`, plus backups and audit status) equal to the stored one → "already latest (fingerprint match)" with a force-re-sync option, no collect/import/wake; different → import the script-collected snapshot directly; missing/corrupt/import-failed → wake Muse to re-collect on the spot |
| Incremental import | contentHash-incremental; out-of-scope entries filtered and counted, never whole-snapshot rejection; metadata-only entries never backfill old full text |
| Hot update | Page merges in place — no refresh, scroll/search/edit state preserved; consecutive hot-merge failures back off exponentially, switching views or returning to the foreground resets the backoff for an immediate retry; sync banner auto-dismisses on success, stays dismissible on failure |
| Scroll isolation | Per-category / per-file / preview-vs-editor scroll positions; nested wheel chaining in preview and tables |

### Management space

Panel-style file manager (38 actions) mirroring the whole structure:

| Feature | What it does |
|---|---|
| Category navigation | Auto-generated from the routing index plus a full VM inventory (system docs, alignment, skills, goals, hooks, config) |
| Inventory scope panel | Lists what is included/excluded and why; scope is editable (add/remove/restore defaults) with one list kept identical on three sides (server pathPolicy / collector / apply script); deleting a custom entry never invalidates the whole snapshot (7-day retired window for import, write permission follows current scope only); a draft differing from the saved scope is dirty with an unsaved-changes prompt (leave/discard confirms), reverting to the saved scope clears it |
| Edit with write queue | Memory text editable (incl. system-prompt snapshot); every edit auto-backs-up; writes queue and flush on leave via a fixed dispatch chain (`getWriteQueueBatch` → mktemp 600 ops file → token via environment, never argv → `apply_write_queue.py` → per-item receipt with server-validated note contract). Stranded >2 min flushes from polling; conflicts never force-written |
| Flush preview | Click the pending count: modal lists every op (type, target file, summary, enqueue time, status/failure reason) before "flush now" |
| Read-only scripts, sealed | Executable scripts are read-only display; every write path refuses them (enqueue, dispatch, batch, receipt, snapshot overlay). Deployed scripts sync only repo→deployed, never restored from snapshot/ts-spaces/backups. Permission fallback is L0-whitelist only, via file tools with the same backup/readback/receipt contract. Hook execution gate: a corrupt deploy stamp (including valid JSON with no valid commit) or an inconsistent declared/clone anchor (incl. a clone-source stamp whose clone/.git is gone, declared repoDir or not — archive+repoDir keeps the declared canonical anchor) refuses execution (fail-closed, exit 126); seal-only degradation only where no anchor was ever declared (no-stamp/no-repo first install, archive stamp without repoDir and no clone, archive stamp beside an undeclared stale default clone/copy) — separately, with no git binary a git anchor cannot be read and even a declared one degrades to seal-only (a declared no-git canonical is still compared); worktree/separate-git-dir .git files are legitimate when the gitdir is structurally valid (HEAD, commondir objects/refs, backlink when present; guide §4.1) |
| Dual search | Filename + full-text together, hit highlighting, jump-to-line; preview/edit dual state |
| Wake-Muse dialog | Organize / modify / search / audit / cleanup in a chat popup, modeled by `session_id`: history counts sessions, restoring a conversation restores all turns and dispatch context (capped 20 turns / ~30k chars, truncation declared) |
| Task records | Per-session runs with detail modal: every turn's status, times, full input and output summary; stop single/all; uniform 12-minute timeout |
| Scheduled-task cards | All five hooks: status, last poll, last formal scan, next run, history, enable/disable |
| Audit badge | Warnings collapse into an "Audit warnings N" badge; click for the detail modal — never inline noise |
| Backups card | Preview / restore / delete / clear; retention opt-in (off by default, report-only; enabled → newest 5 per source, >30 days deleted, newest never deleted) |
| Image preview | Image paths clickable; first open caches into space blob storage |
| Mobile layout | Container-internal scrolling, back-stack navigation that never breaks the memory chain |

![Memory management space — main view](docs/images/screenshot-main.png)

*Main view: category navigation, dual search, audit badge and pending-flush count.*

![Editing MEMORY.md in the space](docs/images/edit-demo.gif)

*Edit demo: open a memory file, edit it in place, and queue the write for flush.*

![Wake-Muse organize dialog](docs/images/dialog.png)

*Wake-Muse dialog: an organize run with its conclusion and follow-up input.*

![Flush preview modal](docs/images/flush-preview.png)

*Flush preview: every queued operation is listed before anything is written to disk.*

![Task record detail modal](docs/images/task-detail.png)

*Task detail: per-turn status, times, input and output summary.*

![Session context model](docs/images/session-context.svg)

### Update (differ-only, copy-prompt)

No local clone or GitHub account needed. Deployment writes a canonical deploy stamp (`scheme-version.json`: `{"version":1,"commit":...,"deployedAt":...,"source":"archive"|"clone","repoDir":...}` (repoDir required for archive, optional/clone path for clone; commit = deployed source SHA)). The daily check only compares whether local differs from remote (clone HEAD, else stamp commit); inconclusive / needs-deploy-stamp are reported truthfully, never as update or up-to-date. When different, the About card shows "update available" and a **Copy update prompt** button — paste it into the main chat; the prompt first shows a change list and waits for confirmation, then backs up, preserves local modifications, deploys, verifies and reports, never overwriting memory data, never auto-dispatching (guide §8). The About card re-reads the local stamp, so a finished update shows immediately. Stamp commit, clone HEAD and remote main are three different values: remote differing from the stamp is simply "update available", but if all three differ, reconcile by hand before touching the stamp (the audit validates the stamp's shape only, and with a clone the update check compares HEAD vs remote only — neither proves three-way agreement; guide §3.4).

![About card with update available](docs/images/about-update.png)

*About card: local vs remote version, check-update and copy-update-prompt actions.*

## Architecture

```text
L0 Identity & rules (injected)   ~/IDENTITY.md  ~/USER.md  ~/SOUL.md  ~/AGENTS.md  ~/TOOLS.md
L1 Routing index (injected)      ~/MEMORY.md        ← scenario → file only, no content
L2 Topic detail (on demand)      ~/memory/topics/<slug>.md
L3 Daily log (search recall)     ~/memory/YYYY-MM-DD.md
Optional: people/groups pages, memory/materials/<id>.md (routed via their index, never from L1)

Guards (pure script, silent when clean, Asia/Shanghai):
  side-chat-memory-daily-cleanup   hourly poll, formal after 00:30
  memory-architecture-audit        hourly poll, formal after 01:10
  memory-pending-push-watch        every minute: pending-push mirror + fingerprint collect
  memory-snapshot-daily            hourly collect; maintenance daily after 02:20
  memory-repo-update-check         hourly poll, formal first poll each day (differ-only)
  seven tools in ~/workspace/memory-tools/

Management: "Memory Manager" space (full-stack web artifact, canonical slug memory-manager; existing deployments keep their actual slug)
  panel file manager + wake-Muse dialog + task cards + About/update card
```

## Quick start

Hand [GUIDE.zh-CN.md](GUIDE.zh-CN.md) (or [GUIDE.en.md](GUIDE.en.md)) to your Muse to **quickly replicate the complete memory space** — space, five hooks, seven tools, skill and rules, verified end to end. Deployment order (guide §5): check remote SHA first → download archive → `bootstrap.py` inventory (confirm the done/to-do list) → organize memory → seven tools → five hooks (register + enable + dry-run) → space → skill + deploy stamp → audit acceptance last.

> **Warning: creating the space alone is not a deployment.** Nothing self-installs. A space-only install looks complete but is not: wake-Muse references a skill that does not exist, task cards have no hooks behind them, snapshot collection never runs. Deployment is complete only when the skill is installed, all five hooks are registered/enabled/dry-run verified, the seven tools run, the audit passes (or, in the ordinary no-clone deployment, reports degraded/验证不完整 (exit 2, zero warnings, only the hash check skipped) — never counted as a pass or reported clean, but not a deployment blocker), the first manual sync shows real file counts, the write-queue chain lands a real edit (including an L0 file via the file-tool fallback) with a valid receipt, the About card matches the clone HEAD or deploy-stamp commit, and the rules are in `AGENTS.md` (guide §6 acceptance checklist).

Space specifics: fresh installs use canonical slug `memory-manager`; existing deployments keep their actual slug (e.g. `ji-yi-guan-li`); running code resolves it via `$MEMORY_SPACE_SLUG` > canonical `memory-manager` when present > single `ts-spaces/*` candidate > canonical fallback, so deployment only substitutes the skill's `<your-space-slug>` placeholder — never edit the repo's hard-coded canonical paths to match (that reads as drift; guide §4.9); the client is built only by the Muse platform pipeline (local `bun run build` ships nothing); `@hatch/space-sdk` comes from the host tarball (actual version 0.21.1, host-only). Typecheck: `bun run typecheck` under `space/`.

## Security boundaries

- **Secrets never enter memory** — only where they are stored. Credential exclusion is an exact per-segment filename test (`.ssh`/`.aws`/`.gnupg`/`.netrc` segments, or the shared `SECRET_NAME_RE`: `.env*`/`.envrc`, `credential(s)`/`secret`/`token`/`password`/`passwd` substrings, `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.keystore`/`*.jks`, `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`, standalone `key`/`keys`) applied ahead of the inventory, identical on collector / pathPolicy / apply (guide §4.11). It reads path names, not contents — never paste secrets into ordinarily named files.
- Config/hook/cron files are metadata-only in snapshots; snapshot file is chmod 600, private dirs 700.
- Write-queue token travels via environment, never argv; ops file is mktemp 600; tokens are purpose-bound (kind whitelist + run/session).
- The space sandbox holds no repo credentials; updates run in the main chat after user confirmation.
- CI current status: `.github/workflows/ci.yml` is tracked locally, but remote main has no `.github/` at all (no such workflow), so remote CI is not live and has no real run — never claim CI is running (re-verify with `git ls-files .github/workflows/ci.yml` locally and the remote branch/Actions tab); pushing workflow files may need workflow-scoped permission, and CI counts as live only once a real Actions run is seen after pushing. When live without the host SDK tarball, install/typecheck/build and the TS tests importing `App.tsx`/react/`@hatch/*` are skipped with warnings (bun pinned to `packageManager`, 1.3.10); the rest of the TS suite still runs (guide, Build reproducibility). tsbuildinfo (`*.tsbuildinfo`, `*.tsbuildinfo.*`, `.tsbuildinfo.*`) is gitignored and the legacy tracked copies (`space/client/.tsbuildinfo.client`, `space/server/.tsbuildinfo.server`) have been deleted from the repo / untracked (`git ls-files` shows no tsbuildinfo; never re-commit locally generated ignored copies).

## Docs

| Doc | Contents |
|---|---|
| [GUIDE.zh-CN.md](GUIDE.zh-CN.md) | Full spec (Chinese): architecture, templates, guard scripts & hook registry, space spec, build instructions, acceptance checklist, pitfalls, update runbook |
| [GUIDE.en.md](GUIDE.en.md) | English deployment guide |
| [优化调整记忆空间需知.md](优化调整记忆空间需知.md) | Maintenance & token-saving rules: batching, layered tests, when to rebuild the space |
| [skills/memory-management/SKILL.md](skills/memory-management/SKILL.md) | Companion skill: tiered reading, organize/audit flows, evidence rule, deployment checklist |
| `space/` | Desensitized space source (placeholders for personal examples; Asia/Shanghai display / UTC storage) |
| `tools/` | bootstrap, check_update, evidence_log, find_duplicates, memory_audit |
| `space/tools/`, `space/hooks/` | Collector, apply-write-queue, backup retention; the five hook scripts |
| `docs/images/` | README screenshots/diagrams. `screenshot-dialog.svg`, `screenshot-edit.svg`, `screenshot-main.svg`, `space-layout.svg` are currently unreferenced legacy diagrams kept in the archive for reference — not used by the scheme or deployment |

## License

MIT — reuse, adapt, and share improvements.

## Acknowledgements

This project acknowledges and thanks the [LINUX DO](https://linux.do/) community; open-source promotion and discussion there are welcome.

---

## 中文介绍

> **一句话：** 一套给 [Muse](https://muse.ai) 个人智能体的分层记忆系统——小而准的路由索引常驻注入，细节按需打开；纯脚本守卫干净时零 AI 消耗；记忆管理空间镜像真实文件。

在真实日常使用环境中设计、建成并逐项实测，再去除个人业务特例，泛化为任何用户的 Muse 都能部署的方案。**可以快速复刻完整的记忆空间：** 把指南交给你的 Muse，它按部署步序与验收清单在你的环境里重建同一套空间、守卫、钩子与工具。本仓库没有任何自安装机制，部署是按指南逐步执行并验收（见[快速开始](#快速开始)）。

### 为什么

个人智能体的记忆容易烂在两个方向：全堆进一个巨大的注入文件（每轮烧上下文、还自相矛盾），或细节散落各处让它靠猜而不是靠读。本方案用一个想法解决：**逐层记忆**——越常驻的越小、越靠上，越详细的越靠下、按需打开。三条原则贯穿全案：

1. **索引与正文分离**：自动注入的只有身份/守则与小而准的路由索引。
2. **脚本守卫、AI 只处理异常**：定时检查全部纯脚本，无异常静默零消耗。
3. **旁聊默认不记忆**：未经明确授权命名，内容绝不跨入记忆层。

### 特色功能全表

以下均为本仓库已实现的功能；核心契约（路径策略、写队列、更新/版本戳、钩子 shell 行为）有 Python + TypeScript 测试覆盖，部署步骤、平台交互与界面手感靠指南 §6 验收清单在真实宿主机上实测、CI 覆盖不到。细节见指南。

#### 记忆模型

| 功能 | 说明 |
|---|---|
| 四层结构 L0–L3 | L0 身份与守则、L1 路由索引自动注入；L2 一主题一文件按需打开；L3 每日流水搜索召回 |
| MEMORY.md 纯索引 | 只写「什么场景打开哪个文件」，不存正文/摘要/状态快照；审计强制大小与路由完整 |
| 逐层加载、不重复索引 | 素材库、人物/群组 INDEX 等索引主题内部按标签/条目路由详情；详情永不从 MEMORY.md 重复索引 |
| 可选扩展 | 人物/群组页、素材详情、项目工作区——有需求才建，不建空层 |
| 记录/激活冲突门 | 写入或激活记忆前查重复/冲突；冲突先给用户看，经允许才合并 |
| 证据规则 | 正文只留结论；证据（完整路径+行号+关键原句，删除给复查结果）经 evidence_log.py 记流水并附一张 memory.item 导航卡，禁止内联铺证据（开关关时一行简述），只说「记好了」不算完成 |
| 本对话证据流水 | `evidence_log.py` 写 `~/memory/evidence-<对话>.md`（两层标题、最新置顶），汇报附一张原生导航卡片直达；不用 iframe 卡片、不用锚点。空间「关于」可开关，超 7 天自动清理 |
| 夸奖记忆（opt-in，默认关） | About 卡开关（默认关，经写队列同步）：开关 `~/workspace/memory-tools/praise-memory.json`（不存在即关，部署不创建）；用户开启后，明确夸奖才记录——被夸内容/做法/场景/原话/日期，只记被夸部分不夸大、客套寒暄不记、旁聊夸奖需明确授权——记入 `~/memory/topics/praise-memory.md`（首次写入建文件+MEMORY.md 路由），同类任务先读照做，写入走证据流水+导航卡（指南 §1.9） |

#### 守卫（纯脚本，干净时零 AI）

| 功能 | 说明 |
|---|---|
| 旁聊默认不记忆 | 每日纯脚本扫描疑似违规，有候选才唤醒核实；保留只认共用白名单（cyrb53 完整行 hash，空间与钩子同一算法）、授权哈希与基线，行内授权字样不放行 |
| 限制文案白名单 | 空间界面审查命中、加白名单、删行；同步内容寻址幂等，防清空守卫拒空导出覆盖，用户主动删除（force/all）放行 |
| 架构审计 | `memory_audit.py`：索引纯度、路由完整、部署 drift（repo→deployed 方向）、钩子定义可解析且启用、快照新鲜度、目录权限；无克隆模式诚实判定，缺件必报；无克隆为明确降级（DEGRADED，退出码 2、告警 0、仅哈希比对跳过），不阻塞部署但不算通过、不假干净 |
| 重复检测 | `find_duplicates.py` 脚本先出候选（精确+高相似），AI 只确认合并 |
| Bootstrap 盘点 | `tools/bootstrap.py` 只读盘点已就位/待办，动手前先发清单经用户确认；待办清零只是 bootstrap 盘点项清零、不等于部署完整（空间存在、守卫 README、主题文件、praise 误预建按指南 §6 另查） |
| 钩子注册表 | 指南 §3.6 全表：5 钩子 id/间隔/超时/正式时刻/完整 prompt/平台 dry_run（shell 直跑报 `HATCH_HOOK_RUNTIME missing` 是预期） |

5 个钩子全部 Asia/Shanghai（UTC 存储、Asia/Shanghai 展示）：旁聊清理（每小时轮询、00:30 后正式扫）、架构审计（每小时、01:10 后）、待推送检查（每分钟）、快照采集与维护（每小时采集；备份保留/日志轮转 02:20 后每日一次）、仓库更新检查（每小时、每天首次轮询，只比对不同）。

七个工具部署在 `~/workspace/memory-tools/`：`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`、`evidence_log.py`。

#### 快照与同步（进空间即最新）

| 功能 | 说明 |
|---|---|
| 指纹触发采集 | 待推送钩子每分钟指纹检测盘点范围（排除 `hooks/logs/`，日志每轮追加不能自触发采集），记忆变化即纯脚本重采快照文件，不唤醒 AI；每小时兜底采集 |
| 点击同步指纹判定 | 点「同步快照」先比指纹不看时间：脚本快照内容指纹（盘点文件排除 `hooks/logs/`，含备份清单与审计状态）与已存快照一致→提示「当前已是最新（指纹一致）」并提供强制重新同步，不采集不导入；不一致直接增量导入脚本已采集快照；缺失/损坏/导入失败才唤醒 Muse 当场重采 |
| 增量导入 | contentHash 增量；越界条目过滤计数不整份拒绝；元数据条目不回填旧全文 |
| 原地热更新 | 页面原地合并、不刷新，滚动/搜索/编辑状态保留；热合并连续失败指数退避，切视图或回前台时退避重置立即重试；同步提示条成功自动消失、失败保留可关 |
| 滚动隔离 | 按分类/按文件/预览与编辑各自记位置；预览与表格内滚轮链式滚动 |

#### 记忆管理空间

面板型文件管理（38 个 action）镜像整个结构：

| 功能 | 说明 |
|---|---|
| 分类导航 | 按路由索引自动生成 + VM 全量盘点（系统文档、对齐综合、技能、目标、钩子、配置） |
| 盘点范围面板 | 逐条列明收录/未收录与原因；范围可增删改，三边同一清单（服务端 pathPolicy / 采集器 / 落盘脚本）；删自定义条目不整份快照失效（7 天 retired 窗口只供导入，写权限只看当前范围）；草稿与已保存范围不一致即 dirty 并提示未保存（离开/放弃须确认），改回一致清除 |
| 编辑与写队列 | 记忆文本可编辑（含系统提示词快照），修改前自动备份；写操作入队、离开时按固定派发链落盘（取 ops→mktemp 600 临时文件→token 走环境变量不进 argv→落盘脚本→逐项回执，note 契约服务端校验）；滞留超 2 分钟轮询落盘，冲突永不强写 |
| 落盘预览 | 点待落盘计数弹窗逐项看类型/目标文件/摘要/入队时间/状态与失败原因，再点立即落盘 |
| 脚本只读全封堵 | 执行类脚本只读展示；入队/派发/批次/回执/快照叠加全路径拒绝；部署只能 repo→deployed，禁止从快照/ts-spaces/备份恢复；permission 兜底仅 L0 白名单走文件工具，同备份/回读/回执契约 |
| 双搜索 | 文件名+正文同时过滤，命中高亮定位行号；预览/编辑双态 |
| 唤醒 Muse 弹窗 | 整理/修改/检索/审计/清理，以 session_id 为会话基准：历史按会话数，恢复对话恢复全部轮次与派发上下文（上限 20 轮/约 3 万字，截断声明） |
| 任务记录详情 | 按会话列任务，详情弹窗逐轮看状态/时间/输入全文/输出摘要；可停单个/全部；超时统一 12 分钟 |
| 定时任务卡 | 5 个钩子状态/上次轮询/上次正式扫描/下次触发/触发记录/启停 |
| 审计告警徽标 | 告警收成「审计告警 N 条」徽标，点击弹窗看详情，不内联刷页面 |
| 备份管理卡 | 预览/恢复/删除/清空；自动保留清理 opt-in 默认关只报告（启用后每源最近 5 份、超 30 天清理、最新永不删） |
| 图片预览 | 图片路径可点击，首次打开缓存进空间 |
| 移动端适配 | 容器内滚动，返回栈不断链 |

![记忆管理空间主界面](docs/images/screenshot-main.png)

*主界面：分类导航、双搜索、审计徽标与待落盘计数。*

![在空间里编辑 MEMORY.md](docs/images/edit-demo.gif)

*编辑演示：打开记忆文件、原地编辑，写入排队等待落盘。*

![唤醒 Muse 整理记忆弹窗](docs/images/dialog.png)

*唤醒 Muse 弹窗：一次整理运行的结论与后续输入。*

![落盘预览弹窗](docs/images/flush-preview.png)

*落盘预览：写盘前逐项列出队列里的全部操作。*

![任务记录详情弹窗](docs/images/task-detail.png)

*任务详情：逐轮状态、时间、输入与输出摘要。*

#### 更新（只比对不同，复制提示词）

不需要本地克隆或 GitHub 账号。部署写规范版本戳 `scheme-version.json`（`{"version":1,"commit":...,"deployedAt":...,"source":"archive"|"clone","repoDir":...}` (repoDir required for archive, optional/clone path for clone; commit = deployed source SHA)）。每日检查只比对本地与远端是否不同（克隆 HEAD 或版本戳 commit）；inconclusive/needs_deploy_stamp 如实呈现，不误报。不同时「关于」卡片显示「有更新」与**复制更新提示词**按钮，粘贴到主聊天更新：提示词先展示变更清单等确认，再备份、保留本地修改、部署、验证汇报，绝不覆盖记忆数据、不自动派发（指南 §8）。关于卡片回读本地版本戳，更新完立即显示最新。版本戳 commit、克隆 HEAD、远端 main 是三个不同的量：远端与戳不同只是「有更新」，三方全不同时先人工对账再动戳（审计对戳只验形状、有克隆时更新检查只比 HEAD 与远端，都不证明三方一致；指南 §3.4）。

![关于卡片：有更新](docs/images/about-update.png)

*关于卡片：本地与远端版本、检查更新与复制更新提示词。*

### 架构

```text
L0 身份与守则（自动注入）   ~/IDENTITY.md  ~/USER.md  ~/SOUL.md  ~/AGENTS.md  ~/TOOLS.md
L1 路由索引（自动注入）     ~/MEMORY.md        ← 只写场景→文件，不存正文
L2 主题详细（按需打开）     ~/memory/topics/<slug>.md
L3 每日流水（搜索召回）     ~/memory/YYYY-MM-DD.md
可选：人物/群组页、memory/materials/<id>.md（经各自索引路由，永不从 L1 索引）

守卫层（纯脚本，干净静默，Asia/Shanghai）：
  side-chat-memory-daily-cleanup   每小时轮询，00:30 后正式扫
  memory-architecture-audit        每小时轮询，01:10 后正式扫
  memory-pending-push-watch        每分钟：待推送镜像 + 指纹采集
  memory-snapshot-daily            每小时采集；维护 02:20 后每日一次
  memory-repo-update-check         每小时轮询，每天首次正式查（只比对不同）
  七脚本在 ~/workspace/memory-tools/

管理层：「记忆管理」空间（全栈 web artifact，新装 slug 定版 memory-manager，既有部署保留实际 slug）
  面板文件管理 + 唤醒 Muse 弹窗 + 定时任务卡 + 关于/更新卡片
```

### 快速开始

把 [GUIDE.zh-CN.md](GUIDE.zh-CN.md) 交给你的 Muse，即可**快速复刻完整的记忆空间**——空间、五钩子、七脚本、skill 与守则一并落地并端到端验收。部署步序（指南 §5）：先查远端 SHA→下载归档→bootstrap 盘点（清单确认）→整理记忆→七脚本→五钩子（注册+启用+dry-run）→空间→skill+版本戳→审计验收放最后。

> **注意：只建空间不算部署完成。** 没有任何自安装机制。只装空间看起来像装完了，其实没有：唤醒整理引用的 skill 不存在、定时任务卡后面没有钩子、快照采集不会自己跑。skill 装好、5 钩子注册启用并 dry-run 验证、七脚本可运行、审计通过（无克隆的普通部署为降级/验证不完整、退出码 2、告警 0、仅哈希比对跳过，不算通过、不报干净，但不阻塞部署）、首次手动同步显示真实文件数、落盘链真实落一笔（含 L0 走文件工具兜底）且回执合法、关于卡片与克隆 HEAD 或版本戳一致、规则写进 `AGENTS.md`，才算部署完成（指南 §6 验收清单）。

空间须知：新装 slug 定版 `memory-manager`；既有部署保留实际 slug（如 `ji-yi-guan-li`），运行代码经 `$MEMORY_SPACE_SLUG` > 定版 `memory-manager`（存在时）> 唯一 `ts-spaces/*` 候选 > 定版回落解析，部署只替换 skill 的 `<your-space-slug>` 占位，不要改仓库硬编码的定版路径去凑实际 slug（照改会被审计判 drift；指南 §4.9）；client 只能由 Muse 平台流水线构建（本机 `bun run build` 上不了线）；`@hatch/space-sdk` 来自宿主机 tarball（实际版本 0.21.1）。类型检查在 `space/` 下跑 `bun run typecheck`。

### 安全边界

- **秘密永不入记忆**，只记存放位置。密钥排除是确切逐段文件名判定（`.ssh`/`.aws`/`.gnupg`/`.netrc` 段，或三边共用 `SECRET_NAME_RE`：`.env*`/`.envrc`、含 `credential(s)`/`secret`/`token`/`password`/`passwd`、`*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.keystore`/`*.jks`、`id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`、独立 `key`/`keys` 段，指南 §4.11），盘点清单之前生效，采集器/pathPolicy/落盘三边一致；判定只看路径名不扫内容，秘密原文不要粘进名字普通的记忆文件。
- config/钩子/cron 文件快照只带元数据；快照文件 chmod 600、私有目录 700。
- 写队列 token 走环境变量不进 argv；ops 文件 mktemp 600；token 用途绑定（kind 白名单+run/session）。
- 空间沙箱不持有仓库凭据；更新在主聊天经用户确认后执行。
- CI 现状：本地跟踪 `.github/workflows/ci.yml`，但远端 main 无 `.github/`（无该 workflow），远端 CI 未生效、无真实 run，不要宣称 CI 已运行（复核：`git ls-files .github/workflows/ci.yml` 核对本地跟踪、远端分支/Actions 看远端）；推送 workflow 可能需要 workflow 权限，推送后远端 Actions 有真实 run 才算生效。生效后若环境无宿主机 SDK tarball，install/typecheck/build 与 import `App.tsx`/react/`@hatch/*` 的 TS 测试跳过并打 warning（bun 钉 `packageManager` 的 1.3.10），其余 TS 测试照常跑（指南「构建可复现与工程化」）。tsbuildinfo（`*.tsbuildinfo`、`*.tsbuildinfo.*`、`.tsbuildinfo.*`）已 gitignore，存量跟踪副本（`space/client/.tsbuildinfo.client`、`space/server/.tsbuildinfo.server`）已从仓库删除/取消跟踪（`git ls-files` 无 tsbuildinfo；本地 ignored 生成文件勿重新提交）。

### 文档索引

| 文档 | 内容 |
|---|---|
| [GUIDE.zh-CN.md](GUIDE.zh-CN.md) | 中文完整方案：架构、模板、守卫脚本与钩子注册表、空间规格、建造指令、验收清单、已知坑、更新 runbook |
| [GUIDE.en.md](GUIDE.en.md) | 英文部署指南 |
| [优化调整记忆空间需知.md](优化调整记忆空间需知.md) | 维护与省 token 规范：攒批、一轮、只验一次 |
| [skills/memory-management/SKILL.md](skills/memory-management/SKILL.md) | 配套 skill：分级读取、整理/审计流程、证据规则、部署清单 |
| `space/` | 记忆管理空间脱敏源码（个人示例占位；Asia/Shanghai 展示/UTC 存储） |
| `tools/` | bootstrap、check_update、evidence_log、find_duplicates、memory_audit |
| `space/tools/`、`space/hooks/` | 采集器、落盘脚本、备份保留；五钩子脚本 |
| `docs/images/` | README 截图/示意图；其中 `screenshot-dialog.svg`、`screenshot-edit.svg`、`screenshot-main.svg`、`space-layout.svg` 为当前未被引用的旧示意图，随归档保留备查，方案与部署都不依赖 |

### 许可证

MIT——欢迎复用、改造与分享改进。

### 致谢

本项目认可并感谢 [LINUX DO](https://linux.do/) 社区，欢迎在 LINUX DO 进行开源推广与交流。
