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
- **Five script-only hooks, all Asia/Shanghai** (stored UTC, displayed Asia/Shanghai): side-chat cleanup (hourly poll, formal scan after 00:30), architecture audit (hourly, after 01:10; execution failure reported distinctly from warnings), pending-push watch (every minute, mirror count/ids only), snapshot collect + daily maintenance (hourly collect; backup retention/log rotation once daily after 02:20), repo update check (hourly, first poll each day; differ-only verdict — local HEAD or deploy-stamp commit vs remote, inconclusive/needs-deploy-stamp reported truthfully, never auto-pulls).
- **Seven tools** in `~/workspace/memory-tools/`: `memory_audit.py`, `collect_memory_snapshot.py`, `backup_retention.py`, `apply_write_queue.py`, `find_duplicates.py`, `check_update.py`, `evidence_log.py` (per-chat evidence log append/cleanup/list).
- **Secrets never enter memory** — only where they are stored.

## Memory management space

A panel-style file manager space mirrors the whole structure:

- Left navigation cards per category (auto-generated from the routing index plus a full VM inventory: system docs, alignment synthesis, self-improvement notes, skills, goals, hooks, config), with an explicit inventory-scope panel listing what is excluded and why. Inventory is a static list kept identical on three sides (server pathPolicy / snapshot collector / write-queue apply script): a route pointing outside the list is not collected, and credentials are never collected.
- **Memory text is editable** (including the system prompt snapshot); **executable scripts are read-only display in the space and cannot be saved there** — script changes go through the host/ops channel. Readonly targets are sealed on every write path (enqueue refusal, pre-dispatch cancellation, no batch hand-out, ok=true receipt rejection, snapshot-overlay skip), the permission fallback is L0-whitelist only, and deployed scripts sync only repo→deployed — never restored from snapshot content, ts-spaces copies or backups; audit drift is fixed repo→deployed. Files that may be restored/overwritten by the runtime are labeled as such, and every edit auto-backs-up first. Writes go through a scripted write queue flushed on leave via a fixed dispatch chain (`getWriteQueueBatch` fetches ops → mktemp 600 temp file → `MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --ops` (token via environment, never argv) → per-item receipt with a server-validated note contract: `backups/<name>.bak` for real changes, 新建 marker for new/restored-deleted files whose base is "does not exist", explicit no-op wording); ops stranded over 2 minutes flush from polling (refreshMemory mode=auto force-flushes only when an external scheduled caller invokes it — none by default, no built-in daily timer); all timeouts are uniformly 12 minutes. Duplicate-line deletion removes exactly the requested occurrences with per-text readback counts. Backups have their own management card (preview / restore / delete / clear) plus opt-in retention (off by default, report-only; explicit `retention-config.json` enable → newest 5 per source, over 30 days deleted, newest never deleted). L0 standing files are often root-owned, so the apply script reports `errorCode="permission"` for them and the dispatch lands those ops directly with the Muse file tools (same backup/readback/receipt contract; conflicts never force-written). Snapshot import is zero-AI via the privileged channel (whitelisted snapshot path, contentHash-incremental; out-of-scope entries filtered and counted, never whole-snapshot rejection); import failure is never silent — it is shown and wakes a fallback collect.
- Dual search (filename + full-text) filtering the list together, hit highlighting with jump-to-line.
- Wake-Muse dialog: organize / modify / search / audit / cleanup in a chat popup. **Sessions are modeled by `session_id`** — history and stats count sessions, not sends; restoring a conversation restores all its turns **and** the dispatch context (prior turns are attached as context on every send, capped at 20 turns / ~30k chars with truncation declared).
- Scheduled-task cards for all five hooks: status, last automatic poll, last formal scan, next run, trigger history, enable/disable. The daily update check (`check_update.py`, differ-only, `GIT_TERMINAL_PROMPT=0`, always one JSON line — inconclusive/needs-deploy-stamp never misreported as update or up-to-date) is silent when identical and never auto-pulls. The About card (`getAbout` read-only / `checkUpdate` check-only wake / `getUpdatePrompt`) shows local/remote versions; when different it shows "update available" and an "Copy update prompt" button; paste it into the main chat to update (no auto-dispatch) — the sandbox holds no repo credentials, so Muse pulls/merges in the main chat per the guide's §8 runbook, backing up and preserving local modifications, never overwriting memory data.
- Memory write reports carry evidence: full file path + line number + the key sentence written (deletions show the re-check result) — "saved" alone is not completion. Evidence is scripted, not hand-formatted: `evidence_log.py append --chat-title "<chat title>"` writes it to the per-chat log `~/memory/evidence-<chat>.md` (two-level titles: top heading `# 记忆证据 · <chat title>` updated on every append, newest section on top, section title = time + first sentence of the request truncated to 20 chars), and the reply attaches ONE native navigation card (`memory.item`) titled `记忆证据（N 条）` that jumps straight to that file. No iframe foldable card (height never shrinks back), no Markdown `<details>` (does not collapse in the Muse web client), no anchors (unsupported — hence newest-on-top). The space About toggle controls whether the card is attached; the daily cleanup hook deletes evidence logs older than 7 days script-only, and chat-deleted logs via a keep-list pass.

- Mobile-adapted layout, container-internal scrolling, back-stack navigation that never breaks the memory chain.

![Memory management space — main view](docs/images/screenshot-main.svg)

![File detail / edit view](docs/images/screenshot-edit.svg)

![Wake-Muse dialog with session context](docs/images/screenshot-dialog.svg)

![Session context model](docs/images/session-context.svg)

## Deploy it

Hand [GUIDE.zh-CN.md](GUIDE.zh-CN.md) (or [GUIDE.en.md](GUIDE.en.md)) to your Muse — it contains the architecture spec, templates, the exact guard scripts and hook definitions, the space specification, copy-paste build instructions, an acceptance checklist, and the pitfalls we actually hit (snapshot data layer, UI-only restore, line-clamp traps, page-level scrolling, …).

> **Warning: creating the space alone is not a deployment.** Nothing in this repo self-installs. Building a space from `space/` does not install the `memory-management` skill, register or enable any hooks (side-chat cleanup, architecture audit, daily update check, pending-push watch, hourly snapshot collection), deploy the seven tools (`memory_audit.py`, `collect_memory_snapshot.py`, `backup_retention.py`, `apply_write_queue.py`, `find_duplicates.py`, `check_update.py`, `evidence_log.py`) into `~/workspace/memory-tools/`, or write the layered-memory rules into `AGENTS.md` — those are separate steps your Muse must perform from the guide. A space-only install looks complete but is not: wake-Muse actions reference a skill that does not exist yet, the scheduled-task cards have no hooks behind them, and snapshot collection never runs on its own. Deployment is complete only when the skill is installed, all five hooks are registered, enabled and dry-run verified, the seven tools run, the audit passes, the first manual snapshot sync shows real file counts, the write-queue chain lands a real edit (including an L0 file via the file-tool fallback) with a valid receipt, the About card matches the local clone HEAD or the deploy-stamp commit (no clone is the ordinary default), and the rules are in `AGENTS.md` (see the acceptance checklist in the guide; `tools/bootstrap.py` gives a read-only inventory). CI (`.github/workflows/ci.yml`) is tracked in the repo; pushing workflow files may need workflow-scoped permission, and CI counts as live only once a real Actions run is seen. `*.tsbuildinfo` / `.tsbuildinfo.*` are gitignored (newly generated ones never committed); untracking/deleting a still-tracked or stale remote copy needs a separate operation (snapshot-style pushes cannot delete files). Typecheck is `bun run typecheck` under `space/` (per package.json; never a bare `tsc`).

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
- **5 个纯脚本钩子，全部 Asia/Shanghai**（UTC 存储、Asia/Shanghai 展示）：旁聊清理（每小时轮询、00:30 后正式扫）、架构审计（每小时、01:10 后正式扫，执行失败与告警分开报告）、待推送检查（每分钟只读镜像条数/id）、快照采集与每日维护（每小时采集；备份保留/日志轮转 02:20 后每日一次）、仓库更新检查（每小时、每天首次轮询正式查；只比对不同——本地 HEAD 或版本戳 commit 对远端，inconclusive/needs_deploy_stamp 如实呈现，永不自动拉取）。
- **七个工具脚本**部署在 `~/workspace/memory-tools/`：`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`、`evidence_log.py`（本对话证据流水 append/cleanup/list）。
- **秘密永不入记忆**，只记存放位置。

### 记忆管理空间

面板型文件管理空间镜像整个结构：

- 左侧分类导航卡（按路由索引自动生成 + VM 全量盘点：系统文档、对齐综合、自我改进、技能、目标、钩子、配置），附「盘点范围」面板逐条列明未收录项与原因。盘点是静态清单且三边一致（服务端 pathPolicy / 快照采集器 / 落盘脚本）：路由指向清单外不收录，密钥凭据永不收录。
- **记忆文本可编辑**（包括系统提示词快照）；**执行类脚本在空间里只读展示、不可保存**，修改走宿主机/运维通道。只读目标全路径封堵（入队拒绝、派发前终态取消、不下发批次、ok=true 回执拒绝、快照叠加跳过），permission 兜底仅 L0 白名单，部署脚本只能 repo→deployed 同步、禁止从快照/ts-spaces 副本/备份恢复，审计 drift 修复方向固定 repo→deployed。可能被运行时恢复/覆盖的文件明确标注，修改前自动备份；写操作走脚本化写队列、离开时按固定派发链落盘（`getWriteQueueBatch` 取 ops→mktemp 600 临时文件→`MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --ops`（token 走环境变量不进 argv）→逐项回执，回执 note 契约服务端校验：实际改动含 `backups/<name>.bak`、新建/恢复已删除文件含「新建」标记且 base=不存在、no-op 明说）；滞留超 2 分钟轮询落盘（refreshMemory mode=auto 仅外部定时调用时强制落盘，默认无此调用方）；超时统一 12 分钟。重复行删行只删指定处数并按文本回读计数。备份有独立管理卡（预览/恢复/删除/清空），自动保留清理默认关闭只报告（显式启用后每源最近 5 份、超 30 天清理、最新永不删）。L0 常驻文件常为 root 所有，落盘脚本对这类项回执 `errorCode="permission"`，派发改用 Muse 文件工具直接落盘（备份/回读/回执契约不变，冲突永不强写）。快照导入走特权通道零 AI（白名单快照路径、contentHash 增量；越界条目过滤计数、不整份拒绝）；导入失败不静默——明示原因并唤醒兜底采集。
- 双搜索框（文件名 + 正文）同时过滤列表，命中高亮并定位行号。
- 唤醒 Muse 弹窗对话：整理/修改/检索/审计/清理。**以 session_id 为会话基准**——历史与统计按会话数而非发送次数；恢复对话恢复全部轮次**并恢复派发上下文**（每次发送自动附带此前轮次，上限 20 轮/约 3 万字，截断声明）。
- 定时任务卡管理全部 5 个钩子：状态、上次自动轮询、上次正式扫描、下次触发、触发记录、启停。每日更新检查（`check_update.py`，只比对不同、`GIT_TERMINAL_PROMPT=0`、永远输出一行 JSON，inconclusive/needs_deploy_stamp 不误报为有更新/已最新）相同静默、永不自动拉取。空间「关于」卡片（`getAbout` 只读 / `checkUpdate` 只检查唤醒 / `getUpdatePrompt`）显示本地/远端版本；不同时显示「有更新」与「复制更新提示词」按钮，提供可复制的更新提示词，引导用户粘贴到主聊天；提示词先清单确认、备份、保留本地修改、验证汇报，不自动派发——沙箱不持有仓库凭据，由 Muse 在主聊天按指南 §8 拉取合并、备份并保留本地修改，绝不覆盖记忆数据。
- 记忆写入汇报必须给证据：文件完整路径+行号+所写关键原句（删除给复查结果），只说「记好了」不算完成。证据脚本化：`evidence_log.py append --chat-title "<会话标题>"` 写进本对话证据流水 `~/memory/evidence-<对话>.md`（两层标题：顶部「# 记忆证据 · <会话标题>」每次 append 更新，最新节置顶，节标题=时间+用户请求第一句前 20 字），汇报附一张原生导航卡片（memory.item，标题「记忆证据（N 条）」）直达该文件；不用 iframe 折叠卡片（展开后高度不恢复）、不用 Markdown `<details>`（网页端不收起）、锚点不支持故最新置顶。空间「关于」开关控制是否附卡片；每日清理钩子纯脚本删超 7 天证据流水，会话已删的靠 keep 列表对照删除。
- 移动端适配、容器内滚动、返回栈不断链。

### 部署

把 [GUIDE.zh-CN.md](GUIDE.zh-CN.md) 交给你的 Muse 即可：含架构规范、模板、守卫脚本与钩子定义原文、空间规格、可直接粘贴的建造指令、验收清单，以及我们实测踩过的坑（快照数据层、只恢复 UI 的假恢复、line-clamp 失效、整页滚动等）。

> **注意：只建空间不算部署完成。** 本仓库没有任何自安装机制。用 `space/` 建出空间，不会自动安装 `memory-management` skill，不会自动注册/启用任何钩子（旁聊清理、架构审计、每日更新检查、待推送检查、快照采集），不会部署七脚本（`memory_audit.py`、`collect_memory_snapshot.py`、`backup_retention.py`、`apply_write_queue.py`、`find_duplicates.py`、`check_update.py`、`evidence_log.py`）到 `~/workspace/memory-tools/`，也不会把分层记忆规则写进 `AGENTS.md`——这些都要你的 Muse 按指南逐步执行。只装空间看起来像装完了，其实没有：唤醒整理引用的 skill 不存在、定时任务卡后面没有钩子、快照采集不会自己跑。skill 装好、5 个钩子注册启用并 dry-run 验证、七脚本可运行、审计通过、首次手动同步快照显示真实文件数、落盘链真实落一笔（含 L0 文件走文件工具兜底）且回执合法、「关于」卡片与本地克隆 HEAD 或版本戳 commit 一致（无克隆是普通默认）、规则写进 `AGENTS.md`，才算部署完成（见指南验收清单；`tools/bootstrap.py` 只读盘点）。CI 文件 `.github/workflows/ci.yml` 已随仓库跟踪，推送 workflow 文件可能需要 workflow 权限，远端 Actions 有真实 run 才算 CI 生效；`*.tsbuildinfo` / `.tsbuildinfo.*` 已 gitignore（新生成的不提交），存量被跟踪/远端旧副本取消跟踪或删除需单独操作（快照式推送不支持删文件）。类型检查统一在 `space/` 下跑 `bun run typecheck`（以 package.json 实际脚本为准，不要裸跑 `tsc`）。

### 许可证

MIT——欢迎复用、改造与分享改进。

## Space source / 空间源码

`space/` contains the desensitized source of the memory management space (personal examples, names and dates replaced with generic placeholders; timezone convention fixed Asia/Shanghai display / UTC storage). **The space slug must be `memory-manager`** — it is hard-coded in 49 places in running code (mostly `~/workspace/ts-spaces/memory-manager/tools/...` deployed paths), so any other slug breaks the snapshot fallback, inventory and audit checks; renaming is a code change across all occurrences plus tests, not a deployment option (guide §4). The client is built and published only by the Muse platform space pipeline — local `bun run build` is not a deployment step and ships nothing. `@hatch/space-sdk` comes from the host tarball `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz` (actual version 0.21.1, no semver in package.json; host-only, not on npm). `skills/memory-management/` is the companion skill; its `<your-space-slug>` placeholder is substituted with `memory-manager` only after the space exists. Hook registration (ids, intervals, full wake prompts, platform dry_run — a plain-shell run reporting `HATCH_HOOK_RUNTIME missing` is expected) is tabled in guide §3; deployment order is SHA-first archive download → bootstrap inventory (show the done/to-do list and get owner confirmation before changing anything) → organize → seven tools → hooks → space → skill/stamp → audit acceptance last (guide §5). Credential exclusion is an exact per-segment filename test (`.ssh`/`.aws`/`.gnupg`/`.netrc`, `.env*`, and any segment containing `token`/`password`/`passwd`/`secret`/`credential(s)`, plus `*.pem`/`*.key`, `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`) applied ahead of the inventory — but it reads path names, not contents, so secrets must never be pasted into ordinarily named memory files; config/hook/cron files are metadata-only in snapshots (guide §4).

`space/` 为记忆管理空间脱敏源码（个人示例、称呼、日期已替换为通用占位，时区口径固定 Asia/Shanghai 展示/UTC 存储）。**空间 slug 必须就是 `memory-manager`**——运行代码里 49 处硬编码（多为 `~/workspace/ts-spaces/memory-manager/tools/...` 已部署路径），换 slug 会让快照 fallback、盘点清单与审计校验一起失效；真要改名是同批改全部硬编码+测试的代码工程，不是部署选项（指南 §4.9）。client 只能由 Muse 平台空间流水线构建发布，本机 `bun run build` 不是部署步骤、上不了线。`@hatch/space-sdk` 来自宿主机 tarball `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`（实际版本 0.21.1，package.json 无 semver；只在宿主机有、npm 上没有）。`skills/memory-management/` 为配套 skill，其 `<your-space-slug>` 占位在空间建好后才替换为 `memory-manager`。钩子注册表（id/间隔/完整 prompt/平台 dry_run，shell 直跑报 `HATCH_HOOK_RUNTIME missing` 是预期）见指南 §3.6；部署步序为先查 SHA 再下载归档→bootstrap 盘点（先把已就位/待办清单发用户确认再动手）→整理记忆→七脚本→钩子→空间→skill/版本戳→审计验收放最后（指南 §5）。密钥排除是确切的逐段文件名判定（`.ssh`/`.aws`/`.gnupg`/`.netrc`、`.env*`、任一段含 `token`/`password`/`passwd`/`secret`/`credential(s)`、`*.pem`/`*.key`、`id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`），在盘点清单之前生效；但判定只看路径名不扫内容，秘密原文不要粘进名字普通的记忆文件；config/钩子/cron 文件在快照里只带元数据（指南 §4.11/§4.12）。

## Acknowledgements / 致谢

本项目认可并感谢 [LINUX DO](https://linux.do/) 社区，欢迎在 LINUX DO 进行开源推广与交流。

This project acknowledges and thanks the [LINUX DO](https://linux.do/) community; open-source promotion and discussion there are welcome.

> Update model (simplified): no local clone or GitHub account needed. Deployment writes the canonical deploy stamp `~/workspace/memory-tools/scheme-version.json` (`{"version":1,"commit":...,"deployedAt":...,"source":"archive"|"clone"}`; legacy stamps read compatibly and migrate on rewrite). Checks only compare whether local differs from remote (clone HEAD, else stamp commit); if different, the space shows "update available" and "Copy update prompt" gives a prompt to paste into the main chat; it first shows a change list for confirmation, then backs up, preserves local modifications, deploys, verifies and reports, never overwriting memory data (guide §8). No clone is the default — hook records never prompt to clone; only a missing deploy stamp prompts to write one.

刷新策略（进空间即最新）：待推送钩子每分钟指纹检测，记忆变化即纯脚本重采快照文件（不唤醒 AI），指纹快照基本就是最新真实数据；快照钩子每小时兜底采集（备份保留/日志轮转每日 02:20 后）。点击「同步快照」=主动采集真实数据：核对指纹快照新鲜度，跟得上直接映射导入，跟不上或超过 5 分钟当场重采再导入；打开空间时快照超过 30 分钟自动同步。同步提示条随任务结束自动消失，页面原地热更新、不刷新。
