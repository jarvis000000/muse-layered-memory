// types.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields";
import { type Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { type HotMergeTracker } from "./hotMerge";

export const FIELDS = actionFields<typeof Actions>();

export type Overview = ApiResponse<typeof api, "getOverview">;

export type RunsPoll = ApiResponse<typeof api, "getRuns">;

export type MemFile = Overview["files"][number];

export type Hook = Overview["hooks"][number];

export type Backup = Overview["backups"][number];

export type Run = Overview["runs"][number];

export type WakeKind = "organize" | "modify" | "search" | "audit" | "cleanup";

export type View =
  | { type: "panel" }
  | { type: "file"; path: string }
  | { type: "hook"; id: string }
  | { type: "backup"; name: string };

export type SortKey = "default" | "name" | "modified" | "size" | "chars";

export interface GrepResult {
  keyword: string;
  hits: Array<{ path: string; line: number; snippet: string }>;
  total: number;
  error: string;
}

type ScanResult = ApiResponse<typeof api, "scanRestrictions">;

export type ScanHit = ScanResult["hits"][number];

/** 限制文案扫描状态由 App 持有：切换分类再回来，扫描结果与勾选不丢。 */
export interface ScanState {
  result: ScanResult | null;
  selected: string[];
  includeScripts: boolean;
  pendingRunId: number | null;
  handledRunId: number | null;
  notice: string;
  error: string;
}

/** One step in the in-app navigation stack, restored by 返回上一页. */
export interface NavSnapshot {
  view: View;
  category: string;
  dialogKind: WakeKind | null;
  dialogVisible: boolean;
  scrollY: number;
}

/* 「全部文件」树状导航（）：两个根节点「方案内置」
   与「我的记忆」各自带展开/收起箭头，默认都展开；点根节点行或箭头
   切换，收起后只剩根节点行（带该组分类数/文件数），展开显示缩进
   的分类子节点（带树状引导线）。展开状态由 App 持有、桌面侧栏与
   手机分类抽屉共用：切换分类、关开抽屉都不重置，刷新恢复默认展开。 */
export type TreeRootId = "builtin" | "own";

export type TreeOpenState = Record<TreeRootId, boolean>;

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
export type QueryClientT = ReturnType<typeof useQueryClient>;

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

/* ---------------- 写队列状态：待落盘 N 项 ----------------
   所有写真实 home 的操作（白名单、删行、删文件、钩子启停、文件保存、
   待推送镜像、删备份）先入写队列，界面原地热更新；离开空间/页面
   隐藏时统一批量唤醒 Muse 一次落盘。状态常驻可见，失败保留重试，
   也可点「立即落盘」手动触发同一批量落盘。 */
export type WriteQueue = Overview["writeQueue"];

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

export type RefreshMemorySource = "sync-button" | "audit-dialog" | "force-confirm";

export type InventoryScope = ApiResponse<typeof api, "getInventoryScope">;

/* ---------------- 文件详情子页面 ---------------- */

/** One keyword occurrence in the file: char offset + 1-based line. */
export interface HitOccurrence {
  offset: number;
  line: number;
}

/* ---------------- 关于：方案仓库版本与更新 ----------------
   收在方案内置管理区。只比对本地与远端是否不同：检查更新唤醒
   Muse 跑 check_update.py 回写状态；不同即显示有更新，并提供
   「复制更新提示词」按钮，引导用户去主聊天粘贴发送——空间不
   自动派发更新到主聊天执行。提示词要求 Muse 先展示变更清单
   等用户确认，确认后才备份、拉取/合并增量部署（保本地改动、
   不动记忆数据）、部署后验证汇报。空间内不拉取、不部署。 */

export type About = ApiResponse<typeof api, "getAbout">;

/* ---------------- 唤醒对话弹窗（新建聊天 / 历史记录） ---------------- */

export interface GrepBlock {
  keyword: string;
  hits: Array<{ path: string; line: number; snippet: string }>;
  total: number;
  error: string;
}

export type DialogPane = "chat" | "history" | "historyDetail";
