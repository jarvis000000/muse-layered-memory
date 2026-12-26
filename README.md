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

## Guardrails (script-only, zero AI when clean)

- **Side chats are no-memory by default.** Nothing from a personal side chat enters any memory layer without the user's explicit, named authorization. A daily script-only hook scans for violations and wakes the agent only when it finds candidates.
- **Daily architecture audit.** A pure-Python audit checks index size, content leakage into the index, broken references, and unrouted topic files. Silent when clean.
- **Secrets never enter memory** — only where they are stored.

## Memory management space

A panel-style file manager space mirrors the whole structure:

- Left navigation cards per category (auto-generated from the routing index plus a full VM inventory: system docs, alignment synthesis, self-improvement notes, skills, goals, hooks, config — 150+ files in the reference deployment), with an explicit inventory-scope panel listing what is excluded and why (only credentials are excluded).
- **Memory text is editable** (including the system prompt snapshot); **executable scripts are read-only display in the space and cannot be saved there** — script changes go through the host/ops channel. Files that may be restored/overwritten by the runtime are labeled as such, and every edit auto-backs-up first. Writes go through a scripted write queue (`apply_write_queue.py`) flushed on leave; times are stored in UTC, displayed in Asia/Shanghai. Backups have their own management card (preview / restore / delete / clear; never auto-deleted).
- Dual search (filename + full-text) filtering the list together, hit highlighting with jump-to-line.
- Wake-Muse dialog: organize / modify / search / audit / cleanup in a chat popup. **Sessions are modeled by `session_id`** — history and stats count sessions, not sends; restoring a conversation restores all its turns **and** the dispatch context (prior turns are attached as context on every send, capped at 20 turns / ~30k chars with truncation declared).
- Scheduled-task cards for the guard hooks (side-chat cleanup, architecture audit, daily repo update check): status, last automatic poll, last formal scan, next run, trigger history, enable/disable. The daily update check (`tools/check_update.py`, `git ls-remote`) is silent when up to date, wakes to report and ask when an update exists, and never auto-pulls; the space's About card shows local/remote versions with check/pull buttons.
- Memory write reports carry evidence: full file path + line number + the key sentence written (deletions show the re-check result) — "saved" alone is not completion.
- Mobile-adapted layout, container-internal scrolling, back-stack navigation that never breaks the memory chain.

![Memory management space — main view](docs/images/screenshot-main.svg)

![File detail / edit view](docs/images/screenshot-edit.svg)

![Wake-Muse dialog with session context](docs/images/screenshot-dialog.svg)

![Session context model](docs/images/session-context.svg)

## Deploy it

Hand [GUIDE.zh-CN.md](GUIDE.zh-CN.md) (or [GUIDE.en.md](GUIDE.en.md)) to your Muse — it contains the architecture spec, templates, the exact guard scripts and hook definitions, the space specification, copy-paste build instructions, an acceptance checklist, and the pitfalls we actually hit (snapshot data layer, UI-only restore, line-clamp traps, page-level scrolling, …).

> **Warning: creating the space alone is not a deployment.** Nothing in this repo self-installs. Building a space from `space/` does not install the `memory-management` skill, register or enable any hooks (side-chat cleanup, architecture audit, daily update check, pending-push watch, daily snapshot collection), deploy the audit script or copy the three tools (`find_duplicates.py`, `apply_write_queue.py`, `check_update.py`) into `~/workspace/memory-tools/`, or write the layered-memory rules into `AGENTS.md` — those are separate steps your Muse must perform from the guide. A space-only install looks complete but is not: wake-Muse actions reference a skill that does not exist yet, the scheduled-task cards have no hooks behind them, and snapshot collection never runs on its own. Deployment is complete only when the skill is installed, every hook is registered, enabled and dry-run verified, the audit script passes, and the rules are in `AGENTS.md` (see the acceptance checklist in the guide).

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

- **旁聊默认不记忆**：个人旁聊内容未经用户明确授权命名，绝不写入任何记忆层；每日纯脚本钩子扫描疑似违规，有候选才唤醒核实。
- **每日架构审计**：纯 Python 检查索引体量、正文泄漏、引用断裂、主题未被路由；干净静默。
- **秘密永不入记忆**，只记存放位置。

### 记忆管理空间

面板型文件管理空间镜像整个结构：

- 左侧分类导航卡（按路由索引自动生成 + VM 全量盘点：系统文档、对齐综合、自我改进、技能、目标、钩子、配置，参考部署 150+ 文件），附「盘点范围」面板逐条列明未收录项与原因（唯一不纳入的是密钥凭据）。
- **记忆文本可编辑**（包括系统提示词快照）；**执行类脚本在空间里只读展示、不可保存**，修改走宿主机/运维通道。可能被运行时恢复/覆盖的文件明确标注，修改前自动备份；写操作走脚本化写队列（`apply_write_queue.py`）离开时统一落盘；时间 UTC 存储、Asia/Shanghai 展示。备份有独立管理卡（预览/恢复/删除/清空，永不自动清空）。
- 双搜索框（文件名 + 正文）同时过滤列表，命中高亮并定位行号。
- 唤醒 Muse 弹窗对话：整理/修改/检索/审计/清理。**以 session_id 为会话基准**——历史与统计按会话数而非发送次数；恢复对话恢复全部轮次**并恢复派发上下文**（每次发送自动附带此前轮次，上限 20 轮/约 3 万字，截断声明）。
- 定时任务卡管理守卫钩子（旁聊清理、架构审计、每日仓库更新检查）：状态、上次自动轮询、上次正式扫描、下次触发、触发记录、启停。每日更新检查（`tools/check_update.py`，`git ls-remote` 比对）无更新静默、有更新唤醒报告询问、永不自动拉取；空间「关于」卡片显示本地/远端版本与检查/拉取按钮。
- 记忆写入汇报必须给证据：文件完整路径+行号+所写关键原句（删除给复查结果），只说「记好了」不算完成。
- 移动端适配、容器内滚动、返回栈不断链。

### 部署

把 [GUIDE.zh-CN.md](GUIDE.zh-CN.md) 交给你的 Muse 即可：含架构规范、模板、守卫脚本与钩子定义原文、空间规格、可直接粘贴的建造指令、验收清单，以及我们实测踩过的坑（快照数据层、只恢复 UI 的假恢复、line-clamp 失效、整页滚动等）。

> **注意：只建空间不算部署完成。** 本仓库没有任何自安装机制。用 `space/` 建出空间，不会自动安装 `memory-management` skill，不会自动注册/启用任何钩子（旁聊清理、架构审计、每日更新检查、待推送检查、每日快照采集），不会部署审计脚本，也不会把三脚本（`find_duplicates.py`、`apply_write_queue.py`、`check_update.py`）拷贝到 `~/workspace/memory-tools/`，也不会把分层记忆规则写进 `AGENTS.md`——这些都要你的 Muse 按指南逐步执行。只装空间看起来像装完了，其实没有：唤醒整理引用的 skill 不存在、定时任务卡后面没有钩子、快照采集不会自己跑。skill 装好、全部钩子注册启用并 dry-run 验证、审计脚本通过、规则写进 `AGENTS.md`，才算部署完成（见指南验收清单）。

### 许可证

MIT——欢迎复用、改造与分享改进。

## Space source / 空间源码

`space/` contains the desensitized source of the memory management space (personal examples, names, dates and timezone replaced; configure your own). `skills/memory-management/` is the companion skill.

`space/` 为记忆管理空间脱敏源码（个人示例、称呼、日期、时区已替换为通用值，请按需配置）；`skills/memory-management/` 为配套 skill。

## Acknowledgements / 致谢

本项目认可并感谢 [LINUX DO](https://linux.do/) 社区，欢迎在 LINUX DO 进行开源推广与交流。

This project acknowledges and thanks the [LINUX DO](https://linux.do/) community; open-source promotion and discussion there are welcome.
