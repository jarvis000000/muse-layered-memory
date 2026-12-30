// domain/schemas.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { z } from "@hatch/space-sdk";

export const fileOut = z.object({
  path: z.string(),
  group: z.string(),
  scene: z.string(),
  sizeBytes: z.number(),
  chars: z.number(),
  modifiedAt: z.string(),
  readonly: z.boolean(),
  // Content was truncated in the snapshot (>950k chars): listed for
  // inventory, but editing it in the space is blocked so a save cannot
  // destroy the part that was not carried in. Older snapshots default false.
  truncated: z.boolean().default(false),
  // sha256 of full content (collector/privileged). Incremental import
  // transfers only files whose hash changed; scan cache keys on it.
  // Older snapshots default "" (treated as changed once, then hashed).
  contentHash: z.string().default(""),
});

export const hookOut = z.object({
  id: z.string(),
  // daily = hourly poll + daily formal scan; push = 1-minute silent
  // pending-push mirror check. Older snapshots default to daily.
  kind: z.enum(["daily", "push"]).default("daily"),
  name: z.string(),
  enabled: z.boolean().nullable(),
  desiredEnabled: z.boolean().nullable(),
  pollIntervalSecs: z.number(),
  triggerDesc: z.string(),
  scriptPath: z.string(),
  extraPaths: z.array(z.string()),
  lastPollAt: z.string(),
  lastFormalAt: z.string(),
  lastFormalResult: z.string(),
  nextFormalAt: z.string(),
  records: z.array(
    z.object({
      at: z.string(),
      label: z.string(),
      result: z.string(),
      dryRun: z.boolean(),
    }),
  ),
});

export const runOut = z.object({
  id: z.number(),
  sessionId: z.string(),
  kind: z.string(),
  kindLabel: z.string(),
  input: z.string(),
  status: z.string(),
  summary: z.string(),
  pushToMain: z.boolean(),
  /** Receipt: true only after the main agent pushed the queued
      conclusion to the main chat and confirmed via markPushed. */
  pushedToMain: z.boolean(),
  pushedAt: z.string(),
  pushError: z.string(),
  /** Push queue state for checked turns: waiting (still running) /
      pending (queued for the main agent) / pushed / failed (last
      main-agent attempt failed, still queued for retry). "none" when
      the push box was never checked. */
  pushState: z.enum(["none", "waiting", "pending", "pushed", "failed"]),
  /** Main-agent push attempts recorded for this turn. */
  pushAttempts: z.number(),
  createdAt: z.string(),
  finishedAt: z.string(),
  /** Epoch ms for live elapsed-time display on running turns. */
  createdAtMs: z.number(),
  finishedAtMs: z.number(),
});

export const KIND_LABELS: Record<string, string> = {
  organize: "整理记忆",
  modify: "修改记忆",
  search: "检索记忆",
  audit: "运行记忆审计",
  cleanup: "立即旁聊清理扫描",
  toggle: "钩子启停",
  refresh: "同步记忆快照",
  apply: "写回记忆文件",
  backup: "备份管理",
  restrict: "删除限制文案",
  "whitelist-sync": "白名单同步（旁聊钩子）",
  repush: "补推主聊天",
  writeback: "统一落盘（写队列）",
  "update-check": "检查方案更新",
  "update-main-chat": "去主聊天更新",
};

export const RUNS_LIMIT = 500;

/* ---------------- 卡住任务：超时自动标记 + 手动停止 ----------------
   ：任务记录里一直有「执行中」的 Muse（白名单同步
   等旧唤醒任务回写丢失后永久 running）。口径：running 超过 12 分钟未（与写队列落盘回执窗口 WRITE_FLUSH_TIMEOUT_MS 统一为 12 分钟，派发任务不会先于回执窗口被判超时）
   回写，打开空间/轮询时自动标记超时失败，不再永久执行中；界面另有
   「停止」按钮手动取消。停止/超时后 token 清空，迟到的 saveTaskResult
   回写会被拒绝（只接受 running），不会覆盖已取消/超时状态。后台任务
   本身无法从空间强杀，停止的含义是空间不再等待它。 */
export const RUN_TIMEOUT_MS = 12 * 60_000;

/** One file in ~/workspace/memory-tools/backups/. Backups are made before
    every edit/organize/modify; retention is opt-in (default off, report-only;
    owner enables via retention-config.json): when enabled, per
    source keep newest 5, delete >30 days, never the newest copy,
    run daily by the pure-script hook. sourcePath is the
    guessed original memory file ("" when unrecognized), used for restore. */
export const backupOut = z.object({
  name: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
  sourcePath: z.string(),
  truncated: z.boolean(),
  // Collector sha256; legacy stored snapshots default "" (unknown
  // -> re-transfer once, then hash-known).
  contentHash: z.string().max(80).default(""),
});

export const BACKUP_DIR = "~/workspace/memory-tools/backups/";

/** Write-queue status shown in the page header: 待落盘 N 项 / 落盘中 /
    落盘失败 N 项（保留重试）. total = pending + flushing + failed. */
export const writeQueueOut = z.object({
  pending: z.number(),
  flushing: z.number(),
  failed: z.number(),
  total: z.number(),
  lastError: z.string(),
  updatedAt: z.string(),
  /** Earliest enqueue time (Asia/Shanghai) among pending/failed ops,
      "" when nothing is waiting. */
  oldestPendingAt: z.string(),
  /** How the waiting ops are expected to land (leave flush / stranded
      poll flush / manual retry / awaiting receipt), "" when idle. */
  expectedFlush: z.string(),
});

export type WriteQueueSummary = z.infer<typeof writeQueueOut>;

export const EMPTY_WRITE_QUEUE: WriteQueueSummary = {
  pending: 0,
  flushing: 0,
  failed: 0,
  total: 0,
  lastError: "",
  updatedAt: "",
  oldestPendingAt: "",
  expectedFlush: "",
};

export const overviewResponse = z.object({
  isOwner: z.boolean(),
  files: z.array(fileOut),
  groupOrder: z.array(z.string()),
  memoryChars: z.number(),
  topicCount: z.number(),
  dailyCount: z.number(),
  peopleCount: z.number(),
  auditOk: z.boolean().nullable(),
  auditOutput: z.string(),
  auditWarnings: z.array(z.string()),
  auditDegradedReasons: z.array(z.string()),
  hooks: z.array(hookOut),
  backups: z.array(backupOut),
  backupDir: z.string(),
  backupTotalBytes: z.number(),
  whitelistCount: z.number(),
  runs: z.array(runOut),
  /** True when older task history exists beyond the runs limit. */
  runsCapped: z.boolean().default(false),
  writeQueue: writeQueueOut,
  /** External snapshot version (agent/script storeSnapshot only, never
      the owner's own optimistic edits): the open page polls it and
      hot-merges AI edits in place when it changes. */
  snapshotVersion: z.string(),
  /** Last zero-AI snapshot import failure (P0-2): shown in the overview
      instead of failing silently; "" when the last import succeeded. */
  refreshError: z.string(),
  /** True while an open-triggered snapshot sync is running (stale
      snapshot >30min on open: zero-AI import or wake fallback). */
  snapshotSyncing: z.boolean(),
  readAt: z.string(),
  snapshotAt: z.string(),
  source: z.string(),
  error: z.string(),
});

export const EMPTY_OVERVIEW: z.infer<typeof overviewResponse> = {
  isOwner: false,
  files: [],
  groupOrder: [],
  memoryChars: 0,
  topicCount: 0,
  dailyCount: 0,
  peopleCount: 0,
  auditOk: null,
  auditOutput: "",
  auditWarnings: [],
  auditDegradedReasons: [],
  hooks: [],
  backups: [],
  backupDir: BACKUP_DIR,
  backupTotalBytes: 0,
  whitelistCount: 0,
  runs: [],
  runsCapped: false,
  writeQueue: EMPTY_WRITE_QUEUE,
  snapshotVersion: "",
  refreshError: "",
  snapshotSyncing: false,
  readAt: "",
  snapshotAt: "",
  source: "",
  error: "",
};

/* ---------------- 写队列落盘预览（只读明细） ----------------
   Owner clicks the 待落盘计数 chip to see WHAT will land before
   flushing: kind, target file, summary, enqueue time, status.
   Read-only and owner-only; the response NEVER carries payloadJson,
   batchId or token (payloads can hold full file contents). Target
   is derived from the payload's path-like fields only. */
export const writeQueuePreviewItemOut = z.object({
  id: z.number(),
  kind: z.string(),
  kindLabel: z.string(),
  target: z.string(),
  summary: z.string(),
  status: z.string(),
  statusLabel: z.string(),
  // Explicit cancellation classification so the client never
  // guesses from error text: superseded (a newer state replaced
  // this op — not a failure, never retried, excluded from the
  // 待落盘 count) and cancelledKind ("" / "readonly" /
  // "superseded" / "superseded-by-queued"). Item construction
  // lives in serverLogic.buildWriteQueuePreviewItem
  // (behaviour-tested there).
  superseded: z.boolean(),
  cancelledKind: z.enum(["", "readonly", "superseded", "superseded-by-queued"]),
  enqueuedAt: z.string(),
  updatedAt: z.string(),
  attempts: z.number(),
  error: z.string(),
});

export const restrictionHitOut = z.object({
  hash: z.string(),
  path: z.string(),
  group: z.string(),
  line: z.number(),
  text: z.string(),
  labels: z.array(z.string()),
  matched: z.string(),
});

export const whitelistItemOut = z.object({
  hash: z.string(),
  path: z.string(),
  line: z.number(),
  snippet: z.string(),
  addedAt: z.string(),
});

export const inventoryScopeOut = z.object({
  ok: z.boolean(),
  defaults: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      kind: z.string(),
      label: z.string(),
      readonly: z.boolean(),
      removed: z.boolean(),
    }),
  ),
  added: z.array(z.object({ path: z.string(), kind: z.string() })),
  removedDefaults: z.array(z.string()),
  entriesCount: z.number(),
  updatedAt: z.string(),
  needsConfirm: z.boolean(),
  /** Desired scope not yet proven landed in inventory-scope.json. */
  pendingFlush: z.boolean().default(false),
  pendingStatus: z
    .enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"])
    .default(""),
  writeQueue: writeQueueOut,
  error: z.string(),
});

export type InventoryScopeOut = z.infer<typeof inventoryScopeOut>;

export const imagePreviewResponse = z.object({
  path: z.string(),
  status: z.enum(["ready", "pending", "failed"]),
  url: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  error: z.string(),
});

export type ImagePreviewOut = z.infer<typeof imagePreviewResponse>;

export const aboutOut = z.object({
  repo: z.string(),
  repoUrl: z.string(),
  clonePath: z.string(),
  checkScript: z.string(),
  localVersion: z.string(),
  remoteVersion: z.string(),
  updateAvailable: z.boolean().nullable(),
  cloneExists: z.boolean().nullable(),
  needsDeployStamp: z.boolean(),
  /** normal = no local clone (version-stamp compare) |
      maintainer = local clone (HEAD compare). Display only: both
      modes use the same differ-only verdict and main-chat update. */
  mode: z.enum(["normal", "maintainer"]),
  /** Canonical stamp fields (version is the int 1, 0 = unknown). */
  schemeVersion: z.number(),
  schemeCommit: z.string(),
  schemeDeployedAt: z.string(),
  schemeSource: z.string(),
  schemeVersionFile: z.string(),
  /** unknown | checking | up-to-date | update-available |
      needs-deploy-stamp | inconclusive | failed */
  status: z.string(),
  statusText: z.string(),
  lastCheckedAt: z.string(),
  message: z.string(),
  hookEnabled: z.boolean().nullable(),
  hookLastFormalAt: z.string(),
  hookLastFormalResult: z.string(),
  hookNextFormalAt: z.string(),
  latestRunId: z.number(),
  error: z.string(),
});

export type AboutOut = z.infer<typeof aboutOut>;
