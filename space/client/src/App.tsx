import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { Markdown, makePathResolver, type PathResolver } from "./markdown";
import {
  newPraisePollState,
  praisePollInterval,
  praisePollObserve,
  praisePollReset,
} from "./praisePoll";
import {
  compareSnapshotVersions,
  createHotMergeTracker,
  isOwnSaveEcho,
  resolveFetchedOverview,
  shouldFlushOnLeave,
  type HotMergeTracker,
} from "./hotMerge";
import { backupRestoreProblem } from "./restoreGuard";
import {
  applyScopeEdit,
  clearPreservedScopeDraft,
  effectiveScopeAdded,
  isScopeDraftDirty,
  peekPreservedScopeDraft,
  preserveScopeDraft,
  type ScopeDraftState,
} from "./inventoryScopeDraft";
import {
  chunkArray,
  DELETE_BACKUPS_BATCH_MAX,
  DELETE_LINES_BATCH_MAX,
  WHITELIST_ADD_BATCH_MAX,
} from "./batch";

const FIELDS = actionFields<typeof Actions>();

/** `chars` is Unicode code points everywhere (Python collector
 * parity); String.length is UTF-16 units and overcounts astral
 * characters (🍷), which misjudged complete files as truncated. */
function codePointLength(s: string): number {
  let n = 0;
  for (const _ch of s) n += 1;
  return n;
}

export type Overview = ApiResponse<typeof api, "getOverview">;
export type RunsPoll = ApiResponse<typeof api, "getRuns">;
type MemFile = Overview["files"][number];
type Hook = Overview["hooks"][number];
type Backup = Overview["backups"][number];
export type Run = Overview["runs"][number];
type WakeKind = "organize" | "modify" | "search" | "audit" | "cleanup";
type View =
  | { type: "panel" }
  | { type: "file"; path: string }
  | { type: "hook"; id: string }
  | { type: "backup"; name: string };
type SortKey = "default" | "name" | "modified" | "size" | "chars";

interface GrepResult {
  keyword: string;
  hits: Array<{ path: string; line: number; snippet: string }>;
  total: number;
  error: string;
}

type ScanResult = ApiResponse<typeof api, "scanRestrictions">;
type ScanHit = ScanResult["hits"][number];

/** 限制文案扫描状态由 App 持有：切换分类再回来，扫描结果与勾选不丢。 */
interface ScanState {
  result: ScanResult | null;
  selected: string[];
  includeScripts: boolean;
  pendingRunId: number | null;
  handledRunId: number | null;
  notice: string;
  error: string;
}

/** One step in the in-app navigation stack, restored by 返回上一页. */
interface NavSnapshot {
  view: View;
  category: string;
  dialogKind: WakeKind | null;
  dialogVisible: boolean;
  scrollY: number;
}

const ALL = "__all__";
const HOOKS = "__hooks__";
const RUNS = "__runs__";
const BACKUPS = "__backups__";
const INVENTORY = "__inventory__";
const RESTRICT = "__restrict__";
const WHITELIST = "__whitelist__";
const ABOUT = "__about__";

/* Small-radius button system (6px), used everywhere. */
/* Phone-first touch targets: >=44px tall below md, compact on desktop. */
const BTN_PRIMARY =
  "rounded-md bg-[var(--accent)] px-3.5 py-2.5 text-sm font-medium text-[var(--on-accent)] transition-opacity hover:opacity-90 disabled:opacity-50 md:px-3 md:py-1.5";
const BTN_GHOST =
  "rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-3 md:py-1.5";
const BTN_GHOST_SM =
  "rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1";
const BTN_ICON =
  "flex min-w-11 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:min-w-0 md:px-2.5 md:py-1.5";
const CHIP = "rounded px-1.5 py-0.5 text-xs font-medium";
const CARD = "rounded-lg border border-[var(--border)] bg-[var(--surface)]";

const WAKE: Record<
  WakeKind,
  {
    label: string;
    desc: string;
    needsInput: boolean;
    /** 可选补充提示词输入框（整理/审计）：不填按默认指令执行。 */
    optionalInput: boolean;
    placeholder: string;
    ask: string;
  }
> = {
  organize: {
    label: "整理记忆",
    desc: "通读 MEMORY.md 路由与全部主题文件：合并重复内容、把索引里的正文迁回主题文件、补齐缺失路由、修正失效引用，最后跑审计验证。内置重复/冲突/过时整理：逐文件查重复条目（同事实多处）、冲突条目（数值/规则矛盾、与你当前要求冲突）与过时条目（状态快照超 7 天未复核、已完成/已取消仍写进行中、被取代的旧结论、过期提醒、与当前日期不符的「最新/目前」），明确重复合并为一份正本，过时能核实的原地更新标注日期，冲突与无法核实/需删除的过时编号列出并给选项（如 1A 保留新版删旧版 / 1B 都保留），你回复编号（如「1A 2B」）后才删/改，不静默删除；历史流水不因旧而删。回复结论先行、按重复/冲突待决/过时/其他变更分节，每条带文件与行号，可逐条审核。可在弹窗里补充提示词指定重点，也可勾选「结论推送到主聊天」在主聊天回复编号决策。改动前自动备份。",
    needsInput: false,
    optionalInput: true,
    placeholder: "补充要求（可选），如：重点看某主题 / 只查某类冲突 / 只查过时条目",
    ask: "请整理全部记忆，相关内容合并到一起，MEMORY.md 只留路由索引，并整理重复/冲突/过时条目。",
  },
  modify: {
    label: "修改记忆",
    desc: "说清要改什么，Muse 会按 MEMORY.md 路由找到对应主题文件修改，备份原文件并跑审计。回复结论先行、变更逐条带文件与行号；可勾选「结论推送到主聊天」。",
    needsInput: true,
    optionalInput: false,
    placeholder: "例如：把新信息记到对应主题里",
    ask: "",
  },
  search: {
    label: "检索记忆",
    desc: "跨 MEMORY.md、主题文件、每日流水、人物页检索，Muse 按相关性整理命中并注明出处；发送后还会立刻给出全文即时命中。回复结论先行、命中逐条带文件与行号；可勾选「结论推送到主聊天」。",
    needsInput: true,
    optionalInput: false,
    placeholder: "关键词或问题，例如：ExampleCorp",
    ask: "",
  },
  audit: {
    label: "运行记忆审计",
    desc: "执行记忆架构审计脚本：机械性问题（路由缺失、引用写错）直接修复，涉及拆分/移动内容的编号列出并给选项等你回复编号决策。回复结论先行、告警逐条带文件与行号，可逐条审核。可在弹窗里补充提示词重点核查，也可勾选「结论推送到主聊天」在主聊天回复编号决策。",
    needsInput: false,
    optionalInput: true,
    placeholder: "补充要求（可选），如：重点看某主题 / 只查某类冲突",
    ask: "请运行记忆架构审计并汇报结果。",
  },
  cleanup: {
    label: "立即旁聊清理扫描",
    desc: "立即正式运行一次旁聊每日清理钩子（不是 dry-run）：核实候选授权，未授权的清理、已授权的登记。回复结论先行、只写数量与位置；可勾选「结论推送到主聊天」。",
    needsInput: false,
    optionalInput: false,
    placeholder: "",
    ask: "请立即运行一次旁聊清理扫描。",
  },
};

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * All page-facing times are Asia/Shanghai. Stored/transferred values
 * may be UTC ISO8601 with Z (collector snapshot: modifiedAt, hook
 * lastFormalAt/records, nextFormalAt) or already-Shanghai wall time
 * "YYYY/MM/DD HH:mm:ss" (privileged live read / server fmt). Convert
 * the former, pass the latter through — never show raw UTC.
 */
function parseTimeMs(value: string): number {
  if (!value) return Number.NaN;
  if (value.includes("T")) return Date.parse(value);
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return Number.NaN;
  return (
    Date.UTC(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] ?? 0),
    ) - 8 * 3600_000
  );
}

function fmtShanghaiTime(value: string): string {
  if (!value) return "";
  if (!value.includes("T")) return value; // already Shanghai wall time
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return new Date(ms).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** 脚本与守卫不是记忆正文：左侧单独成卡，不进「全部文件」，只读展示、不可保存。 */
function isScriptGroup(group: string): boolean {
  return group.startsWith("脚本与守卫");
}

/* 盘点分类（ 补齐）：VM 上可读的记忆相关文件逐类单独成组，
   记忆文本可编辑；执行类脚本只读展示、不可保存，修改走宿主机/运维通道。
   系统/派生/后台生成类文件可能被运行时或后台任务自动恢复或覆盖——页面标注风险、保存前自动备份。密钥凭据
   永不纳入，其余未收录项（后台转储、运营文件等）在盘点面板逐条列明原因。L0 含 ~/workspace/system/system_prompt.md（系统基础
   提示词快照）与 TOOLS.md；此前漏掉是因为白名单只收 MEMORY.md 路由里
   的 L0 四件套。 */
const OVERWRITE_NOTE =
  "可能被运行时/后台自动恢复或覆盖，修改前已自动备份；改完请回读确认是否生效。";

/* Hermes 说明（）：Hermes 是这台 VM 上另外运行的一套
   独立 agent（自己的网关与记忆目录 ~/.hermes/），不是 Muse 记忆方案的
   一层，也不是每台 VM 都有。空间盘点时顺带收录它自己的记忆文件
   （memories/MEMORY.md、USER.md、SOUL.md 与 pending 待确认记忆），方便
   一处查看；没有装 Hermes 的 VM 上不存在 ~/.hermes/，这个分类不会
   出现，也不需要为凑分类去新建。它的凭据（.env、auth.json 等）永不
   纳入。改这里的文件只影响 Hermes，不影响 Muse 的逐层记忆，反之亦然；
   Hermes 自己运行时也可能覆盖这些文件。 */
const HERMES_GROUP = "Hermes 记忆";
const HERMES_NOTE =
  "Hermes 是这台 VM 上另外运行的一套独立 agent，不是 Muse 记忆的一层，也不是每台 VM 都有；这里收的是它自己的记忆文件（~/.hermes/memories/、SOUL.md 与 pending 待确认记忆），方便一处查看。没有 Hermes 的 VM 上不存在 ~/.hermes/，这个分类不会出现，也不用新建。改这里只影响 Hermes、不影响 Muse 的逐层记忆；Hermes 运行时也可能覆盖这些文件，修改前已自动备份。它的凭据文件（.env、auth.json 等）永不纳入空间。";

/* 分类分两组（）：「方案内置」是记忆方案结构自带、
   每套部署必有的分类（L0 常驻、L1 路由索引、记忆系统本身、L3 每日
   流水、常驻偏好与心跳、钩子/定时定义、记忆方案与采集工具、脚本与
   守卫），导航里展示在上面；其余都是「我的记忆」——用户自有内容
   （MEMORY.md 路由的业务/生活主题分组、人物页、系统文档、对齐证据、
   自我改进、自定义技能、目标定义、Hermes、配置与状态、遗留草稿、
   未路由主题等），展示在下面。未知的新分类默认归「我的记忆」（多半是
   新加的路由主题）。两组内都保持 groupOrder 原有顺序与计数。脚本与
   守卫、定时任务、任务记录、记忆备份、盘点范围是方案内置的管理入口，
   在桌面侧栏里是滚动区之外的独立卡片、始终完整可见。 */
const BUILTIN_GROUPS = new Set([
  "路由索引",
  "记忆系统本身",
  "每日流水",
  "常驻偏好与心跳",
  "钩子定义与状态",
  "定时任务定义（记忆相关）",
  "记忆方案与采集工具",
]);

function isBuiltinGroup(group: string): boolean {
  return (
    BUILTIN_GROUPS.has(group) ||
    group.startsWith("常驻身份与守则") ||
    isScriptGroup(group)
  );
}

/** Split categories into 方案内置 (top) / 我的记忆 (below), order kept. */
function splitCategoryGroups(groups: string[]): {
  builtin: string[];
  own: string[];
} {
  const builtin: string[] = [];
  const own: string[] = [];
  for (const g of groups) (isBuiltinGroup(g) ? builtin : own).push(g);
  return { builtin, own };
}

/* 「全部文件」树状导航（）：两个根节点「方案内置」
   与「我的记忆」各自带展开/收起箭头，默认都展开；点根节点行或箭头
   切换，收起后只剩根节点行（带该组分类数/文件数），展开显示缩进
   的分类子节点（带树状引导线）。展开状态由 App 持有、桌面侧栏与
   手机分类抽屉共用：切换分类、关开抽屉都不重置，刷新恢复默认展开。 */
type TreeRootId = "builtin" | "own";
type TreeOpenState = Record<TreeRootId, boolean>;

/** Preview text for history/run cards: markdown stripped, whitespace
    collapsed and hard-capped so a card can never grow past 2 lines. */
function plainSummary(text: string): string {
  const flat = text.replace(/[#>*`]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

/** 已运行时长文案（执行中任务）：秒级跳动，超 12 分钟服务端自动超时。 */
function elapsedText(createdAtMs: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - createdAtMs) / 1000));
  if (secs < 60) return `已运行 ${secs} 秒`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `已运行 ${mins} 分 ${secs % 60} 秒`;
  return `已运行 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分`;
}

/** 1s tick while anything is running (elapsed display); idle otherwise. */
function useNowTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/* ---------------- 会话口径：以 session_id 为基准 ----------------
   一次发送 = 一条轮次记录（task_runs 一行）；同一对话框内多次发送共用
   一个 session_id。历史记录、任务记录与所有统计都按会话数算，不按发送
   次数；详情与恢复展示该 session_id 下的全部轮次。存量旧记录已在迁移
   里回填为单轮会话（legacy-<id>）。恢复不只是 UI：服务端每次发送都按
   sessionId 查出此前轮次（最近 20 轮、约 3 万字上限）拼进派发内容，
   恢复后第一句的指代也能对上。 */

export interface SessionGroup {
  sessionId: string;
  kind: string;
  kindLabel: string;
  /** All turns of this session, oldest first. */
  turns: Run[];
  first: Run;
  last: Run;
  /** Session status per sessionStatus() below. */
  status: string;
  /** The turn that determines `status` (its summary is the one to
      show when a later cancelled turn would otherwise hide a failure). */
  statusTurn: Run;
  /** Last update time (last turn's finish, else its send time). */
  updatedAt: string;
}

/** Session status from its turns (oldest first):
    - any running turn -> "running";
    - last turn done -> "done" (a success recovers earlier failures);
    - otherwise an unrecovered failure (a failed turn after the last
      done turn) -> "failed", even when the last turn was cancelled:
      stopping a later turn must not mask the failure in the chip,
      counts or status filter;
    - else the last turn's status (e.g. "cancelled" after a success
      with no failure since). */
export function sessionStatus(
  turns: Array<Pick<Run, "status">>,
): { status: string; turnIndex: number } {
  const runningIdx = turns.findIndex((t) => t.status === "running");
  if (runningIdx >= 0) return { status: "running", turnIndex: runningIdx };
  const lastIdx = turns.length - 1;
  const last = turns[lastIdx];
  if (!last) return { status: "done", turnIndex: -1 };
  if (last.status === "done") return { status: "done", turnIndex: lastIdx };
  let lastDoneIdx = -1;
  turns.forEach((t, i) => {
    if (t.status === "done") lastDoneIdx = i;
  });
  for (let i = turns.length - 1; i > lastDoneIdx; i--) {
    if (turns[i]?.status === "failed") return { status: "failed", turnIndex: i };
  }
  return { status: last.status, turnIndex: lastIdx };
}

export function groupSessions(runs: Run[]): SessionGroup[] {
  const map = new Map<string, Run[]>();
  for (const r of runs) {
    const sid = r.sessionId || `legacy-${r.id}`;
    const list = map.get(sid);
    if (list) list.push(r);
    else map.set(sid, [r]);
  }
  const sessions: SessionGroup[] = [];
  for (const [sessionId, list] of map) {
    const turns = [...list].sort((a, b) => a.id - b.id);
    const first = turns[0] as Run;
    const last = turns[turns.length - 1] as Run;
    const { status, turnIndex } = sessionStatus(turns);
    sessions.push({
      sessionId,
      kind: first.kind,
      kindLabel: first.kindLabel,
      turns,
      first,
      last,
      status,
      statusTurn: turns[turnIndex] ?? last,
      updatedAt: last.finishedAt || last.createdAt,
    });
  }
  return sessions.sort((a, b) => b.last.id - a.last.id);
}

function newSessionId(): string {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/* ---------------- icons (inline SVG, stroke style) ---------------- */

function IconBack() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </svg>
  );
}
function IconHome() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M9 22V12h6v10" />
    </svg>
  );
}
function IconSearch() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}
function IconPlus() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
function IconHistory() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}
function IconChevron({ open }: { open: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`transition-transform ${open ? "rotate-90" : ""}`}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}
function IconSync({ spinning }: { spinning?: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={spinning ? "animate-spin" : undefined}>
      <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

/* ---------------- 元素悬浮说明 ----------------
   ：桌面悬停延迟 1 秒才出现（停住才看、扫过
   不触发，不太影响交互），移开延迟 0.5 秒消失，延迟内移入说明框
   保持，说明框限高可滚动；每个元素单独绑定自己的说明，不合并、
   不用 ? 图标。此前精简掉的说明（唤醒按钮、双搜索、管理卡、
   审计/钩子时间、分组根节点、模式筛选等）已补回。手机端不长按：
   原保留的六类（扫描限制文案、白名单、同步快照、盘点范围、备份
   恢复、定时任务）旁有小字「说明」点按展开，补回的说明手机端
   不新增入口（mobileNote="none"，仅桌面悬停/键盘聚焦）。
   定位沿用原 portal + fixed 方式，不做位置避让。 */
let activeTipHide: (() => void) | null = null;
const TIP_SHOW_DELAY_MS = 1000;
const TIP_HIDE_DELAY_MS = 500;
const SCAN_TIP_TEXT =
  "逐行扫描全部记忆文件里的拒绝/限制话术，勾选删除或加入白名单；行内带「授权」字样不算确认。";
const SYNC_TIP_TEXT =
  "点击同步先比指纹（不看时间）：脚本持续采集的快照内容指纹与空间已存快照指纹一致时提示「当前已是最新（指纹一致）」，不采集不导入，可选强制重新同步；指纹不一致直接增量导入脚本已采集的最新快照；脚本快照缺失/损坏/导入失败才唤醒 Muse 当场重采。完成后原地热更新、不刷新页面，同步提示条随任务结束自动消失；同步失败原因显示在总览、可手动关闭。所有时间均为 Asia/Shanghai。";
const BUILTIN_TIP_TEXT =
  "记忆方案结构自带、每套部署必有的分类：路由索引、常驻身份与守则（L0）、记忆系统本身、每日流水、常驻偏好与心跳、钩子与定时定义、记忆方案与采集工具等。点根节点收起/展开。";
const OWN_TIP_TEXT =
  "你自己的记忆内容：MEMORY.md 路由的业务/生活主题、人物页、系统文档、自我改进笔记、自定义技能、目标定义、Hermes 记忆、配置与状态等。未知的新分类默认归到这里。点根节点收起/展开。";
const SESSION_TIP_TEXT =
  "按会话（session_id）统计与展示：同一对话框里多次发送是同一会话的多轮，只算一条；点「新建聊天」才开始新会话。详情与恢复展示该会话全部轮次，恢复后继续发送仍追加到同一会话，Muse 能对上此前指代。执行中可点「停止」（空间不再等待回写，迟到回写被拒绝）；执行超 12 分钟未回写自动标记超时失败，不会永久显示执行中。需要判断的整理/修改/检索/审计/清理才立即唤醒 AI；保存/删除文件、删限制文案行、钩子启停、白名单与待推送镜像同步、删备份等写操作先入写队列，离开空间时统一批量唤醒 Muse 一次落盘（任务记录里一条「统一落盘」），操作期间界面原地热更新不刷新。";

function Tip({
  label,
  text,
  mobileNote = "inline",
  noteOnly = false,
  wrapClassName = "",
  bare = false,
  showOnFocus = true,
  children,
}: {
  label: string;
  text: string;
  /** "inline": a small 说明 tap target sits beside the trigger on
      touch devices. "none": the caller places its own 说明 link
      (noteOnly) elsewhere, e.g. under the toolbar grid. */
  mobileNote?: "inline" | "none";
  /** The child itself is the 说明 link; tapping toggles the tip. */
  noteOnly?: boolean;
  wrapClassName?: string;
  /** No wrapper span: the trigger keeps its exact place in the layout
      (sticky tree roots, grid cells, full-width nav rows). Only valid
      with mobileNote="none" (no 说明 link to place). */
  bare?: boolean;
  /** Search inputs pass false: focusing to type must not pop the tip
      over the list; hover still shows it. */
  showOnFocus?: boolean;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{
    left: number;
    width: number;
    maxHeight: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const noteRef = useRef<HTMLElement | null>(null);
  const showTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const tipId = useId();

  const cancelShow = useCallback(() => {
    if (showTimer.current !== null) {
      window.clearTimeout(showTimer.current);
      showTimer.current = null;
    }
  }, []);
  const cancelHide = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);
  const hideNow = useCallback(() => {
    cancelShow();
    cancelHide();
    setOpen(false);
    if (activeTipHide === hideNow) activeTipHide = null;
  }, [cancelShow, cancelHide]);
  const scheduleHide = useCallback(() => {
    cancelShow();
    cancelHide();
    hideTimer.current = window.setTimeout(hideNow, TIP_HIDE_DELAY_MS);
  }, [cancelShow, cancelHide, hideNow]);
  const place = useCallback((anchor?: HTMLElement | null) => {
    const el = anchor ?? triggerRef.current;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const width = Math.min(330, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - r.bottom - 14;
    const spaceAbove = r.top - 14;
    const above = spaceBelow < 260 && spaceAbove > spaceBelow;
    const space = above ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(
      120,
      Math.min(416, window.innerHeight * 0.6, space),
    );
    setPos(
      above
        ? { left, width, maxHeight, bottom: window.innerHeight - r.top + 6 }
        : { left, width, maxHeight, top: r.bottom + 6 },
    );
    return true;
  }, []);
  const show = useCallback(
    (anchor?: HTMLElement | null) => {
      cancelShow();
      cancelHide();
      // One tip at a time: moving to another element closes the
      // previous one instead of letting two boxes overlap.
      if (activeTipHide && activeTipHide !== hideNow) activeTipHide();
      if (place(anchor)) {
        activeTipHide = hideNow;
        setOpen(true);
      }
    },
    [cancelShow, cancelHide, hideNow, place],
  );
  const scheduleShow = useCallback(() => {
    cancelHide();
    cancelShow();
    showTimer.current = window.setTimeout(() => show(), TIP_SHOW_DELAY_MS);
  }, [cancelHide, cancelShow, show]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hideNow();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-tip-box]")) return;
      if (triggerRef.current?.contains(target)) return;
      if (noteRef.current?.contains(target)) return;
      hideNow();
    };
    const onMove = () => place();
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("resize", onMove);
    document.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("scroll", onMove, true);
    };
  }, [open, hideNow, place]);

  useEffect(
    () => () => {
      if (showTimer.current !== null) window.clearTimeout(showTimer.current);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      if (activeTipHide === hideNow) activeTipHide = null;
    },
    [hideNow],
  );

  if (!isValidElement(children)) return children;
  const child = children as ReactElement<Record<string, unknown>>;
  const childProps = child.props;
  const hoverCapable = () => window.matchMedia("(hover: hover)").matches;
  const callOriginal = (name: string, e: unknown) => {
    const orig = childProps[name];
    if (typeof orig === "function") (orig as (ev: unknown) => void)(e);
  };
  const isHeading = /^h[1-6]$/.test(String(child.type));

  const trigger = cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
    },
    className: [
      childProps.className,
      isHeading && !noteOnly ? "[@media(hover:hover)]:cursor-help" : "",
    ]
      .filter(Boolean)
      .join(" "),
    tabIndex:
      isHeading && childProps.tabIndex === undefined
        ? 0
        : (childProps.tabIndex as number | undefined),
    "aria-describedby": open
      ? tipId
      : (childProps["aria-describedby"] as string | undefined),
    "aria-description":
      (childProps["aria-description"] as string | undefined) ?? text,
    "aria-expanded": noteOnly
      ? open
      : (childProps["aria-expanded"] as boolean | undefined),
    onMouseEnter: (e: unknown) => {
      if (!noteOnly && hoverCapable()) scheduleShow();
      callOriginal("onMouseEnter", e);
    },
    onMouseLeave: (e: unknown) => {
      if (!noteOnly && hoverCapable()) scheduleHide();
      callOriginal("onMouseLeave", e);
    },
    onFocus: (e: unknown) => {
      if (!noteOnly && showOnFocus && hoverCapable()) scheduleShow();
      callOriginal("onFocus", e);
    },
    onBlur: (e: unknown) => {
      if (!noteOnly) scheduleHide();
      callOriginal("onBlur", e);
    },
    onClick: (e: unknown) => {
      if (noteOnly) {
        // The 说明 link itself toggles the explanation.
        if (open) hideNow();
        else show(triggerRef.current);
      } else {
        // The element's own action runs now; don't leave its tip
        // floating over whatever it opened.
        hideNow();
      }
      callOriginal("onClick", e);
    },
  } as Record<string, unknown>);

  const portal =
    open &&
    pos &&
    createPortal(
      <div
        data-tip-box
        id={tipId}
        role="tooltip"
        aria-label={label}
        onMouseEnter={cancelHide}
        onMouseLeave={scheduleHide}
        className="scroll-thin fixed z-[100] overflow-y-auto overscroll-contain whitespace-pre-line rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[13px] leading-relaxed text-[var(--text)] shadow-xl"
        style={{
          left: pos.left,
          width: pos.width,
          maxHeight: pos.maxHeight,
          top: pos.top,
          bottom: pos.bottom,
        }}
      >
        <span className="mb-1 block font-medium">{label}</span>
        {text}
      </div>,
      document.body,
    );

  if (bare) {
    return (
      <>
        {trigger}
        {portal}
      </>
    );
  }

  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1 ${wrapClassName}`}
    >
      {trigger}
      {!noteOnly && mobileNote === "inline" && (
        <button
          type="button"
          ref={(node: HTMLButtonElement | null) => {
            noteRef.current = node;
          }}
          aria-label={`${label}说明`}
          aria-expanded={open}
          aria-describedby={open ? tipId : undefined}
          onClick={() => {
            if (open) hideNow();
            else show(noteRef.current);
          }}
          className="inline-flex min-h-11 shrink-0 items-center px-1 text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2 [@media(hover:hover)]:hidden"
        >
          说明
        </button>
      )}
      {portal}
    </span>
  );
}

/* ---------------- hot update: patch in place, never reload ----------------
    owner feedback: file changes must not refresh the whole
   space. Rules: no invalidateQueries anywhere (client or server
   broadcast), no route changes on data updates, current page data is
   patched in place from mutation responses, task status polls the
   lightweight getRuns (DB only) and patches runs, and overview data
   is background-refetched only on navigation / return-to-foreground
   (throttled) or explicit 同步快照 — view, scroll, search, category
   and edit state are component state and are never touched by a
   data merge. */
type QueryClientT = ReturnType<typeof useQueryClient>;
let lastOverviewFetchAt = 0;

function patchOverview(qc: QueryClientT, fn: (old: Overview) => Overview) {
  qc.setQueryData<Overview>(["overview"], (old) => (old ? fn(old) : old));
}

/** Merge a getRuns poll into the cached overview: runs, write-queue
    counts and the audit slice follow the poll (fixed audit warnings
    clear as soon as the newest collect lands instead of lingering
    from an old snapshot). Returns the cached object unchanged (same
    reference) when nothing in that slice moved. */
export function patchOverviewFromRunsPoll(
  cached: Overview,
  polled: RunsPoll,
): Overview {
  if (
    JSON.stringify(cached.runs) === JSON.stringify(polled.runs) &&
    JSON.stringify(cached.writeQueue) === JSON.stringify(polled.writeQueue) &&
    cached.auditOk === polled.auditOk &&
    JSON.stringify(cached.auditWarnings) === JSON.stringify(polled.auditWarnings) &&
    JSON.stringify(cached.auditDegradedReasons ?? []) ===
      JSON.stringify(polled.auditDegradedReasons ?? []) &&
    (cached.runsCapped ?? false) === (polled.runsCapped ?? false)
  ) {
    return cached;
  }
  return {
    ...cached,
    runs: polled.runs,
    runsCapped: polled.runsCapped ?? false,
    writeQueue: polled.writeQueue,
    auditOk: polled.auditOk,
    auditWarnings: polled.auditWarnings,
    auditDegradedReasons: polled.auditDegradedReasons ?? [],
    snapshotAt: polled.snapshotAt || cached.snapshotAt,
  };
}


/** Hot-merge orchestration (integration-tested with injected
 * deps): fetch overview + open file/backup FIRST, apply only
 * when the whole pair succeeds and no cache changed under the
 * fetch. Partial failure (overview ok, file read failed) must
 * not patch the overview cache — the next poll's seed would
 * adopt that version as merged and swallow the retry. Cache
 * changing mid-fetch retries the pair bounded times, then
 * settles as failure (backoff + poll retry), never as success
 * without applying. The fetched-overview guard is the same
 * resolveFetchedOverview the background-refresh queryFn uses,
 * so a stale response can never regress the cache on either
 * path. */
export interface HotMergeDeps<
  O extends {
    snapshotVersion: string;
    files: Array<{ path: string }>;
    backups: Array<{ name: string }>;
  },
  F extends { error: string },
  B extends { error: string },
> {
  tracker: HotMergeTracker;
  getOverview: () => Promise<O>;
  readFile: (path: string) => Promise<F>;
  readBackup: (name: string) => Promise<B>;
  getOverviewCache: () => O | undefined;
  setOverviewCache: (overview: O) => void;
  getFileCache: (path: string) => unknown;
  setFileCache: (path: string, file: F) => void;
  getBackupCache: (name: string) => unknown;
  setBackupCache: (name: string, backup: B) => void;
  getView: () => View;
}

export async function runHotMergeSnapshot<
  O extends {
    snapshotVersion: string;
    files: Array<{ path: string }>;
    backups: Array<{ name: string }>;
  },
  F extends { error: string },
  B extends { error: string },
>(deps: HotMergeDeps<O, F, B>, targetVersion: string): Promise<void> {
  let version: string | null = targetVersion;
  while (version) {
    let ok = false;
    try {
      let mergedPair = false;
      for (let attempt = 0; attempt < 3 && !mergedPair; attempt++) {
        const beforeOverview = deps.getOverviewCache();
        const fresh = await deps.getOverview();
        const currentOverview = deps.getOverviewCache();
        const resolved = resolveFetchedOverview(
          beforeOverview,
          currentOverview,
          fresh,
        );
        if (resolved.decision === "retry-changed") continue;
        const overview = resolved.value;
        const cmp = compareSnapshotVersions(
          overview.snapshotVersion,
          version,
        );
        if (cmp !== null && cmp < 0) {
          throw new Error("fetched overview older than merge target");
        }
        const view = deps.getView();
        let applyFile: { path: string; file: F; before: unknown } | null =
          null;
        let applyBackup: { name: string; backup: B; before: unknown } | null =
          null;
        if (
          view.type === "file" &&
          overview.files.some((f) => f.path === view.path)
        ) {
          const before = deps.getFileCache(view.path);
          const file = await deps.readFile(view.path);
          if (file.error) throw new Error(file.error);
          applyFile = { path: view.path, file, before };
        } else if (
          view.type === "backup" &&
          overview.backups.some((b) => b.name === view.name)
        ) {
          const before = deps.getBackupCache(view.name);
          const backup = await deps.readBackup(view.name);
          if (backup.error) throw new Error(backup.error);
          applyBackup = { name: view.name, backup, before };
        }
        // Nothing may have moved while the pair was fetched:
        // overview cache, open-file/backup cache, or the view
        // itself. Any change retries the whole pair instead of
        // applying over it or settling success unapplied.
        const viewNow = deps.getView();
        const viewSame =
          viewNow.type === view.type &&
          (view.type !== "file" ||
            (viewNow.type === "file" && viewNow.path === view.path)) &&
          (view.type !== "backup" ||
            (viewNow.type === "backup" && viewNow.name === view.name));
        if (
          !viewSame ||
          deps.getOverviewCache() !== currentOverview ||
          (applyFile &&
            deps.getFileCache(applyFile.path) !== applyFile.before) ||
          (applyBackup &&
            deps.getBackupCache(applyBackup.name) !== applyBackup.before)
        ) {
          continue;
        }
        if (resolved.decision === "apply") {
          deps.setOverviewCache(overview);
        }
        if (applyFile) deps.setFileCache(applyFile.path, applyFile.file);
        if (applyBackup) {
          deps.setBackupCache(applyBackup.name, applyBackup.backup);
        }
        mergedPair = true;
      }
      if (!mergedPair) {
        throw new Error("hot merge cache kept changing");
      }
      ok = true;
    } catch {
      // Version stays unmerged (tracker.settle ok=false): a
      // later poll re-offers the same target and retries,
      // exponentially backed off on persistent failure.
      ok = false;
    }
    version = deps.tracker.settle(version, ok);
  }
}

/** Full overview data is fetched only when leaving a page
    (navigation / closing the dialog) or on explicit 同步快照 — never
    under the page the user is currently reading. Changes noticed
    while on a page (task completion, space hidden) only set the
    pending flag; the next page-leave fetches and merges in the
    background, so returning to a page uses already-updated cache.
    Throttled unless pending or forced (explicit sync). */
let overviewRefreshPending = false;
function markOverviewRefreshPending() {
  overviewRefreshPending = true;
}
function backgroundRefreshOverview(qc: QueryClientT, force = false) {
  const now = Date.now();
  if (!force && !overviewRefreshPending && now - lastOverviewFetchAt < 20_000)
    return;
  overviewRefreshPending = false;
  lastOverviewFetchAt = now;
  // A failed refetch must not swallow the refresh: restore the
  // pending flag and reset the throttle so the next page-leave /
  // visibility return retries instead of serving stale cache.
  void qc
    .refetchQueries({ queryKey: ["overview"] })
    .then(() => {
      if (qc.getQueryState(["overview"])?.status === "error") {
        overviewRefreshPending = true;
        lastOverviewFetchAt = 0;
      }
    })
    .catch(() => {
      overviewRefreshPending = true;
      lastOverviewFetchAt = 0;
    });
}

/* ---------------- 写队列状态：待落盘 N 项 ----------------
   所有写真实 home 的操作（白名单、删行、删文件、钩子启停、文件保存、
   待推送镜像、删备份）先入写队列，界面原地热更新；离开空间/页面
   隐藏时统一批量唤醒 Muse 一次落盘。状态常驻可见，失败保留重试，
   也可点「立即落盘」手动触发同一批量落盘。 */
type WriteQueue = Overview["writeQueue"];

function patchWriteQueue(qc: QueryClientT, queue: WriteQueue) {
  patchOverview(qc, (old) => ({ ...old, writeQueue: queue }));
}

function WriteQueueStatus({ queue }: { queue: WriteQueue }) {
  const queryClient = useQueryClient();
  const [previewOpen, setPreviewOpen] = useState(false);
  const flush = useMutation({
    mutationFn: () => api.flushWriteQueue({ reason: "manual" }),
    onSuccess: (r) => {
      patchWriteQueue(queryClient, r.writeQueue);
      void queryClient.invalidateQueries({ queryKey: ["write-queue-preview"] });
    },
  });
  const waiting = queue.pending + queue.failed;
  const label =
    queue.flushing > 0
      ? `落盘中 ${queue.flushing} 项…`
      : queue.failed > 0 && queue.pending === 0
        ? `落盘失败 ${queue.failed} 项 · 已保留重试`
        : waiting > 0
          ? `待落盘 ${waiting} 项${queue.failed > 0 ? `（含失败 ${queue.failed} 项）` : ""}${queue.oldestPendingAt ? ` · 最早入队 ${queue.oldestPendingAt}` : ""}`
          : "已落盘";
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" role="status">
      <Tip
        label="写队列"
        text={`保存文件、删除文件/限制文案行、钩子启停、白名单与待推送镜像同步、删除备份等写真实文件的操作，先在空间里原地生效并入写队列；你离开空间或页面隐藏时，统一批量唤醒 Muse 一次落盘到真实文件并逐项回执，操作期间不刷新页面。点计数可打开落盘预览，逐项查看将要落盘的类型、目标文件、摘要、入队时间与状态。滞留超过 2 分钟的待落盘会由轮询后台落盘（外部定时调用自动刷新时也会强制检查，默认无此调用方）；落盘失败会保留在队列里重试。${queue.oldestPendingAt ? `当前最早入队 ${queue.oldestPendingAt}（Asia/Shanghai）。` : ""}${queue.expectedFlush ? `预计方式：${queue.expectedFlush}。` : ""}AI 编辑文件后推送的新快照会原地热合并进当前页面，不整页刷新。`}
        mobileNote="none"
        bare
      >
        <button
          type="button"
          onClick={() => setPreviewOpen(true)}
          aria-label="查看待落盘内容"
          title={[queue.lastError, queue.expectedFlush, "点击查看将要落盘的内容"].filter(Boolean).join(" · ")}
          className={`${CHIP} cursor-pointer underline decoration-dotted underline-offset-2`}
          style={{
            color:
              queue.failed > 0
                ? "var(--accent)"
                : waiting > 0 || queue.flushing > 0
                  ? "var(--warn)"
                  : "var(--dim)",
            background: "var(--surface-alt)",
            minHeight: 0,
          }}
        >
          {label}
        </button>
      </Tip>
      {waiting > 0 && queue.flushing === 0 && (
        <button
          type="button"
          disabled={flush.isPending}
          onClick={() => flush.mutate()}
          aria-label="立即落盘写队列"
          className="rounded text-xs text-[var(--accent)] underline decoration-dotted underline-offset-2 disabled:opacity-50"
          style={{ minHeight: 0 }}
        >
          {flush.isPending ? "落盘中…" : queue.failed > 0 && queue.pending === 0 ? "重试落盘" : "立即落盘"}
        </button>
      )}
      {previewOpen && (
        <WriteQueuePreviewDialog
          queue={queue}
          flushing={flush.isPending}
          onFlush={() => flush.mutate()}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </span>
  );
}

/* 落盘预览弹窗：点待落盘计数打开，逐项列出将要落盘的操作
   （类型/目标文件/摘要/入队时间/状态），窗口内可立即落盘或关闭。
   明细走只读 listWriteQueue（不含 payload/token）；打开时拉取、
   落盘后失效重拉，弹窗开着时状态变化以最新拉取为准。 */
function WriteQueuePreviewDialog({
  queue,
  flushing,
  onFlush,
  onClose,
}: {
  queue: WriteQueue;
  flushing: boolean;
  onFlush: () => void;
  onClose: () => void;
}) {
  const preview = useQuery({
    queryKey: ["write-queue-preview"],
    queryFn: () => api.listWriteQueue({}),
    staleTime: 0,
  });
  // 落盘后重拉: the flush itself only starts the wake; when the queue
  // counts move (flushing -> done/failed, via the runs poll) while this
  // dialog is open, refetch so landed ops disappear instead of showing
  // the stale pre-flush list forever.
  const queueCounts = `${queue.pending}/${queue.flushing}/${queue.failed}`;
  const prevQueueCounts = useRef(queueCounts);
  useEffect(() => {
    if (prevQueueCounts.current === queueCounts) return;
    prevQueueCounts.current = queueCounts;
    void preview.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueCounts]);
  const items = preview.data?.items ?? [];
  // Title counts only ops that will actually land: cancelled
  // rows (readonly refusals, superseded old payloads) are listed
  // for visibility but are not 待落盘.
  const activeCount = items.filter((i) => i.status !== "cancelled").length;
  const waiting = queue.pending + queue.failed;
  const canFlush = waiting > 0 && queue.flushing === 0 && !flushing;
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="待落盘内容预览"
        className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 pt-4">
          <p className="text-base font-medium md:text-sm">
            待落盘内容{activeCount > 0 ? `（${activeCount} 项）` : ""}
          </p>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭落盘预览"
            className="rounded px-2 py-1 text-sm text-[var(--dim)]"
            style={{ minHeight: 0 }}
          >
            关闭
          </button>
        </div>
        <p className="px-4 pt-1 text-[13px] text-[var(--dim)]">
          以下操作已在空间里生效，落盘后写入真实文件；离开空间时也会统一落盘。标「已取消（只读不可落盘）」的是指向执行类脚本/工具文件的操作，已拒绝落盘、不会重试；标「已取消（被更新的夸奖开关取代）」「已取消（被更新设置取代）」或「已取消（已有更新排队，旧载荷不再重试）」的是已被更新设置/更新排队载荷取代的旧操作（superseded），不会落盘、不会重试，由取代它的新操作落盘，标题计数也不含已取消项。
          {queue.expectedFlush ? `预计方式：${queue.expectedFlush}。` : ""}
          {preview.data?.capped
            ? "列表已截断：仅显示最新 500 项，更早的待落盘操作未列出（落盘时仍会全部处理）。"
            : ""}
        </p>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {preview.isPending ? (
            <p className="text-sm text-[var(--dim)]">正在读取待落盘明细…</p>
          ) : preview.isError || preview.data?.error ? (
            <p className="text-sm text-[var(--accent)]">
              读取失败：{preview.data?.error || "网络错误，请关闭后重试。"}
            </p>
          ) : items.length === 0 ? (
            <p className="text-sm text-[var(--dim)]">当前没有待落盘内容，全部已落盘。</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={CHIP} style={{ background: "var(--surface-alt)" }}>
                      {item.kindLabel}
                    </span>
                    <span
                      className="text-xs"
                      style={{
                        color:
                          item.status === "failed"
                            ? "var(--accent)"
                            : item.status === "flushing"
                              ? "var(--warn)"
                              : "var(--dim)",
                      }}
                    >
                      {item.statusLabel}
                      {item.attempts > 0 ? ` · 已尝试 ${item.attempts} 次` : ""}
                    </span>
                    <span className="text-xs text-[var(--dim)]">入队 {item.enqueuedAt}</span>
                  </div>
                  {item.target && (
                    <p className="mt-1 break-all text-[13px] font-medium">{item.target}</p>
                  )}
                  <p className="mt-0.5 break-words text-[13px] text-[var(--dim)]">{item.summary}</p>
                  {item.error && (
                    <p
                      className="mt-0.5 break-words text-[13px]"
                      style={{
                        // Failed = needs attention (accent);
                        // cancelled (readonly refusal or
                        // superseded) is terminal history, dim —
                        // never dressed up as a failure.
                        color:
                          item.status === "failed"
                            ? "var(--accent)"
                            : "var(--dim)",
                      }}
                    >
                      {item.error}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-4 pb-4">
          <button type="button" onClick={onClose} className={`${BTN_GHOST} flex-1 sm:flex-none`}>
            关闭
          </button>
          <button
            type="button"
            onClick={onFlush}
            disabled={!canFlush}
            className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
          >
            {flushing || queue.flushing > 0
              ? "落盘中…"
              : queue.failed > 0 && queue.pending === 0
                ? "重试落盘"
                : "立即落盘"}
          </button>
        </div>
        <div aria-hidden="true" className="pb-safe" />
      </div>
    </div>,
    document.body,
  );
}

function patchStoppedRuns(
  qc: QueryClientT,
  args: { sessionId?: string; allRunning?: boolean },
) {
  patchOverview(qc, (old) => ({
    ...old,
    runs: old.runs.map((r) =>
      r.status === "running" &&
      (args.allRunning || (args.sessionId && r.sessionId === args.sessionId))
        ? {
            ...r,
            status: "cancelled",
            summary:
              r.summary.trim() ||
              "已手动停止：空间不再等待该任务回写。后台任务若仍在运行，其迟到回写会被拒绝、不会覆盖此状态；需要的话重新发送一次。",
            finishedAtMs: Date.now(),
          }
        : r,
    ),
  }));
}

function fmtRunTime(d: Date): string {
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Insert the just-sent wake turn locally so the dialog shows it
    immediately; the getRuns poll then patches its real status. */
function insertWakeRun(
  qc: QueryClientT,
  run: {
    id: number;
    sessionId: string;
    kind: WakeKind;
    input: string;
    pushToMain: boolean;
    ok: boolean;
  },
) {
  const now = new Date();
  patchOverview(qc, (old) =>
    old.runs.some((r) => r.id === run.id)
      ? old
      : {
          ...old,
          runs: [
            {
              id: run.id,
              sessionId: run.sessionId,
              kind: run.kind,
              kindLabel: WAKE[run.kind].label,
              input: run.input,
              status: run.ok ? "running" : "failed",
              summary: run.ok ? "" : "唤醒 Muse 失败，请稍后重试。",
              pushToMain: run.pushToMain,
              pushedToMain: false,
              pushedAt: "",
              pushError: "",
              pushState: run.pushToMain ? ("waiting" as const) : ("none" as const),
              pushAttempts: 0,
              createdAt: fmtRunTime(now),
              finishedAt: run.ok ? "" : fmtRunTime(now),
              createdAtMs: now.getTime(),
              finishedAtMs: run.ok ? 0 : now.getTime(),
            },
            ...old.runs,
          ],
        },
  );
}

/* ---------------- app shell + navigation stack ---------------- */

export function App() {
  const queryClient = useQueryClient();
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: async () => {
      lastOverviewFetchAt = Date.now();
      // Background-refresh path shares the hot-merge version
      // guard: a response older than the standing cache, or
      // fetched across a cache change, never overwrites it.
      const before = queryClient.getQueryData<Overview>(["overview"]);
      const fresh = await api.getOverview({});
      const current = queryClient.getQueryData<Overview>(["overview"]);
      const resolved = resolveFetchedOverview(before, current, fresh);
      if (resolved.decision === "retry-changed") {
        // Keep the standing cache; re-pend so the next
        // page-leave/foreground retries the refresh.
        markOverviewRefreshPending();
        lastOverviewFetchAt = 0;
      }
      return resolved.value;
    },
    // Hot update only: never refetch the whole overview on focus /
    // reconnect / interval. Mutations patch in place; navigation and
    // foreground return background-merge (throttled); task status
    // polls getRuns below and patches only the runs slice.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const runsNeedPoll = (overview.data?.runs ?? []).some(
    (r) =>
      r.status === "running" ||
      r.pushState === "pending" ||
      r.pushState === "waiting",
  );
  const queueFlushing = (overview.data?.writeQueue.flushing ?? 0) > 0;
  // Lightweight poll while the space is open (DB only): task status,
  // write-queue counts and the external snapshot version. Faster while
  // a task runs / the queue is landing, slower when idle. This is also
  // the page heartbeat that tells the server "owner is in the space,
  // batch writes until leave".
  const runsPoll = useQuery({
    queryKey: ["runs"],
    queryFn: () => api.getRuns({}),
    enabled: !!overview.data?.isOwner,
    refetchInterval: runsNeedPoll || queueFlushing ? 6000 : 12000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const prevRunningIds = useRef<Set<number> | null>(null);
  const hotMergeTracker = useRef(createHotMergeTracker());
  const viewRef = useRef<View>({ type: "panel" });
  // AI edited files -> agent pushed a new snapshot -> external version
  // changed: merge the fresh overview + open file/backup content in
  // place. View, route, scroll, search, category and edit state are
  // component state and are never touched; FileDetail itself decides
  // preview refresh vs editing-conflict prompt from the patched cache.
  const hotMergeSnapshot = useCallback(
    async (targetVersion: string) => {
      await runHotMergeSnapshot(
        {
          tracker: hotMergeTracker.current,
          getOverview: () => api.getOverview({}),
          readFile: (path) => api.readFile({ path }),
          readBackup: (name) => api.readBackup({ name }),
          getOverviewCache: () =>
            queryClient.getQueryData<Overview>(["overview"]),
          setOverviewCache: (overview) =>
            patchOverview(queryClient, () => overview),
          getFileCache: (path) => queryClient.getQueryData(["file", path]),
          setFileCache: (path, file) =>
            queryClient.setQueryData(["file", path], file),
          getBackupCache: (name) =>
            queryClient.getQueryData(["backup", name]),
          setBackupCache: (name, backup) =>
            queryClient.setQueryData(["backup", name], backup),
          getView: () => viewRef.current,
        },
        targetVersion,
      );
    },
    [queryClient],
  );
  useEffect(() => {
    const polled = runsPoll.data;
    if (!polled) return;
    const cached = queryClient.getQueryData<Overview>(["overview"]);
    if (!cached) return;
    const runningIds = new Set(
      polled.runs.filter((r) => r.status === "running").map((r) => r.id),
    );
    const prev = prevRunningIds.current;
    prevRunningIds.current = runningIds;
    const patched = patchOverviewFromRunsPoll(cached, polled);
    if (patched !== cached) {
      patchOverview(queryClient, (old) => patchOverviewFromRunsPoll(old, polled));
    }
    // Seed completeness: with a file/backup open, the overview
    // cache version alone does not prove that content merged —
    // an incomplete seed must not adopt a partial merge.
    hotMergeTracker.current.seed(
      cached.snapshotVersion,
      viewRef.current.type !== "file" && viewRef.current.type !== "backup",
    );
    const mergeTarget = hotMergeTracker.current.observe(
      polled.snapshotVersion,
    );
    if (mergeTarget) void hotMergeSnapshot(mergeTarget);
    if (prev && [...prev].some((id) => !runningIds.has(id))) {
      markOverviewRefreshPending();
    }
    // dataUpdatedAt is a dependency on purpose: a poll whose
    // payload is structurally identical keeps the same `data`
    // identity, and without the timestamp this effect would not
    // re-run — a failed hot-merge would then never retry (after
    // its backoff) until some unrelated field changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runsPoll.data, runsPoll.dataUpdatedAt]);
  // Leaving the space / page hidden: flush the write queue in ONE
  // batched wake (keepalive fetch so it survives page teardown; the
  // server no-ops when the queue is empty and never double-wakes a
  // flushing batch). Returning to the foreground hot-merges whatever
  // landed meanwhile — never a page reload.
  const lastFlushOnLeaveRef = useRef(0);
  useEffect(() => {
    const flushOnLeave = () => {
      // visibilitychange(hidden) and pagehide fire back-to-back
      // on leave, and repeated tab switching must not send a
      // leave flush per switch: one per throttle window (ops
      // inside the window land via next leave/manual/stranded).
      const now = Date.now();
      if (!shouldFlushOnLeave(lastFlushOnLeaveRef.current, now)) return;
      lastFlushOnLeaveRef.current = now;
      try {
        void fetch("./actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "flushWriteQueue",
            args: { reason: "leave" },
          }),
          keepalive: true,
          credentials: "same-origin",
        }).catch(() => undefined);
      } catch {
        // Queue stays pending; next open/leave/manual flush retries.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        markOverviewRefreshPending();
        flushOnLeave();
      } else {
        void queryClient.refetchQueries({ queryKey: ["runs"] });
        backgroundRefreshOverview(queryClient);
      }
    };
    const onPageHide = () => flushOnLeave();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [queryClient]);

  const [category, setCategory] = useState<string>(ALL);
  const [view, setView] = useState<View>({ type: "panel" });
  viewRef.current = view;
  const [stack, setStack] = useState<NavSnapshot[]>([]);
  // The wake dialog stays mounted (hidden) while navigating into a file,
  // so 返回上一页 reopens the same conversation instead of a fresh one.
  const [dialogKind, setDialogKind] = useState<WakeKind | null>(null);
  const [dialogVisible, setDialogVisible] = useState(false);
  // Session to restore when the dialog opens (from 任务记录「打开对话」);
  // null means a brand-new session_id is generated on open.
  const [dialogSessionId, setDialogSessionId] = useState<string | null>(null);
  const [dialogNonce, setDialogNonce] = useState(0);
  // Phone-only category picker sheet (desktop uses the left sidebar).
  const [categorySheetOpen, setCategorySheetOpen] = useState(false);
  // Tree roots （方案内置/我的记忆） default expanded; collapse state is
  // kept for the page session (category switches and sheet reopen don't
  // reset it), a refresh restores the default.
  const [treeOpen, setTreeOpen] = useState<TreeOpenState>({
    builtin: true,
    own: true,
  });
  const toggleTreeRoot = (id: TreeRootId) =>
    setTreeOpen((prev) => ({ ...prev, [id]: !prev[id] }));
  const [notice, setNotice] = useState("");
  // Dual search state lives here so back-navigation restores queries + hits:
  // nameQuery filters the file list, contentQuery greps file contents.
  const [nameQuery, setNameQuery] = useState("");
  const [contentQuery, setContentQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("default");
  const [grepResult, setGrepResult] = useState<GrepResult | null>(null);
  // Content-search hit to locate/highlight when the file detail opens.
  const [fileHighlight, setFileHighlight] = useState<{
    path: string;
    keyword: string;
    line: number;
  } | null>(null);
  const [scanState, setScanState] = useState<ScanState>({
    result: null,
    selected: [],
    includeScripts: false,
    pendingRunId: null,
    handledRunId: null,
    notice: "",
    error: "",
  });
  const detailScroll = useRef(new Map<string, number>());
  // Scroll position per panel category (the page itself never
  // scrolls): each list remembers its own place, switching category
  // never inherits another list's offset, first visit starts at top.
  const panelScroll = useRef(new Map<string, number>());

  const data = overview.data;
  const resolvePath: PathResolver = useMemo(
    () => makePathResolver((data?.files ?? []).map((f) => f.path)),
    [data?.files],
  );

  const snapshotNow = (): NavSnapshot => ({
    view,
    category,
    dialogKind,
    dialogVisible,
    scrollY: view.type === "panel" ? (panelScroll.current.get(category) ?? 0) : 0,
  });

  const openFile = (
    path: string,
    highlight?: { keyword: string; line: number } | null,
  ) => {
    if (view.type === "file" && view.path === path && !dialogVisible) {
      // Already on this file: a search hit only updates the highlight
      // in place — it never switches preview/edit mode or route.
      if (highlight) {
        setFileHighlight({ path, keyword: highlight.keyword, line: highlight.line });
      }
      return;
    }
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setFileHighlight(
      highlight ? { path, keyword: highlight.keyword, line: highlight.line } : null,
    );
    const file = data?.files.find((f) => f.path === path);
    if (file) setCategory(file.group);
    setView({ type: "file", path });
  };
  const openHook = (id: string) => {
    if (view.type === "hook" && view.id === id && !dialogVisible) return;
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setCategory(HOOKS);
    setView({ type: "hook", id });
  };
  const openBackup = (name: string) => {
    if (view.type === "backup" && view.name === name && !dialogVisible) return;
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setCategory(BACKUPS);
    setView({ type: "backup", name });
  };
  const openWake = (kind: WakeKind, sessionId?: string) => {
    setCategorySheetOpen(false);
    setDialogKind(kind);
    setDialogSessionId(sessionId ?? null);
    setDialogNonce((n) => n + 1);
    setDialogVisible(true);
  };
  const closeDialog = () => {
    backgroundRefreshOverview(queryClient);
    setDialogKind(null);
    setDialogSessionId(null);
    setDialogVisible(false);
  };
  const clearSearch = () => {
    setNameQuery("");
    setContentQuery("");
    setGrepResult(null);
    setFileHighlight(null);
  };
  /** Breadcrumb / home jump: reset the chain, land on a panel category. */
  const jumpToPanel = (cat: string) => {
    backgroundRefreshOverview(queryClient);
    setStack([]);
    setCategorySheetOpen(false);
    closeDialog();
    clearSearch();
    setCategory(cat);
    setView({ type: "panel" });
  };
  const goHome = () => jumpToPanel(ALL);
  const goBack = () => {
    // Leaving this page: background-merge fresh overview data so the
    // page returned to already shows updated files/counts.
    backgroundRefreshOverview(queryClient);
    const prev = stack[stack.length - 1];
    if (!prev) {
      goHome();
      return;
    }
    setStack((s) => s.slice(0, -1));
    if (prev.view.type === "panel") panelScroll.current.set(prev.category, prev.scrollY);
    setCategory(prev.category);
    setView(prev.view);
    setDialogKind(prev.dialogKind);
    setDialogVisible(prev.dialogVisible);
  };
  const selectCategory = (c: string) => {
    backgroundRefreshOverview(queryClient);
    setCategorySheetOpen(false);
    setStack([]);
    clearSearch();
    setCategory(c);
    setView({ type: "panel" });
  };

  // Stable identity so memoized Markdown previews don't re-parse on
  // every background data merge; always calls the latest openFile.
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  const stableOpenFile = useCallback(
    (path: string, highlight?: { keyword: string; line: number } | null) =>
      openFileRef.current(path, highlight),
    [],
  );

  const backTarget = stack[stack.length - 1];
  const backLabel = !backTarget
    ? "主页"
    : backTarget.dialogVisible && backTarget.dialogKind
      ? `${WAKE[backTarget.dialogKind].label}对话`
      : backTarget.view.type === "file"
        ? fileName(backTarget.view.path)
        : backTarget.view.type === "hook"
          ? (data?.hooks.find((h) => h.id === (backTarget.view as { id: string }).id)?.name ?? "定时任务")
          : backTarget.view.type === "backup"
            ? "记忆备份"
            : "文件列表";

  if (overview.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-[var(--dim)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        正在读取记忆快照…
      </div>
    );
  }
  if (overview.error || !data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="text-[var(--text)]">读取失败，请重试。</p>
        <button
          type="button"
          onClick={() => overview.refetch()}
          className={`mt-4 ${BTN_PRIMARY} px-5`}
        >
          重新读取
        </button>
      </div>
    );
  }
  if (!data.isOwner) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-[var(--dim)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        这是用户的私人记忆空间，只有用户能查看和编辑。
      </div>
    );
  }

  const dialog = dialogKind && (
    <WakeDialog
      key={`${dialogKind}-${dialogNonce}`}
      kind={dialogKind}
      initialSessionId={dialogSessionId}
      hidden={!dialogVisible}
      runs={data.runs.filter((r) => r.kind === dialogKind)}
      resolvePath={resolvePath}
      onOpenPath={stableOpenFile}
      onClose={closeDialog}
    />
  );

  /* Detail pages: breadcrumb + actions fixed, content scrolls in its own
     container below; the page itself never scrolls. */
  if (view.type === "file" || view.type === "hook" || view.type === "backup") {
    const hookDetail =
      view.type === "hook" ? data.hooks.find((h) => h.id === view.id) : undefined;
    const scrollKey =
      view.type === "file"
        ? `file:${view.path}`
        : view.type === "hook"
          ? `hook:${view.id}`
          : `backup:${view.name}`;
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3">
          {data.writeQueue.total > 0 && (
            <div className="flex shrink-0 items-center pt-2">
              <WriteQueueStatus queue={data.writeQueue} />
            </div>
          )}
          {view.type === "file" ? (
            <FileDetail
              key={view.path}
              path={view.path}
              file={data.files.find((f) => f.path === view.path)}
              highlight={
                fileHighlight?.path === view.path
                  ? { keyword: fileHighlight.keyword, line: fileHighlight.line }
                  : null
              }
              resolvePath={resolvePath}
              onOpenPath={stableOpenFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbGroup={(g) => jumpToPanel(g)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
              onDeleted={(msg) => {
                // Back to the list in place: category, search queries
                // and panel scroll are all preserved, no reload.
                setNotice(msg);
                setStack([]);
                setDialogVisible(false);
                setFileHighlight(null);
                detailScroll.current.delete(scrollKey);
                setView({ type: "panel" });
              }}
            />
          ) : hookDetail ? (
            <HookDetail
              key={hookDetail.id}
              hook={hookDetail}
              runs={data.runs}
              resolvePath={resolvePath}
              onOpenPath={openFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbHooks={() => jumpToPanel(HOOKS)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
              onWakeCleanup={() => openWake("cleanup")}
              onWakeAudit={() => openWake("audit")}
            />
          ) : view.type === "backup" ? (
            <BackupDetail
              key={view.name}
              name={view.name}
              backup={data.backups.find((b) => b.name === view.name)}
              backupDir={data.backupDir}
              resolvePath={resolvePath}
              onOpenPath={openFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbBackups={() => jumpToPanel(BACKUPS)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
            />
          ) : (
            <div className="py-16 text-center text-[var(--dim)]">
              <p>这个任务不在当前快照里。</p>
              <button type="button" onClick={goBack} className={`mt-4 ${BTN_GHOST}`}>
                返回上一页
              </button>
            </div>
          )}
        </main>
        {dialog}
      </div>
    );
  }

  /* Home panel: fixed-height shell. Overview, category nav and the search
     bar stay put; only the list container below the search bar scrolls. */
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3 pb-2">
        <OverviewPanel
          data={data}
          onWake={openWake}
          onScan={() => selectCategory(RESTRICT)}
          onOpenHook={openHook}
          onNotice={setNotice}
        />
        {data.error && (
          <p
            role="alert"
            className="mt-2 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]"
          >
            {data.error}
          </p>
        )}
        {notice && (
          <div
            role="status"
            className="mt-2 flex shrink-0 items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
          >
            <p className="min-w-0 flex-1">{notice}</p>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setNotice("")}
              className="-my-1 flex h-11 w-11 shrink-0 items-center justify-center rounded text-[var(--dim)] md:h-auto md:w-auto md:px-2.5 md:py-2"
            >
              ✕
            </button>
          </div>
        )}

        <div className="mt-2 flex min-h-0 flex-1 flex-col md:flex-row md:gap-4">
          <CategoryNav
            data={data}
            category={category}
            onSelect={selectCategory}
            treeOpen={treeOpen}
            onToggleTreeRoot={toggleTreeRoot}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {category === HOOKS ? (
              <HookPanel
                key={category}
                hooks={data.hooks}
                onOpenHook={openHook}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === BACKUPS ? (
              <BackupsPanel
                key={category}
                data={data}
                onOpenBackup={openBackup}
                  initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === INVENTORY ? (
              <InventoryPanel
                key={category}
                data={data}
                onSelectCategory={selectCategory}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === RESTRICT ? (
              <RestrictPanel
                key={category}
                data={data}
                scanState={scanState}
                setScanState={setScanState}
                onOpenFile={openFile}
                onOpenWhitelist={() => selectCategory(WHITELIST)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === WHITELIST ? (
              <WhitelistPanel
                key={category}
                onOpenFile={openFile}
                onScan={() => selectCategory(RESTRICT)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === ABOUT ? (
              <AboutPanel
                key={category}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === RUNS ? (
              <RunsPanel
                key={category}
                  runs={data.runs}
                  runsCapped={data.runsCapped ?? false}
                onWake={openWake}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : (
              <FilePanel
                key={category}
                data={data}
                category={category}
                nameQuery={nameQuery}
                onNameQueryChange={setNameQuery}
                contentQuery={contentQuery}
                onContentQueryChange={setContentQuery}
                sort={sort}
                onSortChange={setSort}
                grepResult={grepResult}
                onGrepResult={setGrepResult}
                onOpenFile={openFile}
                onOpenCategorySheet={() => setCategorySheetOpen(true)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            )}
          </div>
        </div>
        <div aria-hidden="true" className="pb-safe hidden shrink-0 md:block" />
      </main>
      <MobileBottomNav data={data} category={category} onSelect={selectCategory} />
      {categorySheetOpen && (
        <MobileCategorySheet
          data={data}
          category={category}
          onSelect={selectCategory}
          onClose={() => setCategorySheetOpen(false)}
          treeOpen={treeOpen}
          onToggleTreeRoot={toggleTreeRoot}
        />
      )}
      {dialog}
    </div>
  );
}

/** Restore a scroll container's position on mount; report changes upward. */
function useScrollRestore(
  initialScroll: number,
  onScrollChange: (y: number) => void,
) {
  const elRef = useRef<HTMLElement | null>(null);
  const start = useRef(initialScroll);
  // Programmatic restore must not report back: before content lays out
  // the browser clamps scrollTop, and reporting that clamped value
  // would overwrite the saved position (cross-file/list crosstalk).
  const restoring = useRef(true);
  useEffect(() => {
    const apply = () => {
      if (elRef.current) elRef.current.scrollTop = start.current;
    };
    apply();
    const raf = requestAnimationFrame(() => {
      apply();
      restoring.current = false;
    });
    return () => cancelAnimationFrame(raf);
  }, []);
  return {
    scrollRef: (el: HTMLElement | null) => {
      elRef.current = el;
    },
    handleScroll: (e: { currentTarget: HTMLElement }) => {
      if (!restoring.current) onScrollChange(e.currentTarget.scrollTop);
    },
    // In-place list updates (whitelist add/remove, rescan) capture and
    // restore the scroll position so the page never jumps/reloads.
    getScrollTop: () => elRef.current?.scrollTop ?? 0,
    restoreScrollTop: (y: number) =>
      requestAnimationFrame(() => {
        if (elRef.current) elRef.current.scrollTop = y;
      }),
  };
}

/* ---------------- breadcrumb with back / home ---------------- */

function DetailBreadcrumb({
  crumbs,
  onBack,
  backLabel,
  onHome,
}: {
  /** Clickable ancestors; the last entry is the current page. */
  crumbs: Array<{ label: string; onClick?: () => void }>;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
}) {
  return (
    <nav aria-label="面包屑" className="flex min-w-0 flex-nowrap items-center gap-1.5 text-sm md:flex-wrap">
      <button
        type="button"
        onClick={onBack}
        aria-label={`返回上一页：${backLabel}`}
        title={`返回上一页：${backLabel}`}
        className={BTN_ICON}
      >
        <IconBack />
        <span className="ml-1 hidden sm:inline">上一页</span>
      </button>
      <button
        type="button"
        onClick={onHome}
        aria-label="返回主页"
        title="返回主页"
        className={BTN_ICON}
      >
        <IconHome />
      </button>
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-[var(--border)]" />
      {crumbs.map((c, i) => (
        <span key={`${c.label}-${i}`} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && (
            <span aria-hidden="true" className="text-[var(--dim)]">
              /
            </span>
          )}
          {c.onClick ? (
            <button
              type="button"
              onClick={c.onClick}
              aria-label={`前往${c.label}`}
              title={c.label}
              className="min-h-11 max-w-[6.5rem] truncate rounded px-1.5 py-2.5 text-left text-[var(--dim)] underline decoration-dotted underline-offset-2 transition-colors hover:text-[var(--text)] sm:max-w-[10rem] md:min-h-0 md:max-w-none md:py-0.5"
            >
              {c.label}
            </button>
          ) : (
            <span aria-current="page" title={c.label} className="truncate px-1 py-0.5 font-medium md:break-all">
              {c.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}

/* ---------------- 顶部总览面板 ---------------- */

/* Sync banner lifecycle: derived from the polled runs (the overview
   cache's snapshotSyncing flag goes stale between overview loads, so
   keying off it alone left the banner up forever). While a refresh
   run is running -> progress. When it finishes ok -> brief success,
   auto-dismiss. Failure (refreshError / failed run) -> stays until
   the owner closes it manually.

   Dismissal memory is keyed by failure INSTANCE (run id + finish
   time, or the occurrence timestamp the server prefixes onto
   refreshError), never by the error text: the same failure message
   happening again later is a new instance and must banner again.
   A successful sync clears the dismissal (and any observed failure)
   outright. A cancelled refresh neither clears nor masks an earlier
   failure. */
export interface SyncFailureInstance {
  /** Instance identity: occurrence/run based, never the message text. */
  key: string;
  message: string;
  /** Refresh run this failure came from, 0 when not run-backed. */
  runId: number;
  /** Occurrence time (ms epoch), 0 when unknown (legacy error text). */
  atMs: number;
}

/** Failure instance for a failed refresh run, or null. */
export function syncFailureFromRun(
  run: Pick<Run, "id" | "status" | "summary" | "finishedAtMs" | "createdAtMs"> | undefined,
): SyncFailureInstance | null {
  if (!run || run.status !== "failed" || !run.summary) return null;
  const atMs = run.finishedAtMs || run.createdAtMs;
  return {
    key: `refresh-run:${run.id}:${atMs}`,
    message: `同步失败：${run.summary}`,
    runId: run.id,
    atMs,
  };
}

/** Failure instance for the persisted refreshError, or null. The
    server prefixes the occurrence time (Asia/Shanghai, second
    precision); that timestamp is the instance identity. A refresh that finished
    successfully after the error occurred supersedes it (the overview
    cache can lag the runs poll, so a stale refreshError must not
    banner after success); a cancelled refresh does not. */
export function syncFailureFromRefreshError(
  refreshError: string,
  latestRefresh: Pick<Run, "id" | "status" | "finishedAtMs"> | undefined,
): SyncFailureInstance | null {
  if (!refreshError || refreshError.includes("正在同步最新记忆")) return null;
  const m = refreshError.match(
    /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ ](\d{1,2}):(\d{2}):(\d{2})/,
  );
  const atMs = m
    ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]! - 8, +m[5]!, +m[6]!)
    : 0;
  if (
    atMs > 0 &&
    latestRefresh?.status === "done" &&
    latestRefresh.finishedAtMs >= atMs + 1000
  ) {
    return null;
  }
  const runId = latestRefresh?.status === "failed" ? latestRefresh.id : 0;
  return {
    // Occurrence timestamp is the identity when present: it must stay
    // stable as latestRefresh moves on (failed -> cancelled/done),
    // or a dismissed banner would resurrect under a changed key.
    // Run id only identifies legacy errors with no timestamp.
    key: atMs ? `refresh-error:${atMs}` : `refresh-error:unknown:${runId || "no-run"}`,
    message: refreshError,
    runId,
    atMs,
  };
}

/** The failure the banner should currently offer (before dismissal):
    persisted refreshError first, else a failure observed in this
    session. An observed failure is superseded only by a NEWER
    successful refresh — not by a cancelled one. */
export function currentSyncFailure(args: {
  syncing: boolean;
  refreshError: string;
  latestRefresh: Run | undefined;
  observedFailure: SyncFailureInstance | null;
}): SyncFailureInstance | null {
  if (args.syncing) return null;
  const fromError = syncFailureFromRefreshError(
    args.refreshError,
    args.latestRefresh,
  );
  if (fromError) return fromError;
  const observed = args.observedFailure;
  if (
    observed &&
    args.latestRefresh?.status === "done" &&
    args.latestRefresh.id > observed.runId
  ) {
    return null;
  }
  return observed;
}

export function SyncBanner({
  data,
}: {
  data: Pick<Overview, "runs" | "refreshError" | "snapshotAt">;
}) {
  const syncing = data.runs.some(
    (r) => r.kind === "refresh" && r.status === "running",
  );
  const latestRefresh = data.runs.find((r) => r.kind === "refresh");
  const [showDone, setShowDone] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  // Failure of a refresh run observed running in THIS session only.
  // A historical failed run in the list (possibly long since followed
  // by a successful import, which clears refreshError) must not
  // resurrect a 同步失败 banner on every open.
  const [observedFailure, setObservedFailure] =
    useState<SyncFailureInstance | null>(null);
  const prevSyncing = useRef(false);
  useEffect(() => {
    const wasSyncing = prevSyncing.current;
    prevSyncing.current = syncing;
    if (!wasSyncing || syncing) return;
    if (latestRefresh?.status === "done") {
      // Successful sync: brief success banner, and the dismissal
      // memory is cleared so a later identical failure shows again.
      setShowDone(true);
      setObservedFailure(null);
      setDismissedKey(null);
    } else if (latestRefresh?.status === "failed") {
      const failure = syncFailureFromRun(latestRefresh);
      if (failure) setObservedFailure(failure);
    }
    // Cancelled: leave any earlier failure and its dismissal as-is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    syncing,
    latestRefresh?.id,
    latestRefresh?.status,
    latestRefresh?.summary,
    latestRefresh?.finishedAtMs,
  ]);
  useEffect(() => {
    if (!showDone) return;
    const timer = setTimeout(() => setShowDone(false), 4000);
    return () => clearTimeout(timer);
  }, [showDone]);
  const failure = currentSyncFailure({
    syncing,
    refreshError: data.refreshError,
    latestRefresh,
    observedFailure,
  });
  // Success that arrived without an observed running->done transition
  // (zero-AI import, or the poll missed the running state) also
  // clears dismissal/observed failure: once no failure is current
  // anymore, the old dismissal must not swallow a recurrence.
  useEffect(() => {
    if (syncing) return;
    if (!failure && dismissedKey) setDismissedKey(null);
    if (
      observedFailure &&
      latestRefresh?.status === "done" &&
      latestRefresh.id > observedFailure.runId
    ) {
      setObservedFailure(null);
      setDismissedKey(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncing, failure?.key, dismissedKey, observedFailure, latestRefresh?.id, latestRefresh?.status]);
  if (syncing) {
    return (
      <p role="status" className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--dim)]">
        {`正在同步最新记忆…${data.snapshotAt ? `当前快照 ${data.snapshotAt}，` : ""}完成后原地热更新、不刷新页面。`}
      </p>
    );
  }
  if (failure && failure.key !== dismissedKey) {
    return (
      <p role="alert" className="mt-2 flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
        <span className="min-w-0 flex-1">{failure.message}</span>
        <button type="button" aria-label="关闭同步提示" onClick={() => setDismissedKey(failure.key)} className="shrink-0 underline decoration-dotted underline-offset-2">
          关闭
        </button>
      </p>
    );
  }
  if (showDone) {
    return (
      <p role="status" className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--dim)]">
        {`同步完成${data.snapshotAt ? `，快照 ${data.snapshotAt}` : ""}。`}
      </p>
    );
  }
  return null;
}

/* Dialog stacking: confirm dialogs are the topmost decision layer
   and must render above the audit dialog (e.g. the force-re-sync
   confirm raised while the audit dialog is open). */
export const AUDIT_DIALOG_Z_INDEX = 50;
export const CONFIRM_DIALOG_Z_INDEX = 70;

/** Whether the audit dialog stays open: it stays while warnings OR
    degraded reasons remain (degraded-only included, and one side
    clearing while the other remains keeps it open); once both clear
    to zero the dialog closes instead of leaving a 「审计告警（0 条）」
    empty state. */
export function auditDialogStaysOpen(
  open: boolean,
  warningCount: number,
  degradedCount = 0,
): boolean {
  return open && warningCount + degradedCount > 0;
}

/** Badge / dialog / Tip wording for the audit state. Warnings and
    degraded (验证不完整) can coexist: every surface then names both
    （告警 N 条 + 验证不完整） instead of the warning count hiding the
    incomplete verification. Warnings/degraded also win over a stale
    auditOk=true, so the badge never reads 「审计通过」 while the
    dialog still has items. */
export function auditStatusCopy(
  auditOk: boolean | null,
  warningCount: number,
  degradedCount: number,
): {
  badgeText: string;
  badgeAriaLabel: string;
  dialogTitle: string;
  dialogAriaLabel: string;
  dialogCloseLabel: string;
  tipText: string;
} {
  const hasWarnings = warningCount > 0;
  const hasDegraded = degradedCount > 0;
  const tipBase =
    "记忆架构审计的最近结果：「审计通过」表示 MEMORY.md 路由与主题文件结构符合方案（索引只路由、正文在主题文件、引用不失效）。";
  const tipTail =
    "点「运行审计」可重新执行，机械性问题直接修复、涉及拆分/移动内容的汇报告警等你确认。";
  if (hasWarnings && hasDegraded) {
    return {
      badgeText: `审计告警 ${warningCount} 条 · 验证不完整`,
      badgeAriaLabel: `查看审计告警与验证不完整详情，共 ${warningCount} 条告警`,
      dialogTitle: `审计告警（${warningCount} 条）· 验证不完整（降级）`,
      dialogAriaLabel: "审计告警与验证不完整详情",
      dialogCloseLabel: "关闭审计告警与验证不完整详情",
      tipText: `${tipBase}当前有 ${warningCount} 条告警，且验证不完整（降级）：点徽标弹窗逐条查看告警与降级原因；降级表示部分检查没做完，不算审计通过。${tipTail}`,
    };
  }
  if (hasDegraded) {
    return {
      badgeText: "审计验证不完整",
      badgeAriaLabel: "查看审计验证不完整详情",
      dialogTitle: "审计验证不完整（降级）",
      dialogAriaLabel: "审计验证不完整详情",
      dialogCloseLabel: "关闭审计验证不完整详情",
      tipText: `${tipBase}当前告警 0 条，但验证不完整（降级）：点徽标弹窗查看降级原因；部分检查没做完，不算审计通过。${tipTail}`,
    };
  }
  if (hasWarnings) {
    return {
      badgeText: `审计告警 ${warningCount} 条`,
      badgeAriaLabel: `查看审计告警详情，共 ${warningCount} 条`,
      dialogTitle: `审计告警（${warningCount} 条）`,
      dialogAriaLabel: "审计告警详情",
      dialogCloseLabel: "关闭审计告警",
      tipText: `${tipBase}当前有 ${warningCount} 条告警：点徽标弹窗逐条查看。${tipTail}`,
    };
  }
  return {
    badgeText:
      auditOk === true ? "审计通过" : auditOk === false ? "审计未通过" : "审计未知",
    badgeAriaLabel: "查看审计详情",
    dialogTitle: "审计告警（0 条）",
    dialogAriaLabel: "审计告警详情",
    dialogCloseLabel: "关闭审计告警",
    tipText: `${tipBase}有告警或验证不完整时点徽标弹窗逐条查看。${tipTail}`,
  };
}

/* 审计告警/验证不完整弹窗：告警与降级原因不在页面内联展示，点头部
   徽标打开，逐条列出详情，关闭按钮/点遮罩关闭。内容组件不带
   portal，便于行为测试直接渲染；AuditWarningsDialog 只负责 portal。 */
export function AuditWarningsDialogContent({
  warnings,
  degradedReasons = [],
  snapshotAt,
  refreshing,
  onRefresh,
  onClose,
}: {
  warnings: string[];
  degradedReasons?: string[];
  snapshotAt: string;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  // Warnings and degraded reasons both cleared while open: render
  // nothing (the parent also resets its open state), never a 0条
  // empty dialog.
  if (warnings.length === 0 && degradedReasons.length === 0) return null;
  const copy = auditStatusCopy(null, warnings.length, degradedReasons.length);
  return (
    <div
      className="fixed inset-0 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      style={{ zIndex: AUDIT_DIALOG_Z_INDEX }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.dialogAriaLabel}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 pt-4">
          <p className="text-base font-medium md:text-sm">{copy.dialogTitle}</p>
          <button type="button" onClick={onClose} aria-label={copy.dialogCloseLabel} className="rounded px-2 py-1 text-sm text-[var(--dim)]" style={{ minHeight: 0 }}>关闭</button>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <ul className="flex flex-col gap-2">
            {warnings.length === 0 && (
              <li className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                告警 0 条，但验证不完整（例如无仓库克隆，未做部署哈希比对），不算审计通过。部署克隆或按指南处理后重新审计。
              </li>
            )}
            {warnings.length > 0 && degradedReasons.length > 0 && (
              <li className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                除告警外，验证也不完整（降级）：标注「验证不完整（降级）」的条目是没做完的检查原因，不算审计通过。部署克隆或按指南处理后重新审计。
              </li>
            )}
            {degradedReasons.map((w, i) => (
              <li key={`d-${i}-${w}`} className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                <span className="font-medium">验证不完整（降级）：</span>
                {w}
              </li>
            ))}
            {warnings.map((w, i) => (
              <li key={`${i}-${w}`} className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words text-[var(--accent)]">{w}</li>
            ))}
          </ul>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pb-4">
          <span className="text-xs text-[var(--dim)]">
            审计结果来自{snapshotAt ? `快照 ${snapshotAt}` : "当前快照"}；问题已修复时重新审计即可清空残留。
          </span>
          <span className="ml-auto flex gap-2">
            <button type="button" onClick={onRefresh} disabled={refreshing} className={BTN_PRIMARY}>
              {refreshing ? "重新审计中…" : "重新审计/刷新"}
            </button>
            <button type="button" onClick={onClose} className={BTN_GHOST}>关闭</button>
          </span>
        </div>
      </div>
    </div>
  );
}

export function AuditWarningsDialog(props: {
  warnings: string[];
  degradedReasons?: string[];
  snapshotAt: string;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  if (props.warnings.length === 0 && (props.degradedReasons?.length ?? 0) === 0) {
    return null;
  }
  return createPortal(<AuditWarningsDialogContent {...props} />, document.body);
}

export type RefreshMemorySource = "sync-button" | "audit-dialog" | "force-confirm";

/** refreshMemory args per entry point. The plain 同步快照 button
    compares fingerprints first (upToDate -> offer force). The audit
    dialog's 重新审计/刷新 must actually re-audit, so it goes
    straight to the force path and bypasses the upToDate shortcut —
    otherwise fingerprint-equal snapshots silently skip the audit.
    The force-confirm is the same force path after the user agrees. */
export function refreshMemoryArgs(source: RefreshMemorySource): {
  mode: "manual";
  force: boolean;
} {
  return { mode: "manual", force: source !== "sync-button" };
}

function OverviewPanel({
  data,
  onWake,
  onScan,
  onOpenHook,
  onNotice,
}: {
  data: Overview;
  onWake: (kind: WakeKind) => void;
  onScan: () => void;
  onOpenHook: (id: string) => void;
  onNotice: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const [forceSyncOpen, setForceSyncOpen] = useState(false);
  const sync = useMutation({
    mutationFn: (source: RefreshMemorySource) =>
      api.refreshMemory(refreshMemoryArgs(source)),
    onSuccess: (r) => {
      if (r.upToDate) {
        // Fingerprint-equal: already latest, offer force re-sync
        // instead of silently doing nothing.
        setForceSyncOpen(true);
        return;
      }
      setForceSyncOpen(false);
      onNotice(r.summary);
      // Explicit user sync: background-merge fresh overview in place
      // (category/search/scroll untouched, no page reload).
      backgroundRefreshOverview(queryClient, true);
    },
    onError: (e) => onNotice(e instanceof Error ? e.message : "同步失败，请重试。"),
  });

  const [auditOpen, setAuditOpen] = useState(false);
  // Warnings and degraded reasons both cleared (re-audit/poll) while
  // the dialog is open: close it and reset the open state, so no 0条
  // empty dialog lingers and a later new warning does not
  // spontaneously reopen it. One side clearing while the other
  // remains (e.g. warnings fixed, still degraded) keeps it open.
  useEffect(() => {
    if (!auditDialogStaysOpen(auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length ?? 0)) {
      setAuditOpen(false);
    }
  }, [auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length]);
  const auditCopy = auditStatusCopy(
    data.auditOk,
    data.auditWarnings.length,
    data.auditDegradedReasons?.length ?? 0,
  );
  const auditText = auditCopy.badgeText;
  const wakeBtns: Array<{ kind: WakeKind; short: string; full: string }> = [
    { kind: "organize", short: "整理记忆", full: "整理记忆" },
    { kind: "modify", short: "修改记忆", full: "修改记忆" },
    { kind: "search", short: "检索记忆", full: "检索记忆" },
    { kind: "audit", short: "运行审计", full: "运行记忆审计" },
    { kind: "cleanup", short: "清理扫描", full: "立即旁聊清理扫描" },
  ];
  const snapshotText = sync.isPending
    ? "正在同步快照…"
    : data.source === "live" && data.readAt
      ? `实时读取 ${data.readAt}`
      : data.snapshotAt
        ? `快照 ${data.snapshotAt}`
        : "尚无快照";

  return (
    <section aria-label="记忆总览" className="shrink-0 pt-2">
      {/* Row 1: title + audit + hook scans + snapshot time, one line. */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <h1 className="font-serif-cn text-lg font-semibold leading-tight">记忆案卷</h1>
        <Tip label="记忆架构审计" text={auditCopy.tipText} mobileNote="none" bare>
          {data.auditWarnings.length > 0 || (data.auditDegradedReasons?.length ?? 0) > 0 ? (
            <button
              type="button"
              onClick={() => setAuditOpen(true)}
              aria-label={auditCopy.badgeAriaLabel}
              className={`${CHIP} underline decoration-dotted underline-offset-2`}
              style={{ color: "var(--accent)", background: "var(--surface-alt)", minHeight: 0 }}
            >
              {auditText}
            </button>
          ) : (
            <span
              className={CHIP}
              style={{
                color: data.auditOk ? "var(--ok)" : "var(--accent)",
                background: "var(--surface-alt)",
              }}
            >
              {auditText}
            </span>
          )}
        </Tip>
        <Tip
          label="数据时间"
          text="页面当前数据的来源时间：「实时读取」是刚从本机读到的，「快照」是上次同步推送到空间的时间。内容可能已变化时点「同步快照」更新。"
          mobileNote="none"
          bare
        >
          <span className="ml-auto max-w-[42%] truncate text-right text-[11px] text-[var(--dim)] md:hidden">
            {snapshotText}
          </span>
        </Tip>
        {data.hooks.map((h) => (
          <Tip
            key={h.id}
            label={`${h.name}${h.kind === "push" ? "上次唤醒" : "上次正式扫描"}`}
            text={h.kind === "push" ? "待推送检查每分钟纯脚本只读镜像文件（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）：空静默零 AI，有待推送才唤醒主代理推送到主聊天。这里是上次唤醒主代理的时间；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底。点开看脚本、触发记录与启停。" : "每日记忆钩子每小时轮询一次，到正式窗口才真正执行（旁聊清理 00:30、架构审计 01:10、快照每小时采集、维护 02:20 后每日一次，均为 Asia/Shanghai；每日仓库更新检查每天首次轮询正式检查，全部纯脚本零 AI）。这里是上次真正执行的时间，不是每小时的轮询。点开看脚本、触发记录与启停。"}
            mobileNote="none"
            bare
          >
            <button
              type="button"
              onClick={() => onOpenHook(h.id)}
              className="hidden rounded text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2 lg:inline"
              style={{ minHeight: 0 }}
            >
              {h.name}{h.kind === "push" ? "上次唤醒" : "上次正式扫描"}：
              <span className="text-[var(--text)]">{fmtShanghaiTime(h.lastFormalAt) || "暂无记录"}</span>
            </button>
          </Tip>
        ))}
      </div>

      {/* Row 2: wake buttons + sync + snapshot time. Per-category stats
          live in the list title bar below, not up here. */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 md:mt-1.5">
        <div
          className="grid w-full grid-cols-4 gap-1.5 md:flex md:w-auto md:flex-wrap md:items-center"
          aria-label="唤醒 Muse"
        >
          {wakeBtns.map((b, i) => (
            <Tip
              key={b.kind}
              label={b.full}
              text={WAKE[b.kind].desc}
              mobileNote="none"
              wrapClassName="w-full md:w-auto"
            >
              <button
                type="button"
                aria-label={b.full}
                className={`${i === 0 ? BTN_PRIMARY : BTN_GHOST} w-full md:w-auto`}
                onClick={() => onWake(b.kind)}
              >
                <span className="sm:hidden">{b.short}</span>
                <span className="hidden sm:inline">{b.full}</span>
              </button>
            </Tip>
          ))}
          <Tip
            label="扫描限制文案"
            text={SCAN_TIP_TEXT}
            mobileNote="none"
            wrapClassName="w-full md:w-auto"
          >
            <button
              type="button"
              aria-label="扫描限制文案"
              className={`${BTN_GHOST} w-full md:w-auto`}
              onClick={onScan}
            >
              <span className="sm:hidden">扫描限制</span>
              <span className="hidden sm:inline">扫描限制文案</span>
            </button>
          </Tip>
          <Tip
            label="同步快照"
            text={SYNC_TIP_TEXT}
            mobileNote="none"
            wrapClassName="w-full md:w-auto"
          >
            <button
              type="button"
              disabled={sync.isPending}
              onClick={() => sync.mutate("sync-button")}
              aria-label="同步快照"
              className={`flex w-full items-center justify-center gap-1.5 md:w-auto ${BTN_GHOST}`}
            >
              <IconSync spinning={sync.isPending} />
              <span className="sm:hidden">{sync.isPending ? "同步中" : "同步快照"}</span>
              <span className="hidden sm:inline">
                {sync.isPending ? "同步中…" : "同步快照"}
              </span>
            </button>
          </Tip>
        </div>
        <WriteQueueStatus queue={data.writeQueue} />
        <Tip
          label="数据时间"
          text="页面当前数据的来源时间：「实时读取」是刚从本机读到的，「快照」是上次同步推送到空间的时间。内容可能已变化时点「同步快照」更新。AI 编辑文件后新快照会原地热合并进来，不刷新页面。"
          mobileNote="none"
          bare
        >
          <span className="ml-auto hidden text-xs text-[var(--dim)] md:inline" role="status">
            {snapshotText}
          </span>
        </Tip>
      </div>

      {/* Touch devices have no hover and no long-press tips: the two
          kept toolbar explanations get explicit 说明 links instead. */}
      <div className="flex items-center gap-4 [@media(hover:hover)]:hidden">
        <Tip label="扫描限制文案" text={SCAN_TIP_TEXT} noteOnly>
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2"
          >
            扫描限制文案说明
          </button>
        </Tip>
        <Tip label="同步快照" text={SYNC_TIP_TEXT} noteOnly>
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2"
          >
            同步快照说明
          </button>
        </Tip>
      </div>

      <SyncBanner data={data} />
      {forceSyncOpen && (
        <ConfirmDialog
          title="当前已是最新（指纹一致）"
          body="脚本采集的快照指纹与空间已存快照指纹一致，记忆没有变化，无需同步。是否强制重新同步（当场重采真实数据再导入）？"
          confirmLabel="强制重新同步"
          busy={sync.isPending}
          onCancel={() => setForceSyncOpen(false)}
          onConfirm={() => sync.mutate("force-confirm")}
        />
      )}
      {auditDialogStaysOpen(auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length ?? 0) && (
        <AuditWarningsDialog
          warnings={data.auditWarnings}
          degradedReasons={data.auditDegradedReasons ?? []}
          snapshotAt={data.snapshotAt}
          refreshing={sync.isPending}
          onRefresh={() => sync.mutate("audit-dialog")}
          onClose={() => setAuditOpen(false)}
        />
      )}
    </section>
  );
}

/* ---------------- 左侧分类导航 ----------------
   ① 全部文件卡：树状结构，两个根节点「方案内置」（上）与「我的
   记忆」（下）各自可收起/展开、默认展开，子节点是缩进带引导线的
   分类；分类列表在卡内滚动（限高约侧栏可用高度一半以内，取
   min(40dvh, 18rem)），侧栏整体不滚动。② 方案内置管理入口（脚本
   与守卫/定时任务/任务记录/记忆备份/盘点范围）是滚动区之外的独立
   卡片，始终完整可见、不被分类列表挤出。
   ③ 全部导航文本（分类名/根节点/管理卡标题与说明/计数行）过长时
   自动换行（overflow-wrap:anywhere，英文长词与路径也断行），不用
   省略号截断；容器 overflow-x-hidden，绝不出现横向滚动条；计数
   徽标 shrink-0 不被挤压，换行后行高自适应。手机分类抽屉同口径。 */

function CategoryNav({
  data,
  category,
  onSelect,
  treeOpen,
  onToggleTreeRoot,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
  treeOpen: TreeOpenState;
  onToggleTreeRoot: (id: TreeRootId) => void;
}) {
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of data.files) map.set(f.group, (map.get(f.group) ?? 0) + 1);
    return map;
  }, [data.files]);

  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const fileGroups = data.groupOrder.filter(
    (g) => !isScriptGroup(g) && (counts.get(g) ?? 0) > 0,
  );
  const scriptCount = scriptGroup ? (counts.get(scriptGroup) ?? 0) : 0;
  const memoryCount = data.files.length - scriptCount;
  const runSessions = useMemo(() => groupSessions(data.runs), [data.runs]);
  const runningCount = runSessions.filter((s) => s.status === "running").length;

  const { builtin: builtinGroups, own: ownGroups } =
    splitCategoryGroups(fileGroups);

  // No accent outer frame on the active card — selection shows only as
  // the soft filled header inside a plain bordered card.
  const cardCls =
    "w-full min-w-0 max-w-full overflow-x-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)]";
  // Grid with a minmax(0,1fr) text column: the label column can shrink
  // below its min-content width and wrap, instead of the flex row being
  // sized by the longest label and clipped by the card (the old bug:
  // 「常驻身份与守则（L0，自动注入）」ran past the sidebar edge).
  const headerCls = (active: boolean) =>
    `grid w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md px-2.5 py-2.5 text-left text-sm transition-colors md:py-1.5 ${
      active
        ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "text-[var(--text)] hover:bg-[var(--surface-alt)]"
    }`;

  const standalone: Array<{
    id: string;
    label: string;
    sub: string;
    count: number;
    tip: string;
  }> = [
    {
      id: scriptGroup ?? "__scripts__",
      label: "脚本与守卫",
      tip: "记忆方案的脚本与守卫文件（钩子脚本、审计与采集工具等），不是记忆正文，所以单独成卡、不进「全部文件」。执行类脚本只读展示、不可保存，修改走宿主机/运维通道（改脚本会影响钩子与审计的实际运行，所以不在空间里直接改）。",
      sub: "",
      count: scriptCount,
    },
    {
      id: HOOKS,
      label: "定时任务",
      tip: "五个记忆钩子的排班与状态：旁聊清理、架构审计、快照钩子每小时正式采集一次（备份维护 02:20 后每日一次），旁聊清理/架构审计每小时轮询、到正式窗口才真正执行（00:30 / 01:10 Asia/Shanghai），更新检查每天首次轮询；待推送检查每分钟纯脚本只读镜像、空静默零 AI、有待推送才唤醒主代理（仅脚本钩子检查，无 AI 定时检查兜底）。点开看上次触发、结果、下次预计和最近触发记录，可启停（界面立即原地更新，钩子定义改动入写队列、离开空间时统一落盘）。",
      sub: "",
      count: data.hooks.length,
    },
    {
      id: RUNS,
      label: "任务记录",
      tip: "从空间唤醒 Muse 的全部任务与对话记录，含整理/修改/检索/审计/清理等需要判断的任务，以及离开空间时写队列统一落盘的一条记录（旧版白名单同步/钩子启停/删除限制文案记录也保留在此）。执行中显示已运行时长并可停止，超 12 分钟未回写自动标记超时失败，不会永久执行中。按会话（session_id）统计：同一对话框多次发送只算一条，点开可看全部轮次并恢复对话继续发送。",
      sub: runningCount > 0 ? `${runningCount} 个会话执行中` : "",
      count: runSessions.length,
    },
    {
      id: BACKUPS,
      label: "记忆备份",
      tip: "编辑保存或 Muse 整理/修改记忆前自动备份的原文件。备份保留清理是 opt-in、默认关闭（只报告不删，启用需在 retention-config.json 显式开启；启用后每源留最近 5 份、超 30 天清理、最新一份永不删），不启用时只靠手动删除/清空；可预览、多选删除、清空全部，或恢复到原文件（恢复前当前文件会再备份一份，恢复本身可撤销）。",
      sub: `共 ${fmtSize(data.backupTotalBytes)}`,
      count: data.backups.length,
    },
    {
      id: WHITELIST,
      label: "限制文案白名单",
      tip: "你主动确认保留的拒绝/限制文案：「扫描限制文案」与旁聊清理钩子共用同一白名单，两边都自动排除。条目里带「授权」字样不算确认，只有在这里主动加入的才算；移除后下次扫描重新出现。",
      sub: "",
      count: data.whitelistCount,
    },
    {
      id: INVENTORY,
      label: "盘点范围",
      tip: "VM 上可读、与记忆/身份/偏好/目标/技能/系统说明相关的文件逐类收录情况，以及未收录项和原因。记忆文本可编辑、执行类脚本只读；密钥凭据永不纳入，其余未收录项（后台转储、运营文件等）逐条列明原因。范围可在面板内增删（添加自定义条目/删除默认条目，下次采集生效）。",
      sub: "",
      count: data.groupOrder.length,
    },
    {
      id: ABOUT,
      label: "关于",
      tip: "记忆方案 muse-layered-memory 的版本与更新状态（普通模式版本戳/维护者模式本地克隆）、当前/远端版本、上次检查、每日更新检查钩子。更新只查本地与远端是否不同（不同即有更新）；有更新时点「复制更新提示词」去主聊天粘贴发送，Muse 先展示变更清单等确认、确认后才拉取/合并增量部署（保本地改动、不动记忆数据），空间不自动派发、空间内不拉取、永不自动拉取。",
      sub: "仓库版本与更新",
      count: 1,
    },
  ];

  const renderGroupSection = (
    rootId: TreeRootId,
    title: string,
    groups: string[],
  ) => {
    if (groups.length === 0) return null;
    const open = treeOpen[rootId];
    const fileCount = groups.reduce((sum, g) => sum + (counts.get(g) ?? 0), 0);
    // A selected child hidden inside a collapsed root still shows on the
    // root row, so the current selection never disappears without a trace.
    const containsActive = groups.includes(category);
    return (
      /* No overflow-x-hidden here: it would make this wrapper a scroll
         container and break the sticky root row inside the list. */
      <div key={title} className="w-full min-w-0 max-w-full">
        <Tip
          label={title}
          text={rootId === "builtin" ? BUILTIN_TIP_TEXT : OWN_TIP_TEXT}
          mobileNote="none"
          bare
        >
          <button
            type="button"
            onClick={() => onToggleTreeRoot(rootId)}
            aria-expanded={open}
            aria-controls={`nav-tree-${rootId}`}
            aria-label={`${open ? "收起" : "展开"}${title}，${groups.length} 类，${fileCount} 个文件`}
            className={`sticky top-0 z-10 grid w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-1 rounded-md px-1.5 py-1.5 text-left text-[13px] font-semibold transition-colors ${
              containsActive && !open
                ? "bg-[var(--surface-alt)] text-[var(--accent)]"
                : "bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-alt)]"
            }`}
          >
            <span className="mt-0.5 shrink-0 text-[var(--dim)]">
              <IconChevron open={open} />
            </span>
            <span className="nav-wrap-text leading-snug">{title}</span>
            <span className="nav-wrap-text text-right text-[11px] font-normal leading-snug text-[var(--dim)]">
              {groups.length} 类 · {fileCount} 个文件
            </span>
          </button>
        </Tip>
        {open && (
          <ul
            id={`nav-tree-${rootId}`}
            aria-label={`${title}分类`}
            className="ml-[1.05rem] flex min-w-0 max-w-full flex-col gap-0.5 border-l border-[var(--border)] pl-1"
          >
            {groups.map((g) => {
              const active = category === g;
              return (
                <li key={g} className="w-full min-w-0 max-w-full">
                  <button
                    type="button"
                    onClick={() => onSelect(g)}
                    aria-current={active ? "page" : undefined}
                    className={`grid w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md py-1 pl-2.5 pr-2 text-left text-[13px] transition-colors ${
                      active
                        ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                        : "text-[var(--text)] hover:bg-[var(--surface-alt)]"
                    }`}
                  >
                    <span className="nav-wrap-text leading-snug">{g}</span>
                    <span
                      className={`nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`}
                    >
                      {counts.get(g) ?? 0}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  };

  return (
    <nav
      aria-label="记忆分类"
      className="hidden shrink-0 md:flex md:min-h-0 md:w-52 md:max-w-52 md:flex-col md:overflow-x-hidden md:overflow-y-hidden"
    >
      <div className="flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col gap-2 overflow-x-hidden">
        {/* 卡片一：全部文件。树状两根节点「方案内置」（上）与「我的
            记忆」（下）各自可收起、默认展开；分类列表只在卡内滚动
            并限高，侧栏整体不滚动。 */}
        <section
          aria-label="全部文件"
          className={`${cardCls} flex min-h-0 flex-col p-1`}
        >
          <Tip
            label="全部文件"
            text="全部记忆文件（不含脚本与守卫）：方案内置与我的记忆两组分类都在下面，点分类只看该类文件。右侧数字是记忆文件总数。"
            mobileNote="none"
            bare
          >
            <button
              type="button"
              onClick={() => onSelect(ALL)}
              aria-current={category === ALL ? "page" : undefined}
              className={`shrink-0 ${headerCls(category === ALL)}`}
            >
              <span className="nav-wrap-text text-left font-medium leading-snug">
                全部文件
              </span>
              <span
                className={`nav-wrap-text text-right text-xs leading-snug ${category === ALL ? "opacity-80" : "text-[var(--dim)]"}`}
              >
                {memoryCount}
              </span>
            </button>
          </Tip>
          <div
            aria-label="全部文件分类树，方案内置在上，我的记忆在下"
            className="scroll-thin mt-0.5 max-h-[min(44dvh,20rem)] min-h-0 w-full min-w-0 max-w-full overflow-x-hidden overflow-y-auto pb-1 pr-0.5"
          >
            {renderGroupSection("builtin", "方案内置", builtinGroups)}
            {renderGroupSection("own", "我的记忆", ownGroups)}
          </div>
        </section>

        {/* 方案内置管理入口：滚动区之外的独立卡片，始终完整可见 */}
        <div className="flex w-full min-w-0 max-w-full shrink-0 flex-col gap-2 overflow-x-hidden">
          <Tip
            label="方案内置管理"
            text="记忆方案自带的管理入口（脚本与守卫、定时任务、任务记录、记忆备份、限制文案白名单、盘点范围、关于），关于在最下面，在分类滚动区之外始终完整可见，不会被分类列表挤出。"
            mobileNote="none"
            bare
          >
            <h3 className="nav-wrap-text px-1 pt-0.5 text-[11px] font-semibold leading-snug text-[var(--dim)]">
              方案内置管理
            </h3>
          </Tip>
          {standalone.map((item) => {
            const active = category === item.id;
            return (
              <section key={item.id} aria-label={item.label} className={`${cardCls} p-1`}>
                <Tip label={item.label} text={item.tip} mobileNote="none" bare>
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={headerCls(active)}
                >
                  <span className="nav-wrap-text block text-left">
                    <span className="nav-wrap-text block font-medium leading-snug">
                      {item.label}
                    </span>
                    {item.sub && (
                      <span
                        className={`nav-wrap-text block text-[11px] font-normal leading-snug ${
                          active ? "opacity-80" : "text-[var(--dim)]"
                        }`}
                      >
                        {item.sub}
                      </span>
                    )}
                  </span>
                  <span
                    className={`nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`}
                  >
                    {item.count}
                  </span>
                </button>
                </Tip>
              </section>
            );
          })}
        </div>
      </div>
    </nav>
  );
}

/* ---------------- 手机端导航：底部标签栏 + 分类抽屉 ----------------
   手机上不把桌面侧栏压到顶部（分类芯片会吃掉大半屏、文件列表只剩
   一小截）。改为拇指可达的底部标签栏切换大区（文件/脚本/定时/记录/
   备份/盘点；脚本/定时/记录/备份/盘点是方案内置管理入口），记忆文件
   分类通过文件面板标题旁的分类按钮打开底部抽屉选择，抽屉内与桌面
   侧栏同口径是树状两根节点「方案内置」（上，含脚本与守卫）与「我
   的记忆」（下），各自可收起、默认展开、共用同一份展开状态；桌面
   端仍是左侧栏，两套导航互斥显示。 */

function MobileBottomNav({
  data,
  category,
  onSelect,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
}) {
  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const scriptCount = scriptGroup
    ? data.files.filter((f) => f.group === scriptGroup).length
    : 0;
  const fileGroups = data.groupOrder.filter((g) => !isScriptGroup(g));
  const runSessions = useMemo(() => groupSessions(data.runs), [data.runs]);
  const tabs: Array<{
    id: string;
    label: string;
    aria: string;
    count: number;
    active: boolean;
  }> = [
    {
      id: ALL,
      label: "文件",
      aria: "记忆文件",
      count: data.files.length - scriptCount,
      active: category === ALL || fileGroups.includes(category),
    },
    {
      id: scriptGroup ?? "__scripts__",
      label: "脚本",
      aria: "方案内置管理，脚本与守卫",
      count: scriptCount,
      active: category === scriptGroup,
    },
    {
      id: HOOKS,
      label: "定时",
      aria: "方案内置管理，定时任务",
      count: data.hooks.length,
      active: category === HOOKS,
    },
    {
      id: RUNS,
      label: "记录",
      aria: "方案内置管理，任务记录",
      count: runSessions.length,
      active: category === RUNS,
    },
    {
      id: BACKUPS,
      label: "备份",
      aria: "方案内置管理，记忆备份",
      count: data.backups.length,
      active: category === BACKUPS,
    },
    {
      id: WHITELIST,
      label: "白名单",
      aria: "方案内置管理，限制文案白名单",
      count: data.whitelistCount,
      active: category === WHITELIST || category === RESTRICT,
    },
    {
      id: INVENTORY,
      label: "盘点",
      aria: "方案内置管理，盘点范围",
      count: data.groupOrder.length,
      active: category === INVENTORY,
    },
    {
      id: ABOUT,
      label: "关于",
      aria: "方案内置管理，关于",
      count: 1,
      active: category === ABOUT,
    },
  ];
  return (
    <nav
      aria-label="手机导航"
      className="shrink-0 overflow-x-hidden border-t border-[var(--border)] bg-[var(--surface)] md:hidden"
    >
      <div className="grid min-w-0 grid-cols-8 gap-0.5 px-1 pt-1">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelect(t.id)}
            aria-label={`${t.aria}，${t.count} 项`}
            aria-current={t.active ? "page" : undefined}
            className={`flex min-h-[3.25rem] w-full min-w-0 max-w-full flex-col items-center justify-center gap-0 rounded-md px-0.5 py-1 transition-colors ${
              t.active
                ? "bg-[var(--surface-alt)] font-semibold text-[var(--accent)]"
                : "text-[var(--text)]"
            }`}
          >
            <span className="nav-wrap-text text-center text-[13px] leading-tight">
              {t.label}
            </span>
            <span
              className={`nav-wrap-text text-center text-[11px] leading-tight ${t.active ? "opacity-80" : "text-[var(--dim)]"}`}
            >
              {t.count}
            </span>
          </button>
        ))}
      </div>
      <div aria-hidden="true" className="pb-safe" />
    </nav>
  );
}

function MobileCategorySheet({
  data,
  category,
  onSelect,
  onClose,
  treeOpen,
  onToggleTreeRoot,
}: {
  data: Overview;
  category: string;
  onSelect: (c: string) => void;
  onClose: () => void;
  treeOpen: TreeOpenState;
  onToggleTreeRoot: (id: TreeRootId) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const counts = new Map<string, number>();
  for (const f of data.files) counts.set(f.group, (counts.get(f.group) ?? 0) + 1);
  const scriptGroup = data.groupOrder.find(isScriptGroup);
  const fileGroups = data.groupOrder.filter(
    (g) => !isScriptGroup(g) && (counts.get(g) ?? 0) > 0,
  );
  const memoryCount =
    data.files.length - (scriptGroup ? (counts.get(scriptGroup) ?? 0) : 0);
  // Same split as the desktop sidebar: 方案内置 on top (脚本与守卫 joins
  // it here instead of trailing at the bottom), 我的记忆 below.
  const { builtin: builtinGroups, own: ownGroups } =
    splitCategoryGroups(fileGroups);
  const builtinItems = scriptGroup
    ? [...builtinGroups, scriptGroup]
    : builtinGroups;
  const currentLabel =
    category === ALL ? "全部文件" : category === scriptGroup ? "脚本与守卫" : category;

  const itemCls = (active: boolean) =>
    `grid min-h-11 w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md border px-3 py-2.5 text-left text-sm transition-colors ${
      active
        ? "border-transparent bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
    }`;
  const countCls = (active: boolean) =>
    `nav-wrap-text text-right text-xs leading-snug ${active ? "opacity-80" : "text-[var(--dim)]"}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 md:hidden"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="选择记忆文件分类"
        className="flex max-h-[82dvh] w-full min-w-0 flex-col overflow-x-hidden rounded-t-xl border border-[var(--border)] bg-[var(--bg)] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start gap-2 overflow-x-hidden border-b border-[var(--border)] px-3 py-2">
          <h2 className="font-serif-cn shrink-0 text-base font-semibold leading-snug">
            选择分类
          </h2>
          <span className="nav-wrap-text flex-1 pt-1 text-xs leading-snug text-[var(--dim)]">
            当前：{currentLabel}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭分类选择"
            className={`${BTN_GHOST_SM} shrink-0`}
          >
            关闭
          </button>
        </div>
        <div className="scroll-thin min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2">
            <button
              type="button"
              onClick={() => onSelect(ALL)}
              aria-current={category === ALL ? "page" : undefined}
              className={itemCls(category === ALL)}
            >
              <span className="nav-wrap-text font-medium leading-snug">
                全部文件
              </span>
              <span className={countCls(category === ALL)}>{memoryCount}</span>
            </button>
          {(
            [
              { rootId: "builtin", title: "方案内置", groups: builtinItems },
              { rootId: "own", title: "我的记忆", groups: ownGroups },
            ] as Array<{ rootId: TreeRootId; title: string; groups: string[] }>
          ).map(({ rootId, title, groups }) => {
            if (groups.length === 0) return null;
            const open = treeOpen[rootId];
            const fileCount = groups.reduce(
              (sum, g) => sum + (counts.get(g) ?? 0),
              0,
            );
            const containsActive = groups.includes(category);
            return (
              <div key={title} className="w-full min-w-0 max-w-full overflow-x-hidden">
                <button
                  type="button"
                  onClick={() => onToggleTreeRoot(rootId)}
                  aria-expanded={open}
                  aria-controls={`sheet-tree-${rootId}`}
                  aria-label={`${open ? "收起" : "展开"}${title}，${groups.length} 类，${fileCount} 个文件`}
                  className={`mt-2 grid min-h-11 w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-1.5 rounded-md px-2 py-2.5 text-left text-sm font-semibold transition-colors ${
                    containsActive && !open
                      ? "bg-[var(--surface-alt)] text-[var(--accent)]"
                      : "text-[var(--text)]"
                  }`}
                >
                  <span className="mt-0.5 shrink-0 text-[var(--dim)]">
                    <IconChevron open={open} />
                  </span>
                  <span className="nav-wrap-text leading-snug">{title}</span>
                  <span className="nav-wrap-text text-right text-xs font-normal leading-snug text-[var(--dim)]">
                    {groups.length} 类 · {fileCount} 个文件
                  </span>
                </button>
                {open && (
                  <ul
                    id={`sheet-tree-${rootId}`}
                    aria-label={`${title}分类`}
                    className="ml-[1.3rem] flex min-w-0 max-w-full flex-col gap-0.5 border-l border-[var(--border)] pl-1.5"
                  >
                    {groups.map((g) => {
                      const active = category === g;
                      const label = g === scriptGroup ? "脚本与守卫" : g;
                      return (
                        <li key={g} className="w-full min-w-0 max-w-full">
                          <button
                            type="button"
                            onClick={() => onSelect(g)}
                            aria-current={active ? "page" : undefined}
                            aria-label={`${label}，${counts.get(g) ?? 0} 个文件`}
                            className={`grid min-h-11 w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md px-3 py-2.5 text-left text-sm transition-colors ${
                              active
                                ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                                : "text-[var(--text)]"
                            }`}
                          >
                            <span className="nav-wrap-text leading-snug">
                              {label}
                            </span>
                            <span className={countCls(active)}>
                              {counts.get(g) ?? 0}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        <div aria-hidden="true" className="pb-safe shrink-0" />
      </div>
    </div>
  );
}

/* ---------------- 盘点范围面板 ----------------
   回答「VM 上可读的记忆相关文件是不是都整理出来了」：收录分类与数量
   按当前快照动态统计；未收录项逐条写明原因，不静默漏掉。记忆文本
   可编辑、执行类脚本只读，系统/派生类标注可能被自动恢复/覆盖、
   改前自动备份；密钥凭据永不纳入。范围可在面板内增删（自定义条目/
   删除默认条目），保存后下次采集生效。 */

const EXCLUDED: Array<{ what: string; why: string }> = [
  {
    what: "密钥与凭据（~/.ssh/，以及 Hermes 的 ~/.hermes/.env、auth.json、config.yaml 等）",
    why: "含密码/令牌，永不纳入空间，也永不写入记忆",
  },
  {
    what: "后台任务内部转储（~/workspace/self_improvement/hidden_files/、proactivity/hidden_files/）",
    why: "系统运行转储，含完整对话副本、体积大，不是记忆正文；其结论已沉淀到自我改进笔记与主题文件",
  },
  {
    what: "目标工作区运营文件（~/workspace/goals/*/hidden_files/、files/、crons/）",
    why: "项目运营状态归自动化/目标管理；空间只收每个目标的 GOAL.md 定义",
  },
  {
    what: "非记忆钩子与定时任务（其他钩子定义、日志与 cron 定义）",
    why: "归自动化管理空间；本空间只收五个记忆钩子（旁聊清理/架构审计/待推送检查/快照采集/每日更新检查）与记忆相关定时定义",
  },
  {
    what: "技能包内部文件（custom-skills 的 workflows/、templates/、assets/、state/）",
    why: "技能包实现细节；空间收每个技能的 SKILL.md 与 skill.yaml 定义",
  },
  {
    what: "哈希索引与缓存（~/config/filesystem_watch_hashes.json、浏览器缓存、.cache 等）",
    why: "机器索引/缓存，不是可读的记忆内容",
  },
  {
    what: "用户文件与媒体（~/workspace/user/、your_files/ 里的图片与文档、ts-spaces 空间代码）",
    why: "工作文件而非记忆；记忆方案文档本身已单独收在「记忆方案与采集工具」",
  },
  {
    what: "旁聊独立记忆目录（~/side-chats/）",
    why: "当前 VM 上不存在此目录；若以后出现，可在「盘点范围管理」添加自定义条目或新增分类（旁聊默认不记忆规则不变）",
  },
];

type InventoryScope = ApiResponse<typeof api, "getInventoryScope">;

/** 盘点范围管理：默认范围清单（与采集器静态清单一致）可删（需确认）、
    自定义条目可增删改；保存后经写队列同步到本机
    ~/workspace/memory-tools/inventory-scope.json，下次采集生效，
    只影响采集/显示、不删文件、不影响审计路由。 */
function InventoryScopeManager() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["inventory-scope"],
    queryFn: () => api.getInventoryScope({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Poll while the saved scope is landing; failed states wait
    // for the owner's retry instead of spinning.
    refetchInterval: (q) =>
      q.state.data?.pendingStatus === "pending" ||
      q.state.data?.pendingStatus === "flushing"
        ? 6000
        : false,
  });
  const scope: InventoryScope | undefined = query.data;
  // Draft edits; null = follow server state until the owner
  // edits. Seeded from the preserved draft: switching
  // category/view unmounts this manager, and the unsaved
  // draft must survive the round trip instead of being
  // silently discarded (inventoryScopeDraft preservation).
  const [preservedDraft] = useState(() => peekPreservedScopeDraft());
  const [draftAdded, setDraftAdded] = useState<string[] | null>(
    preservedDraft?.draftAdded ?? null,
  );
  const [draftRemoved, setDraftRemoved] = useState<string[] | null>(
    preservedDraft?.draftRemoved ?? null,
  );
  const [newEntry, setNewEntry] = useState(preservedDraft?.newEntry ?? "");
  const [editIndex, setEditIndex] = useState(preservedDraft?.editIndex ?? -1);
  const [editValue, setEditValue] = useState(preservedDraft?.editValue ?? "");
  const [showDefaults, setShowDefaults] = useState(false);
  const [confirmSave, setConfirmSave] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const serverAdded =
    scope?.added.map((e) => (e.kind === "dir" ? `${e.path}/` : e.path)) ?? [];
  const serverRemoved = scope?.removedDefaults ?? [];
  const added = draftAdded ?? serverAdded;
  const removed = draftRemoved ?? serverRemoved;
  // Dirty is a content comparison (inventoryScopeDraft): a
  // draft reverted to the server state is not dirty, and
  // uncommitted input (typed entry / in-progress edit) counts
  // exactly when folding it in would change what a save
  // submits — requestSave folds it in, so what dirty promises
  // is what saving persists.
  const draftState: ScopeDraftState = {
    serverAdded,
    serverRemoved,
    draftAdded,
    draftRemoved,
    newEntry,
    editIndex,
    editValue,
  };
  const dirty = isScopeDraftDirty(draftState);
  const draftRef = useRef<{ added: string[] | null; removed: string[] | null }>({
    added: null,
    removed: null,
  });
  draftRef.current = { added: draftAdded, removed: draftRemoved };
  // Leave protection: mirror every dirty draft to the
  // preserved store (in-app navigation unmounts this manager;
  // remount re-seeds above) and prompt on page unload while
  // dirty, like the file editor. Clean/saved/discarded state
  // clears the preserved draft. Gated on the scope having
  // loaded: before that, dirty is computed against an empty
  // server state and must not clear a preserved draft.
  useEffect(() => {
    if (!scope) return;
    if (dirty) {
      preserveScopeDraft({
        draftAdded,
        draftRemoved,
        newEntry,
        editIndex,
        editValue,
      });
    } else {
      clearPreservedScopeDraft();
    }
  }, [scope, dirty, draftAdded, draftRemoved, newEntry, editIndex, editValue]);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const save = useMutation({
    mutationFn: (vars: {
      confirmRemoveDefaults: boolean;
      added: string[];
      removedDefaults: string[];
    }) => api.setInventoryScope(vars),
    onSuccess: (r, vars) => {
      setConfirmSave("");
      if (r.needsConfirm) {
        // Server-side confirmation gate (deleting default scope):
        // surface it as the same two-step dialog.
        setConfirmSave(r.error);
        return;
      }
      queryClient.setQueryData(["inventory-scope"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      if (r.ok) {
        // Clear only drafts still equal to what was submitted:
        // edits made while the save was in flight are newer
        // unsaved work and must survive the success callback.
        const same = (a: string[] | null, b: string[]) =>
          a !== null && a.length === b.length && a.every((x, i) => x === b[i]);
        if (same(draftRef.current.added, vars.added)) setDraftAdded(null);
        if (same(draftRef.current.removed, vars.removedDefaults)) {
          setDraftRemoved(null);
        }
        setError("");
        setNotice(
          r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `盘点范围期望已保存（有效条目 ${r.entriesCount} 条，待落盘），同步到本机 inventory-scope.json 已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘；落盘后下次采集生效。`
            : r.pendingFlush
              ? `盘点范围期望已保存（有效条目 ${r.entriesCount} 条），但同步${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，尚未生效；可点「重试同步」。`
              : `盘点范围已保存并已同步（有效条目 ${r.entriesCount} 条），下次采集生效。`,
        );
      } else {
        setNotice("");
        setError(r.error || "盘点范围保存失败。");
      }
    },
    onError: (e) => {
      setConfirmSave("");
      setError(e instanceof Error ? e.message : "盘点范围保存失败，请重试。");
    },
  });

  const requestSave = () => {
    setNotice("");
    setError("");
    // Fold uncommitted input (typed entry / in-progress edit)
    // into the draft first: saving must persist exactly what
    // dirty counted, never announce success over a typed entry
    // that was left out of the submitted list. Committing to
    // state also makes the confirm dialog submit the same
    // list, and a failed save keeps the folded draft.
    const effectiveAdded = effectiveScopeAdded(draftState);
    setDraftAdded(effectiveAdded);
    setNewEntry("");
    setEditIndex(-1);
    setEditValue("");
    if (removed.length > 0) {
      setConfirmSave(
        `将删除默认范围 ${removed.length} 条：${removed.join("、")}。下次采集起这些文件不再盘点/显示（不删文件、不影响审计路由与记忆正文）；自定义条目 ${effectiveAdded.length} 条一并保存。确认保存？`,
      );
    } else {
      save.mutate({
        confirmRemoveDefaults: false,
        added: effectiveAdded,
        removedDefaults: [...removed],
      });
    }
  };

  const defaultGroups = useMemo(() => {
    const groups = new Map<string, InventoryScope["defaults"]>();
    for (const d of scope?.defaults ?? []) {
      const list = groups.get(d.label) ?? [];
      list.push(d);
      groups.set(d.label, list);
    }
    return [...groups.entries()];
  }, [scope]);

  const queue = scope?.writeQueue;
  const scopeStatus = scope?.pendingStatus ?? "";
  const scopeRetryable =
    scope?.ok !== false &&
    (scopeStatus === "failed" ||
      scopeStatus === "enqueue-failed" ||
      scopeStatus === "unconfirmed");
  const scopeStatusText =
    scopeStatus === "pending"
      ? "期望范围待落盘（落盘后下次采集生效）"
      : scopeStatus === "flushing"
        ? "期望范围落盘中…"
        : scopeStatus === "failed"
          ? "期望范围落盘失败（未生效）"
          : scopeStatus === "enqueue-failed"
            ? "期望范围入队失败（未生效）"
            : scopeStatus === "unconfirmed"
              ? "期望范围未确认是否生效"
              : scope
                ? "已同步（下次采集生效）"
                : "";
  const retrySync = useMutation({
    mutationFn: () =>
      api.setInventoryScope({
        added:
          scope?.added.map((e) => (e.kind === "dir" ? `${e.path}/` : e.path)) ??
          [],
        removedDefaults: scope?.removedDefaults ?? [],
        confirmRemoveDefaults: (scope?.removedDefaults.length ?? 0) > 0,
      }),
    onSuccess: (r) => {
      queryClient.setQueryData(["inventory-scope"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      if (r.ok) {
        setError("");
        setNotice(
          r.pendingFlush
            ? "盘点范围同步已重新入队，待落盘后下次采集生效。"
            : "盘点范围已同步，下次采集生效。",
        );
      } else {
        setError(r.error || "盘点范围重试同步失败。");
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "盘点范围重试同步失败，请重试。"),
  });
  return (
    <div className={`${CARD} px-3 py-3`}>
      <div className="flex flex-wrap items-center gap-2">
        <Tip
          label="盘点范围管理说明"
          text="默认范围与采集器静态清单一致；可删除默认条目（保存时需确认），可添加 home 内的 .md 文件或目录（以 / 结尾，收集其下 .md；脚本/守卫只读区、密钥与隐藏路径不可添加）。保存后经写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json，下次采集生效，只影响采集/显示，不删文件、不影响审计路由。"
        >
          <h3 className="font-serif-cn text-base font-semibold">盘点范围管理</h3>
        </Tip>
        <span className="text-xs text-[var(--dim)]" role="status">
          {query.isPending || !scope
            ? "正在读取范围…"
            : `有效条目 ${scope.entriesCount} 条 · 自定义 ${scope.added.length} · 已删默认 ${scope.removedDefaults.length}${scope.updatedAt ? ` · 上次保存 ${scope.updatedAt}` : ""}`}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
        变更下次采集生效；同步走写队列到本机 inventory-scope.json
        {queue
          ? queue.total > 0
            ? `（待落盘 ${queue.total} 项${queue.failed > 0 ? `，含失败 ${queue.failed} 项保留重试` : ""}${queue.expectedFlush ? `；${queue.expectedFlush}` : ""}）`
            : "（当前无待落盘项）"
          : ""}
        。{scopeStatusText ? `同步状态：${scopeStatusText}。` : ""}
      </p>
      {(scopeRetryable ||
        scopeStatus === "pending" ||
        scopeStatus === "flushing") && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {scopeRetryable && (
            <button
              type="button"
              className={`${BTN_GHOST_SM} disabled:opacity-50`}
              // Retry re-syncs the SAVED scope; with unsaved
              // draft edits it would announce 已同步 over a
              // state the page is not showing. Save first.
              disabled={retrySync.isPending || dirty}
              title={dirty ? "有未保存修改，先保存盘点范围再重试同步" : undefined}
              onClick={() => retrySync.mutate()}
            >
              {retrySync.isPending ? "重试中…" : "重试同步"}
            </button>
          )}
          {(scopeStatus === "pending" || scopeStatus === "flushing") && (
            <button
              type="button"
              className={`${BTN_GHOST_SM} disabled:opacity-50`}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              刷新状态
            </button>
          )}
        </div>
      )}

      <h4 className="mt-3 text-sm font-semibold">自定义条目</h4>
      {added.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          暂无自定义条目。添加 home 内的 .md 文件（如 ~/notes/想法.md）或目录（如
          ~/notes/，收集其下 .md）。
        </p>
      ) : (
        <ul aria-label="自定义盘点条目" className="mt-1.5 space-y-1.5">
          {added.map((entry, i) => (
            <li
              key={`${entry}-${i}`}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-[var(--border)] px-2 py-1.5"
            >
              {editIndex === i ? (
                <>
                  <input
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    aria-label="编辑自定义条目路径"
                    className="font-path min-h-11 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-[13px] md:min-h-0 md:py-1"
                  />
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    onClick={() => {
                      // Clearing the box removes the entry
                      // (applyScopeEdit), never commits an
                      // empty row the server would reject.
                      setDraftAdded(applyScopeEdit(added, i, editValue));
                      setEditIndex(-1);
                      setEditValue("");
                    }}
                  >
                    确定
                  </button>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    onClick={() => setEditIndex(-1)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <span className="font-path nav-wrap-text min-w-0 flex-1 text-[13px]">
                    ~/{entry}
                  </span>
                  <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
                    {entry.endsWith("/") ? "目录" : "文件"}
                  </span>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    aria-label={`编辑自定义条目 ${entry}`}
                    onClick={() => {
                      setEditIndex(i);
                      setEditValue(entry);
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    aria-label={`删除自定义条目 ${entry}`}
                    onClick={() => {
                      setDraftAdded(added.filter((_, j) => j !== i));
                      // Keep the inline edit pointed at the same
                      // entry after rows above it shift up.
                      if (editIndex > i) setEditIndex(editIndex - 1);
                      else if (editIndex === i) setEditIndex(-1);
                    }}
                  >
                    删除
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex min-w-0 flex-wrap gap-1.5">
        <input
          value={newEntry}
          onChange={(e) => setNewEntry(e.target.value)}
          aria-label="新增自定义盘点路径"
          placeholder="~/notes/ 或 ~/notes/想法.md"
          className="font-path min-h-11 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-[13px] md:min-h-0 md:py-1.5"
        />
        <button
          type="button"
          className={`${BTN_GHOST} disabled:opacity-50`}
          disabled={!newEntry.trim()}
          onClick={() => {
            setDraftAdded([...added, newEntry.trim()]);
            setNewEntry("");
          }}
        >
          添加条目
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">
          默认范围（{scope?.defaults.length ?? 0} 条
          {removed.length > 0 ? `，待删 ${removed.length} 条` : ""}）
        </h4>
        <button
          type="button"
          className={BTN_GHOST_SM}
          aria-expanded={showDefaults}
          onClick={() => setShowDefaults(!showDefaults)}
        >
          {showDefaults ? "收起默认清单" : "展开默认清单"}
        </button>
      </div>
      {showDefaults &&
        defaultGroups.map(([label, entries]) => (
          <div key={label} className="mt-2">
            <h5 className="text-xs font-semibold text-[var(--dim)]">{label}</h5>
            <ul aria-label={`默认范围，${label}`} className="mt-1 space-y-1">
              {entries.map((d) => {
                const isRemoved = removed.includes(d.id);
                return (
                  <li
                    key={d.id}
                    className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-[var(--border)] px-2 py-1"
                  >
                    <span
                      className={`font-path nav-wrap-text min-w-0 flex-1 text-[13px] ${isRemoved ? "text-[var(--dim)] line-through" : ""}`}
                    >
                      ~/{d.path}
                    </span>
                    {d.readonly && (
                      <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
                        脚本/守卫只读
                      </span>
                    )}
                    {isRemoved && (
                      <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>
                        待删除（下次采集不盘点）
                      </span>
                    )}
                    <button
                      type="button"
                      className={BTN_GHOST_SM}
                      aria-label={`${isRemoved ? "恢复" : "删除"}默认范围 ${d.path}`}
                      onClick={() =>
                        setDraftRemoved(
                          isRemoved
                            ? removed.filter((x) => x !== d.id)
                            : [...removed, d.id],
                        )
                      }
                    >
                      {isRemoved ? "恢复" : "删除"}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}

      <div className="mt-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={
            (!dirty && scope?.ok !== false) || save.isPending || query.isPending
          }
          onClick={requestSave}
          aria-label="保存盘点范围"
          className={`${BTN_PRIMARY} flex-1 sm:flex-none disabled:opacity-50`}
        >
          {save.isPending ? "保存中…" : "保存盘点范围（下次采集生效）"}
        </button>
        {dirty && (
          <button
            type="button"
            className={`${BTN_GHOST} flex-1 sm:flex-none`}
            onClick={() => {
              setDraftAdded(null);
              setDraftRemoved(null);
              setNewEntry("");
              setEditIndex(-1);
              setEditValue("");
              setError("");
            }}
          >
            放弃未保存修改
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {notice}
        </p>
      )}
      {(error || scope?.error || query.isError) && (
        <p role="alert" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error || scope?.error || "盘点范围读取失败，请重试。"}
        </p>
      )}
      {confirmSave && (
        <ConfirmDialog
          title="确认删除默认范围并保存？"
          body={confirmSave}
          confirmLabel="确认保存（下次采集生效）"
          busy={save.isPending}
          onCancel={() => setConfirmSave("")}
          onConfirm={() =>
            save.mutate({
              confirmRemoveDefaults: true,
              added: [...added],
              removedDefaults: [...removed],
            })
          }
        />
      )}
    </div>
  );
}

function InventoryPanel({
  data,
  onSelectCategory,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  onSelectCategory: (c: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const counts = new Map<string, number>();
  for (const f of data.files) counts.set(f.group, (counts.get(f.group) ?? 0) + 1);
  const truncatedCount = data.files.filter((f) => f.truncated).length;
  return (
    <section aria-label="盘点范围" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Tip
          label="盘点口径"
          text={`VM 上可读、与记忆/身份/偏好/目标/技能/系统说明相关的文本文件逐类收录：记忆文本可编辑（包括 system_prompt.md）；执行类脚本只读展示、不可保存，修改走宿主机/运维通道；密钥凭据永不纳入，其余未收录项及原因见下方清单。新增文件落在已收录目录与命名规则内，下次同步快照自动出现；规则外文件/目录可在下方「盘点范围管理」添加自定义条目（.md 文件或目录），也可删除默认条目，保存后下次采集生效。\nsystem_prompt.md（~/workspace/system/system_prompt.md）是系统基础提示词快照、不是用户记忆正文，也不在 MEMORY.md 路由里；此前白名单只收路由 L0 四件套所以漏了，现已补进 L0，TOOLS.md 一并补齐。系统/派生/后台生成类文件${OVERWRITE_NOTE}单个文件超过 95 万字时快照只能带入部分内容，为免保存丢失其余部分，该文件需让 Muse 在本机直接修改（当前${truncatedCount > 0 ? `有 ${truncatedCount} 个此类文件` : "没有此类文件"}）。\nHermes：${HERMES_NOTE}${(counts.get(HERMES_GROUP) ?? 0) === 0 ? "当前这台 VM 上没有收录到 Hermes 记忆文件，分类列表里没有这一类是正常的。" : ""}\n未收录项及原因：\n${EXCLUDED.map((e) => `- ${e.what}：${e.why}`).join("\n")}`}
        >
          <h2 className="font-serif-cn text-base font-semibold">盘点范围</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          共 {data.files.length} 个文件 · {data.groupOrder.length} 个分类
          {truncatedCount > 0 && ` · ${truncatedCount} 个超大文件已截断`}
          {data.snapshotAt && ` · 快照 ${data.snapshotAt}`}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        aria-label="盘点范围滚动区"
        className="scroll-thin mt-2 min-h-16 w-full min-w-0 max-w-full flex-1 space-y-3 overflow-x-hidden overflow-y-auto pb-1 pr-1"
      >
        <InventoryScopeManager />
        <div>
          <Tip label="已收录分类" text="当前快照里实际收录到的分类与文件数，按方案内置（上）/我的记忆（下）分组；点某个分类跳到该类文件列表。没有文件的分类不会出现。" mobileNote="none" bare>
            <h3 className="font-serif-cn text-sm font-semibold">已收录分类（点分类查看文件）</h3>
          </Tip>
          {(
            [
              ["方案内置", splitCategoryGroups(data.groupOrder).builtin],
              ["我的记忆", splitCategoryGroups(data.groupOrder).own],
            ] as Array<[string, string[]]>
          ).map(([title, groups]) =>
            groups.length === 0 ? null : (
              <div key={title}>
                  <Tip label={title} text={title === "方案内置" ? BUILTIN_TIP_TEXT : OWN_TIP_TEXT} mobileNote="none" bare>
                    <h4 className="mb-1.5 mt-3 text-xs font-semibold text-[var(--dim)]">
                      {title}
                      <span className="font-normal"> · {groups.length} 类</span>
                    </h4>
                  </Tip>
                <ul aria-label={`已收录分类，${title}`} className="space-y-1.5">
                  {groups.map((g) => (
              <li key={g} className={`${CARD} w-full min-w-0 max-w-full overflow-x-hidden`}>
                <button
                  type="button"
                  onClick={() => onSelectCategory(g)}
                  aria-label={`查看分类 ${g}，${counts.get(g) ?? 0} 个文件`}
                  className="block w-full min-w-0 max-w-full rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2"
                >
                  <span className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2">
                    <span className="nav-wrap-text font-medium">{g}</span>
                    <span className="nav-wrap-text text-xs text-[var(--dim)]">{counts.get(g) ?? 0} 个文件</span>
                  </span>
                </button>
              </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>

        <div>
          <Tip label="未收录项" text="明确不纳入空间盘点的内容及原因，逐条列明、不静默漏掉；悬停每一条看它为什么不收录。密钥凭据永不纳入。" mobileNote="none" bare>
            <h3 className="font-serif-cn text-sm font-semibold">未收录项</h3>
          </Tip>
          <ul aria-label="未收录项" className="mt-1.5 space-y-1.5">
            {EXCLUDED.map((e) => (
              <Tip key={e.what} label="未收录原因" text={e.why} mobileNote="none" bare>
                <li className={`${CARD} w-full min-w-0 max-w-full overflow-x-hidden px-3 py-2 text-sm`}>
                  <p className="nav-wrap-text">{e.what}</p>
                </li>
              </Tip>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

/* ---------------- 文件列表面板（双搜索框） ---------------- */

function FilePanel({
  data,
  category,
  nameQuery,
  onNameQueryChange,
  contentQuery,
  onContentQueryChange,
  sort,
  onSortChange,
  grepResult,
  onGrepResult,
  onOpenFile,
  onOpenCategorySheet,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  category: string;
  nameQuery: string;
  onNameQueryChange: (q: string) => void;
  contentQuery: string;
  onContentQueryChange: (q: string) => void;
  sort: SortKey;
  onSortChange: (s: SortKey) => void;
  grepResult: GrepResult | null;
  onGrepResult: (r: GrepResult | null) => void;
  onOpenFile: (
    path: string,
    highlight?: { keyword: string; line: number } | null,
  ) => void;
  /** Phone only: opens the category picker sheet. */
  onOpenCategorySheet: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const searchedRef = useRef("");
  const grep = useMutation({
    mutationFn: (keyword: string) => api.searchFiles({ keyword }),
    onSuccess: (r, keyword) => {
      searchedRef.current = keyword;
      onGrepResult({ keyword, hits: r.hits, total: r.total, error: r.error });
    },
    onError: (e, keyword) => {
      searchedRef.current = keyword;
      onGrepResult({
        keyword,
        hits: [],
        total: 0,
        error: e instanceof Error ? e.message : "正文检索失败，请重试。",
      });
    },
  });
  const grepMutate = grep.mutate;
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);

  // Right box: content grep runs automatically (debounced) while typing.
  // Its result filters the file list itself — no separate hits container.
  const contentTrim = contentQuery.trim();
  useEffect(() => {
    if (!contentTrim) {
      searchedRef.current = "";
      onGrepResult(null);
      return;
    }
    if (searchedRef.current === contentTrim) return;
    const t = setTimeout(() => grepMutate(contentTrim), 450);
    return () => clearTimeout(t);
  }, [contentTrim, grepMutate, onGrepResult]);

  const searchingName = nameQuery.trim().length > 0;
  // A content result only filters once it matches the current keyword;
  // while typing/searching the list stays as-is (status line says 检索中).
  const activeGrep =
    contentTrim && grepResult && grepResult.keyword === contentTrim && !grepResult.error
      ? grepResult
      : null;
  const grepPending = !!contentTrim && !activeGrep && !grepResult?.error;
  const hitByPath = useMemo(() => {
    const map = new Map<string, { count: number; firstLine: number }>();
    if (activeGrep) {
      for (const h of activeGrep.hits) {
        const cur = map.get(h.path);
        if (cur) {
          cur.count += 1;
          cur.firstLine = Math.min(cur.firstLine, h.line);
        } else {
          map.set(h.path, { count: 1, firstLine: h.line });
        }
      }
    }
    return map;
  }, [activeGrep]);

  const files = useMemo(() => {
    let list: MemFile[];
    if (searchingName) {
      // Left box: filename / path / scene / group, every token must match,
      // across all categories.
      const tokens = nameQuery.trim().toLowerCase().split(/\s+/);
      list = data.files.filter((f) => {
        const haystack =
          `${fileName(f.path)} ${f.path} ${f.scene} ${f.group}`.toLowerCase();
        return tokens.every((t) => haystack.includes(t));
      });
    } else {
      list =
        category === ALL
          ? data.files.filter((f) => !isScriptGroup(f.group))
          : data.files.filter((f) => f.group === category);
    }
    // Right box stacks on top: only files whose content hit stay listed.
    if (activeGrep) list = list.filter((f) => hitByPath.has(f.path));
    switch (sort) {
      case "name":
        list = [...list].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path)));
        break;
      case "modified":
        list = [...list].sort((a, b) => parseTimeMs(b.modifiedAt) - parseTimeMs(a.modifiedAt));
        break;
      case "size":
        list = [...list].sort((a, b) => b.sizeBytes - a.sizeBytes);
        break;
      case "chars":
        list = [...list].sort((a, b) => b.chars - a.chars);
        break;
      default:
        break;
    }
    return list;
  }, [data.files, category, nameQuery, searchingName, sort, activeGrep, hitByPath]);

  const truncated = !!activeGrep && activeGrep.total > activeGrep.hits.length;
  const title = searchingName || activeGrep ? "搜索结果" : category === ALL ? "全部文件" : category;
  const clearName = () => onNameQueryChange("");
  const clearContent = () => {
    onContentQueryChange("");
    onGrepResult(null);
  };
  // Stats for whatever the title bar currently shows: file count, total
  // chars/size and latest modification of the listed files. The 全部文件
  // view also carries the 主题/每日流水/人物页 breakdown that used to sit
  // in the removed top strip.
  const listStats = useMemo(() => {
    let chars = 0;
    let size = 0;
    let latest = "";
    for (const f of files) {
      chars += f.chars;
      size += f.sizeBytes;
      if (parseTimeMs(f.modifiedAt) > parseTimeMs(latest)) latest = f.modifiedAt;
    }
    return { chars, size, latest };
  }, [files]);
  const statsText = [
    `${files.length} 个文件`,
    listStats.chars > 0 ? `共 ${listStats.chars} 字` : "",
    fmtSize(listStats.size),
    listStats.latest ? `最近修改 ${fmtShanghaiTime(listStats.latest)}` : "",
    category === ALL && !searchingName && !activeGrep
      ? `主题 ${data.topicCount} · 每日流水 ${data.dailyCount} · 人物页 ${data.peopleCount}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const statusText = grepResult?.error && contentTrim
    ? `正文检索失败：${grepResult.error}`
    : grepPending
      ? `正文检索「${contentTrim}」中…`
      : activeGrep
        ? `${files.length} 个文件 · 正文「${activeGrep.keyword}」命中 ${activeGrep.total} 处${truncated ? `（仅按前 ${activeGrep.hits.length} 处筛选）` : ""}${searchingName ? " · 已叠加文件名过滤" : ""} · ${fmtSize(listStats.size)}`
        : searchingName
          ? `匹配 ${files.length} / ${data.files.length} 个文件 · ${fmtSize(listStats.size)}${listStats.latest ? ` · 最近修改 ${listStats.latest}` : ""}`
          : statsText;

  const searchBox = (
    label: string,
    ariaLabel: string,
    value: string,
    onChange: (v: string) => void,
    onClear: () => void,
    placeholder: string,
    extraProps: Record<string, unknown>,
    tipText: string,
    onEnter?: () => void,
  ) => (
    <Tip label={label} text={tipText} mobileNote="none" bare showOnFocus={false}>
    <label className="relative block min-w-0">
      <span className="sr-only">{label}</span>
      <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--dim)]">
        <IconSearch />
      </span>
      <input
        aria-label={ariaLabel}
        {...extraProps}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onEnter) onEnter();
          if (e.key === "Escape") onClear();
        }}
        placeholder={placeholder}
        className="w-full rounded-md border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-9 pr-11 text-base md:py-1.5 md:pr-8 md:text-sm"
      />
      {value && (
        <button
          type="button"
          onClick={onClear}
          aria-label={`清除${label}搜索`}
          className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded text-sm text-[var(--dim)] hover:text-[var(--text)] md:h-auto md:w-auto md:px-1.5 md:py-1"
          style={{ minHeight: 0 }}
        >
          ✕
        </button>
      )}
    </label>
    </Tip>
  );

  return (
    <section aria-label="文件列表" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Tip
            label={title}
            text={
              category === HERMES_GROUP
                ? HERMES_NOTE
                : category === ALL
                  ? "全部记忆文件（不含脚本与守卫）。点文件打开预览/编辑，保存前自动备份；系统/派生/后台生成类文件可能被运行时或后台自动恢复或覆盖，改完请回读确认。"
                  : `「${category}」分类下的文件，点开预览/编辑，保存前自动备份。系统/派生/后台生成类文件${OVERWRITE_NOTE}`
            }
            mobileNote="none"
            bare
          >
            <h2 className="font-serif-cn hidden text-base font-semibold md:block">{title}</h2>
          </Tip>
          <button
            type="button"
            onClick={onOpenCategorySheet}
            aria-label={`选择记忆文件分类，当前${category === ALL ? "全部文件" : category === "__scripts__" ? "脚本与守卫" : category}`}
            aria-haspopup="dialog"
            className="flex min-h-11 min-w-0 max-w-[58%] items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium md:hidden"
          >
            <span className="min-w-0 truncate">
              {category === ALL ? "全部文件" : category === "__scripts__" ? "脚本与守卫" : category}
            </span>
            <IconChevron open />
          </button>
          <Tip
            label="当前列表统计"
            text="当前列表的口径：文件数、总字数与大小、最近修改时间随分类与搜索条件变化；全部文件视图另带主题/每日流水/人物页构成。正文搜索时这里显示命中处数与叠加的文件名过滤。"
            mobileNote="none"
            bare
          >
            <span
              className={`order-3 min-w-0 basis-full text-xs leading-snug md:order-none md:mr-auto md:basis-auto md:truncate ${grepResult?.error && contentTrim ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}
              role="status"
            >
              {statusText}
            </span>
          </Tip>
        <label className="ml-auto flex items-center gap-1.5 text-sm text-[var(--dim)] md:ml-0">
          <span className="sr-only">排序</span>
          <select
            aria-label="排序方式"
            value={sort}
            onChange={(e) => onSortChange(e.target.value as SortKey)}
            className="w-[7.25rem] rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-base text-[var(--text)] md:w-auto md:py-1 md:text-sm"
          >
            <option value="default">默认（路由顺序）</option>
            <option value="name">文件名</option>
            <option value="modified">最近修改</option>
            <option value="size">大小</option>
            <option value="chars">字数</option>
          </select>
        </label>
      </div>

      {/* Dual search, same row, stacking: left filters by filename, right
          greps content and filters this same list to hit files only. */}
      <div className="mt-1.5 grid shrink-0 grid-cols-2 gap-2">
        {searchBox(
          "文件名",
          "按文件名搜索",
          nameQuery,
          onNameQueryChange,
          clearName,
          "文件名 / 路径",
          { maxLength: 100 },
          "左框按文件名、路径、场景与分类过滤，跨全部文件（不限当前分类）；多个词空格分隔、须全部匹配。只过滤列表，不查正文。",
        )}
        {searchBox(
          "文件内容",
          "按文件内容搜索",
          contentQuery,
          onContentQueryChange,
          clearContent,
          "正文关键词",
          { ...FIELDS.searchFiles.keyword },
          "右框全文检索文件正文：列表只保留命中的文件并标出命中处数，点开文件直接定位到命中行；可与左框文件名过滤叠加。输入后自动检索，Enter 立即检索。",
          () => {
            if (contentTrim && searchedRef.current !== contentTrim) {
              grepMutate(contentTrim);
            }
          },
        )}
      </div>

      {/* The only scrolling region on the home panel. Each file is its own
          fully bordered card (bottom edge included), so a short list ends
          right after the last card instead of a full-height container
          with a big empty interior. */}
      {files.length === 0 ? (
        <div
          className={`mt-2 flex min-h-0 flex-1 flex-col items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}
        >
          <p>
            {activeGrep && searchingName
              ? `没有同时匹配文件名「${nameQuery.trim()}」与正文「${activeGrep.keyword}」的文件。`
              : activeGrep
                ? `正文没有命中「${activeGrep.keyword}」的文件。`
                : searchingName
                  ? `没有匹配「${nameQuery.trim()}」的文件。`
                  : category === HERMES_GROUP
                    ? "这台 VM 上没有 Hermes 的记忆文件（不存在 ~/.hermes/ 或其中没有记忆文件）。Hermes 是可选的另一套独立 agent，没有它不影响 Muse 的记忆，这个分类可以忽略，也不用新建。"
                    : "这个分类下暂无文件。"}
          </p>
          {(searchingName || activeGrep) && (
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {activeGrep && (
                <button type="button" onClick={clearContent} className={BTN_GHOST_SM}>
                  清除文件内容搜索
                </button>
              )}
              {searchingName && (
                <button type="button" onClick={clearName} className={BTN_GHOST_SM}>
                  清除文件名搜索
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="文件列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {files.map((f) => {
            const hit = activeGrep ? hitByPath.get(f.path) : undefined;
            return (
              <FileRow
                key={f.path}
                file={f}
                showGroup={searchingName || !!activeGrep || category === ALL}
                hit={hit}
                onOpen={() =>
                  onOpenFile(
                    f.path,
                    hit && activeGrep
                      ? { keyword: activeGrep.keyword, line: hit.firstLine }
                      : null,
                  )
                }
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}

function FileRow({
  file,
  showGroup,
  hit,
  onOpen,
}: {
  file: MemFile;
  showGroup: boolean;
  hit?: { count: number; firstLine: number };
  onOpen: () => void;
}) {
  return (
    <li className={CARD}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`打开 ${file.path}${hit ? `，正文命中 ${hit.count} 处，首处第 ${hit.firstLine} 行` : ""}`}
        className="block w-full rounded-lg px-3 py-3 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-serif-cn break-all font-medium">{fileName(file.path)}</span>
          {hit && (
            <span
              className={CHIP}
              style={{ background: "var(--surface-alt)", color: "var(--accent)" }}
            >
              正文命中 {hit.count} 处 · 首行 {hit.firstLine}
            </span>
          )}
          {file.readonly && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
              只读
            </span>
          )}
          {file.truncated && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
              较大 · 快照已截断
            </span>
          )}
          {showGroup && <span className="text-xs text-[var(--dim)]">{file.group}</span>}
          <span className="w-full text-xs text-[var(--dim)] md:ml-auto md:w-auto">
            {fmtSize(file.sizeBytes)}
            {file.chars > 0 && ` · ${file.chars} 字`} · {fmtShanghaiTime(file.modifiedAt)}
          </span>
        </span>
        <span className="mt-0.5 block text-[13px] text-[var(--dim)] md:truncate">
          <span className="line-clamp-2 break-words md:inline md:line-clamp-none">{file.scene}</span>
          <span className="font-path block truncate text-xs md:inline md:break-normal" title={file.path}>
            <span className="hidden md:inline"> · </span>
            {file.path}
          </span>
        </span>
      </button>
    </li>
  );
}

/* ---------------- 文件详情子页面 ---------------- */

/** One keyword occurrence in the file: char offset + 1-based line. */
interface HitOccurrence {
  offset: number;
  line: number;
}

/** All non-overlapping case-insensitive occurrences, in document order.
    Preview marks and editor backdrop marks use the same order, so
    occurrence N here is mark N there; the editor jump uses the
    offset to select the text. */
function findOccurrences(text: string, keyword: string): HitOccurrence[] {
  if (!keyword) return [];
  const lower = text.toLowerCase();
  const needle = keyword.toLowerCase();
  const hits: HitOccurrence[] = [];
  let from = 0;
  let line = 1;
  let scannedTo = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) break;
    for (let i = scannedTo; i < at; i++) if (text[i] === "\n") line++;
    scannedTo = at;
    hits.push({ offset: at, line });
    from = at + keyword.length;
  }
  return hits;
}

/** Wrap every keyword occurrence in <mark>, in document order.
    variant=preview: rendered-text marks (current solid accent).
    variant=editor: backdrop marks behind the transparent textarea —
    background only, no padding/weight change, so glyphs align
    exactly with the editor text above them. */
function markOccurrences(
  text: string,
  keyword: string,
  currentHit: number,
  variant: "preview" | "editor",
  registerHitRef?: (index: number, el: HTMLElement | null) => void,
): ReactNode[] {
  if (!keyword) return [text];
  const lower = text.toLowerCase();
  const needle = keyword.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  let occ = -1;
  let k = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) break;
    occ++;
    const index = occ;
    const isCurrent = index === currentHit;
    if (at > from) out.push(text.slice(from, at));
    out.push(
      <mark
        key={k++}
        ref={registerHitRef ? (el) => registerHitRef(index, el) : undefined}
        aria-current={isCurrent ? "true" : undefined}
        className={
          variant === "editor"
            ? isCurrent
              ? "rounded-sm bg-[color-mix(in_srgb,var(--accent)_55%,transparent)] text-transparent ring-2 ring-[var(--warn)]"
              : "rounded-sm bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] text-transparent"
            : isCurrent
              ? "rounded-sm bg-[var(--accent)] px-0.5 font-semibold text-[var(--on-accent)] ring-2 ring-[var(--warn)]"
              : "rounded-sm bg-[color-mix(in_srgb,var(--accent)_28%,transparent)] px-0.5 text-[var(--text)]"
        }
      >
        {text.slice(at, at + keyword.length)}
      </mark>,
    );
    from = at + keyword.length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out.length > 0 ? out : [text];
}

function FileDetail({
  path,
  file,
  highlight,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbGroup,
  initialScroll,
  onScrollChange,
  onDeleted,
}: {
  path: string;
  file: MemFile | undefined;
  highlight: { keyword: string; line: number } | null;
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbGroup: (group: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
  onDeleted: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["file", path],
    queryFn: () => api.readFile({ path }),
    // Hot update: while this page is open its content is never
    // refetched under the user (no interval/focus/broadcast); leaving
    // and returning remounts and fetches fresh in the background,
    // cached text shown meanwhile.
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // File detail ALWAYS opens in preview — including arriving from a
  // search hit. Edit is entered only by pressing 编辑.
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  draftRef.current = draft;
  const [confirmingExit, setConfirmingExit] = useState(false);
  // Navigation requested while dirty (breadcrumb/home/group/
  // in-file link): held until the discard confirmation, instead
  // of unmounting the editor and silently losing the draft.
  const pendingExitRef = useRef<(() => void) | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [savedMsg, setSavedMsg] = useState("");
  // AI edited this file while it is open: hot-merged content arrives via
  // the file cache. Preview just re-renders in place; editing with
  // unsaved changes keeps the draft and shows a conflict prompt instead
  // of overwriting (conflict = the AI's latest content).
  const [conflict, setConflict] = useState<string | null>(null);
  const baseContentRef = useRef<string | null>(null);
  const ownSaveRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Preview and editor keep separate positions; neither overwrites
  // the other (the edit container is overflow-hidden, its scrollTop
  // collapses to 0 and must never be reported as the preview place).
  const previewScroll = useRef(initialScroll);
  const editScroll = useRef(0);
  const restoringScroll = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const backdropInnerRef = useRef<HTMLDivElement>(null);
  const hitRefs = useRef<Array<HTMLElement | null>>([]);
  // Search hits highlight in BOTH states without changing state:
  // preview marks occurrences inside the rendered Markdown, edit
  // marks them on a backdrop layer behind the textarea. The 命中高亮
  // toggle only shows/hides marks; it never switches preview/edit.
  // 上一处/下一处 cycle through every occurrence (wrapping at both
  // ends) in either state, and switching state keeps currentHit.
  const [showHighlight, setShowHighlight] = useState(!!highlight);
  // Large-file lazy preview: render the first chunk, expand on demand
  // (full text is already loaded for editing/search; this keeps the
  // phone DOM light). Highlight view always shows the full text.
  const PREVIEW_CHUNK = 60_000;
  const [previewChars, setPreviewChars] = useState(PREVIEW_CHUNK);
  useEffect(() => {
    setPreviewChars(PREVIEW_CHUNK);
  }, [path]);
  const [currentHit, setCurrentHit] = useState(0);
  const hitInitKey = useRef("");
  useEffect(() => {
    // A (new) search hit arriving on this file turns marks on in
    // place; mode (preview/edit) is deliberately not touched.
    if (highlight) setShowHighlight(true);
    hitRefs.current = [];
  }, [path, highlight?.keyword, highlight?.line]);

  // Restore only once content has rendered (restoring into the
  // still-empty container clamps to 0 and the scroll event would
  // overwrite this file's saved place). Hot updates afterwards do
  // not re-restore, so the reading position never jumps.
  const previewRestored = useRef(false);
  useEffect(() => {
    if (previewRestored.current || !query.data || query.data.error) return;
    previewRestored.current = true;
    restoringScroll.current = true;
    requestAnimationFrame(() => {
      if (scrollRef.current && mode === "preview")
        scrollRef.current.scrollTop = previewScroll.current;
      restoringScroll.current = false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data]);

  const save = useMutation({
    mutationFn: (content: string) => api.saveFile({ path, content }),
    onSuccess: (result, content) => {
      if (!result.ok) {
        setSaveError(result.error || "保存失败。");
        return;
      }
      ownSaveRef.current = content;
      const msg = result.note
        ? `${path} ${result.note}`
        : `已保存 ${path}（${fmtSize(result.sizeBytes)}）${result.backupPath ? `，原文件备份在 ${result.backupPath}` : ""}。`;
      // In-place update only — never refetch (that reloaded
      // the whole page): patch the file cache with the saved content
      // and the overview cache with new meta + the fresh backup, and
      // keep the detail scroll position where the user was reading.
      const keepScroll = scrollRef.current?.scrollTop ?? 0;
      queryClient.setQueryData<ApiResponse<typeof api, "readFile">>(
        ["file", path],
        (old) =>
          old
            ? {
                ...old,
                content,
                sizeBytes: result.sizeBytes,
                modifiedAt: result.modifiedAt || old.modifiedAt,
                totalChars: content.length,
                hasMore: false,
                error: "",
              }
            : old,
      );
      queryClient.setQueryData<Overview>(["overview"], (old) => {
        if (!old) return old;
        const backups =
          result.backupName && !old.backups.some((b) => b.name === result.backupName)
            ? [
                {
                  name: result.backupName,
                  sizeBytes: result.backupSizeBytes,
                  modifiedAt: result.backupModifiedAt,
                  sourcePath: path,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.map((f) =>
            f.path === path
              ? {
                  ...f,
                  sizeBytes: result.sizeBytes,
                  chars: codePointLength(content),
                  modifiedAt: result.modifiedAt || f.modifiedAt,
                  contentHash: "",
                }
              : f,
          ),
          memoryChars: path === "~/MEMORY.md" ? codePointLength(content) : old.memoryChars,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: result.writeQueue,
        };
      });
      setConflict(null);
      setSaveError("");
      setConfirmingExit(false);
      pendingExitRef.current = null;
      if (draftRef.current !== null && draftRef.current !== content) {
        // Edited again while this save was in flight: the newer
        // draft is unsaved work — stay in edit mode with it,
        // only the saved baseline moved underneath.
        setSavedMsg(`${msg}保存期间又有新的修改，仍未保存。`);
        return;
      }
      setSavedMsg(msg);
      setDraft(null);
      setMode("preview");
      requestAnimationFrame(() => {
        if (highlight && showHighlight) {
          hitRefs.current[clampedHit]?.scrollIntoView({ block: "center" });
        } else if (scrollRef.current) {
          scrollRef.current.scrollTop = keepScroll;
        }
      });
    },
    onError: (e) => {
      setSaveError(e instanceof Error ? e.message : "保存失败，请重试。");
    },
  });

  const deleteFile = useMutation({
    mutationFn: () => api.deleteFile({ path }),
    onSuccess: (result) => {
      setConfirmingDelete(false);
      if (!result.ok) {
        setDeleteError(result.error || "删除失败，原文件未动。");
        return;
      }
      // Patch the overview in place (file gone, backup registered,
      // counts adjusted), drop the file cache, return to the list —
      // category/search/scroll preserved by the parent, no reload.
      queryClient.setQueryData<Overview>(["overview"], (old) => {
        if (!old) return old;
        const backups =
          result.backupName && !old.backups.some((b) => b.name === result.backupName)
            ? [
                {
                  name: result.backupName,
                  sizeBytes: result.backupSizeBytes,
                  modifiedAt: result.backupModifiedAt,
                  sourcePath: path,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.filter((f) => f.path !== path),
          memoryChars: path === "~/MEMORY.md" ? 0 : old.memoryChars,
          topicCount: /^~\/memory\/topics\//.test(path)
            ? Math.max(0, old.topicCount - 1)
            : old.topicCount,
          dailyCount: /^~\/memory\/\d{4}-\d{2}-\d{2}\.md$/.test(path)
            ? Math.max(0, old.dailyCount - 1)
            : old.dailyCount,
          peopleCount:
            /^~\/memory\/people\//.test(path) && !path.endsWith("/INDEX.md")
              ? Math.max(0, old.peopleCount - 1)
              : old.peopleCount,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          whitelistCount: Math.max(0, old.whitelistCount - result.prunedWhitelist),
          writeQueue: result.writeQueue,
        };
      });
      queryClient.removeQueries({ queryKey: ["file", path] });
      onDeleted(
        `${path} ${result.note || "已删除。"}${result.prunedWhitelist > 0 ? `该文件的失效白名单记录已清理 ${result.prunedWhitelist} 条。` : ""}`,
      );
    },
    onError: (e) => {
      setConfirmingDelete(false);
      setDeleteError(e instanceof Error ? e.message : "删除失败，原文件未动。");
    },
  });

  const content = draft ?? query.data?.content ?? "";
  const dirty = draft !== null && draft !== (query.data?.content ?? "");

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // Hot merge of AI edits: when the cached content changes under this
  // open page (snapshot version poll patched it), preview re-renders in
  // place; editing without local changes follows the latest content;
  // editing WITH unsaved changes keeps the draft untouched and prompts
  // a conflict instead of overwriting either side.
  useEffect(() => {
    const next = query.data?.content;
    if (next === undefined) return;
    const prev = baseContentRef.current;
    baseContentRef.current = next;
    if (prev === null || prev === next) return;
    if (isOwnSaveEcho(next, ownSaveRef.current)) {
      ownSaveRef.current = null;
      return;
    }
    // Not our echo: an external change arriving in the same
    // batch as our save patch must still prompt, not be
    // swallowed by the own-save flag.
    ownSaveRef.current = null;
    if (mode === "edit" && draft !== null && draft !== prev && draft !== next) {
      setConflict(next);
    } else if (mode === "edit" && draft !== null && draft === prev) {
      setDraft(null);
      setSavedMsg("内容已热更新：AI 修改了这个文件，已原地合并（未刷新页面）。");
    } else if (mode === "preview") {
      setSavedMsg("内容已热更新：AI 修改了这个文件，已原地合并（未刷新页面）。");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data?.content]);
  const readonly = query.data?.readonly ?? file?.readonly ?? false;
  const isMarkdown = path.endsWith(".md");

  // Every occurrence of the search keyword in the current text (the draft
  // while editing, so counts stay truthful as the user types).
  const hits = useMemo(
    () => (highlight ? findOccurrences(content, highlight.keyword) : []),
    [content, highlight],
  );
  const clampedHit =
    hits.length === 0 ? 0 : Math.min(currentHit, hits.length - 1);
  const currentOccurrence = hits[clampedHit];

  const registerHitRef = useCallback(
    (index: number, el: HTMLElement | null) => {
      hitRefs.current[index] = el;
    },
    [],
  );
  const mdHighlight = useMemo(
    () =>
      highlight && showHighlight
        ? { keyword: highlight.keyword, currentHit: clampedHit, registerHitRef }
        : null,
    [highlight, showHighlight, clampedHit, registerHitRef],
  );
  // Editor backdrop marks (recomputed as the draft changes).
  const editorMarks = useMemo(
    () =>
      highlight && showHighlight && mode === "edit"
        ? markOccurrences(content, highlight.keyword, clampedHit, "editor")
        : null,
    [highlight, showHighlight, mode, content, clampedHit],
  );
  const syncBackdrop = () => {
    const ta = textareaRef.current;
    const inner = backdropInnerRef.current;
    if (ta && inner) {
      inner.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    }
  };
  // Land on the occurrence the search pointed at (first hit on/after
  // its line), once per file+keyword+line, when content arrives.
  useEffect(() => {
    if (!highlight || !query.data || query.data.error) return;
    const key = `${path}|${highlight.keyword}|${highlight.line}`;
    if (hitInitKey.current === key) return;
    hitInitKey.current = key;
    const occs = findOccurrences(query.data.content, highlight.keyword);
    const at = occs.findIndex((o) => o.line >= highlight.line);
    setCurrentHit(at === -1 ? 0 : at);
  }, [path, highlight, query.data]);
  const scrollToHit = (index: number) => {
    hitRefs.current[index]?.scrollIntoView({ block: "center" });
  };
  // Preview: keep the current occurrence centred whenever it changes,
  // marks toggle on, state switches back to preview, or content loads.
  const contentLoaded = !!query.data && !query.data.error;
  useEffect(() => {
    if (mode !== "preview" || !showHighlight || !highlight || !contentLoaded)
      return;
    const t = setTimeout(() => scrollToHit(clampedHit), 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, showHighlight, highlight, contentLoaded, clampedHit]);

  /** Editor jump: focus the textarea, select the occurrence text and
      scroll it to the middle of the editor. The offset is measured with
      a mirror element that copies the textarea's exact font, padding,
      border and width, so soft-wrapped long lines and padding are
      accounted for — (line-1)*lineHeight alone drifts badly once lines
      wrap, which was the reported 上一处/下一处偏差. */
  const jumpInEditor = (index: number) => {
    const occ = hits[index];
    const ta = textareaRef.current;
    if (!occ || !highlight || !ta) return;
    const cs = getComputedStyle(ta);
    const lineHeight = parseFloat(cs.lineHeight) || 20;
    const mirror = document.createElement("div");
    mirror.setAttribute("aria-hidden", "true");
    mirror.style.cssText = [
      "position:absolute",
      "visibility:hidden",
      "top:0",
      "left:-99999px",
      "box-sizing:border-box",
      `width:${ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`,
      `padding:${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
      `border:${cs.borderTopWidth} solid transparent`,
      `font:${cs.fontStyle} ${cs.fontVariant} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`,
      `letter-spacing:${cs.letterSpacing}`,
      "white-space:pre-wrap",
      "overflow-wrap:break-word",
      "word-break:normal",
    ].join(";");
    mirror.textContent = content.slice(0, occ.offset);
    const marker = document.createElement("span");
    marker.textContent = content.slice(
      occ.offset,
      occ.offset + highlight.keyword.length,
    );
    mirror.appendChild(marker);
    document.body.appendChild(mirror);
    const markerTop = marker.offsetTop;
    document.body.removeChild(mirror);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(occ.offset, occ.offset + highlight.keyword.length);
    // Selection makes some browsers auto-scroll to the caret; set the
    // measured position after it, and once more next frame.
    const target = Math.max(0, markerTop - ta.clientHeight / 2 + lineHeight / 2);
    ta.scrollTop = target;
    syncBackdrop();
    requestAnimationFrame(() => {
      ta.scrollTop = target;
      syncBackdrop();
    });
  };

  /** 上一处/下一处 with wrap-around, in whichever state the user is
      in: preview scrolls the mark into centre, edit selects the
      occurrence. It never switches preview/edit. */
  const goToHit = (delta: 1 | -1) => {
    if (!highlight || hits.length === 0) return;
    const next =
      (clampedHit + delta + hits.length) % hits.length;
    setCurrentHit(next);
    setShowHighlight(true);
    if (mode === "edit") {
      setTimeout(() => jumpInEditor(next), 30);
    } else {
      // The effect above scrolls on index change; scroll directly too
      // in case the index wrapped to the same value (single hit).
      setTimeout(() => scrollToHit(next), 80);
    }
  };

  // Enter = 下一处, Shift+Enter = 上一处. Never intercept while editing
  // or typing in any field, and not while a confirm dialog is open.
  useEffect(() => {
    if (!highlight || hits.length === 0 || mode !== "preview") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable='true']")
      )
        return;
      if (confirmingExit) return;
      e.preventDefault();
      goToHit(e.shiftKey ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  /** 进入编辑：保留命中高亮与当前命中位置（定位到同一处）。 */
  const enterEdit = () => {
    if (scrollRef.current) previewScroll.current = scrollRef.current.scrollTop;
    setMode("edit");
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.scrollTop = editScroll.current;
        syncBackdrop();
      }
    });
    setSavedMsg("");
    if (highlight && hits.length > 0) {
      setShowHighlight(true);
      setTimeout(() => jumpInEditor(clampedHit), 60);
    }
  };
  /** 退出编辑回到预览；有未保存修改时先弹确认，确认后丢弃修改。
      回到预览后仍停在当前命中处。 */
  const backToPreview = () => {
    setDraft(null);
    setConflict(null);
    setSaveError("");
    if (textareaRef.current) editScroll.current = textareaRef.current.scrollTop;
    setMode("preview");
    restoringScroll.current = true;
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = previewScroll.current;
      restoringScroll.current = false;
    });
    if (highlight && showHighlight && hits.length > 0) {
      setTimeout(() => scrollToHit(clampedHit), 80);
    }
  };
  const exitEdit = () => {
    if (dirty) {
      pendingExitRef.current = null;
      setConfirmingExit(true);
      return;
    }
    backToPreview();
  };
  /** Every leave-this-file navigation goes through here: dirty
   * drafts get the same discard confirmation as 退出编辑. */
  const guardNavigate = (action: () => void) => {
    if (dirty) {
      pendingExitRef.current = action;
      setConfirmingExit(true);
      return;
    }
    action();
  };
  const confirmExit = () => {
    setConfirmingExit(false);
    const pending = pendingExitRef.current;
    pendingExitRef.current = null;
    if (pending) {
      setDraft(null);
      pending();
      return;
    }
    backToPreview();
  };
  const cancelExit = () => {
    pendingExitRef.current = null;
    setConfirmingExit(false);
  };

  // Lazy preview chunk, expanded far enough to include the current
  // hit so prev/next always has a rendered mark to land on.
  const previewContent = query.data?.content ?? "";
  const effectivePreviewChars =
    highlight && currentOccurrence
      ? Math.min(
          previewContent.length,
          Math.max(
            previewChars,
            currentOccurrence.offset + highlight.keyword.length + 4000,
          ),
        )
      : previewChars;

  const crumbs = [
    { label: "记忆文件", onClick: () => guardNavigate(onHome) },
    ...(file
      ? [{ label: file.group, onClick: () => guardNavigate(() => onCrumbGroup(file.group)) }]
      : []),
    { label: fileName(path) },
  ];

  return (
    <section aria-label={`文件详情 ${path}`} className="flex min-h-0 flex-1 flex-col">
      {/* Fixed header: breadcrumb + meta + tabs never scroll away. */}
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <DetailBreadcrumb crumbs={crumbs} onBack={() => guardNavigate(onBack)} backLabel={backLabel} onHome={() => guardNavigate(onHome)} />
          </div>
          {/* 面包屑行最右侧：命中高亮开关预览/编辑两态都在（只显隐
              标记、不切状态）；预览显示「编辑」，编辑显示「保存」+
              「退出」。只读文件不显示编辑按钮。 */}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {highlight && (
              <button
                type="button"
                aria-pressed={showHighlight}
                onClick={() => setShowHighlight((v) => !v)}
                className={showHighlight ? BTN_PRIMARY : BTN_GHOST}
              >
                命中高亮
              </button>
            )}
            {mode === "preview" ? (
              <>
                {!readonly && !file?.truncated && (
                  <button
                    type="button"
                    disabled={!query.data || !!query.data.error}
                    onClick={enterEdit}
                    className={BTN_PRIMARY}
                  >
                    编辑
                  </button>
                )}
                <button
                  type="button"
                  disabled={deleteFile.isPending}
                  onClick={() => {
                    setDeleteError("");
                    setConfirmingDelete(true);
                  }}
                  aria-label={`删除文件 ${path}`}
                  className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
                >
                  删除
                </button>
              </>
            ) : (
              <>
                {dirty && (
                  <span className="text-xs text-[var(--warn)]">未保存</span>
                )}
                <button
                  type="button"
                  disabled={!dirty || save.isPending}
                  onClick={() => save.mutate(content)}
                  className={`${BTN_PRIMARY} disabled:opacity-40`}
                >
                  {save.isPending ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  disabled={save.isPending}
                  onClick={exitEdit}
                  className={BTN_GHOST}
                >
                  退出
                </button>
                <button
                  type="button"
                  disabled={save.isPending || deleteFile.isPending}
                  onClick={() => {
                    setDeleteError("");
                    setConfirmingDelete(true);
                  }}
                  aria-label={`删除文件 ${path}`}
                  className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
                >
                  删除
                </button>
              </>
            )}
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <Tip
              label={fileName(path)}
              text={
                path.endsWith("MEMORY.md") && !path.includes(".hermes")
                  ? "MEMORY.md 只应放路由索引（什么场景引用什么记忆文件），正文写进对应主题文件，避免索引膨胀、自相矛盾。编辑保存前自动备份到记忆备份目录。"
                  : path.includes("system_prompt.md")
                    ? `system_prompt.md 是系统基础提示词快照、不是用户记忆正文，也不在 MEMORY.md 路由里。${OVERWRITE_NOTE}编辑保存前自动备份。`
                    : file?.group === HERMES_GROUP
                      ? HERMES_NOTE
                      : `预览与编辑这个文件：保存前原文件自动备份到记忆备份目录，可在「记忆备份」里恢复。系统/派生/后台生成类文件${OVERWRITE_NOTE}`
              }
              mobileNote="none"
              bare
            >
              <h2 className="font-serif-cn break-all text-base font-semibold md:text-lg">{fileName(path)}</h2>
            </Tip>
          {readonly && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
              只读
            </span>
          )}
          <span className="text-xs text-[var(--dim)]">
            {fmtSize(query.data?.sizeBytes ?? file?.sizeBytes ?? 0)}
            {file && file.chars > 0 && ` · ${file.chars} 字`}
            {(query.data?.modifiedAt || file?.modifiedAt) &&
              ` · 修改于 ${fmtShanghaiTime(query.data?.modifiedAt || file?.modifiedAt || "")}`}
            {` · ${readonly ? "只读" : "可编辑"}`}
          </span>
        </div>
        {highlight && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              role="status"
              aria-live="polite"
              className="nav-wrap-text min-w-0 text-[13px] text-[var(--dim)]"
            >
              正文命中「{highlight.keyword}」
              {hits.length > 0 && currentOccurrence
                ? ` · 第 ${clampedHit + 1} / 共 ${hits.length} 处 · 第 ${currentOccurrence.line} 行`
                : " · 共 0 处"}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={hits.length === 0}
                onClick={() => goToHit(-1)}
                aria-label={`上一处命中「${highlight.keyword}」`}
                className={`${BTN_GHOST_SM} min-h-11 disabled:opacity-40 md:min-h-0`}
              >
                上一处
              </button>
              <button
                type="button"
                disabled={hits.length === 0}
                onClick={() => goToHit(1)}
                aria-label={`下一处命中「${highlight.keyword}」`}
                className={`${BTN_GHOST_SM} min-h-11 disabled:opacity-40 md:min-h-0`}
              >
                下一处
              </button>
            </span>
            {mode === "preview" && hits.length > 0 && (
              <span className="hidden text-[11px] text-[var(--dim)] md:inline">
                Enter 下一处 · Shift+Enter 上一处
              </span>
            )}
          </div>
        )}
        <p
          className={`mt-0.5 truncate text-[13px] text-[var(--dim)] ${mode === "edit" ? "hidden md:block" : ""}`}
          title={file?.scene ? `${path} · ${file.scene}` : path}
        >
          <span className="font-path">{path}</span>
          {file?.scene && <span> · {file.scene}</span>}
        </p>
        {file?.truncated && (
          <p className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] text-[var(--warn)]">
            这个文件太大，空间快照只带入了部分内容，为免保存时丢失其余部分，这里不能编辑；请让 Muse 在本机直接修改。
          </p>
        )}
        {conflict !== null && (
          <div
            role="alert"
            className="mt-1.5 rounded-md border border-[var(--warn)] bg-[var(--surface-alt)] px-3 py-2 text-sm"
          >
            <p>
              AI 刚修改了这个文件并已热合并到空间，但你正在编辑且有未保存修改——你的草稿未被覆盖。
              「保留我的编辑」保存后将以你的版本落盘；「载入最新内容」丢弃草稿、改用 AI 的最新版本继续编辑。
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setConflict(null)}
                className={BTN_PRIMARY}
              >
                保留我的编辑
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                  setConflict(null);
                  setSavedMsg("已载入 AI 的最新内容，可继续编辑。");
                }}
                className={BTN_GHOST}
              >
                载入最新内容
              </button>
            </div>
            <details className="mt-2">
              <summary className="cursor-pointer text-[13px] text-[var(--dim)]">
                查看 AI 最新内容
              </summary>
              <pre className="scroll-thin mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--surface)] px-2 py-1.5 text-[13px]">
                {conflict.slice(0, 4000)}
                {conflict.length > 4000 ? "\n…（已截断显示）" : ""}
              </pre>
            </details>
          </div>
        )}
        {savedMsg && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {savedMsg}
          </p>
        )}
        {deleteError && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {deleteError}
          </p>
        )}
        {saveError && mode === "edit" && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {saveError}
          </p>
        )}
      </div>

      {/* Scroll container below the breadcrumb header. */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          if (mode !== "preview" || restoringScroll.current) return;
          previewScroll.current = e.currentTarget.scrollTop;
          onScrollChange(e.currentTarget.scrollTop);
        }}
        className={`scroll-thin min-h-0 flex-1 ${
          mode === "edit" ? "flex flex-col overflow-hidden py-2" : "overflow-y-auto py-3"
        }`}
      >
        {query.isPending && <p className="text-[var(--dim)]">正在打开…</p>}
        {query.data?.error && (
          <p role="alert" className="text-[var(--accent)]">
            {query.data.error}
          </p>
        )}
        {query.data && !query.data.error && mode === "preview" ? (
          <div className={`${CARD} px-3 py-3`}>
            {isMarkdown ? (
              <Markdown
                text={previewContent.slice(0, effectivePreviewChars)}
                resolvePath={resolvePath}
                onOpenPath={(p) => guardNavigate(() => onOpenPath(p))}
                highlight={mdHighlight}
              />
            ) : (
              <pre className="font-path overflow-x-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed [overflow-wrap:anywhere]">
                {highlight && showHighlight
                  ? markOccurrences(
                      previewContent.slice(0, effectivePreviewChars),
                      highlight.keyword,
                      clampedHit,
                      "preview",
                      registerHitRef,
                    )
                  : previewContent.slice(0, effectivePreviewChars)}
              </pre>
            )}
            {previewContent.length > effectivePreviewChars && (
              <button
                type="button"
                aria-label="加载更多文件内容"
                onClick={() => setPreviewChars((n) => n + PREVIEW_CHUNK)}
                className={`${BTN_GHOST} mt-2 w-full`}
              >
                加载更多（已显示 {effectivePreviewChars.toLocaleString()} / {previewContent.length.toLocaleString()} 字）
              </button>
            )}
          </div>
        ) : null}
        {query.data && !query.data.error && mode === "edit" && !readonly && (
          <div className="relative min-h-0 flex-1 rounded-md bg-[var(--surface)]">
            {editorMarks && (
              <div
                aria-hidden="true"
                className="font-path pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words rounded-md border border-transparent px-3 py-3 text-base leading-relaxed text-transparent [overflow-wrap:break-word] md:text-[13px]"
              >
                <div ref={backdropInnerRef} className="will-change-transform">
                  {editorMarks}
                  {"\n "}
                </div>
              </div>
            )}
            <textarea
              ref={textareaRef}
              aria-label={`编辑 ${path}`}
              {...FIELDS.saveFile.content}
              value={content}
              onChange={(e) => {
                setDraft(e.target.value);
                setSavedMsg("");
              }}
              onScroll={() => {
                if (textareaRef.current)
                  editScroll.current = textareaRef.current.scrollTop;
                syncBackdrop();
              }}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="font-path scroll-thin absolute inset-0 h-full w-full resize-none overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--border)] bg-transparent px-3 py-3 text-base leading-relaxed caret-[var(--accent)] selection:bg-[color-mix(in_srgb,var(--accent)_35%,transparent)] [overflow-wrap:break-word] md:text-[13px]"
            />
          </div>
        )}
      </div>

      <div aria-hidden="true" className="pb-safe shrink-0" />

      {/* 退出编辑且有未保存修改时的确认弹窗 */}
      {confirmingExit && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
          onClick={cancelExit}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="确认退出编辑"
            className="flex max-h-[85dvh] w-full max-w-sm flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-4 shadow-xl sm:rounded-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="shrink-0 text-base md:text-sm">有未保存修改，确认退出？</p>
            <p className="scroll-thin mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain text-[13px] text-[var(--dim)]">
              退出后本次修改会被丢弃，文件保持原样。
            </p>
            <div className="mt-4 flex shrink-0 items-center justify-end gap-2">
              <button
                type="button"
                onClick={cancelExit}
                className={`${BTN_GHOST} flex-1 sm:flex-none`}
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmExit}
                className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
              >
                确认退出
              </button>
            </div>
            <div aria-hidden="true" className="pb-safe" />
          </div>
        </div>
      )}

      {/* 删除文件二次确认：入写队列统一落盘，先备份可恢复 */}
      {confirmingDelete && (
        <ConfirmDialog
          title={`删除文件 ${fileName(path)}？`}
          body={`将删除 ${path}。文件立即从空间移除，真实删除入写队列、离开空间时统一落盘：落盘时先把原文件备份到 ~/workspace/memory-tools/backups/ 再删除并回读验证；备份可在「记忆备份」里恢复到原路径。${mode === "edit" && dirty ? "当前有未保存修改，删除后修改一并丢弃。" : ""}${path === "~/MEMORY.md" ? "注意：这是 MEMORY.md 路由索引，删除后记忆路由会失效，审计会告警。" : "若 MEMORY.md 路由或其他文件引用了它，引用会失效、审计可能告警。"}`}
          confirmLabel="确认删除"
          busy={deleteFile.isPending}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => deleteFile.mutate()}
        />
      )}
    </section>
  );
}


/* ---------------- 关于：方案仓库版本与更新 ----------------
   收在方案内置管理区。只比对本地与远端是否不同：检查更新唤醒
   Muse 跑 check_update.py 回写状态；不同即显示有更新，并提供
   「复制更新提示词」按钮，引导用户去主聊天粘贴发送——空间不
   自动派发更新到主聊天执行。提示词要求 Muse 先展示变更清单
   等用户确认，确认后才备份、拉取/合并增量部署（保本地改动、
   不动记忆数据）、部署后验证汇报。空间内不拉取、不部署。 */

type About = ApiResponse<typeof api, "getAbout">;

function AboutPanel({
  initialScroll,
  onScrollChange,
}: {
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["about"],
    queryFn: () => api.getAbout({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (q) =>
      q.state.data?.status === "checking" ? 6000 : false,
  });
  const about: About | undefined = query.data;

  // 记忆证据卡片开关：app_state 持久化（默认开=汇报附导航卡片），变更经
  // 写队列同步到本机 ~/workspace/memory-tools/evidence-card.json；
  // writeQueue 状态随返回原地更新，待落盘/失败在顶部队列状态可见。
  const evidenceQuery = useQuery({
    queryKey: ["evidence-card-setting"],
    queryFn: () => api.getEvidenceCardSetting({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (q) =>
      q.state.data?.pendingStatus === "pending" ||
      q.state.data?.pendingStatus === "flushing"
        ? 6000
        : false,
  });
  const evidenceEnabled =
    evidenceQuery.data?.desiredEnabled ?? evidenceQuery.data?.enabled ?? true;
  const evidenceStatus = evidenceQuery.data?.pendingStatus ?? "";
  // Corrupt desired state (ok=false + unconfirmed + error) is
  // repairable by an explicit toggle/retry; only a genuine read
  // failure / non-owner response is unknown-and-disabled.
  const evidenceUnknown =
    evidenceQuery.isError ||
    (evidenceQuery.data?.ok === false &&
      evidenceQuery.data?.pendingStatus !== "unconfirmed");
  const evidenceChip = evidenceQuery.isPending
    ? "正在读取…"
    : evidenceUnknown
      ? "读取失败，状态未知"
      : evidenceStatus === "pending" || evidenceStatus === "flushing"
        ? `期望：${evidenceEnabled ? "开" : "关"}（待落盘，落盘后生效）`
        : evidenceStatus === "failed"
          ? `期望：${evidenceEnabled ? "开" : "关"}（落盘失败，未生效）`
          : evidenceStatus === "enqueue-failed"
            ? `期望：${evidenceEnabled ? "开" : "关"}（入队失败，未生效）`
            : evidenceStatus === "unconfirmed"
              ? `期望：${evidenceEnabled ? "开" : "关"}（未确认是否生效）`
              : `期望：${evidenceEnabled ? "开（附导航卡片）" : "关（一行简版）"}（已生效）`;
  const evidenceRetryable =
    !evidenceUnknown &&
    (evidenceStatus === "failed" ||
      evidenceStatus === "enqueue-failed" ||
      evidenceStatus === "unconfirmed");
  const evidenceToggle = useMutation({
    mutationFn: (enabled: boolean) => api.setEvidenceCardSetting({ enabled }),
    onSuccess: (r) => {
      queryClient.setQueryData(["evidence-card-setting"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      setError(r.ok ? "" : r.error || "证据卡片开关同步失败。");
      setNotice(
        r.ok
          ? r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `记忆证据卡片期望：${r.desiredEnabled ? "开" : "关"}（待落盘，落盘后生效），同步到本机 evidence-card.json 已入写队列，离开空间时统一落盘。`
            : r.pendingFlush
              ? `记忆证据卡片期望：${r.desiredEnabled ? "开" : "关"}（${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，未生效），可点「重试同步」。`
              : `记忆证据卡片期望：${r.desiredEnabled ? "开（附导航卡片）" : "关（一行简版证据）"}，已生效。`
          : "",
      );
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "证据卡片开关设置失败，请重试。"),
  });

  // 夸奖记忆开关：app_state 持久化（默认关=不记录夸奖），变更经写队列
  // 同步到本机 ~/workspace/memory-tools/praise-memory.json；开启后用户
  // 明确夸奖时记录被夸内容。writeQueue 状态随返回原地更新。
  // Poll cap is per pending cycle (5 min, praisePoll.ts): the
  // baseline resets when a new pending cycle starts — including
  // a retry click after sitting in failed past the cap, where
  // enabled does not change — and on every toggle/retry mutate.
  const praisePoll = useRef(newPraisePollState());
  const praiseQuery = useQuery({
    queryKey: ["praise-memory-setting"],
    queryFn: () => api.getPraiseMemorySetting({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Poll only while the desired op is actively landing
    // (pending/flushing), capped so a stranded op cannot poll
    // forever; failed/enqueue-failed/unconfirmed wait for the
    // owner's retry instead of spinning every 6s.
    refetchInterval: (q) =>
      praisePollInterval(
        praisePoll.current,
        q.state.data?.pendingStatus,
        Date.now(),
      ),
  });
  // Desired state only: until the praise op lands in the home file
  // the old file governs, so the UI never shows a bare 当前：开/关.
  const praiseEnabled =
    praiseQuery.data?.desiredEnabled ?? praiseQuery.data?.enabled ?? false;
  useEffect(() => {
    praisePollObserve(
      praisePoll.current,
      praiseQuery.data?.pendingStatus ?? "",
      praiseEnabled,
      Date.now(),
    );
  }, [praiseQuery.data?.pendingStatus, praiseQuery.dataUpdatedAt, praiseEnabled]);
  const praiseStatus = praiseQuery.data?.pendingStatus ?? "";
  // Read failure / ok=false: state is unknown, never 已生效.
  const praiseUnknown =
    praiseQuery.isError ||
    (praiseQuery.data?.ok === false &&
      praiseQuery.data?.pendingStatus !== "unconfirmed");
  const praiseChip = praiseQuery.isPending
    ? "正在读取…"
    : praiseUnknown
      ? "读取失败，状态未知"
      : praiseStatus === "pending" || praiseStatus === "flushing"
        ? `期望：${praiseEnabled ? "开" : "关"}（待落盘，落盘后生效）`
        : praiseStatus === "failed"
          ? `期望：${praiseEnabled ? "开" : "关"}（落盘失败，未生效）`
          : praiseStatus === "enqueue-failed"
            ? `期望：${praiseEnabled ? "开" : "关"}（入队失败，未生效）`
            : praiseStatus === "unconfirmed"
              ? `期望：${praiseEnabled ? "开" : "关"}（未确认是否生效）`
              : `期望：${praiseEnabled ? "开" : "关"}（已生效）`;
  const praiseRetryable =
    !praiseUnknown &&
    (praiseStatus === "failed" ||
      praiseStatus === "enqueue-failed" ||
      praiseStatus === "unconfirmed");
  const praiseToggle = useMutation({
    mutationFn: (enabled: boolean) => api.setPraiseMemorySetting({ enabled }),
    // Toggle AND retry (same enabled) both start a fresh pending
    // cycle: reset the poll cap before the result lands.
    onMutate: () => praisePollReset(praisePoll.current, Date.now()),
    onSuccess: (r) => {
      queryClient.setQueryData(["praise-memory-setting"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      setError(r.ok ? "" : r.error || "夸奖记忆开关同步失败。");
      setNotice(
        r.ok
          ? r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `夸奖记忆期望：${r.desiredEnabled ? "开" : "关"}（待落盘，落盘后生效），同步到本机 praise-memory.json 已入写队列，离开空间时统一落盘。`
            : r.pendingFlush
              ? `夸奖记忆期望：${r.desiredEnabled ? "开" : "关"}（${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，未生效），可点「重试同步」。`
              : `夸奖记忆期望：${r.desiredEnabled ? "开（明确夸奖时记录被夸内容）" : "关（不记录夸奖）"}，已生效。`
          : "",
      );
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "夸奖记忆开关设置失败，请重试。"),
  });

  const applyAbout = (next: About) => {
    queryClient.setQueryData(["about"], next);
    // Surface the new wake run in 任务记录 without reloading the page.
    backgroundRefreshOverview(queryClient, true);
  };
  const check = useMutation({
    mutationFn: () => api.checkUpdate({}),
    onSuccess: (r) => {
      applyAbout(r.about);
      setError(r.ok ? "" : r.error || "检查更新失败。");
      setNotice(
        r.alreadyRunning
          ? r.status
          : r.ok
            ? "已唤醒 Muse 检查更新（只比对本地与远端是否不同），结果回写后这里自动更新；只检查，不会拉取。"
            : "",
      );
    },
    onError: (e) => setError(e instanceof Error ? e.message : "检查更新失败，请重试。"),
  });
  const maintainer = about?.mode === "maintainer";
  const inconclusive = about?.status === "inconclusive";
  const hasUpdate =
    about?.updateAvailable === true || about?.status === "update-available";
  const busy = check.isPending || about?.status === "checking";
  // 有更新时预取更新提示词全文，复制按钮点击时同步写剪贴板
  // （不经待推送队列、不自动派发，用户自己去主聊天粘贴发送）。
  const promptQuery = useQuery({
    queryKey: [
      "update-prompt",
      about?.localVersion ?? "",
      about?.remoteVersion ?? "",
    ],
    queryFn: () => api.getUpdatePrompt({}),
    enabled: hasUpdate,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const updatePrompt = promptQuery.data?.ok ? promptQuery.data.prompt : "";
  const copyUpdatePrompt = () => {
    if (!updatePrompt) {
      setError(
        promptQuery.data?.error ||
          "更新提示词还没准备好，稍等片刻再点复制；或先点「检查更新」确认状态。",
      );
      return;
    }
    void navigator.clipboard
      ?.writeText(updatePrompt)
      .then(() => {
        setError("");
        setNotice(
          "更新提示词已复制：去主聊天粘贴发送即可。Muse 会先展示变更清单等你确认，确认后才备份并更新，空间不会自动派发。",
        );
      })
      .catch(() =>
        setError("复制失败，请展开下方「查看更新提示词全文」长按/选中手动复制，再粘贴到主聊天。"),
      );
  };

  return (
    <section aria-label="关于" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="关于说明"
          text="本空间由记忆方案 muse-layered-memory 部署。更新只比对本地与远端是否不同：有本地克隆比 HEAD、无克隆（普通默认）比版本戳 ~/workspace/memory-tools/scheme-version.json 的 commit；不同即有更新。有更新时点「复制更新提示词」，再去主聊天粘贴发送：Muse 会先展示变更清单等你确认，确认后才备份、拉取/合并增量部署（保留本地改动、不动记忆数据）、部署后验证汇报并更新版本戳。空间不自动派发更新、空间内不拉取。无网络/查不到远端如实显示无法判定。"
        >
          <h2 className="font-serif-cn text-base font-semibold">关于</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {about ? about.statusText : "正在读取版本状态…"}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        aria-label="关于滚动区"
        className="scroll-thin mt-2 min-h-16 flex-1 overflow-y-auto pb-1 pr-1"
      >
        <div className={`${CARD} px-3 py-3`}>
          {query.isPending || !about ? (
            <p className="text-sm text-[var(--dim)]">正在读取关于信息…</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-serif-cn text-base font-semibold">{about.repo}</span>
                <span
                  className={CHIP}
                  style={{
                    background: "var(--surface-alt)",
                    color:
                      about.status === "up-to-date"
                        ? "var(--ok)"
                        : about.status === "update-available" ||
                            about.status === "failed"
                          ? "var(--accent)"
                          : "var(--warn)",
                  }}
                >
                  {about.statusText}
                </span>
                <span
                  className={CHIP}
                  style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                >
                  {maintainer ? "维护者模式（本地克隆）" : "普通模式（版本戳）"}
                </span>
              </div>
              <dl className="mt-2 space-y-1.5 text-sm">
                {maintainer ? (
                  <>
                    <div>
                      <dt className="inline text-[var(--dim)]">本地克隆：</dt>
                      <dd className="font-path inline break-all text-[13px]">{about.clonePath}</dd>
                    </div>
                    <div>
                      <dt className="inline text-[var(--dim)]">本地版本：</dt>
                      <dd className="font-path inline text-[13px]">
                        {about.localVersion || "未知（尚未检查）"}
                      </dd>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <dt className="inline text-[var(--dim)]">当前版本：</dt>
                      <dd className="inline">
                        {about.schemeCommit || about.localVersion
                          ? `${about.schemeCommit || about.localVersion}${about.schemeDeployedAt ? ` · 部署于 ${about.schemeDeployedAt}` : ""}${about.schemeSource ? ` · 来源 ${about.schemeSource}` : ""}`
                          : "未知（无版本戳，检查更新后显示；主聊天更新将部署远端并建立版本戳）"}
                      </dd>
                    </div>
                    <div>
                      <dt className="inline text-[var(--dim)]">版本戳：</dt>
                      <dd className="font-path inline break-all text-[13px]">{about.schemeVersionFile}</dd>
                    </div>
                  </>
                )}
                <div>
                  <dt className="inline text-[var(--dim)]">远端版本：</dt>
                  <dd className="font-path inline text-[13px]">
                    {about.remoteVersion || "未知（尚未检查或远端不可达）"}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-[var(--dim)]">上次检查：</dt>
                  <dd className="inline">{about.lastCheckedAt || "暂无记录"}</dd>
                </div>
                {maintainer && (
                  <div>
                    <dt className="inline text-[var(--dim)]">检查脚本：</dt>
                    <dd className="font-path inline break-all text-[13px]">{about.checkScript}</dd>
                  </div>
                )}
                <div>
                  <dt className="inline text-[var(--dim)]">每日更新检查钩子：</dt>
                  <dd className="inline">
                    {about.hookEnabled === null
                      ? "状态未知（同步快照后显示）"
                      : about.hookEnabled
                        ? "启用中"
                        : "已停用"}
                    {about.hookLastFormalAt &&
                      ` · 上次正式检查 ${fmtShanghaiTime(about.hookLastFormalAt)}`}
                    {about.hookLastFormalResult && ` · ${about.hookLastFormalResult}`}
                    {about.hookNextFormalAt &&
                      ` · 下次预计 ${fmtShanghaiTime(about.hookNextFormalAt)}`}
                    （启停与触发记录见「定时任务」）
                  </dd>
                </div>
                {about.message && (
                  <div>
                    <dt className="inline text-[var(--dim)]">说明：</dt>
                    <dd className="inline">{about.message}</dd>
                  </div>
                )}
              </dl>
              {hasUpdate && (
                <div
                  role="alert"
                  className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm"
                >
                  <p className="font-medium">有更新</p>
                  <p className="mt-1 leading-relaxed">
                    本地版本{" "}
                    <span className="font-path text-[13px]">{about.localVersion || "未知"}</span>
                    {" · "}远端版本{" "}
                    <span className="font-path text-[13px]">{about.remoteVersion || "未知"}</span>
                    。点下方「复制更新提示词」，去主聊天粘贴发送即可更新：
                    Muse 会先展示变更清单等你确认，确认后才备份、拉取新内容、
                    保留本地改动、增量部署且不动记忆数据，部署后验证汇报。
                    空间不会自动派发更新。
                  </p>
                </div>
              )}
              {inconclusive && (
                <p className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm leading-relaxed">
                  上次检查无法判定（无网络或远端不可达）：「复制更新提示词」已禁用，不能带病操作；方案本体功能不受影响。联网后点「检查更新」重试判定。
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => check.mutate()}
                  aria-label="检查更新"
                  className={`${BTN_PRIMARY} flex-1 sm:flex-none disabled:opacity-50`}
                >
                  {about.status === "checking" || check.isPending ? "检查中…" : "检查更新"}
                </button>
                <button
                  type="button"
                  disabled={busy || inconclusive || !hasUpdate || promptQuery.isPending}
                  onClick={copyUpdatePrompt}
                  aria-label="复制更新提示词"
                  className={`${BTN_GHOST} flex-1 sm:flex-none disabled:opacity-50`}
                >
                  {hasUpdate && promptQuery.isPending
                    ? "提示词准备中…"
                    : "复制更新提示词"}
                </button>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                检查只比对本地与远端是否不同；有更新时点「复制更新提示词」，去主聊天粘贴发送——空间不自动派发更新到主聊天执行。提示词要求 Muse
                先展示变更清单等你确认，确认后才备份本地改动、拉取/合并与增量部署（保证本地修改不变、不覆盖记忆数据），部署后跑测试验证汇报、验证通过才更新版本戳。检查结果同步记录在「任务记录」。
              </p>
              {hasUpdate && updatePrompt && (
                <details className="mt-2 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2">
                  <summary className="cursor-pointer text-sm font-medium">
                    查看更新提示词全文（复制失败时手动复制）
                  </summary>
                  <pre className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed">
                    {updatePrompt}
                  </pre>
                </details>
              )}
              {hasUpdate && promptQuery.data && !promptQuery.data.ok && (
                <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
                  {promptQuery.data.error}
                </p>
              )}
              {hasUpdate && promptQuery.isError && (
                <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
                  更新提示词读取失败，请稍后重试或重新打开「关于」。
                </p>
              )}
            </>
          )}
        </div>
        <div className={`${CARD} mt-2 px-3 py-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <Tip
              label="记忆证据卡片开关说明"
              text="开启（默认）时记忆写改删汇报附一张原生导航卡片，点开直达本对话证据流水文件（~/memory/evidence-<对话>.md，最新证据置顶）；关闭时只给一行简版证据。开关在空间内立即生效并持久保存，同时经写队列同步到本机 ~/workspace/memory-tools/evidence-card.json（离开空间时统一落盘，顶部显示待落盘/落盘失败项数，失败保留重试）。"
            >
              <h3 className="font-serif-cn text-base font-semibold">记忆证据卡片</h3>
            </Tip>
            <span
              className={CHIP}
              role="status"
              style={{
                background: "var(--surface-alt)",
                color: evidenceEnabled ? "var(--ok)" : "var(--dim)",
              }}
            >
              {evidenceChip}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={evidenceEnabled}
              aria-label="记忆证据卡片开关"
              disabled={
                evidenceQuery.isPending ||
                evidenceToggle.isPending ||
                evidenceUnknown
              }
              onClick={() => evidenceToggle.mutate(!evidenceEnabled)}
              className={`${BTN_GHOST} ml-auto disabled:opacity-50`}
            >
              {evidenceToggle.isPending
                ? "保存中…"
                : evidenceEnabled
                  ? "关闭（一行简版）"
                  : "开启（附导航卡片）"}
            </button>
            {evidenceRetryable && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceToggle.isPending}
                onClick={() => evidenceToggle.mutate(evidenceEnabled)}
              >
                重试同步
              </button>
            )}
            {(evidenceStatus === "pending" ||
              evidenceStatus === "flushing") && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceQuery.isFetching}
                onClick={() => void evidenceQuery.refetch()}
              >
                刷新状态
              </button>
            )}
            {evidenceUnknown && !evidenceQuery.isPending && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={evidenceQuery.isFetching}
                onClick={() => void evidenceQuery.refetch()}
              >
                重新读取
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            默认开启。变更同步到本机 ~/workspace/memory-tools/evidence-card.json，走写队列统一落盘；待落盘/落盘失败见顶部队列状态，失败会保留重试。
          </p>
          {(evidenceQuery.data?.error || evidenceQuery.isError) && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
              {evidenceQuery.data?.error || "证据卡片开关读取失败，请重试。"}
            </p>
          )}
        </div>
        <div className={`${CARD} mt-2 px-3 py-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <Tip
              label="夸奖记忆开关说明"
              text="开启后，你明确夸奖时 Muse 会把被夸的内容记录进记忆（夸了什么、哪件事做得好），以后照着这个标准做事；关闭时不记录夸奖。默认关闭。开关先在空间内保存，经写队列落盘到本机 ~/workspace/memory-tools/praise-memory.json 后才对 Muse 生效（离开空间时统一落盘，顶部显示待落盘/落盘失败项数，失败保留重试）。"
            >
              <h3 className="font-serif-cn text-base font-semibold">夸奖记忆</h3>
            </Tip>
            <span
              className={CHIP}
              role="status"
              style={{
                background: "var(--surface-alt)",
                color: praiseEnabled ? "var(--ok)" : "var(--dim)",
              }}
            >
              {praiseChip}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={praiseEnabled}
              aria-label="夸奖记忆开关"
              disabled={praiseQuery.isPending || praiseToggle.isPending || praiseUnknown}
              onClick={() => praiseToggle.mutate(!praiseEnabled)}
              className={`${BTN_GHOST} ml-auto disabled:opacity-50`}
            >
              {praiseToggle.isPending
                ? "保存中…"
                : praiseEnabled
                  ? "关闭（不记录）"
                  : "开启（记录被夸内容）"}
            </button>
            {praiseRetryable && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseToggle.isPending}
                onClick={() => praiseToggle.mutate(praiseEnabled)}
              >
                重试同步
              </button>
            )}
            {(praiseStatus === "pending" || praiseStatus === "flushing") && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseQuery.isFetching}
                onClick={() => {
                  praisePollReset(praisePoll.current, Date.now());
                  void praiseQuery.refetch();
                }}
              >
                刷新状态
              </button>
            )}
            {praiseUnknown && !praiseQuery.isPending && (
              <button
                type="button"
                className={`${BTN_GHOST} disabled:opacity-50`}
                disabled={praiseQuery.isFetching}
                onClick={() => void praiseQuery.refetch()}
              >
                重新读取
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            默认关闭。开启后明确夸奖时记录被夸内容；变更同步到本机 ~/workspace/memory-tools/praise-memory.json，走写队列统一落盘；待落盘/落盘失败见顶部队列状态，失败会保留重试。
          </p>
          {(praiseQuery.data?.error || praiseQuery.isError) && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent)]">
              {praiseQuery.data?.error || "夸奖记忆开关读取失败，请重试。"}
            </p>
          )}
        </div>
        {notice && (
          <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {notice}
          </p>
        )}
        {(error || about?.error) && (
          <p role="alert" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {error || about?.error}
          </p>
        )}
      </div>
    </section>
  );
}

/* ---------------- 定时任务面板与详情 ---------------- */

function HookStatusChips({ hook }: { hook: Hook }) {
  return (
    <>
      <span
        className={CHIP}
        style={{
          background: "var(--surface-alt)",
          color: hook.enabled ? "var(--ok)" : "var(--accent)",
        }}
      >
        {hook.enabled === null ? "状态未知" : hook.enabled ? "启用中" : "已停用"}
      </span>
      {hook.desiredEnabled !== null && (
        <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
          待生效：{hook.desiredEnabled ? "启用" : "停用"}
        </span>
      )}
    </>
  );
}

function HookPanel({
  hooks,
  onOpenHook,
  initialScroll,
  onScrollChange,
}: {
  hooks: Hook[];
  onOpenHook: (id: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const enabledCount = hooks.filter((h) => h.enabled).length;
  const latestFormal = hooks.reduce(
    (max, h) => (parseTimeMs(h.lastFormalAt) > parseTimeMs(max) ? h.lastFormalAt : max),
    "",
  );
  return (
    <section aria-label="定时任务" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2">
        <Tip label="定时任务说明" text={"旁聊清理、架构审计每小时轮询一次（上次自动触发），到正式窗口才真正执行：00:30 / 01:10（Asia/Shanghai），下次预计是下一个正式窗口；快照采集每小时轮询即正式采集一次（下次预计为下一轮轮询，备份维护才在 02:20 后每日一次）；每日仓库更新检查每天首次轮询正式检查一次，只比对本地与远端是否不同（不同即有更新），有更新才唤醒提示、到「关于」复制更新提示词粘贴到主聊天更新，空间不自动派发、空间内不拉取、永不自动拉取。快照采集（每小时）是纯脚本零 AI：采集快照文件、执行备份保留检查（opt-in、默认关闭只报告不删；用户在 retention-config.json 显式启用后才清理：每源留最近 5 份、超 30 天清理、最新永不删；不启用时备份只靠手动删除/清空）与钩子日志轮转（保留最近 500 行），成功静默、失败才唤醒；打开空间或手动同步时增量导入，只传变化文件，不需要 AI 定时任务（refreshMemory 的 auto 模式预留外部定时调用，默认无调用方）。\n待推送检查每分钟纯脚本只读待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳、不含结论原文）：空静默零 AI、不耗性能，有待推送才唤醒主代理领取推送到主聊天，同一批 10 分钟内不重复唤醒；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底；镜像带时间戳，缺失/损坏/超过 24 小时未更新时钩子每天至多唤醒一次主代理自愈同步。\n启停在界面立即原地更新，钩子定义改动入写队列、离开空间时统一批量落盘并回读验证；顶部显示待落盘项数，落盘失败保留队列重试。\n旁聊清理与限制文案扫描共用同一白名单：白名单条目两边都排除，行内「授权」字样不算确认。"}>
          <h2 className="font-serif-cn text-base font-semibold">定时任务</h2>
        </Tip>
        <span className="min-w-0 md:truncate text-xs text-[var(--dim)]" role="status">
          {hooks.length} 个任务 · 启用中 {enabledCount}
          {latestFormal && ` · 最近正式扫描 ${fmtShanghaiTime(latestFormal)}`}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scroll-thin mt-2 grid min-h-0 flex-1 content-start gap-2 overflow-y-auto pr-1 sm:grid-cols-2"
      >
        {hooks.map((h) => (
          <button
            key={h.id}
            type="button"
            onClick={() => onOpenHook(h.id)}
            aria-label={`打开任务详情 ${h.name}`}
            className={`${CARD} px-3 py-3.5 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2.5`}
          >
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-serif-cn text-base font-semibold">{h.name}</span>
              <HookStatusChips hook={h} />
            </span>
            <span className="mt-1 block text-sm text-[var(--dim)]">{h.triggerDesc}</span>
            <span className="mt-1 block text-sm">
              {h.kind === "push" ? "上次唤醒主代理" : "上次正式扫描"}：{fmtShanghaiTime(h.lastFormalAt) || (h.kind === "push" ? "暂无（无待推送时静默）" : "暂无记录")}
              {h.lastFormalResult && <span className="text-[var(--dim)]"> · {h.lastFormalResult}</span>}
            </span>
            <span className="mt-0.5 block text-sm text-[var(--dim)]">
              {h.kind === "push" ? "下次检查约" : "下次预计"}：{fmtShanghaiTime(h.nextFormalAt) || "—（已停用）"}
              {h.kind === "push" && h.lastPollAt && ` · 上次检查 ${fmtShanghaiTime(h.lastPollAt)}（静默零 AI）`}
            </span>
          </button>
        ))}
      </div>
      {hooks.length === 0 && (
        <p className={`mt-2 shrink-0 ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          暂无任务数据，请先同步快照。
        </p>
      )}
    </section>
  );
}

function HookDetail({
  hook,
  runs,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbHooks,
  initialScroll,
  onScrollChange,
  onWakeCleanup,
  onWakeAudit,
}: {
  hook: Hook;
  runs: Run[];
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbHooks: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
  onWakeCleanup: () => void;
  onWakeAudit: () => void;
}) {
  const [notice, setNotice] = useState("");
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const startScroll = useRef(initialScroll);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = startScroll.current;
  }, []);

  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api.setHookDesired({
        hookId: hook.id as
          | "side-chat-memory-daily-cleanup"
          | "memory-architecture-audit"
          | "memory-pending-push-watch"
          | "memory-snapshot-daily"
          | "memory-repo-update-check",
        enabled,
      }),
    onSuccess: (r, enabled) => {
      setNotice(
        r.ok
          ? `「${hook.name}」${r.note}`
          : `启停失败：${r.error || "入队失败，请重试。"}`, 
      );
      // Patch the hook card + queue count in place; no refetch/reload.
      patchOverview(queryClient, (old) => ({
        ...old,
        writeQueue: r.writeQueue,
        hooks: old.hooks.map((h) =>
          h.id === hook.id
            ? r.ok
              ? // Queued, not yet landed: desiredEnabled stays
                // set (待生效 chip) until the flush receipt
                // clears it server-side. Clearing it here
                // presented a pending toggle as effective.
                { ...h, enabled, desiredEnabled: enabled }
              : // Server rolled desired back to its previous
                // value; keep showing that, never the attempted
                // value as a phantom 待生效.
                { ...h, enabled: r.enabled ?? h.enabled }
            : h,
        ),
      }));
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : "操作失败，请重试。"),
  });

  const relatedRuns = runs.filter((r) => r.kind === "toggle" && r.input.startsWith(hook.id));
  const pathButton = (p: string) =>
    resolvePath(p) ? (
      <button
        type="button"
        onClick={() => onOpenPath(resolvePath(p) ?? p)}
        aria-label={`打开 ${p}`}
        className="font-path inline-flex min-h-11 items-center break-all rounded py-1.5 text-left text-[13px] text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
      >
        {p}
      </button>
    ) : (
      <span className="font-path break-all text-[13px]">{p}</span>
    );

  return (
    <section aria-label={`任务详情 ${hook.name}`} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <DetailBreadcrumb
          crumbs={[{ label: "定时任务", onClick: onCrumbHooks }, { label: hook.name }]}
          onBack={onBack}
          backLabel={backLabel}
          onHome={onHome}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
            <Tip
              label={hook.name}
              text={hook.kind === "push" ? `${hook.triggerDesc}。上次自动触发是最近一次每分钟检查（空静默零 AI），上次唤醒是有待推送时唤醒主代理的那次；启停在界面立即原地更新，定义改动入写队列、离开空间时统一落盘；顶部显示待落盘项数。待推送检查仅靠这个脚本钩子，无 AI 定时检查兜底。` : `${hook.triggerDesc}。上次自动触发是每小时轮询的时间，上次正式扫描是真正执行并产出结果的那次；启停在界面立即原地更新，定义改动入写队列、离开空间时统一落盘；顶部显示待落盘项数。`}
              mobileNote="none"
              bare
            >
              <h2 className="font-serif-cn text-lg font-semibold">{hook.name}</h2>
            </Tip>
          <HookStatusChips hook={hook} />
          <div className="flex w-full gap-2 md:ml-auto md:w-auto">
            {(hook.id === "side-chat-memory-daily-cleanup" || hook.id === "memory-architecture-audit") && (
              <button
                type="button"
                onClick={hook.id === "side-chat-memory-daily-cleanup" ? onWakeCleanup : onWakeAudit}
                className={`${BTN_GHOST_SM} flex-1 md:flex-none`}
              >
                {hook.id === "side-chat-memory-daily-cleanup" ? "立即清理扫描" : "立即运行审计"}
              </button>
            )}
            <button
              type="button"
              disabled={toggle.isPending || hook.enabled === null}
              onClick={() => toggle.mutate(!(hook.desiredEnabled ?? hook.enabled))}
              aria-label={`${(hook.desiredEnabled ?? hook.enabled) ? "停用" : "启用"}${hook.name}`}
              className={`${BTN_GHOST_SM} flex-1 md:flex-none`}
            >
              {toggle.isPending
                ? "处理中…"
                : (hook.desiredEnabled ?? hook.enabled)
                  ? "停用"
                  : "启用"}
            </button>
          </div>
        </div>
        {notice && (
          <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-2 text-sm">
            {notice}
          </p>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => onScrollChange(e.currentTarget.scrollTop)}
        className="scroll-thin min-h-0 flex-1 overflow-y-auto py-3"
      >
        <div className={`${CARD} px-3 py-3`}>
          <dl className="space-y-1.5 text-sm">
            <div>
              <dt className="inline text-[var(--dim)]">触发方式：</dt>
              <dd className="inline">{hook.triggerDesc}</dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">脚本：</dt>
              <dd className="inline">{pathButton(hook.scriptPath)}</dd>
            </div>
            {hook.extraPaths.map((p) => (
              <div key={p}>
                <dt className="inline text-[var(--dim)]">相关：</dt>
                <dd className="inline">{pathButton(p)}</dd>
              </div>
            ))}
            <div>
              <dt className="inline text-[var(--dim)]">上次自动触发：</dt>
              <dd className="inline">{fmtShanghaiTime(hook.lastPollAt) || "暂无记录"}</dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">{hook.kind === "push" ? "上次唤醒主代理：" : "上次正式扫描："}</dt>
              <dd className="inline">
                {fmtShanghaiTime(hook.lastFormalAt) || (hook.kind === "push" ? "暂无（无待推送时静默）" : "暂无记录")}
                {hook.lastFormalResult && ` · ${hook.lastFormalResult}`}
              </dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">{hook.kind === "push" ? "下次检查约：" : "下次预计正式扫描："}</dt>
              <dd className="inline">{fmtShanghaiTime(hook.nextFormalAt) || "—（已停用）"}</dd>
            </div>
          </dl>
        </div>

        {relatedRuns.length > 0 && (
          <div className={`mt-2 ${CARD} px-3 py-3`}>
            <h3 className="text-sm font-semibold text-[var(--dim)]">历史启停记录（旧版记录；现在启停入写队列、离开时统一落盘，见任务记录「统一落盘」）</h3>
            <ul className="mt-2 space-y-2 text-sm">
              {relatedRuns.map((r) => (
                <li key={r.id}>
                  <span className="text-[var(--dim)]">{r.createdAt}</span> {r.input}
                  <RunStatusChip status={r.status} />
                  {r.summary && (
                    <div className="mt-1">
                      <Markdown text={r.summary} resolvePath={resolvePath} onOpenPath={onOpenPath} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className={`mt-2 ${CARD} px-3 py-3`}>
          <h3 className="font-serif-cn text-base font-semibold">
            最近触发记录（{hook.records.length} 条）
          </h3>
          {hook.records.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">日志里暂无记录。</p>
          ) : (
            <ul className="mt-2 space-y-1.5 text-sm md:scroll-thin md:max-h-[45vh] md:overflow-y-auto md:pr-1">
              {hook.records.map((r, i) => (
                <li key={`${r.at}-${i}`} className="flex flex-wrap gap-x-2 gap-y-0.5 py-0.5">
                  <span className="font-path text-[13px] text-[var(--dim)]">{fmtShanghaiTime(r.at)}</span>
                  <span className={r.dryRun ? "text-[var(--warn)]" : "font-medium"}>{r.label}</span>
                  <span className="min-w-0 break-words text-[var(--dim)]">{r.result}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

/* ---------------- 任务记录面板 ---------------- */

/* ---------------- 记忆备份面板与详情 ----------------
   编辑保存 / 整理 / 修改记忆前，原文件自动备份到
   ~/workspace/memory-tools/backups/。备份保留清理是 opt-in、
   默认关闭（只报告不删，用户在 retention-config.json 显式启用后
   才清理：每源留最近 5 份、超 30 天清理、最新一份永不删），
   不启用时只靠手动删除/清空；
   在这里查看、恢复、删除或清空。恢复走 saveFile，当前文件会先再
   备份一份，所以恢复本身也可撤销。 */

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="fixed inset-0 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      style={{ zIndex: CONFIRM_DIALOG_Z_INDEX }}
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[85dvh] w-full max-w-sm flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-4 shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="shrink-0 text-base font-medium md:text-sm">{title}</p>
        <p className="scroll-thin mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain break-words text-[13px] text-[var(--dim)]">{body}</p>
        <div className="mt-4 flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className={`${BTN_GHOST} flex-1 sm:flex-none`}
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
        <div aria-hidden="true" className="pb-safe" />
      </div>
    </div>
  );
}

/** Restore = read the backup, then saveFile back to its source path
    (queued save backs the current file up at flush, so restore is
    undoable; UI hot-updates in place, queue count patches too). */
function useRestoreBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (backup: Backup) => {
      const read = await api.readBackup({ name: backup.name });
      const problem = backupRestoreProblem(backup, read);
      if (problem) throw new Error(problem);
      const saved = await api.saveFile({ path: backup.sourcePath || read.sourcePath, content: read.content, createIfMissing: true });
      if (!saved.ok) throw new Error(saved.error || "恢复失败。");
      return { backup, saved, content: read.content };
    },
    onSuccess: ({ backup, saved, content }) => {
      // Hot patch: restored content into the file cache (if that file
      // page is open it updates in place; if not, returning to it
      // shows the restored text), meta + fresh backup into overview.
      queryClient.setQueryData<ApiResponse<typeof api, "readFile">>(
        ["file", backup.sourcePath],
        (old) =>
          old
            ? {
                ...old,
                content,
                sizeBytes: saved.sizeBytes,
                modifiedAt: saved.modifiedAt || old.modifiedAt,
                totalChars: content.length,
                hasMore: false,
                error: "",
              }
            : old,
      );
      patchOverview(queryClient, (old) => {
        const backups =
          saved.backupName && !old.backups.some((b) => b.name === saved.backupName)
            ? [
                {
                  name: saved.backupName,
                  sizeBytes: saved.backupSizeBytes,
                  modifiedAt: saved.backupModifiedAt,
                  sourcePath: backup.sourcePath,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.map((f) =>
            f.path === backup.sourcePath
              ? {
                  ...f,
                  sizeBytes: saved.sizeBytes,
                  chars: codePointLength(content),
                  modifiedAt: saved.modifiedAt || f.modifiedAt,
                  contentHash: "",
                }
              : f,
          ),
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: saved.writeQueue,
        };
      });
    },
  });
}

function restoreDoneMsg(backup: Backup, note: string, backupPath: string): string {
  return note
    ? `恢复 ${backup.sourcePath}：${note}`
    : `已把备份 ${backup.name} 恢复到 ${backup.sourcePath}${backupPath ? `，恢复前的当前文件备份在 ${backupPath}` : ""}。`;
}

function BackupsPanel({
  data,
  onOpenBackup,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  onOpenBackup: (name: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<
    | { type: "delete"; names: string[] }
    | { type: "clear" }
    | { type: "restore"; backup: Backup }
    | null
  >(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");

  const backups = data.backups;
  // Selection only ever holds names that still exist.
  const selectedExisting = selected.filter((n) => backups.some((b) => b.name === n));
  const allSelected = backups.length > 0 && selectedExisting.length === backups.length;

  const remove = useMutation({
    // Names chunk at the server schema cap (backups list can
    // hold 1000, one call accepts 500): sequential chunks,
    // partial success aggregated honestly. all=true is one call
    // (server expands the snapshot list itself).
    mutationFn: async (args: { names: string[]; all: boolean }) => {
      const chunks = args.all
        ? [args]
        : chunkArray(args.names, DELETE_BACKUPS_BATCH_MAX).map((names) => ({
            names,
            all: false,
          }));
      const deleted: string[] = [];
      const failed: string[] = [];
      const notes: string[] = [];
      const errors: string[] = [];
      let writeQueue: WriteQueue | null = null;
      for (const chunk of chunks) {
        try {
          const r = await api.deleteBackups(chunk);
          deleted.push(...r.deleted);
          failed.push(...r.failed);
          if (r.note) notes.push(r.note);
          if (!r.ok && r.error) errors.push(r.error);
          writeQueue = r.writeQueue;
        } catch (e) {
          failed.push(...chunk.names);
          errors.push(e instanceof Error ? e.message : "删除失败，请重试。");
        }
      }
      return {
        ok: errors.length === 0,
        deleted,
        failed,
        note: notes.join(""),
        error: errors.join("；"),
        writeQueue,
      };
    },
    onSuccess: (r) => {
      if (r.deleted.length === 0 && !r.ok) {
        setError(r.error || "删除失败。");
        return;
      }
      setError(r.ok ? "" : `部分删除失败：${r.error}`);
      const gone = new Set(r.deleted);
      setSelected((prev) => prev.filter((n) => !gone.has(n)));
      setConfirm(null);
      setMsg(
        `已删除 ${r.deleted.length} 个备份${r.failed.length > 0 ? `，${r.failed.length} 个未找到（可能已被删）` : ""}。${r.note}`,
      );
      patchOverview(queryClient, (old) => {
        const backups = old.backups.filter((b) => !gone.has(b.name));
        return {
          ...old,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          ...(r.writeQueue ? { writeQueue: r.writeQueue } : {}),
        };
      });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败，请重试。"),
  });
  const restore = useRestoreBackup();

  const toggle = (name: string) =>
    setSelected((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name],
    );

  return (
    <section aria-label="记忆备份" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2">
        <Tip
          label="备份说明"
          text={`每次在空间里编辑保存、或 Muse 整理/修改记忆前，原文件会自动备份到 ${data.backupDir}。备份保留清理是 opt-in、默认关闭（只报告不删；用户在 retention-config.json 显式启用后才清理：每源留最近 5 份、超 30 天清理、最新一份永不删），不启用时不会自动删备份；在这里手动删除或清空（删除不可恢复）。恢复把备份写回原文件，写回前当前文件会再备份一份，所以恢复本身可撤销。来源未识别的备份不能一键恢复。`}
        >
          <h2 className="font-serif-cn text-base font-semibold">记忆备份</h2>
        </Tip>
        <span className="min-w-0 md:truncate text-xs text-[var(--dim)]" role="status">
          {backups.length} 个备份 · 共 {fmtSize(data.backupTotalBytes)}
          {backups[0] && ` · 最近备份 ${fmtShanghaiTime(backups[0].modifiedAt)}`}
        </span>
      </div>
      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <label className="flex min-h-11 items-center gap-2 py-2 pr-1 text-sm md:min-h-0 md:py-0">
          <input
            type="checkbox"
            aria-label="全选备份"
            checked={allSelected}
            disabled={backups.length === 0}
            onChange={(e) => setSelected(e.target.checked ? backups.map((b) => b.name) : [])}
            className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
          />
          全选
        </label>
        <span className="text-xs text-[var(--dim)]">已选 {selectedExisting.length} 个</span>
        <button
          type="button"
          disabled={selectedExisting.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "delete", names: selectedExisting })}
          className={`${BTN_GHOST_SM} flex-1 disabled:opacity-40 sm:flex-none`}
        >
          删除所选
        </button>
        <button
          type="button"
          disabled={backups.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "clear" })}
          className="flex-1 rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 sm:flex-none md:px-2.5 md:py-1"
        >
          清空全部备份
        </button>
      </div>

      {msg && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {msg}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error}
        </p>
      )}

      {backups.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          还没有备份。编辑任意记忆文件并保存后，原文件会出现在这里。
        </p>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="备份列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {backups.map((b) => (
            <li key={b.name} className={`${CARD} px-3 py-3 md:py-2`}>
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  aria-label={`选择备份 ${b.name}`}
                  checked={selectedExisting.includes(b.name)}
                  onChange={() => toggle(b.name)}
                  className="mt-0.5 h-6 w-6 shrink-0 accent-[var(--accent)] md:mt-1 md:h-4 md:w-4"
                />
                <button
                  type="button"
                  onClick={() => onOpenBackup(b.name)}
                  aria-label={`查看备份 ${b.name}`}
                  className="min-w-0 flex-1 rounded-md text-left"
                  style={{ minHeight: 0 }}
                >
                  <span className="font-path block break-all text-[13px] font-medium">
                    {b.name}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--dim)]">
                    {b.sourcePath ? (
                      <>
                        来源 <span className="font-path">{b.sourcePath}</span>
                      </>
                    ) : (
                      "来源未识别（不能一键恢复）"
                    )}
                    {` · ${fmtSize(b.sizeBytes)} · ${fmtShanghaiTime(b.modifiedAt)}`}
                    {b.truncated && " · 内容较大未随快照推送"}
                  </span>
                </button>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap md:mt-1.5 md:pl-6">
                <button
                  type="button"
                  onClick={() => onOpenBackup(b.name)}
                  aria-label={`查看 ${b.name}`}
                  className={`${BTN_GHOST_SM} sm:flex-none`}
                >
                  查看
                </button>
                {b.sourcePath && !b.truncated && (
                  <button
                    type="button"
                    disabled={restore.isPending}
                    onClick={() => setConfirm({ type: "restore", backup: b })}
                    aria-label={`恢复 ${b.name} 到 ${b.sourcePath}`}
                    className={`${BTN_GHOST_SM} sm:flex-none`}
                  >
                    恢复
                  </button>
                )}
                <button
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => setConfirm({ type: "delete", names: [b.name] })}
                  aria-label={`删除备份 ${b.name}`}
                  className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1"
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {confirm?.type === "delete" && (
        <ConfirmDialog
          title={`删除 ${confirm.names.length} 个备份？`}
          body={`${confirm.names.join("、")}。删除后不可恢复，原记忆文件不受影响。`}
          confirmLabel="确认删除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ names: confirm.names, all: false })}
        />
      )}
      {confirm?.type === "clear" && (
        <ConfirmDialog
          title="清空全部记忆备份？"
          body={`${data.backupDir} 下共 ${backups.length} 个备份（${fmtSize(data.backupTotalBytes)}）会被全部删除，不可恢复。原记忆文件不受影响，之后编辑仍会产生新备份。`}
          confirmLabel="确认清空"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ names: [], all: true })}
        />
      )}
      {confirm?.type === "restore" && (
        <ConfirmDialog
          title="恢复这个备份？"
          body={`把 ${confirm.backup.name} 写回 ${confirm.backup.sourcePath}。写回前当前文件会先自动备份一份，所以恢复后还能再恢复回来。`}
          confirmLabel="确认恢复"
          busy={restore.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            restore.mutate(confirm.backup, {
              onSuccess: ({ backup, saved }) => {
                setConfirm(null);
                setError("");
                setMsg(restoreDoneMsg(backup, saved.note, saved.backupPath));
              },
              onError: (e) => {
                setConfirm(null);
                setError(e instanceof Error ? e.message : "恢复失败，请重试。");
              },
            })
          }
        />
      )}
    </section>
  );
}

function BackupDetail({
  name,
  backup,
  backupDir,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbBackups,
  initialScroll,
  onScrollChange,
}: {
  name: string;
  backup: Backup | undefined;
  backupDir: string;
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbBackups: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["backup", name],
    queryFn: () => api.readBackup({ name }),
    // Fetch fresh when returning to this page; never under the user.
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [confirm, setConfirm] = useState<"delete" | "restore" | null>(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const restore = useRestoreBackup();
  const remove = useMutation({
    mutationFn: () => api.deleteBackups({ names: [name], all: false }),
    onSuccess: (r) => {
      if (!r.ok) {
        setConfirm(null);
        setError(r.error || "删除失败。");
        return;
      }
      patchOverview(queryClient, (old) => {
        const backups = old.backups.filter((b) => b.name !== name);
        return {
          ...old,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: r.writeQueue,
        };
      });
      onBack();
    },
    onError: (e) => {
      setConfirm(null);
      setError(e instanceof Error ? e.message : "删除失败，请重试。");
    },
  });

  const sourcePath = query.data?.sourcePath || backup?.sourcePath || "";
  const truncated = query.data?.truncated ?? backup?.truncated ?? false;
  const isMarkdown = name.includes(".md");
  const crumbs = [
    { label: "记忆文件", onClick: onHome },
    { label: "记忆备份", onClick: onCrumbBackups },
    { label: name },
  ];

  return (
    <section aria-label={`备份详情 ${name}`} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <DetailBreadcrumb crumbs={crumbs} onBack={onBack} backLabel={backLabel} onHome={onHome} />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {sourcePath && !truncated && backup && (
              <button
                type="button"
                disabled={restore.isPending || !query.data || !!query.data.error}
                onClick={() => setConfirm("restore")}
                className={BTN_PRIMARY}
              >
                恢复
              </button>
            )}
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => setConfirm("delete")}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-3 md:py-1.5"
            >
              删除备份
            </button>
          </div>
        </div>
        <h2 className="font-path mt-2 break-all text-sm font-semibold md:text-base">{name}</h2>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {fmtSize(query.data?.sizeBytes ?? backup?.sizeBytes ?? 0)}
          {(query.data?.modifiedAt || backup?.modifiedAt) &&
            ` · 备份于 ${fmtShanghaiTime(query.data?.modifiedAt || backup?.modifiedAt || "")}`}
          {sourcePath ? (
            <>
              {" · 来源 "}
              <button
                type="button"
                onClick={() => onOpenPath(sourcePath)}
                className="font-path inline-flex min-h-11 items-center break-all py-1 text-left text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
              >
                {sourcePath}
              </button>
            </>
          ) : (
            " · 来源未识别（不能一键恢复）"
          )}
        </p>
        {truncated && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] text-[var(--warn)]">
            这个备份内容较大、未随快照推送完整内容，不能一键恢复；需要恢复时请让 Muse 在本机从备份目录处理。
          </p>
        )}
        <p className="font-path mt-0.5 truncate text-xs text-[var(--dim)]" title={`${backupDir}${name}`}>
          {backupDir}
          {name}
        </p>
        {msg && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {msg}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {error}
          </p>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scroll-thin min-h-0 flex-1 overflow-y-auto py-3"
      >
        {query.isPending && <p className="text-[var(--dim)]">正在打开备份…</p>}
        {query.data?.error && (
          <p role="alert" className="text-[var(--accent)]">
            {query.data.error}
          </p>
        )}
        {query.data && !query.data.error && (
          <div className={`${CARD} px-3 py-3`}>
            {isMarkdown ? (
              <Markdown text={query.data.content} resolvePath={resolvePath} onOpenPath={onOpenPath} />
            ) : (
              <pre className="font-path overflow-x-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed [overflow-wrap:anywhere]">
                {query.data.content}
              </pre>
            )}
          </div>
        )}
      </div>
      <div aria-hidden="true" className="pb-safe shrink-0" />

      {confirm === "delete" && (
        <ConfirmDialog
          title="删除这个备份？"
          body={`${name} 会被删除，不可恢复。原记忆文件不受影响。`}
          confirmLabel="确认删除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate()}
        />
      )}
      {confirm === "restore" && backup && (
        <ConfirmDialog
          title="恢复这个备份？"
          body={`把 ${name} 写回 ${sourcePath}。写回前当前文件会先自动备份一份，所以恢复后还能再恢复回来。`}
          confirmLabel="确认恢复"
          busy={restore.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            restore.mutate({ ...backup, sourcePath }, {
              onSuccess: ({ backup: b, saved }) => {
                setConfirm(null);
                setError("");
                setMsg(restoreDoneMsg(b, saved.note, saved.backupPath));
              },
              onError: (e) => {
                setConfirm(null);
                setError(e instanceof Error ? e.message : "恢复失败，请重试。");
              },
            })
          }
        />
      )}
    </section>
  );
}

/* ---------------- 限制文案扫描 + 白名单 ----------------
   旁聊清理钩子只扫旁聊标记条目、见授权字样就保留，助手拒绝/限制
   话术被记进记忆后扫不到也清不掉。这里对全部记忆文件（含用户自
   定义记忆）按拒绝/限制模式库逐行扫描，命中全部列出由用户勾选：
   删除选中（确认后空间立即删行、真实删行入写队列离开时统一落盘：删前备份、回读验证、跑审计）或
   加入白名单（用户主动确认保留，下次扫描自动排除）。行内带「用
   户确认/授权」字样不算确认；扫描是启发式的，正常规则也会命中，
   永不自动删除。 */

const RESTRICTION_PATTERN_INFO: Array<{ label: string; desc: string }> = [
  { label: "拒绝话术", desc: "抱歉…不能/无法、我不能/无法、拒绝提供/回答/协助、恕难、无能为力" },
  { label: "禁止/不得", desc: "禁止、不得、严禁、不允许、不许、不准、切勿、绝不、永不" },
  { label: "不要/不能", desc: "不要、不能、无法、没法、不可以、不应该" },
  { label: "限制/边界", desc: "限制、边界、上限、封顶、降频、节流" },
  { label: "合规/审核", desc: "合规、政策、审核、违规、敏感、风控、审查、内容政策" },
  {
    label: "英文拒绝/限制",
    desc: "cannot / can't / refuse / not allowed / prohibited / forbidden / must not / policy / compliance",
  },
];

/** Patch the sidebar whitelist count (+ write-queue status) in place
    from a mutation/scan/list response — whitelist add/remove/prune
    never refetch the overview query, so the page does not
    refresh/reload for them; the hook-file sync lands via the queue. */
function patchWhitelistCount(
  queryClient: ReturnType<typeof useQueryClient>,
  count: number,
  queue?: WriteQueue,
) {
  queryClient.setQueryData<Overview>(["overview"], (old) =>
    old
      ? {
          ...old,
          whitelistCount: count,
          ...(queue ? { writeQueue: queue } : {}),
        }
      : old,
  );
}

function RestrictPanel({
  data,
  scanState,
  setScanState,
  onOpenFile,
  onOpenWhitelist,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  scanState: ScanState;
  setScanState: (updater: (prev: ScanState) => ScanState) => void;
  onOpenFile: (path: string, highlight?: { keyword: string; line: number } | null) => void;
  onOpenWhitelist: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll, getScrollTop, restoreScrollTop } =
    useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [labelFilter, setLabelFilter] = useState<string[]>([]);
  const [textFilter, setTextFilter] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const result = scanState.result;
  const selectedSet = useMemo(() => new Set(scanState.selected), [scanState.selected]);

  const scan = useMutation({
    mutationFn: (includeScripts: boolean) => api.scanRestrictions({ includeScripts }),
    onSuccess: (r) => {
      const keepScroll = getScrollTop();
      if (r.error) {
        setScanState((prev) => ({ ...prev, error: r.error, notice: "" }));
        return;
      }
      setScanState((prev) => ({
        ...prev,
        result: r,
        selected: prev.selected.filter((h) => r.hits.some((hit) => hit.hash === h)),
        error: "",
        notice: `扫描完成：${r.scannedFiles} 个文件命中 ${r.totalHits} 条，已排除白名单 ${r.excludedWhitelist} 条（快照 ${r.snapshotAt}；索引缓存命中 ${r.cachedFiles} 个未变文件、重扫 ${r.rescannedFiles} 个）。${r.prunedWhitelist > 0 ? (r.pruneSyncOk ? `已清理失效白名单 ${r.prunedWhitelist} 条，白名单同步已入写队列。` : `已清理失效白名单 ${r.prunedWhitelist} 条，但白名单同步入队失败（${r.pruneSyncError || "稍后打开白名单页会重试同步"}）。`) : !r.pruneSyncOk ? `白名单同步入队失败（${r.pruneSyncError || "稍后打开白名单页会重试同步"}）。` : ""}`,
      }));
      patchWhitelistCount(
        queryClient,
        r.whitelistCount,
        r.writeQueue ?? undefined,
      );
      restoreScrollTop(keepScroll);
    },
    onError: (e) =>
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "扫描失败，请重试。",
        notice: "",
      })),
  });

  const addWhitelist = useMutation({
    // One whitelist entry per hash+file excludes every duplicate
    // occurrence; send each hash once (server dedupes too).
    // Chunked at the server cap (scan can select 3000, one call
    // accepts 1000); only succeeded chunks leave the list.
    mutationFn: async (items: ScanHit[]) => {
      const unique = [...new Map(items.map((h) => [h.hash, h])).values()];
      let added = 0;
      let syncOk = true;
      const syncErrors: string[] = [];
      const errors: string[] = [];
      const succeededHashes: string[] = [];
      let whitelistCount = data.whitelistCount;
      let writeQueue: WriteQueue = data.writeQueue;
      for (const chunk of chunkArray(unique, WHITELIST_ADD_BATCH_MAX)) {
        try {
          const r = await api.addToWhitelist({
            items: chunk.map((h) => ({
              hash: h.hash, path: h.path, line: h.line, text: h.text,
            })),
          });
          whitelistCount = r.whitelistCount;
          writeQueue = r.writeQueue;
          if (r.ok) {
            added += r.added;
            succeededHashes.push(...chunk.map((h) => h.hash));
            if (!r.syncOk) {
              syncOk = false;
              if (r.syncError) syncErrors.push(r.syncError);
            }
          } else if (r.error) {
            errors.push(r.error);
          }
        } catch (e) {
          errors.push(e instanceof Error ? e.message : "加入白名单失败，请重试。");
        }
      }
      return {
        ok: errors.length === 0,
        added,
        syncOk,
        syncError: syncErrors.join("；"),
        error: errors.join("；"),
        whitelistCount,
        writeQueue,
        succeededHashes,
      };
    },
    onSuccess: (r) => {
      if (r.succeededHashes.length === 0 && !r.ok) {
        setScanState((prev) => ({ ...prev, error: r.error || "加入白名单失败。", notice: "" }));
        return;
      }
      const keepScroll = getScrollTop();
      const gone = new Set(r.succeededHashes);
      setScanState((prev) => {
        // Duplicate occurrences share one hash: all of them leave the
        // list, so counts move by occurrences, not by added entries.
        const removedOccurrences = prev.result
          ? prev.result.hits.filter((h) => gone.has(h.hash)).length
          : r.added;
        return {
        ...prev,
        result: prev.result
          ? {
              ...prev.result,
              hits: prev.result.hits.filter((h) => !gone.has(h.hash)),
              totalHits: Math.max(0, prev.result.totalHits - removedOccurrences),
              excludedWhitelist: prev.result.excludedWhitelist + removedOccurrences,
            }
          : prev.result,
        selected: prev.selected.filter((h) => !gone.has(h)),
        error: r.ok ? "" : `部分加入失败：${r.error}`,
        notice: r.syncOk
          ? `已把 ${r.added} 条加入白名单，扫描立即自动排除；白名单同步旁聊钩子已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘。`
          : `已把 ${r.added} 条加入白名单（空间内已生效），但同步旁聊钩子入队失败：${r.syncError || "稍后打开白名单页会重试同步"}。`,
        };
      });
      patchWhitelistCount(queryClient, r.whitelistCount, r.writeQueue);
      restoreScrollTop(keepScroll);
    },
    onError: (e) =>
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "加入白名单失败，请重试。",
        notice: "",
      })),
  });

  const deleteLines = useMutation({
    // Chunked at the server cap (scan can select 3000, one call
    // accepts 500); failed chunks keep their selection.
    mutationFn: async (items: ScanHit[]) => {
      let deleted = 0;
      let notFound = 0;
      const files: Array<{
        path: string;
        deleted: number;
        notFound: number;
        backupPath: string;
        error: string;
      }> = [];
      const notes: string[] = [];
      const errors: string[] = [];
      const failedHashes: string[] = [];
      let writeQueue: WriteQueue | null = null;
      for (const chunk of chunkArray(items, DELETE_LINES_BATCH_MAX)) {
        try {
          const r = await api.deleteRestrictionLines({
            items: chunk.map((h) => ({
              hash: h.hash, path: h.path, line: h.line, text: h.text,
            })),
          });
          deleted += r.deleted;
          notFound += r.notFound;
          files.push(...r.files);
          if (r.note) notes.push(r.note);
          writeQueue = r.writeQueue;
          if (!r.ok) {
            if (r.error) errors.push(r.error);
            // Ambiguous which rows of a failed chunk landed;
            // keep them selected — the rescan prunes selection
            // to hits that still exist.
            failedHashes.push(...chunk.map((h) => h.hash));
          }
        } catch (e) {
          errors.push(e instanceof Error ? e.message : "删除失败，请重试。");
          failedHashes.push(...chunk.map((h) => h.hash));
        }
      }
      return {
        ok: errors.length === 0,
        deleted,
        notFound,
        files,
        note: notes.join(""),
        error: errors.join("；"),
        writeQueue,
        failedHashes,
      };
    },
    onSuccess: (r, items) => {
      setConfirmDelete(false);
      if (!r.ok && r.deleted === 0 && r.notFound === 0) {
        // 没删成：列表原样保留，如实报错。
        setScanState((prev) => ({ ...prev, error: r.error || "删除失败，未删除任何条目。", notice: "" }));
        return;
      }
      // 批量合并一次操作、一条汇总提示；空间已删行、真实删行入写
      // 队列离开时统一落盘（备份+删行+回读验证+审计），立即重扫确认。
      const fileErrors = r.files.filter((f) => f.error);
      if (r.writeQueue) patchWriteQueue(queryClient, r.writeQueue);
      setScanState((prev) => ({
        ...prev,
        selected: r.failedHashes,
        error: [
          r.ok ? "" : `部分删除失败：${r.error}`,
          ...fileErrors.map((f) => `${f.path}：${f.error}`),
        ]
          .filter(Boolean)
          .join("；"),
        notice: `已删除 ${r.deleted} 条（涉及 ${r.files.filter((f) => f.deleted > 0).length} 个文件${r.notFound > 0 ? `；${r.notFound} 条原文已不存在、未硬删` : ""}）。${r.note}正在重新扫描…（共勾选 ${items.length} 条）`,
      }));
      // Hot update: rescan updates the list in
      // place (scroll preserved in scan onSuccess), no page reload.
      scan.mutate(scanState.includeScripts);
    },
    onError: (e) => {
      setConfirmDelete(false);
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "删除失败，未删除任何条目。",
        notice: "",
      }));
    },
  });

  const labelCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of result?.hits ?? [])
      for (const l of h.labels) map.set(l, (map.get(l) ?? 0) + 1);
    return map;
  }, [result]);

  const visibleHits = useMemo(() => {
    const needle = textFilter.trim().toLowerCase();
    return (result?.hits ?? []).filter(
      (h) =>
        (labelFilter.length === 0 || h.labels.some((l) => labelFilter.includes(l))) &&
        (!needle || h.text.toLowerCase().includes(needle) || h.path.toLowerCase().includes(needle)),
    );
  }, [result, labelFilter, textFilter]);

  const grouped = useMemo(() => {
    const map = new Map<string, ScanHit[]>();
    for (const h of visibleHits) {
      const list = map.get(h.path);
      if (list) list.push(h);
      else map.set(h.path, [h]);
    }
    return [...map.entries()];
  }, [visibleHits]);

  const selectedHits = useMemo(
    () => (result?.hits ?? []).filter((h) => selectedSet.has(h.hash)),
    [result, selectedSet],
  );
  const selectedFiles = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of selectedHits) map.set(h.path, (map.get(h.path) ?? 0) + 1);
    return [...map.entries()];
  }, [selectedHits]);

  const toggleHit = (hash: string) =>
    setScanState((prev) => ({
      ...prev,
      selected: prev.selected.includes(hash)
        ? prev.selected.filter((h) => h !== hash)
        : [...prev.selected, hash],
    }));
  const setSelected = (hashes: string[]) =>
    setScanState((prev) => ({ ...prev, selected: hashes }));
  const busy = scan.isPending || addWhitelist.isPending || deleteLines.isPending;
  const deleting = deleteLines.isPending;

  return (
    <section aria-label="扫描限制文案" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="扫描说明"
          text={`扫描范围：快照里全部记忆文件（含 L0 常驻、主题、每日流水、人物页与用户自定义记忆；脚本与守卫默认不扫，可勾选包含）。命中是启发式的——你自己定的正常规则也会命中，所以永不自动删除，只列出来由你勾选：「删除选中」立即在空间删行，真实删行入写队列、离开空间时统一落盘（逐文件备份后删行并回读验证）；「加入白名单」是你主动确认保留，下次扫描立即自动排除，白名单同步旁聊钩子文件同样入队统一落盘；白名单只在扫描时排除，条目原文被修改或删除后记录失效，会在扫描、打开白名单页、同步快照时自动清理，不用手动移除。条目里带「用户确认/授权」字样不算确认，照样列出。带索引缓存：文件未变时复用上次命中不重扫，白名单增删不使缓存失效。删除前先点「同步快照」确保扫的是最新内容。各模式词表：${RESTRICTION_PATTERN_INFO.map((p) => `${p.label}（${p.desc}）`).join("；")}。`}
        >
          <h2 className="font-serif-cn text-base font-semibold">扫描限制文案</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {result
            ? `${result.scannedFiles} 个文件 · 命中 ${result.totalHits} 条 · 已排除白名单 ${result.excludedWhitelist} 条 · 缓存 ${result.cachedFiles}/重扫 ${result.rescannedFiles} · 快照 ${result.snapshotAt}`
            : `全部记忆文件逐行扫描 · 白名单 ${data.whitelistCount} 条`}
        </span>
        <button
          type="button"
          onClick={onOpenWhitelist}
          aria-label="打开限制文案白名单管理"
          className="ml-auto rounded text-xs text-[var(--accent)] underline decoration-dotted underline-offset-2"
          style={{ minHeight: 0 }}
        >
          白名单管理（{data.whitelistCount}）
        </button>
      </div>

      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy || deleting}
          onClick={() => scan.mutate(scanState.includeScripts)}
          aria-label="开始扫描限制文案"
          className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
        >
          {scan.isPending ? "扫描中…" : result ? "重新扫描" : "开始扫描"}
        </button>
        <label className="flex min-h-11 items-center gap-2 py-2 pr-1 text-sm md:min-h-0 md:py-0">
          <input
            type="checkbox"
            aria-label="包含脚本与守卫文件"
            checked={scanState.includeScripts}
            onChange={(e) =>
              setScanState((prev) => ({ ...prev, includeScripts: e.target.checked }))
            }
            className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
          />
          包含脚本与守卫
        </label>
        {result && result.truncatedFiles > 0 && (
          <span className="text-xs text-[var(--warn)]">
            {result.truncatedFiles} 个超大文件快照已截断，只扫到带入部分
          </span>
        )}
        {result?.capped && (
          <span className="text-xs text-[var(--warn)]">
            命中过多，只列出前 {result.hits.length} 条，处理后重新扫描
          </span>
        )}
      </div>

      {scanState.notice && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {scanState.notice}
        </p>
      )}
      {scanState.error && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {scanState.error}
        </p>
      )}
      {deleting && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          正在删除选中条目并入写队列…完成后自动重新扫描。
        </p>
      )}

      {!result ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          点「开始扫描」列出全部记忆文件里的拒绝/限制文案，逐条勾选删除或加入白名单。
        </p>
      ) : result.hits.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          本次扫描没有命中（已排除白名单 {result.excludedWhitelist} 条）。
        </p>
      ) : (
        <>
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5" aria-label="按模式筛选">
            {RESTRICTION_PATTERN_INFO.map((p) => {
              const count = labelCounts.get(p.label) ?? 0;
              const active = labelFilter.includes(p.label);
              return (
                <Tip
                  key={p.label}
                  label={p.label}
                  text={`模式词表：${p.desc}。点按只显示命中此模式的条目，可多选叠加，再点取消；0 条的模式不可选。命中是启发式的，正常规则也会命中，勾选后才删除或加入白名单。`}
                  mobileNote="none"
                  bare
                >
                  <button
                    type="button"
                    aria-disabled={count === 0 || undefined}
                    aria-pressed={active}
                    aria-label={`筛选模式 ${p.label}，${count} 条`}
                    onClick={() => {
                      if (count === 0) return;
                      setLabelFilter((prev) =>
                        prev.includes(p.label)
                          ? prev.filter((l) => l !== p.label)
                          : [...prev, p.label],
                      );
                    }}
                    className={`rounded-md border px-2.5 py-2 text-[13px] transition-colors md:py-1 ${
                      count === 0 ? "opacity-40" : ""
                    } ${
                      active
                        ? "border-transparent bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                        : "border-[var(--border)] bg-[var(--surface)]"
                    }`}
                  >
                    {p.label} {count}
                  </button>
                </Tip>
              );
            })}
            <input
              type="search"
              value={textFilter}
              onChange={(e) => setTextFilter(e.target.value)}
              placeholder="过滤原文或路径"
              aria-label="过滤扫描结果原文或路径"
              className="min-w-36 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm md:flex-none md:py-1.5"
            />
          </div>

          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
            <span className="text-xs text-[var(--dim)]" role="status">
              显示 {visibleHits.length} 条 · 已选 {selectedHits.length} 条
              {selectedFiles.length > 0 && `（${selectedFiles.length} 个文件）`}
            </span>
            <button
              type="button"
              disabled={busy || deleting || visibleHits.length === 0}
              onClick={() =>
                setSelected([...new Set([...scanState.selected, ...visibleHits.map((h) => h.hash)])])
              }
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              全选显示
            </button>
            <button
              type="button"
              disabled={busy || deleting || visibleHits.length === 0}
              onClick={() => {
                const visible = new Set(visibleHits.map((h) => h.hash));
                const next = new Set(scanState.selected);
                for (const h of visible) {
                  if (next.has(h)) next.delete(h);
                  else next.add(h);
                }
                setSelected([...next]);
              }}
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              反选显示
            </button>
            <button
              type="button"
              disabled={busy || deleting || scanState.selected.length === 0}
              onClick={() => setSelected([])}
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              清空勾选
            </button>
            <span className="flex-1" />
            <button
              type="button"
              disabled={busy || deleting || selectedHits.length === 0}
              onClick={() => addWhitelist.mutate(selectedHits)}
              aria-label="把选中条目加入白名单"
              className={`${BTN_GHOST} disabled:opacity-40`}
            >
              {addWhitelist.isPending ? "加入中…" : `加入白名单（${selectedHits.length}）`}
            </button>
            <button
              type="button"
              disabled={busy || deleting || selectedHits.length === 0}
              onClick={() => setConfirmDelete(true)}
              aria-label="删除选中条目"
              className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
            >
              删除选中（{selectedHits.length}）
            </button>
          </div>

          {visibleHits.length === 0 ? (
            <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
              当前筛选下没有命中，换个模式或清空过滤试试。
            </p>
          ) : (
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              aria-label="限制文案扫描结果滚动区"
              className="scroll-thin mt-2 min-h-16 flex-1 space-y-2 overflow-y-auto pb-1 pr-1"
            >
              {grouped.map(([path, hits]) => {
                const fileSelected = hits.filter((h) => selectedSet.has(h.hash)).length;
                const allFileSelected = fileSelected === hits.length;
                return (
                  <section key={path} aria-label={`文件 ${path} 的命中`} className={`${CARD} px-3 py-2`}>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <label className="flex min-h-11 items-center gap-2 py-1 pr-1 text-[13px] md:min-h-0 md:py-0">
                        <input
                          type="checkbox"
                          aria-label={`全选 ${path} 的 ${hits.length} 条命中`}
                          checked={allFileSelected}
                          disabled={busy || deleting}
                          onChange={(e) => {
                            const hashes = hits.map((h) => h.hash);
                            setSelected(
                              e.target.checked
                                ? [...new Set([...scanState.selected, ...hashes])]
                                : scanState.selected.filter((h) => !hashes.includes(h)),
                            );
                          }}
                          className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
                        />
                        本文件全选
                      </label>
                      <button
                        type="button"
                        onClick={() => onOpenFile(path)}
                        aria-label={`打开文件 ${path}`}
                        className="font-path min-w-0 flex-1 break-all text-left text-[13px] font-medium text-[var(--accent)] underline decoration-dotted underline-offset-2"
                        style={{ minHeight: 0 }}
                      >
                        {path}
                      </button>
                      <span className="shrink-0 text-xs text-[var(--dim)]">
                        {hits[0]?.group} · {hits.length} 条
                        {fileSelected > 0 && ` · 已选 ${fileSelected}`}
                      </span>
                    </div>
                    <ul className="mt-1 divide-y divide-[var(--border)]">
                      {hits.map((h) => (
                        <li key={`${h.hash}-${h.line}`} className="flex items-start gap-2 py-2">
                          <label className="flex min-h-11 shrink-0 items-start py-1 md:min-h-0">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${path} 第 ${h.line} 行：${h.text.slice(0, 60)}`}
                              checked={selectedSet.has(h.hash)}
                              disabled={busy || deleting}
                              onChange={() => toggleHit(h.hash)}
                              className="h-6 w-6 accent-[var(--accent)] md:h-4 md:w-4"
                            />
                          </label>
                          <div className="min-w-0 flex-1">
                            <p className="flex flex-wrap items-center gap-1 text-xs text-[var(--dim)]">
                              <span>第 {h.line} 行</span>
                              {h.labels.map((l) => (
                                <span
                                  key={l}
                                  className={CHIP}
                                  style={{ background: "var(--surface-alt)", color: "var(--warn)" }}
                                >
                                  {l}
                                </span>
                              ))}
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenFile(path, { keyword: h.matched || h.text.slice(0, 20), line: h.line })
                                }
                                aria-label={`在文件中定位 ${path} 第 ${h.line} 行`}
                                className="ml-auto rounded px-2 py-1 text-xs text-[var(--accent)] underline decoration-dotted underline-offset-2"
                                style={{ minHeight: 0 }}
                              >
                                定位
                              </button>
                            </p>
                            <p className="mt-0.5 break-words text-sm leading-relaxed [overflow-wrap:anywhere]">
                              {h.text}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`删除选中的 ${selectedHits.length} 条限制文案？`}
          body={`涉及 ${selectedFiles.length} 个文件：${selectedFiles
            .map(([path, n]) => `${path}（${n} 条）`)
            .join("、")}。空间立即删行，真实删行入写队列、离开空间时统一落盘：落盘时逐文件先备份到记忆备份目录再删对应行，删完回读验证并跑审计；备份可在「记忆备份」里恢复。`}
          confirmLabel="确认删除"
          busy={deleteLines.isPending}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => deleteLines.mutate(selectedHits)}
        />
      )}
    </section>
  );
}

function WhitelistPanel({
  onOpenFile,
  onScan,
  initialScroll,
  onScrollChange,
}: {
  onOpenFile: (path: string, highlight?: { keyword: string; line: number } | null) => void;
  onScan: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll, getScrollTop, restoreScrollTop } =
    useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["whitelist"],
    queryFn: () => api.listWhitelist({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [confirm, setConfirm] = useState<
    | { type: "remove"; hash: string; snippet: string }
    | { type: "clear" }
    | null
  >(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pruneNotice, setPruneNotice] = useState("");
  const items = query.data?.items ?? [];

  // 打开本页时服务端已自动清理失效记录，白名单同步入写队列离开时
  // 统一落盘：短暂提示清理条数、左侧计数与待落盘项数原地更新，绝不
  // 刷新/重载页面；无失效时不打扰。提示存本地状态，数据变化不冲掉。
  const prunedWhitelist = query.data?.prunedWhitelist ?? 0;
  const whitelistCount = query.data?.whitelistCount;
  const listWriteQueue = query.data?.writeQueue;
  useEffect(() => {
    if (whitelistCount !== undefined)
      patchWhitelistCount(queryClient, whitelistCount, listWriteQueue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whitelistCount, listWriteQueue]);
  useEffect(() => {
    if (prunedWhitelist > 0) {
      setPruneNotice(
        query.data?.pruneSyncOk === false
          ? `已清理失效白名单 ${prunedWhitelist} 条（原文已修改或删除），但白名单同步入队失败：${query.data?.pruneSyncError || "重新打开本页会重试同步"}。`
          : `已清理失效白名单 ${prunedWhitelist} 条（原文已修改或删除），白名单同步已入写队列、离开空间时统一落盘。`,
      );
    } else if (query.data?.pruneSyncOk === false) {
      setPruneNotice(
        `白名单同步入队失败：${query.data?.pruneSyncError || "重新打开本页会重试同步"}。`,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prunedWhitelist]);
  useEffect(() => {
    if (!pruneNotice) return;
    const timer = setTimeout(() => setPruneNotice(""), 10_000);
    return () => clearTimeout(timer);
  }, [pruneNotice]);

  const remove = useMutation({
    mutationFn: (args: { hashes: string[]; all: boolean }) => api.removeFromWhitelist(args),
    onSuccess: (r, args) => {
      setConfirm(null);
      if (!r.ok) {
        setError(r.error || "移除失败。");
        return;
      }
      setError("");
      setMsg(
        r.syncOk
          ? `已移除 ${r.removed} 条，下次扫描会重新出现；白名单同步已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘。`
          : `已移除 ${r.removed} 条（空间内已生效），但白名单同步入队失败：${r.syncError || "重新打开本页会重试同步"}。`,
      );
      // In-place update only: drop the removed rows from the cached list
      // and patch the sidebar count — no refetch, no page refresh/reload.
      const gone = new Set(args.hashes);
      queryClient.setQueryData(["whitelist"], (old: typeof query.data) =>
        old
          ? {
              ...old,
              items: args.all ? [] : old.items.filter((it) => !gone.has(it.hash)),
              whitelistCount: r.whitelistCount,
              prunedWhitelist: 0,
            }
          : old,
      );
      patchWhitelistCount(queryClient, r.whitelistCount, r.writeQueue);
      restoreScrollTop(getScrollTop());
    },
    onError: (e) => {
      setConfirm(null);
      setError(e instanceof Error ? e.message : "移除失败，请重试。");
    },
  });

  return (
    <section aria-label="限制文案白名单" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="白名单规则"
          text={"这里是你主动确认保留的拒绝/限制文案：「扫描限制文案」与旁聊清理钩子共用同一白名单，两边都自动排除并显示排除条数。只有你主动加入的才算确认，条目里带「授权」字样不算。白名单只在扫描时排除，不保护条目本身：原文被修改或删除（包括冲突清理时改删）后记录失效，会在扫描、打开本页、同步快照时自动清理，不用手动移除。增删与失效清理在空间立即生效，同步到 ~/workspace/memory-tools/restriction-whitelist.json 供钩子读取的写入入写队列、离开空间时统一批量落盘，界面原地更新不刷新，顶部显示待落盘项数。手动移除后下次扫描会重新出现，可再决定删除或保留。"}
        >
          <h2 className="font-serif-cn text-base font-semibold">限制文案白名单</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {query.data?.capped
            ? `共 ${query.data.whitelistCount} 条，仅列出最新 2000 条（列表已截断）`
            : `${items.length} 条`}
        </span>
      </div>
      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <button type="button" onClick={onScan} aria-label="去扫描限制文案" className={`${BTN_PRIMARY} flex-1 sm:flex-none`}>
          扫描限制文案
        </button>
        <button
          type="button"
          disabled={items.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "clear" })}
          aria-label="清空全部白名单"
          className="flex-1 rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 sm:flex-none md:px-3 md:py-1.5"
        >
          清空全部白名单
        </button>
      </div>
      {pruneNotice && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {pruneNotice}
        </p>
      )}
      {msg && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {msg}
        </p>
      )}
      {(error || query.data?.error) && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error || query.data?.error}
        </p>
      )}
      {query.isPending ? (
        <p className="mt-4 shrink-0 text-sm text-[var(--dim)]">正在读取白名单…</p>
      ) : items.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          白名单还是空的。扫描限制文案后，勾选要保留的条目点「加入白名单」，下次扫描就不会再列出。
        </p>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="白名单列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {items.map((item) => (
            <li key={item.hash} className={`${CARD} px-3 py-3 md:py-2`}>
              <button
                type="button"
                onClick={() => onOpenFile(item.path)}
                aria-label={`打开文件 ${item.path}`}
                className="font-path block w-full break-all text-left text-[13px] font-medium text-[var(--accent)] underline decoration-dotted underline-offset-2"
                style={{ minHeight: 0 }}
              >
                {item.path}
              </button>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                第 {item.line} 行 · 加入于 {item.addedAt}
              </p>
              <p className="mt-1 break-words text-sm leading-relaxed [overflow-wrap:anywhere]">
                {item.snippet}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5 md:mt-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onOpenFile(item.path, { keyword: item.snippet.slice(0, 20), line: item.line })
                  }
                  aria-label={`在文件中定位 ${item.path} 第 ${item.line} 行`}
                  className={BTN_GHOST_SM}
                >
                  打开定位
                </button>
                <button
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => setConfirm({ type: "remove", hash: item.hash, snippet: item.snippet })}
                  aria-label={`从白名单移除 ${item.path} 第 ${item.line} 行`}
                  className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1"
                >
                  移除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {confirm?.type === "remove" && (
        <ConfirmDialog
          title="从白名单移除这条？"
          body={`「${confirm.snippet.slice(0, 120)}」移除后下次扫描限制文案会重新出现；原文件内容不受影响。`}
          confirmLabel="确认移除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ hashes: [confirm.hash], all: false })}
        />
      )}
      {confirm?.type === "clear" && (
        <ConfirmDialog
          title="清空全部白名单？"
          body={`共 ${items.length} 条会被移除，下次扫描限制文案时全部重新出现；原文件内容不受影响。`}
          confirmLabel="确认清空"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ hashes: [], all: true })}
        />
      )}
    </section>
  );
}

function RunStatusChip({ status }: { status: string }) {
  return (
    <span
      className={`ml-2 ${CHIP}`}
      style={{
        background: "var(--surface-alt)",
        color:
          status === "done"
            ? "var(--ok)"
            : status === "failed"
              ? "var(--accent)"
              : "var(--warn)",
      }}
    >
      {status === "done" ? "已完成" : status === "failed" ? "失败" : status === "cancelled" ? "已停止" : "执行中…"}
    </span>
  );
}

/* 推送状态：勾选了「结论推送到主聊天」的轮次才显示。任务环境没有
   发送工具、任务自己推不了：结论完成回写时进待推送队列，由主代理
   领取推送到主聊天并回写回执。界面如实显示三态——待推送（已排队）/
   已推送（带时间）/推送失败（带原因，队列保留、主代理下次检查自动
   重试）；用户全程无需操作，没有手动重试按钮。未勾选不显示。 */
function PushReceipt({ run }: { run: Run }) {
  if (!run.pushToMain || run.pushState === "none") return null;
  if (run.pushState === "pushed") {
    return (
      <p className="mt-1.5 text-xs font-medium text-[var(--ok)]" role="status">
        已推送主聊天{run.pushedAt && ` · ${run.pushedAt}`}
      </p>
    );
  }
  if (run.pushState === "waiting") {
    return (
      <p className="mt-1.5 text-xs text-[var(--dim)]" role="status">
        完成后结论自动排队推送到主聊天
      </p>
    );
  }
  if (run.pushState === "pending") {
    return (
      <p className="mt-1.5 text-xs font-medium text-[var(--warn)]" role="status">
        待推送到主聊天 · 已排队，主代理将自动推送，无需你操作
        {run.pushAttempts > 0 && `（已尝试 ${run.pushAttempts} 次）`}
      </p>
    );
  }
  return (
    <div
      role="alert"
      className="mt-2 rounded-md border border-[var(--accent)] bg-[var(--surface-alt)] px-3 py-2"
    >
      <p className="text-sm font-semibold text-[var(--accent)]">推送主聊天失败</p>
      <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)]">
        {run.pushError ? `${run.pushError}。` : ""}
        结论仍在待推送队列里，主代理下次检查时会自动重试推送，无需你操作。
      </p>
    </div>
  );
}

function RunsPanel({
  runs,
  runsCapped = false,
  onWake,
  initialScroll,
  onScrollChange,
}: {
  runs: Run[];
  runsCapped?: boolean;
  onWake: (kind: WakeKind, sessionId?: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const queryClient = useQueryClient();
  const wakeKinds: WakeKind[] = ["organize", "modify", "search", "audit", "cleanup"];
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  // 按会话统计与展示：一个 session_id 一条，多次发送只是它的轮次。
  const sessions = useMemo(() => groupSessions(runs), [runs]);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [detailSessionId, setDetailSessionId] = useState<string | null>(null);
  const detailSession = sessions.find((x) => x.sessionId === detailSessionId) ?? null;
  const [notice, setNotice] = useState("");
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: sessions.length, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const x of sessions) c[x.status] = (c[x.status] ?? 0) + 1;
    return c;
  }, [sessions]);
  const running = counts.running ?? 0;
  const now = useNowTick(running > 0);
  const visible = statusFilter === "all" ? sessions : sessions.filter((x) => x.status === statusFilter);
  const stop = useMutation({
    mutationFn: (args: { sessionId?: string; allRunning?: boolean }) =>
      api.stopRuns({ sessionId: args.sessionId ?? "", allRunning: args.allRunning ?? false }),
    onSuccess: (r, args) => {
      setNotice(
        r.stopped > 0
          ? `已停止 ${r.stopped} 个执行中任务${args.allRunning ? "（全部执行中，合并一次操作）" : ""}：空间不再等待回写，迟到回写会被拒绝。`
          : "没有执行中的任务需要停止（可能刚完成或已超时自动标记）。",
      );
      patchStoppedRuns(queryClient, args);
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : "停止失败，请重试。"),
  });
  const filters: Array<{ key: string; label: string }> = [
    { key: "all", label: "全部" },
    { key: "running", label: "执行中" },
    { key: "done", label: "已完成" },
    { key: "failed", label: "失败" },
    { key: "cancelled", label: "已停止" },
  ];
  return (
    <section aria-label="任务记录" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2">
          <Tip label="任务记录" text={SESSION_TIP_TEXT} mobileNote="none" bare>
            <h2 className="font-serif-cn text-base font-semibold">任务记录</h2>
          </Tip>
        <span className="min-w-0 md:truncate text-xs text-[var(--dim)]" role="status">
          最近 {sessions.length} 个会话 · 已完成 {counts.done ?? 0}
          {runsCapped ? " · 仅显示最近 500 条任务，更早记录已截断" : ""}
          {running > 0 && ` · 执行中 ${running}`}
          {(counts.failed ?? 0) > 0 && ` · 失败 ${counts.failed}`}
          {(counts.cancelled ?? 0) > 0 && ` · 已停止 ${counts.cancelled}`}
        </span>
        {running > 1 && (
          <button
            type="button"
            disabled={stop.isPending}
            onClick={() => stop.mutate({ allRunning: true })}
            aria-label={`停止全部 ${running} 个执行中会话`}
            className="ml-auto rounded-md border border-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] md:px-2.5 md:py-1 md:text-xs"
          >
            {stop.isPending ? "停止中…" : `停止全部执行中（${running}）`}
          </button>
        )}
      </div>
      <div className="mt-2 flex shrink-0 flex-wrap gap-1.5" role="group" aria-label="按状态筛选任务记录">
        {filters.map((f) => (
          <button
            key={f.key}
            type="button"
            aria-pressed={statusFilter === f.key}
            aria-label={`只看${f.label}任务（${counts[f.key] ?? 0}）`}
            onClick={() => setStatusFilter(f.key)}
            className={`rounded-full border px-3 py-1.5 text-xs transition-colors md:py-1 ${
              statusFilter === f.key
                ? "border-[var(--accent)] bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                : "border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]"
            }`}
          >
            {f.label} {counts[f.key] ?? 0}
          </button>
        ))}
        <span className="self-center text-xs text-[var(--dim)]">执行超 12 分钟未回写自动标记超时失败</span>
      </div>
      {notice && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {notice}
        </p>
      )}
      {sessions.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          还没有任务记录，点上方按钮唤醒 Muse 试试。
        </p>
      ) : visible.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          这个状态下没有任务记录。
        </p>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          className="scroll-thin mt-2 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1"
        >
          {visible.map((session) => {
            const checkedTurns = session.turns.filter((t) => t.pushToMain);
            const pushRank = { failed: 3, pending: 2, waiting: 1, pushed: 0, none: -1 };
            const receiptRun = [...checkedTurns]
              .reverse()
              .sort((a, b) => pushRank[b.pushState] - pushRank[a.pushState])[0];
            const pushWarning = receiptRun?.pushState === "failed";
            const runningTurn = [...session.turns].reverse().find((t) => t.status === "running");
            // A failed session shows the failure's summary, not a
            // later cancelled turn's generic stopped text.
            const summaryTurn = session.status === "failed" ? session.statusTurn : session.last;
            return (
            <li
              key={session.sessionId}
              className={`${CARD} overflow-hidden px-3 py-3 text-sm md:py-2 ${pushWarning || session.status === "running" ? "" : "md:max-h-28"}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{session.kindLabel}</span>
                <RunStatusChip status={session.status} />
                <span
                  className={CHIP}
                  style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                >
                  共 {session.turns.length} 轮
                </span>
                <span className="text-xs text-[var(--dim)]">{session.updatedAt}</span>
                {runningTurn && (
                  <span className="text-xs font-medium text-[var(--warn)]" role="status">
                    {elapsedText(runningTurn.createdAtMs, now)}
                  </span>
                )}
                <span className="ml-auto flex gap-1.5">
                  {session.status === "running" && (
                    <button
                      type="button"
                      disabled={stop.isPending}
                      onClick={() => stop.mutate({ sessionId: session.sessionId })}
                      aria-label={`停止执行中的${session.kindLabel}会话`}
                      className="rounded-md border border-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] md:px-2.5 md:py-1 md:text-xs"
                    >
                      停止
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDetailSessionId(session.sessionId)}
                    aria-label={`查看任务详情：${session.first.input || session.kindLabel}（共 ${session.turns.length} 轮）`}
                    className="rounded-md border border-[var(--border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--surface-alt)] md:px-2.5 md:py-1 md:text-xs"
                  >
                    查看详情
                  </button>
                  {wakeKinds.includes(session.kind as WakeKind) && (
                    <button
                      type="button"
                      onClick={() => onWake(session.kind as WakeKind, session.sessionId)}
                      aria-label={`打开对话：${session.first.input || session.kindLabel}（共 ${session.turns.length} 轮）`}
                      className="rounded-md border border-[var(--border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--surface-alt)] md:px-2.5 md:py-1 md:text-xs"
                    >
                      打开对话
                    </button>
                  )}
                </span>
              </div>
              {session.first.input && (
                <p
                  className="mt-0.5 break-words text-[var(--dim)]"
                  style={{
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {session.kind === "organize" || session.kind === "audit"
                    ? `补充要求：${session.first.input}`
                    : session.first.input}
                </p>
              )}
              {summaryTurn.summary ? (
                <p
                  className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]"
                  style={{
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {plainSummary(summaryTurn.summary)}
                </p>
              ) : session.status === "running" ? (
                <p className="mt-0.5 text-[var(--dim)]">
                  Muse 执行中…{runningTurn && `（${elapsedText(runningTurn.createdAtMs, now)}，超 12 分钟自动超时）`}
                </p>
              ) : null}
              {receiptRun && <PushReceipt run={receiptRun} />}
            </li>
            );
          })}
        </ul>
      )}
      {detailSession && (
        <TaskDetailDialog
          detailSession={detailSession}
          onClose={() => setDetailSessionId(null)}
        />
      )}
    </section>
  );
}

/** Task detail dialog: fixed header, turns scroll internally. */
export function TaskDetailDialog({
  detailSession,
  onClose,
}: {
  detailSession: SessionGroup;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`任务详情 ${detailSession.kindLabel}`}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-4">
          <p className="text-base font-medium md:text-sm">{detailSession.kindLabel}</p>
          <RunStatusChip status={detailSession.status} />
          <span className="text-xs text-[var(--dim)]">共 {detailSession.turns.length} 轮 · 更新 {detailSession.updatedAt}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭任务详情"
            className="ml-auto rounded-md border border-[var(--border)] px-3 py-2 text-sm transition-colors hover:bg-[var(--surface-alt)] md:px-2.5 md:py-1 md:text-xs"
          >
            关闭
          </button>
        </div>
        <div className="scroll-thin mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pb-4">
          {detailSession.turns.map((turn, i) => (
            <div key={turn.id} className={`${CARD} px-3 py-3`}>
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
                <span className="font-medium text-[var(--text)]">第 {i + 1} 轮</span>
                <RunStatusChip status={turn.status} />
                <span>发送 {turn.createdAt}</span>
                {turn.finishedAt && <span>完成 {turn.finishedAt}</span>}
              </div>
              {turn.input && (
                <>
                  <p className="mt-2 text-xs font-medium text-[var(--dim)]">输入</p>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-sm">{turn.input}</p>
                </>
              )}
              <p className="mt-2 text-xs font-medium text-[var(--dim)]">输出摘要</p>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-sm">
                {turn.summary ? turn.summary : turn.status === "running" ? "Muse 执行中…" : "（无摘要）"}
              </p>
              <PushReceipt run={turn} />
            </div>
          ))}
        </div>
        <div aria-hidden="true" className="pb-safe" />
      </div>
    </div>
  );
}

/* ---------------- 唤醒对话弹窗（新建聊天 / 历史记录） ---------------- */

interface GrepBlock {
  keyword: string;
  hits: Array<{ path: string; line: number; snippet: string }>;
  total: number;
  error: string;
}

type DialogPane = "chat" | "history" | "historyDetail";

function WakeDialog({
  kind,
  initialSessionId,
  hidden,
  runs,
  resolvePath,
  onOpenPath,
  onClose,
}: {
  kind: WakeKind;
  /** Session to restore on open; null starts a new session_id. */
  initialSessionId: string | null;
  /** Kept mounted but invisible while navigating into a file, so
      返回上一页 restores this exact conversation. */
  hidden: boolean;
  runs: Run[];
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onClose: () => void;
}) {
  const cfg = WAKE[kind];
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState("");
  const [pendingText, setPendingText] = useState("");
  const [grepBlocks, setGrepBlocks] = useState<GrepBlock[]>([]);
  const [pane, setPane] = useState<DialogPane>("chat");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  // 当前会话 ID：打开对话框时生成（或恢复指定会话）；同一会话内每次
  // 发送都追加为该 session_id 下的一轮，不新建历史条目。点「新建聊天」
  // 才生成新 session_id；恢复历史会话后继续发送仍追加到被恢复的会话。
  const [currentSessionId, setCurrentSessionId] = useState<string>(
    () => initialSessionId ?? newSessionId(),
  );
  const [restored, setRestored] = useState<boolean>(!!initialSessionId);
  // 「结论推送到主聊天」勾选：默认不勾，按会话保持——恢复会话时取该
  // 会话最后一轮的勾选状态，新建聊天重置为不勾。
  const [pushToMain, setPushToMain] = useState<boolean>(() => {
    if (!initialSessionId) return false;
    const turns = runs
      .filter((r) => (r.sessionId || `legacy-${r.id}`) === initialSessionId)
      .sort((a, b) => a.id - b.id);
    return turns[turns.length - 1]?.pushToMain ?? false;
  });
  const [confirmRestore, setConfirmRestore] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 历史记录以会话为单位：一个 session_id 一条，最新更新在前。
  const sessions = useMemo(() => groupSessions(runs), [runs]);
  const currentTurns = useMemo(
    () =>
      runs
        .filter((r) => (r.sessionId || `legacy-${r.id}`) === currentSessionId)
        .sort((a, b) => a.id - b.id),
    [runs, currentSessionId],
  );
  const anyRunning = currentTurns.some((r) => r.status === "running");
  const nowTick = useNowTick(anyRunning);
  const stopCurrent = useMutation({
    mutationFn: () => api.stopRuns({ sessionId: currentSessionId, allRunning: false }),
    onSuccess: () => patchStoppedRuns(queryClient, { sessionId: currentSessionId }),
    onError: (e) => setInputError(e instanceof Error ? e.message : "停止失败，请重试。"),
  });
  const selectedSession = sessions.find((x) => x.sessionId === selectedSessionId);

  const wake = useMutation({
    mutationFn: (text: string) =>
      api.wakeMuse({ kind, input: text, sessionId: currentSessionId, pushToMain }),
    onSuccess: (r, text) => {
      if (r.sessionId && r.sessionId !== currentSessionId) {
        setCurrentSessionId(r.sessionId);
      }
      setPendingText("");
      setInput("");
      // Show the new turn immediately from the response; getRuns
      // polling patches its status/result in place from here.
      insertWakeRun(queryClient, {
        id: r.runId,
        sessionId: r.sessionId || currentSessionId,
        kind,
        input: text,
        pushToMain,
        ok: r.ok,
      });
      if (!r.ok) markOverviewRefreshPending();
    },
    onError: (e) => {
      setPendingText("");
      setInputError(e instanceof Error ? e.message : "唤醒失败，请重试。");
    },
  });

  const grep = useMutation({
    mutationFn: (keyword: string) => api.searchFiles({ keyword }),
    onSuccess: (r, keyword) =>
      setGrepBlocks((prev) => [
        ...prev,
        { keyword, hits: r.hits, total: r.total, error: r.error },
      ]),
    onError: (e, keyword) =>
      setGrepBlocks((prev) => [
        ...prev,
        {
          keyword,
          hits: [],
          total: 0,
          error: e instanceof Error ? e.message : "即时检索失败。",
        },
      ]),
  });

  /** 气泡/历史标题文案：整理/审计的 input 是补充提示词，与默认请求
      一起显示；不填补充时只显示默认请求。 */
  const askText = (supplement: string, push = false) =>
    (cfg.optionalInput && supplement.trim()
      ? `${cfg.ask}\n补充要求：${supplement.trim()}`
      : supplement.trim() || cfg.ask) +
    (push ? "\n（结论推送到主聊天）" : "");

  const send = () => {
    const text = cfg.needsInput || cfg.optionalInput ? input.trim() : "";
    if (cfg.needsInput && !text) {
      setInputError(kind === "modify" ? "先写清要修改什么。" : "先输入检索关键词。");
      return;
    }
    setInputError("");
    setPendingText(askText(text, pushToMain));
    wake.mutate(text);
    if (kind === "search" && text) grep.mutate(text);
  };

  const newChat = () => {
    setCurrentSessionId(newSessionId());
    setRestored(false);
    setPushToMain(false);
    setConfirmRestore(false);
    setGrepBlocks([]);
    setPendingText("");
    setInput("");
    setInputError("");
    setSelectedSessionId(null);
    setPane("chat");
    focusInput();
  };

  /** Restore a whole history session (all its turns) as the current
      conversation; further sends keep appending to that session_id. */
  const restoreChat = (session: SessionGroup) => {
    setCurrentSessionId(session.sessionId);
    setRestored(true);
    setPushToMain(session.last.pushToMain);
    setConfirmRestore(false);
    setGrepBlocks([]);
    setPendingText("");
    setInput("");
    setInputError("");
    setPane("chat");
    focusInput();
  };
  const requestRestore = (session: SessionGroup) => {
    if (session.sessionId === currentSessionId) {
      setConfirmRestore(false);
      setPane("chat");
      return;
    }
    const hasCurrent =
      input.trim().length > 0 ||
      currentTurns.length > 0 ||
      grepBlocks.length > 0 ||
      pendingText.length > 0;
    if (!hasCurrent) {
      restoreChat(session);
    } else {
      setConfirmRestore(true);
    }
  };

  const turnSignature = currentTurns
    .map((r) => `${r.id}:${r.status}:${r.summary.length}`)
    .join("|");
  useEffect(() => {
    if (hidden || pane !== "chat") return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // Only when a turn is added / finishes / pending text changes —
    // background data merges must not yank the reading position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, pane, turnSignature, pendingText, grepBlocks.length]);

  // Autofocus only with a fine pointer: on phones it would pop the
  // keyboard over the conversation before the user asks to type.
  const focusInput = () => {
    if (window.matchMedia("(pointer: fine)").matches) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  useEffect(() => {
    if (hidden) return;
    if (pane === "chat") focusInput();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [hidden, pane, onClose]);

  const userBubble = (text: string, time?: string) => (
    <div className="flex justify-end">
      <div className="max-w-[88%] rounded-lg rounded-br-sm bg-[var(--accent)] px-3.5 py-2.5 text-sm text-[var(--on-accent)] md:max-w-[85%]">
        <p className="whitespace-pre-wrap break-words">{text}</p>
        {time && <p className="mt-1 text-right text-[11px] opacity-75">{time}</p>}
      </div>
    </div>
  );
  const claudeBubble = (run: Run) => (
    <div className="flex justify-start">
      <div className="max-w-full rounded-lg rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 md:max-w-[92%]">
        {run.status === "running" ? (
          <p className="flex items-center gap-2 text-sm text-[var(--dim)]">
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--warn)]"
            />
            Muse 执行中（{elapsedText(run.createdAtMs, nowTick)}，超 12 分钟自动超时），完成后回复会出现在这里…
          </p>
        ) : run.summary ? (
          <Markdown text={run.summary} resolvePath={resolvePath} onOpenPath={onOpenPath} />
        ) : (
          <p className="text-sm text-[var(--dim)]">（无回复内容）</p>
        )}
        <PushReceipt run={run} />
        <p className="mt-1.5 text-[11px] text-[var(--dim)]">
          Muse
          {run.finishedAt && ` · ${run.finishedAt}`}
          {run.status === "failed" && " · 执行失败"}
          {run.status === "cancelled" && " · 已停止"}
        </p>
      </div>
    </div>
  );
  const turnBubbles = (turns: Run[]) =>
    turns.map((r) => (
      <div key={r.id} className="space-y-2">
        {userBubble(askText(r.input, r.pushToMain), r.createdAt)}
        {claudeBubble(r)}
      </div>
    ));

  const headerBtn = (active: boolean) =>
    `flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-2 text-sm transition-colors md:px-2.5 md:py-1 ${
      active
        ? "border-[var(--accent)] bg-[var(--accent)] font-medium text-[var(--on-accent)]"
        : "border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]"
    }`;

  return (
    <div
      className={
        hidden
          ? "hidden"
          : "fixed inset-0 z-50 flex items-stretch justify-center bg-black/45 sm:items-center sm:p-4"
      }
      onClick={onClose}
      aria-hidden={hidden || undefined}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${cfg.label}对话`}
        className="flex h-dvh w-full max-w-2xl flex-col bg-[var(--bg)] shadow-xl sm:h-[80dvh] sm:rounded-lg sm:border sm:border-[var(--border)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 border-b border-[var(--border)] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
              <Tip label={cfg.label} text={`${cfg.desc}\n${SESSION_TIP_TEXT}`} mobileNote="none" bare>
                <h2 className="font-serif-cn shrink-0 text-base font-semibold">{cfg.label}</h2>
              </Tip>
            <button type="button" onClick={newChat} aria-label="新建聊天" className={headerBtn(false)}>
              <IconPlus />
              <span className="sm:hidden">新建</span>
              <span className="hidden sm:inline">新建聊天</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmRestore(false);
                setPane(pane === "chat" ? "history" : "chat");
              }}
              aria-label="历史记录"
              aria-pressed={pane !== "chat"}
              className={headerBtn(pane !== "chat")}
            >
              <IconHistory />
              <span className="sm:hidden">历史{sessions.length > 0 && `（${sessions.length}）`}</span>
              <span className="hidden sm:inline">历史记录{sessions.length > 0 && `（${sessions.length}）`}</span>
            </button>
            {pane === "chat" && currentTurns.length > 0 && (
              <span className="order-last basis-full text-xs text-[var(--dim)] md:order-none md:basis-auto">
                {restored ? "已恢复历史对话" : "当前对话"} · 共 {currentTurns.length} 轮
              </span>
            )}
            <button type="button" onClick={onClose} aria-label="关闭对话框" className={`${BTN_GHOST_SM} ml-auto shrink-0`}>
              关闭
            </button>
          </div>
        </div>

        {pane === "history" && (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {sessions.length === 0 ? (
              <p className="py-8 text-center text-sm text-[var(--dim)]">
                还没有历史会话，发送一条后会出现在这里。
              </p>
            ) : (
              <ul className={`divide-y divide-[var(--border)] ${CARD}`}>
                {sessions.map((session) => {
                  const title = askText(session.first.input);
                  const summaryTurn =
                    session.status === "failed" ? session.statusTurn : session.last;
                  const summary = summaryTurn.summary
                    ? plainSummary(summaryTurn.summary)
                    : session.status === "running"
                      ? "Muse 执行中…"
                      : "（无回复内容）";
                  return (
                    <li key={session.sessionId}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSessionId(session.sessionId);
                          setConfirmRestore(false);
                          setPane("historyDetail");
                        }}
                        aria-label={`查看会话：${title}（共 ${session.turns.length} 轮，${session.updatedAt}）`}
                        className="block w-full overflow-hidden rounded-md px-3 py-3 text-left transition-colors hover:bg-[var(--surface-alt)] md:max-h-[4.75rem] md:py-2"
                      >
                        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">
                            {title}
                          </span>
                          <span
                            className={`${CHIP} shrink-0`}
                            style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                          >
                            共 {session.turns.length} 轮
                          </span>
                          <span className="basis-full text-xs text-[var(--dim)] sm:shrink-0 sm:basis-auto">
                            {session.updatedAt}
                          </span>
                        </span>
                        <span
                          className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]"
                          style={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                          }}
                        >
                          {summary}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {pane === "historyDetail" && selectedSession && (
          <>
            <div className="flex shrink-0 items-center gap-2 px-3 pt-2">
              <button
                type="button"
                onClick={() => setPane("history")}
                aria-label="返回历史记录列表"
                className={`flex items-center gap-1.5 ${BTN_GHOST_SM}`}
              >
                <IconBack />
                历史记录
              </button>
              <span className="min-w-0 break-words text-xs text-[var(--dim)]">
                {askText(selectedSession.first.input)} · 共 {selectedSession.turns.length} 轮
              </span>
            </div>
            <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
              {turnBubbles(selectedSession.turns)}
            </div>
          </>
        )}

        {pane === "chat" && (
          <div
            ref={scrollRef}
            className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-3"
          >
            {currentTurns.length === 0 && !pendingText && grepBlocks.length === 0 && (
              <p className="py-6 text-center text-sm text-[var(--dim)]">
                {cfg.needsInput
                  ? "在下方输入后发送。"
                  : cfg.optionalInput
                    ? "可填写补充要求，或直接点「立即执行」唤醒 Muse。"
                    : "点下方「立即执行」唤醒 Muse。"}
              </p>
            )}
            <div className="space-y-4">
              {turnBubbles(currentTurns)}

              {grepBlocks.map((g, gi) => (
                <div key={gi} className="flex justify-start">
                  <div className="w-full rounded-lg rounded-bl-sm border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm md:max-w-[92%]">
                    <p className="font-medium">
                      即时检索「{g.keyword}」
                      {g.error ? "" : `：共 ${g.total} 处命中`}
                      {g.total > g.hits.length && `（显示前 ${g.hits.length} 处）`}
                    </p>
                    {g.error ? (
                      <p className="mt-1 text-[var(--accent)]">{g.error}</p>
                    ) : g.total === 0 ? (
                      <p className="mt-1 text-[var(--dim)]">没有命中。</p>
                    ) : (
                      <ul className="scroll-thin mt-2 max-h-56 divide-y divide-[var(--border)] overflow-y-auto pr-1">
                        {g.hits.map((h, i) => (
                          <li key={`${h.path}-${h.line}-${i}`} className="py-2 first:pt-0 last:pb-0">
                            <button
                              type="button"
                              onClick={() => onOpenPath(h.path)}
                              aria-label={`打开 ${h.path} 第 ${h.line} 行`}
                              className="font-path inline-flex min-h-11 items-center break-all rounded py-1 text-left text-[13px] text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
                            >
                              {h.path}:{h.line}
                            </button>
                            <p className="mt-0.5 break-words text-[var(--dim)]">{h.snippet}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ))}

              {pendingText && (
                <div className="flex justify-end">
                  <div className="max-w-[88%] rounded-lg rounded-br-sm bg-[var(--accent)] px-3.5 py-2.5 text-sm text-[var(--on-accent)] opacity-70 md:max-w-[85%]">
                    <p className="whitespace-pre-wrap break-words">{pendingText}</p>
                    <p className="mt-1 text-right text-[11px]">发送中…</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="pb-safe shrink-0 border-t border-[var(--border)] px-3 pt-2">
          {pane !== "chat" ? (
            confirmRestore && pane === "historyDetail" && selectedSession ? (
              <div className="flex flex-wrap items-center gap-2 pb-2" role="alertdialog" aria-label="确认恢复当前对话">
                <p className="min-w-0 flex-1 text-sm">
                  当前对话将被这段历史会话（共 {selectedSession.turns.length}{" "}
                  轮）替换，未发送的输入不会保留（历史记录仍可查看）。确认恢复？
                </p>
                <button
                  type="button"
                  onClick={() => restoreChat(selectedSession)}
                  className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
                >
                  确认恢复
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRestore(false)}
                  className={`${BTN_GHOST} flex-1 sm:flex-none`}
                >
                  取消
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2 pb-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmRestore(false);
                    setPane("chat");
                  }}
                  className={`${BTN_GHOST} flex-1 sm:flex-none`}
                >
                  返回对话
                </button>
                {pane === "historyDetail" && selectedSession && (
                  <button
                    type="button"
                    onClick={() => requestRestore(selectedSession)}
                    aria-label="恢复当前对话"
                    className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
                  >
                    恢复当前对话
                  </button>
                )}
              </div>
            )
          ) : (
            <>
              {inputError && (
                <p role="alert" className="mb-2 text-sm text-[var(--accent)]">
                  {inputError}
                </p>
              )}
              <Tip
                label="结论推送到主聊天"
                text="勾选后，任务完成时结论会排队，由主代理自动推送到主聊天并回写回执：结论摘要只作开头，全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）完整带上，你在主聊天看完直接回复编号（如「1A 2B」）即可决策，无需回空间查看；任务本身没有发送工具、推不了，所以走主代理通道：结论入队后待推送镜像（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（你在空间里时离开空间落盘、不在空间时立即落盘），每分钟纯脚本静默检查镜像（空静默零 AI），有待推送约 1 分钟内唤醒主代理推送（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）；空间如实显示待推送/已推送/推送失败，失败会保留队列自动重试，全程无需你操作。空间里仍保留完整结构化回复与历史。勾选状态按会话保持，新建聊天默认不勾。"
                mobileNote="none"
                bare
              >
                <label className="flex min-h-11 w-fit cursor-pointer items-center gap-2 py-1 pr-2 text-sm md:min-h-0">
                  <input
                    type="checkbox"
                    aria-label="结论推送到主聊天"
                    checked={pushToMain}
                    onChange={(e) => setPushToMain(e.target.checked)}
                    className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
                  />
                  结论推送到主聊天
                </label>
              </Tip>
              {cfg.needsInput ? (
                <div className="flex items-end gap-2 pb-2">
                  <textarea
                    ref={inputRef}
                    aria-label={kind === "modify" ? "修改要求" : "检索关键词"}
                    {...FIELDS.wakeMuse.input}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (!wake.isPending) send();
                      }
                    }}
                    placeholder={cfg.placeholder}
                    rows={2}
                    className="min-w-0 flex-1 resize-none rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base md:py-2 md:text-sm"
                  />
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "发送"}
                  </button>
                </div>
              ) : cfg.optionalInput ? (
                <div className="flex items-end gap-2 pb-2">
                  <textarea
                    ref={inputRef}
                    aria-label={`${cfg.label}补充要求（可选）`}
                    {...FIELDS.wakeMuse.input}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (!wake.isPending) send();
                      }
                    }}
                    placeholder={cfg.placeholder}
                    rows={2}
                    className="min-w-0 flex-1 resize-none rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base md:py-2 md:text-sm"
                  />
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "立即执行"}
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-end gap-2 pb-2">
                  {anyRunning && (
                    <>
                      <p className="flex-1 text-sm text-[var(--dim)]">
                        已有任务执行中（{elapsedText(currentTurns.find((r) => r.status === "running")?.createdAtMs ?? Date.now(), nowTick)}）…
                      </p>
                      <button
                        type="button"
                        disabled={stopCurrent.isPending}
                        onClick={() => stopCurrent.mutate()}
                        aria-label="停止当前会话执行中的任务"
                        className="shrink-0 rounded-md border border-[var(--accent)] px-4 py-3 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] md:py-2.5"
                      >
                        {stopCurrent.isPending ? "停止中…" : "停止"}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={wake.isPending}
                    onClick={send}
                    className={`shrink-0 px-5 py-3 md:py-2.5 ${BTN_PRIMARY}`}
                  >
                    {wake.isPending ? "发送中…" : "立即执行"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
