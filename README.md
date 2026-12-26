# Muse Layered Memory · Muse 通用分层记忆方案

**English** | [中文](#中文介绍) · [Full guide (中文完整方案)](GUIDE.zh-CN.md) · [Guide (English)](GUIDE.en.md)

A generic, layered memory system for [Muse](https://muse.ai) personal agents — designed, built and battle-tested in a real daily-use environment, then generalized so any user's Muse can deploy it.

![Layered memory architecture](docs/images/architecture.svg)

## Why

A personal agent's memory tends to rot in two directions: everything dumped into one giant injected file (burning context every turn, contradicting itself), or details scattered so the agent guesses instead of reading. This scheme fixes both with one idea: **layered memory** — the more permanent, the smaller and higher; the more detailed, the lower and loaded on demand.

## The layers

| Layer | Files | Injected? | Holds |
|---|---|---|---|
| L0 Identity & rules | `IDENTITY.md`, `USER.md`, `SOUL.md`, `AGENTS.md`, `TOOLS.md` | Yes | Who the agent is, who you are, standing rules |
| L1 Routing index | `MEMORY.md` | Yes | **Only** "which scenario opens which file" — no content, no summaries, no status snapshots |
| L2 Topic detail | `memory/topics/<slug>.md` | On demand | One file per theme, related content merged |
| L3 Daily log | `memory/YYYY-MM-DD.md` | Search recall | That day's events and sources |

Optional extensions only when actually needed (people/group pages, project workspaces, other agents such as Hermes) — never create empty layers, never copy another user's business structure.

**Layered loading, no duplicate indexing:** `MEMORY.md` routes only to topic/index files. Index topics (material library, people/groups INDEX) route internally by tag/entry to detail files (`memory/materials/<id>.md`, people/group pages); detail files are never routed from `MEMORY.md` directly and nothing is routed twice. Load layer by layer: MEMORY route → search the index by tag → open only the matching detail. The audit warns on violations.

## Guardrails (script-only, zero AI when clean)

- **Side chats are no-memory by default.** Nothing from a personal side chat enters any memory layer without the user's explicit, named authorization. A daily script-only hook scans for violations and wakes the agent only when it finds candidates; inline authorization wording never passes — retention counts only via the shared whitelist (cyrb53 full-line hash, identical algorithm in space and hook), authorized hashes, or baseline.
- **Five script-only hooks, all Asia/Shanghai** (stored UTC, displayed Asia/Shanghai): side-chat cleanup (hourly poll, formal scan after 00:30), architecture audit (hourly, after 01:10; execution failure reported distinctly from warnings), pending-push watch (every minute, mirror count/ids only), daily snapshot + maintenance (hourly, after 02:20: collect, backup retention, log rotation), repo update check (hourly, first poll each day; ancestor-based verdict, inconclusive/needs-clone/diverged reported truthfully, never auto-pulls).
- **Six tools** in `~/workspace/memory-tools/`: `memory_audit.py`, `collect_memory_snapshot.py`, `backup_retention.py`, `apply_write_queue.py`, `find_duplicates.py`, `check_update.py`.
- **Secrets never enter memory** — only where they are stored.

## Memory management space

A panel-style file manager space mirrors the whole structure:

- Left navigation cards per category (auto-generated from the routing index plus a full VM inventory: system docs, alignment synthesis, self-improvement notes, skills, goals, hooks, config), with an explicit inventory-scope panel listing what is excluded and why. Inventory is a static list kept identical on three sides (server pathPolicy / snapshot collector / write-queue apply script): a route pointing outside the list is not collected, and credentials are never collected.
- **Memory text is editable** (including the system prompt snapshot); **executable scripts are read-only display in the space and cannot be saved there** — script changes go through the host/ops channel. Files that may be restored/overwritten by the runtime are labeled as such, and every edit auto-backs-up first. Writes go through a scripted write queue flushed on leave via a fixed dispatch chain (`getWriteQueueBatch` fetches ops → temp file → `apply_write_queue.py --ops` → per-item receipt with a server-validated note contract: `backups/<name>.bak` for real changes, 新建 marker for new/restored-deleted files whose base is "does not exist", explicit no-op wording); ops stranded over 2 minutes flush from polling and the daily auto refresh force-flushes; all timeouts are uniformly 12 minutes. Duplicate-line deletion removes exactly the requested occurrences with per-text readback counts. Backups have their own management card (preview / restore / delete / clear) plus opt-in retention (off by default, report-only; explicit `retention-config.json` enable → newest 5 per source, over 30 days deleted, newest never deleted). L0 standing files are often root-owned, so the apply script reports `errorCode="permission"` for them and the dispatch lands those ops directly with the Muse file tools (same backup/readback/receipt contract; conflicts never force-written). Daily snapshot import failure is never silent: the space sandbox cannot read home, so zero-AI import is currently infeasible and the expected path is one daily wake pushing the script-collected snapshot (see guide for cost).
- Dual search (filename + full-text) filtering the list together, hit highlighting with jump-to-line.
- Wake-Muse dialog: organize / modify / search / audit / cleanup in a chat popup. **Sessions are modeled by `session_id`** — history and stats count sessions, not sends; restoring a conversation restores all its turns **and** the dispatch context (prior turns are attached as context on every send, capped at 20 turns / ~30k chars with truncation declared).
- Scheduled-task cards for all five hooks: status, last automatic poll, last formal scan, next run, trigger history, enable/disable. The daily update check (`check_update.py`, ancestor-based, `GIT_TERMINAL_PROMPT=0`, always one JSON line — inconclusive/needs-clone/diverged never misreported as update or up-to-date) is silent when up to date, wakes to report and ask when an update exists, and never auto-pulls. The About card (`getAbout` read-only / `checkUpdate` check-only wake / `pullUpdate` two-step) shows local/remote versions; even a confirmed pull click only wakes a change-list report for further owner confirmation — the sandbox holds no repo credentials, so pulling is a deployment step run after confirmation per the guide's pull/merge/rollback/incremental-deploy runbook, never overwriting memory data.
- Memory write reports carry evidence: full file path + line number + the key sentence written (deletions show the re-check result) — "saved" alone is not completion. Evidence goes in a default-collapsed expandable card; the main reply stays a short conclusion (Markdown `<details>` does not collapse in the Muse web client).

**Compact evidence card (mandatory)**: collapsed state occupies exactly one line (title + expand button), minimal padding, no blank area; the evidence list shows only when expanded. Large blank placeholders are forbidden: never set min-height, fixed height, or large padding/margin on the collapsed card, and never hide the evidence area with visibility:hidden/opacity:0 (still occupies space) — use display:none. Use this template verbatim, replacing only the evidence lines:

```html
<div style="box-sizing:border-box;margin:0;padding:0;border:1px solid var(--hatch-widget-border);border-radius:8px;background:var(--hatch-widget-surface);color:var(--hatch-widget-text);font-size:13px;line-height:1.45">
  <button type="button" onclick="var b=this.nextElementSibling,o=b.style.display!=='none';b.style.display=o?'none':'block';this.querySelector('span').textContent=o?'Expand ▾':'Collapse ▴'" style="box-sizing:border-box;display:flex;justify-content:space-between;align-items:center;width:100%;margin:0;padding:6px 10px;border:0;background:none;color:inherit;font:inherit;cursor:pointer;text-align:left">Memory evidence<span style="color:var(--hatch-widget-muted)">Expand ▾</span></button>
  <div style="display:none;margin:0;padding:0 10px 8px">
    <div>~/memory/topics/example.md:40 — "key sentence"</div>
    <!-- one line per evidence item: full path:line — key sentence; deletions show re-check -->
  </div>
</div>
```

- Mobile-adapted layout, container-internal scrolling, back-stack navigation that never breaks the memory chain.

![Memory management space — main view](docs/images/screenshot-main.svg)

![File detail / edit view](docs/images/screenshot-edit.svg)

![Wake-Muse dialog with session context](docs/images/screenshot-dialog.svg)

![Session context model](docs/images/session-context.svg)

## Deploy it

Hand [GUIDE.zh-CN.md](GUIDE.zh-CN.md) (or [GUIDE.en.md](GUIDE.en.md)) to your Muse — it contains the architecture spec, templates, the exact guard scripts and hook definitions, the space specification, copy-paste build instructions, an acceptance checklist, and the pitfalls we actually hit (snapshot data layer, UI-only restore, line-clamp traps, page-level scrolling, …).

> **Warning: creating the space alone is not a deployment.** Nothing in this repo self-installs. Building a space from `space/` does not install the `memory-management` skill, register or enable any hooks (side-chat cleanup, architecture audit, daily update check, pending-push watch, daily snapshot collection), deploy the six tools (`memory_audit.py`, `collect_memory_snapshot.py`, `backup_retention.py`, `apply_write_queue.py`, `find_duplicates.py`, `check_update.py`) into `~/workspace/memory-tools/`, or write the layered-memory rules into `AGENTS.md` — those are separate steps your Muse must perform from the guide. A space-only install looks complete but is not: wake-Muse actions reference a skill that does not exist yet, the scheduled-task cards have no hooks behind them, and snapshot collection never runs on its own. Deployment is complete only when the skill is installed, all five hooks are registered, enabled and dry-run verified, the six tools run, the audit passes, the first manual snapshot sync shows real file counts, the write-queue chain lands a real edit (including an L0 file via the file-tool fallback) with a valid receipt, the About card matches the local clone, and the rules are in `AGENTS.md` (see the acceptance checklist in the guide; `tools/bootstrap.py` gives a read-only inventory). CI (`.github/workflows/ci.yml`) exists locally; pushing workflow files may need workflow-scoped permission, and CI counts as live only once a real Actions run is seen. `*.tsbuildinfo` is gitignored and untracked locally; deleting a stale remote copy needs a separate operation (snapshot-style pushes cannot delete files).

## License

MIT — reuse, adapt, and share improvements.

---

## 中文介绍

一套给 [Muse](https://muse.ai) 个人智能体的**通用分层记忆系统**——在真实日常使用环境中设计、建成并逐项实测，再去除个人业务特例，泛化为任何用户的 Muse 都能部署的方案。

### 为什么

个人智能体的记忆容易烂在两个方向：全堆进一个巨大的注入文件（每轮烧上下文、还自相矛盾），或细节散落各处让它靠猜而不是靠读。本方案用一个想法解决：**逐层记忆**——越常驻的越小、越靠上，越详细的越靠下、按需打开。

### 四层核心

| 层 | 文件 | 自动注入 | 放什么 |
|---|---|---|---|
| L0 身份与守则 | `IDENTITY.md`、`USER.md`、`SOUL.md`、`AGENTS.md`、`TOOLS.md` | 是 | 助手是谁、你是谁、长期规则 |
| L1 路由索引 | `MEMORY.md` | 是 | **只写**「什么场景打开哪个文件」，不存正文、摘要、状态快照 |
| L2 主题详细 | `memory/topics/<slug>.md` | 按需打开 | 一主题一文件，相关内容合并 |
| L3 每日流水 | `memory/YYYY-MM-DD.md` | 搜索召回 | 当天事件与来源 |

可选扩展有需求才建（人物/群组页、项目工作区、Hermes 等其他 agent），不建空层，不照抄别人的业务结构。

### 守卫（纯脚本，干净时零 AI 消耗）

- **旁聊默认不记忆**：个人旁聊内容未经用户明确授权命名，绝不写入任何记忆层；每日纯脚本钩子扫描疑似违规，有候选才唤醒核实；行内授权字样不放行，保留只认共用白名单（cyrb53 完整行 hash，空间与钩子同一算法）、授权哈希与基线登记。
- **5 个纯脚本钩子，全部 Asia/Shanghai**（UTC 存储、Asia/Shanghai 展示）：旁聊清理（每小时轮询、00:30 后正式扫）、架构审计（每小时、01:10 后正式扫，执行失败与告警分开报告）、待推送检查（每分钟只读镜像条数/id）、每日快照与维护（每小时、02:20 后采集+备份保留+日志轮转）、仓库更新检查（每小时、每天首次轮询正式查；祖先判定，inconclusive/needs-clone/diverged 如实呈现，永不自动拉取）。
- **六个工具脚本**部署在 `~/workspace/memory-tools/`：`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`。
- **秘密永不入记忆**，只记存放位置。

### 记忆管理空间

面板型文件管理空间镜像整个结构：

- 左侧分类导航卡（按路由索引自动生成 + VM 全量盘点：系统文档、对齐综合、自我改进、技能、目标、钩子、配置），附「盘点范围」面板逐条列明未收录项与原因。盘点是静态清单且三边一致（服务端 pathPolicy / 快照采集器 / 落盘脚本）：路由指向清单外不收录，密钥凭据永不收录。
- **记忆文本可编辑**（包括系统提示词快照）；**执行类脚本在空间里只读展示、不可保存**，修改走宿主机/运维通道。可能被运行时恢复/覆盖的文件明确标注，修改前自动备份；写操作走脚本化写队列、离开时按固定派发链落盘（`getWriteQueueBatch` 取 ops→临时文件→`apply_write_queue.py --ops`→逐项回执，回执 note 契约服务端校验：实际改动含 `backups/<name>.bak`、新建/恢复已删除文件含「新建」标记且 base=不存在、no-op 明说）；滞留超 2 分钟轮询落盘、每日自动刷新强制落盘；超时统一 12 分钟。重复行删行只删指定处数并按文本回读计数。备份有独立管理卡（预览/恢复/删除/清空），自动保留清理默认关闭只报告（显式启用后每源最近 5 份、超 30 天清理、最新永不删）。L0 常驻文件常为 root 所有，落盘脚本对这类项回执 `errorCode="permission"`，派发改用 Muse 文件工具直接落盘（备份/回读/回执契约不变，冲突永不强写）。每日快照导入失败不静默：空间隔离读不到 home，零 AI 导入当前不可行，预期路径是每日唤醒一次推送脚本快照（成本见指南）。
- 双搜索框（文件名 + 正文）同时过滤列表，命中高亮并定位行号。
- 唤醒 Muse 弹窗对话：整理/修改/检索/审计/清理。**以 session_id 为会话基准**——历史与统计按会话数而非发送次数；恢复对话恢复全部轮次**并恢复派发上下文**（每次发送自动附带此前轮次，上限 20 轮/约 3 万字，截断声明）。
- 定时任务卡管理全部 5 个钩子：状态、上次自动轮询、上次正式扫描、下次触发、触发记录、启停。每日更新检查（`check_update.py`，祖先判定、`GIT_TERMINAL_PROMPT=0`、永远输出一行 JSON，inconclusive/needs-clone/diverged 不误报为有更新/已最新）无更新静默、有更新唤醒报告询问、永不自动拉取。空间「关于」卡片（`getAbout` 只读 / `checkUpdate` 只检查唤醒 / `pullUpdate` 两步确认）显示本地/远端版本；确认拉取也只唤醒报告变更清单等用户再次确认——沙箱不持有仓库凭据，拉取是确认后按指南拉取/合并/回滚/增量部署 runbook 执行的部署动作，绝不覆盖记忆数据。
- 记忆写入汇报必须给证据：文件完整路径+行号+所写关键原句（删除给复查结果），只说「记好了」不算完成。证据放默认收起的折叠卡片，正文只留结论（Markdown `<details>` 在 Muse 网页端不收起）。
- 移动端适配、容器内滚动、返回栈不断链。

### 部署

把 [GUIDE.zh-CN.md](GUIDE.zh-CN.md) 交给你的 Muse 即可：含架构规范、模板、守卫脚本与钩子定义原文、空间规格、可直接粘贴的建造指令、验收清单，以及我们实测踩过的坑（快照数据层、只恢复 UI 的假恢复、line-clamp 失效、整页滚动等）。

> **注意：只建空间不算部署完成。** 本仓库没有任何自安装机制。用 `space/` 建出空间，不会自动安装 `memory-management` skill，不会自动注册/启用任何钩子（旁聊清理、架构审计、每日更新检查、待推送检查、每日快照采集），不会部署六脚本（`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`）到 `~/workspace/memory-tools/`，也不会把分层记忆规则写进 `AGENTS.md`——这些都要你的 Muse 按指南逐步执行。只装空间看起来像装完了，其实没有：唤醒整理引用的 skill 不存在、定时任务卡后面没有钩子、快照采集不会自己跑。skill 装好、5 个钩子注册启用并 dry-run 验证、六脚本可运行、审计通过、首次手动同步快照显示真实文件数、落盘链真实落一笔（含 L0 文件走文件工具兜底）且回执合法、「关于」卡片与本地克隆一致、规则写进 `AGENTS.md`，才算部署完成（见指南验收清单；`tools/bootstrap.py` 只读盘点）。CI 文件 `.github/workflows/ci.yml` 本地存在，推送 workflow 文件可能需要 workflow 权限，远端 Actions 有真实 run 才算 CI 生效；`*.tsbuildinfo` 已 gitignore 且本地不跟踪；远端旧副本删除需单独操作（快照式推送不支持删文件）。

### 许可证

MIT——欢迎复用、改造与分享改进。

## Space source / 空间源码

`space/` contains the desensitized source of the memory management space (personal examples, names and dates replaced with generic placeholders; timezone convention fixed Asia/Shanghai display / UTC storage; configure your slug). `skills/memory-management/` is the companion skill.

`space/` 为记忆管理空间脱敏源码（个人示例、称呼、日期已替换为通用占位，时区口径固定 Asia/Shanghai 展示/UTC 存储，请按需配置 slug）；`skills/memory-management/` 为配套 skill。

## Acknowledgements / 致谢

本项目认可并感谢 [LINUX DO](https://linux.do/) 社区，欢迎在 LINUX DO 进行开源推广与交流。

This project acknowledges and thanks the [LINUX DO](https://linux.do/) community; open-source promotion and discussion there are welcome.

> Update model: normal users need no local clone or GitHub account. Deployment records a version stamp (`~/workspace/memory-tools/scheme-version.json`); update checks compare it with the public remote, and pulling downloads the remote archive for incremental deployment (local edits backed up/reported, memory data untouched). Git/divergence handling is maintainer-mode only.

刷新策略（进空间即最新）：快照钩子每小时纯脚本正式采集（零 AI，备份保留/日志轮转仍每日 02:20 后）；待推送钩子每分钟指纹检测记忆文件变化，无变化静默零 AI，有变化且距上次预推送 >5 分钟才唤醒 Muse 采集推送（节流合并）；打开空间时快照超过 30 分钟自动同步（零 AI 导入优先、隔离下唤醒推送兜底，同窗口不重复触发），页面显示「正在同步最新记忆…」并原地热更新。成本：无变化零 AI，有变化才唤醒一次短任务。
