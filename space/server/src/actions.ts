import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, gt, inArray, lt, ne, notExists, or, sql } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import {
  DEFAULT_INVENTORY_SCOPE,
  effectiveInventoryScope,
  hasTimestampedBackupNote,
  isAllowedBackupName,
  isEvidenceLogPath,
  isL0Path,
  isReadonlyScriptPath,
  isRemovedDefaultPath,
  normalizeManagedPath,
  readonlyWriteError,
  readonlyWriteTargets,
  parseInventoryScopeState,
  partitionSnapshotEntries,
  validateInventoryScopeEdit,
  type CustomScopeEntry,
  type EffectiveScopeEntry,
} from "./pathPolicy";
import * as schema from "./schema";
import {
  AUDIT_SLICE_CAPS,
  DONE_DEDUPE_EXEMPT_KINDS,
  WRITE_OP_FLUSH_TIMEOUT_ERROR,
  boolSettingReceiptNoteOk,
  buildWriteQueuePreviewItem,
  duplicateSnapshotKey,
  leaveFlushIncludesFailed,
  parseBoolDesiredState,
  pendingClaimReport,
  restrictionScanCachePlan,
  snapshotFileContentComplete,
  snapshotSideEffectsFresh,
  strandedFlushEligible,
  cappedList,
  codePointLength,
  casMutate,
  createKeyedSerializer,
  decideUpdateCheckClaim,
  fingerprintUpToDate,
  flushingFailureCaseSql,
  isOlderCapturedAt,
  isSweepableRunStatus,
  isOwnerViewer,
  isValidCapturedAt,
  markPushedDecision,
  mergeDeleteBackupsPayload,
  NON_BLANK_SUMMARY_SQL,
  buildDeleteFileOp,
  crossSiblingAlreadyRepaired,
  flushingFailureCrossVerdict,
  mergeFlushingFailureSiblingPayload,
  parseAuditStateMirror,
  parseCapturedAtMs,
  pickWriteQueueLastError,
  planAuditMirrorCasWrite,
  planAuditMirrorRefresh,
  planRefreshMemory,
  pushClaimable,
  queuedSiblingGuardSql,
  resolveAuditState,
  samePendingMirrorState,
  selectDoneRowsToPrune,
  settleEnqueuedSummary,
  shouldPublishSnapshotVersion,
  sortOverlayOps,
  SETTING_SUPERSEDED_ERROR,
  settingReconciliation,
  supersededSettingRowIds,
  shouldClearHookDesired,
  snapshotContentComplete,
  snapshotRefusalReport,
  updateCheckClaimHolder,
  updateCheckingMayOverwrite,
  updateResultMayOverwrite,
  whitelistPruneVerdict,
  type SettingPendingStatus,
} from "./serverLogic";
import {
  buildPraiseMemorySettingOp,
  parsePraiseDesiredState,
  PRAISE_SUPERSEDED_ERROR,
  praiseReconciliation,
  runGetPraiseMemorySetting,
  runSetPraiseMemorySetting,
  serializePraiseDesiredState,
  supersededPraiseRowIds,
  type PraiseDesiredState,
  type PraisePendingStatus,
} from "./praiseMemorySetting";

// Owner-only memory management. The space runtime cannot read the owner's
// home files directly (live privileged read returns empty; the privileged
// filesystem is an isolated sandbox, NOT the owner's home — privileged
// "direct writes" silently landed in the sandbox,  root cause),
// so Muse pushes a real snapshot (collector script -> saveSnapshot) and
// the page reads that. Every write that must land in the real home
// (whitelist JSON, pending-push mirror, file save/delete, restriction-line
// delete, hook toggle, backup delete) updates the snapshot/DB
// optimistically (UI hot-updates in place, never reloads) and enqueues in
// write_queue; when the owner leaves the space / the page hides, ONE
// batched wake applies the whole queue to the real home and receipts each
// op. Wake buttons spawn the user's Muse agent for judgment work, which
// writes results back through saveTaskResult and refreshes the snapshot
// through saveSnapshot; the open page hot-merges that snapshot in place.

/* Platform-auth assumption: isOwner trusts the space runtime's viewer
   (isOwner flag, or a local session whose userId is the space owner).
   Owner-only actions without a callback token (listPendingPushes /
   markPushed, inventory-scope edits, wake/stop, ...) cannot be bound
   to a run/kind beyond this check — the main agent acting as the
   owner's delegate arrives as owner by design, and nothing here can
   distinguish delegate from owner. If the platform viewer were
   spoofable, every owner-only action would be exposed; that trust is
   the platform's, not something a per-action token can add. Spawned
   tasks instead carry per-run callback tokens, bound per action
   below (saveTaskResult: runId+sessionId+token; saveUpdateCheckResult:
   kind=update-check+runId+sessionId+token; write-queue batch:
   batchId+token; saveImagePreview: path+token; saveSnapshot:
   SNAPSHOT_PUSH_KINDS+runId+sessionId+token). */
function isOwner(ctx: Ctx): boolean {
  // Explicit isOwner=false is authoritative (delegate-on-behalf-of
  // a connection carries the owner's userId): never fall back to
  // the userId heuristic then. See serverLogic.isOwnerViewer.
  return isOwnerViewer(ctx.viewer);
}

/** Per-key serializer for multi-effect handlers whose steps must
 * not interleave with a concurrent call for the same target:
 * setting get-migrate/set (persist desired -> enqueue op ->
 * marker), hook toggles per hook, image preview claim per path.
 * Keys are namespaced ("setting:praise", "hook:<id>",
 * "image:<path>") so unrelated targets never block each other. */
const keyedSerializer = createKeyedSerializer();

const fileOut = z.object({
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

const hookOut = z.object({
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

const runOut = z.object({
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

const KIND_LABELS: Record<string, string> = {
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

function fmtTime(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const RUNS_LIMIT = 500;

/** Recent runs + whether older history was cut by RUNS_LIMIT
 * (fetch one extra row so truncation is reported, never silent). */
async function loadRunsCapped(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rowsPlus = await db
    .select()
    .from(schema.taskRuns)
    .orderBy(desc(schema.taskRuns.id))
    .limit(RUNS_LIMIT + 1);
  const { items: rows, capped } = cappedList(rowsPlus, RUNS_LIMIT);
  // Push state for exactly the runs shown (incl. repush targets):
  // a newest-500 pending_pushes window silently dropped the push
  // state of shown runs once pushed history grew past 500 rows.
  const pushRunIds = [
    ...new Set(rows.map((r) => r.repushOfRunId ?? r.id)),
  ];
  const pushes =
    pushRunIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.pendingPushes)
          .where(inArray(schema.pendingPushes.runId, pushRunIds));
  const pushByRun = new Map(pushes.map((p) => [p.runId, p]));
  const runs = rows.map((r) => {
    const queued = pushByRun.get(r.repushOfRunId ?? r.id);
    const pushState =
      // Legacy update-main-chat handoffs are retired (copy-prompt
      // flow now): never show them as still awaiting push.
      r.kind === "update-main-chat" || r.pushToMain !== 1
        ? ("none" as const)
        : r.pushedToMain === 1 || queued?.status === "pushed"
          ? ("pushed" as const)
          : queued
            ? queued.status === "claimed"
              ? ("pending" as const)
              : queued.status
            : r.status === "running"
              ? ("waiting" as const)
              : ("failed" as const);
    return {
      id: r.id,
      sessionId: r.sessionId || `legacy-${r.id}`,
      kind: r.kind,
      kindLabel: KIND_LABELS[r.kind] ?? r.kind,
      input: r.input,
      status: r.status,
      summary: r.summary,
      pushToMain: r.pushToMain === 1,
      pushedToMain: r.pushedToMain === 1 || queued?.status === "pushed",
      pushedAt: fmtTime(r.pushedAt ?? queued?.pushedAt ?? null),
      pushError: queued?.status === "failed" ? queued.error || r.pushError : r.pushError,
      pushState,
      pushAttempts: queued?.attempts ?? 0,
      createdAt: fmtTime(r.createdAt),
      finishedAt: fmtTime(r.finishedAt),
      createdAtMs: r.createdAt.getTime(),
      finishedAtMs: r.finishedAt?.getTime() ?? 0,
    };
  });
  return { runs, capped };
}

/* ---------------- 卡住任务：超时自动标记 + 手动停止 ----------------
   ：任务记录里一直有「执行中」的 Muse（白名单同步
   等旧唤醒任务回写丢失后永久 running）。口径：running 超过 12 分钟未（与写队列落盘回执窗口 WRITE_FLUSH_TIMEOUT_MS 统一为 12 分钟，派发任务不会先于回执窗口被判超时）
   回写，打开空间/轮询时自动标记超时失败，不再永久执行中；界面另有
   「停止」按钮手动取消。停止/超时后 token 清空，迟到的 saveTaskResult
   回写会被拒绝（只接受 running），不会覆盖已取消/超时状态。后台任务
   本身无法从空间强杀，停止的含义是空间不再等待它。 */
const RUN_TIMEOUT_MS = 12 * 60_000;

async function expireStaleRuns(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - RUN_TIMEOUT_MS;
  // Stale-only, oldest first: an unordered running window let
  // fresh runs bury stale ones past the limit forever.
  const stale = await db
    .select()
    .from(schema.taskRuns)
    .where(
      and(
        eq(schema.taskRuns.status, "running"),
        lt(schema.taskRuns.createdAt, new Date(cutoff)),
      ),
    )
    .orderBy(asc(schema.taskRuns.createdAt))
    .limit(200);
  let expired = 0;
  for (const r of stale) {
    const updated = await db
      .update(schema.taskRuns)
      .set({
        status: "failed",
        summary:
          r.summary.trim() ||
          "已超时：执行超过 12 分钟未回写结果，空间已自动标记超时失败，不再等待。后台任务若仍在运行，其迟到回写会被拒绝；需要的话重新发送一次。",
        token: "",
        finishedAt: new Date(),
      })
      .where(
        and(
          eq(schema.taskRuns.id, r.id),
          eq(schema.taskRuns.status, "running"),
        ),
      )
      .returning({ id: schema.taskRuns.id });
    expired += updated.length;
  }
  return expired;
}

/** Mark a just-inserted running run failed when its spawn did
 * not happen (result !ok OR spawnTask threw): a run nobody was
 * woken for must never sit in fake "running" until the stale
 * sweep. Guarded by id + running + token so a fast receipt /
 * manual stop that already transitioned it is never overwritten. */
async function failSpawnedRun(
  ctx: Ctx,
  runId: number,
  token: string,
  error: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.taskRuns)
    .set({
      status: "failed",
      summary: `唤醒 Muse 失败：${error}`,
      token: "",
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.taskRuns.id, runId),
        eq(schema.taskRuns.status, "running"),
        eq(schema.taskRuns.token, token),
      ),
    )
    .catch(() => undefined);
}

/** One file in ~/workspace/memory-tools/backups/. Backups are made before
    every edit/organize/modify; retention is opt-in (default off, report-only;
    owner enables via retention-config.json): when enabled, per
    source keep newest 5, delete >30 days, never the newest copy,
    run daily by the pure-script hook. sourcePath is the
    guessed original memory file ("" when unrecognized), used for restore. */
const backupOut = z.object({
  name: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
  sourcePath: z.string(),
  truncated: z.boolean(),
  // Collector sha256; legacy stored snapshots default "" (unknown
  // -> re-transfer once, then hash-known).
  contentHash: z.string().max(80).default(""),
});

const BACKUP_DIR = "~/workspace/memory-tools/backups/";

/** Write-queue status shown in the page header: 待落盘 N 项 / 落盘中 /
    落盘失败 N 项（保留重试）. total = pending + flushing + failed. */
const writeQueueOut = z.object({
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
type WriteQueueSummary = z.infer<typeof writeQueueOut>;
const EMPTY_WRITE_QUEUE: WriteQueueSummary = {
  pending: 0,
  flushing: 0,
  failed: 0,
  total: 0,
  lastError: "",
  updatedAt: "",
  oldestPendingAt: "",
  expectedFlush: "",
};

const overviewResponse = z.object({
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

const EMPTY_OVERVIEW: z.infer<typeof overviewResponse> = {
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

/** Grace window for a just-deleted custom盘点 entry: it stays in
    the VALIDATION scope this long so the stored snapshot and any
    in-flight collector snapshot carrying its files keep importing
    and displaying, instead of the whole snapshot going invalid the
    moment the owner deletes the entry. It is NOT synced to the
    collector (collection drops the files on the next run) and
    after the window import simply filters the entries out. */
const RETIRED_CUSTOM_WINDOW_MS = 7 * 24 * 3600_000;

/** Validation scope from app_state (inventory_scope): defaults
    minus removedDefaults plus the owner's custom additions, PLUS
    retired customs inside the grace window. Import/read validation
    only (snapshot import, incremental import, backup sourcePath,
    readFile/search/whitelist-add): retiredCustom exists solely so a
    just-deleted custom entry's files keep importing/displaying for
    the grace window — it never grants write permission. Write entry
    points (saveFile/deleteFile/deleteRestrictionLines) must use
    loadWritableScopeEntries below instead. removedDefaults never
    shrink import validation (a just-removed default file still
    imports, then disappears from the next collection) but DO shrink
    writability (removedDefaultWriteError, matching apply script). */
async function loadEffectiveScopeEntries(
  ctx: Ctx,
): Promise<EffectiveScopeEntry[]> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    // Corrupt desired scope is not an empty scope: refusing
    // here keeps import/read validation from filtering custom
    // files against an invented empty list.
    throw new Error(
      "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请在「盘点范围」重新保存修复。",
    );
  }
  const entries = effectiveInventoryScope(state.added, state.removedDefaults);
  const now = Date.now();
  const addedKeys = new Set(state.added.map((e) => `${e.kind}:${e.path}`));
  for (const r of state.retiredCustom) {
    if (now - r.removedAtMs > RETIRED_CUSTOM_WINDOW_MS) continue;
    if (addedKeys.has(`${r.kind}:${r.path}`)) continue;
    entries.push({
      path: r.path,
      kind: r.kind,
      source: "custom",
      label: "自定义（删除保留窗口）",
      readonly: false,
    });
  }
  return entries;
}

/** Current writable scope: static defaults not removed plus
    state.added — NO retiredCustom grace entries. This (together
    with removedDefaultWriteError, which shrinks the static side)
    is the only scope save/delete/delete-lines may authorize
    against: deleting a custom盘点 entry immediately revokes
    writability for its files, even while they still import and
    display under the validation scope above. Re-adding the entry
    in 「盘点范围」 restores writability. */
async function loadWritableScopeEntries(
  ctx: Ctx,
): Promise<EffectiveScopeEntry[]> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    throw new Error(
      "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请在「盘点范围」重新保存修复。",
    );
  }
  return effectiveInventoryScope(state.added, state.removedDefaults);
}

/** Writability gate for removed defaults: collection (collector)
    and queue-apply (apply_write_queue.py) both drop removed
    defaults, so the server refuses save/delete/delete-lines for
    them too — both sides agree instead of queueing an edit the
    apply script will reject. MEMORY.md is always excepted. */
async function removedDefaultWriteError(
  ctx: Ctx,
  path: string,
): Promise<string> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    return "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请先在「盘点范围」重新保存修复再编辑。";
  }
  return isRemovedDefaultPath(path, state.removedDefaults)
    ? `该文件已从盘点范围移除（默认范围删除），不再采集也不可在空间编辑：${path}；如需编辑，先在「盘点范围」恢复该默认条目。`
    : "";
}

/** Snapshot schema (structural). Path inventory is NOT enforced
    here: validateSnapshotData filters out-of-inventory entries
    instead of rejecting the whole snapshot, so deleting a custom
    盘点 entry (or a stale collector file) can never invalidate
    everything else. Structural damage still rejects. */
function makeSnapshotSchema() {
  return z.object({
  files: z
    .array(
      fileOut.extend({
        path: z.string().min(1).max(300),
        content: z.string().max(1_000_000),
      }),
    )
    .min(1)
    .max(2000),
  groupOrder: z.array(z.string()).max(80),
  memoryChars: z.number().int().min(1),
  topicCount: z.number().int().min(0),
  dailyCount: z.number().int().min(0),
  peopleCount: z.number().int().min(0),
  auditOk: z.boolean().nullable(),
  // Audit-slice caps shared with planAuditMirrorRefresh truncation
  // (serverLogic AUDIT_SLICE_CAPS) so a mirror refresh can never
  // merge a slice this schema would reject on the next load.
  auditOutput: z.string().max(AUDIT_SLICE_CAPS.auditOutputChars),
  auditWarnings: z
    .array(z.string().max(AUDIT_SLICE_CAPS.auditWarningChars))
    .max(AUDIT_SLICE_CAPS.auditWarnings),
  auditDegradedReasons: z
    .array(z.string().max(AUDIT_SLICE_CAPS.auditDegradedReasonChars))
    .max(AUDIT_SLICE_CAPS.auditDegradedReasons)
    .default([]),
  hooks: z
    .array(hookOut.omit({ desiredEnabled: true }))
    .max(AUDIT_SLICE_CAPS.hooks),
  // Older snapshots predate backup management; default keeps them valid
  // until the next sync pushes the real backup list.
  backups: z
    .array(backupOut.extend({ content: z.string().max(400_000) }))
    .max(1000)
    .default([]),
  backupDir: z.string().max(200).default(BACKUP_DIR),
  capturedAt: z.string().min(1).max(AUDIT_SLICE_CAPS.capturedAtChars),
  // Collector content fingerprint (path+contentHash+size set);
  // legacy snapshots predate it and default to "" (unknown, never
  // treated as fingerprint-equal).
  fingerprint: z.string().max(80).default(""),
  });
}
type Snapshot = z.infer<ReturnType<typeof makeSnapshotSchema>>;

/** Parse + inventory-filter a snapshot candidate. Out-of-scope
    files/backups are dropped and counted (reported by callers,
    never silent); the snapshot is rejected only when it is
    structurally invalid or nothing inventoried remains. */
function validateSnapshotData(
  data: unknown,
  scopeEntries: EffectiveScopeEntry[],
): { ok: true; snapshot: Snapshot; dropped: number } | { ok: false; error: string } {
  const parsed = makeSnapshotSchema().safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "格式错误",
    };
  }
  // The schema only bounds capturedAt length; an unparseable value
  // (agent push, merged candidate, or a stored row re-validated on
  // load) must not be treated as a snapshot instant — stored, it
  // poisons every later notOlder/rollback comparison. A legacy row
  // carrying one loads as no snapshot and heals on the next import
  // (same as an over-cap capturedAt already did).
  if (!isValidCapturedAt(parsed.data.capturedAt)) {
    return {
      ok: false,
      error: `快照 capturedAt 不可解析或在未来（${parsed.data.capturedAt.slice(0, 80)}）`,
    };
  }
  // Duplicate paths/names are rejected, never first/last-wins:
  // import maps and read-path scans disagreed on which copy
  // stood, so the same snapshot could display one file and
  // edit another.
  const dupFile = duplicateSnapshotKey(parsed.data.files.map((f) => f.path));
  if (dupFile) {
    return { ok: false, error: `快照含重复文件路径：${dupFile}` };
  }
  const dupBackup = duplicateSnapshotKey(
    parsed.data.backups.map((b) => b.name),
  );
  if (dupBackup) {
    return { ok: false, error: `快照含重复备份名：${dupBackup}` };
  }
  const part = partitionSnapshotEntries(
    parsed.data.files,
    parsed.data.backups,
    scopeEntries,
  );
  if (part.files.length === 0) {
    return { ok: false, error: "快照文件全部不在记忆管理范围内" };
  }
  parsed.data.files = part.files;
  parsed.data.backups = part.backups;
  for (const f of parsed.data.files) {
    if (isReadonlyScriptPath(f.path)) f.readonly = true;
    // Completeness invariant: a non-truncated file whose carried
    // content length disagrees with its declared chars is
    // incomplete (budget-omitted empty content with full
    // chars/hash was offered as an editable empty file). Mark
    // truncated — never editable — and the next incremental
    // import re-transfers it (known hasContent=false).
    if (!snapshotFileContentComplete(f)) f.truncated = true;
  }
  for (const b of parsed.data.backups) {
    // Same invariant for backups: non-empty backup with no
    // carried content is incomplete, never restorable-as-empty.
    if (!b.truncated && b.sizeBytes > 0 && b.content.length === 0) {
      b.truncated = true;
    }
  }
  return {
    ok: true,
    snapshot: parsed.data,
    dropped: part.droppedFiles.length + part.droppedBackups.length,
  };
}

async function loadSnapshotRow(
  ctx: Ctx,
): Promise<{ snapshot: Snapshot | null; stateJson: string } | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.memorySnapshot)
    .where(eq(schema.memorySnapshot.id, 1));
  if (!row) return null;
  if (!row.stateJson) return { snapshot: null, stateJson: row.stateJson };
  try {
    // Re-validate against the CURRENT effective scope: a stored
    // snapshot carrying custom-added files must stay loadable, and
    // removedDefaults must not make it unloadable either.
    const scopeEntries = await loadEffectiveScopeEntries(ctx);
    const validated = validateSnapshotData(
      JSON.parse(row.stateJson),
      scopeEntries,
    );
    if (!validated.ok) return { snapshot: null, stateJson: row.stateJson };
    return { snapshot: validated.snapshot, stateJson: row.stateJson };
  } catch {
    return { snapshot: null, stateJson: row.stateJson };
  }
}

async function loadSnapshot(ctx: Ctx): Promise<Snapshot | null> {
  return (await loadSnapshotRow(ctx))?.snapshot ?? null;
}

/**
 * Compare-and-swap write of the single snapshot row (3.9): the update
 * only lands if state_json still equals what the caller based its
 * read-modify-write on; on a lost race the caller retries once with a
 * fresh read instead of silently clobbering the concurrent write.
 * Returns false when the row changed underneath (or appeared).
 */
async function casWriteSnapshot(
  ctx: Ctx,
  prevStateJson: string | null,
  snapshot: Snapshot,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const stateJson = JSON.stringify(snapshot);
  if (prevStateJson === null) {
    const inserted = await db
      .insert(schema.memorySnapshot)
      .values({
        id: 1,
        stateJson,
        capturedAt: snapshot.capturedAt,
        updatedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: schema.memorySnapshot.id });
    return inserted.length > 0;
  }
  const updated = await db
    .update(schema.memorySnapshot)
    .set({ stateJson, capturedAt: snapshot.capturedAt, updatedAt: new Date() })
    .where(
      and(
        eq(schema.memorySnapshot.id, 1),
        eq(schema.memorySnapshot.stateJson, prevStateJson),
      ),
    )
    .returning({ id: schema.memorySnapshot.id });
  return updated.length > 0;
}

/**
 * Optimistic read-modify-write of the stored snapshot with one retry
 * (3.9). `mutate` runs against a fresh snapshot on each attempt and
 * returns false to abort without writing (validation failure); its
 * captured result variables must be reset per attempt by the caller.
 * Returns "ok" | "aborted" | "conflict" | "missing".
 */
async function updateSnapshotOptimistic(
  ctx: Ctx,
  mutate: (snapshot: Snapshot) => boolean,
): Promise<"ok" | "aborted" | "conflict" | "missing"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await loadSnapshotRow(ctx);
    if (!row?.snapshot) return "missing";
    if (!mutate(row.snapshot)) return "aborted";
    if (await casWriteSnapshot(ctx, row.stateJson, row.snapshot)) return "ok";
  }
  return "conflict";
}

type SnapshotFile = Snapshot["files"][number];

/**
 * Enqueue-failure rollback for optimistic snapshot edits: restore
 * the pre-edit file entry, but only while the snapshot still
 * shows OUR optimistic state (content === optimisticContent, or
 * file absent when optimisticContent is null = delete). A
 * concurrent newer edit/store wins and is never clobbered.
 * prevFile null = the optimistic edit created the entry.
 */
async function rollbackSnapshotFile(
  ctx: Ctx,
  path: string,
  prevFile: SnapshotFile | null,
  optimisticContent: string | null,
): Promise<void> {
  try {
    await updateSnapshotOptimistic(ctx, (snapshot) => {
      const idx = snapshot.files.findIndex((f) => f.path === path);
      const current = idx >= 0 ? snapshot.files[idx] : undefined;
      const stillOurs =
        optimisticContent === null
          ? !current
          : !!current && current.content === optimisticContent;
      if (!stillOurs) return false;
      if (prevFile === null) {
        snapshot.files = snapshot.files.filter((f) => f.path !== path);
        if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
      } else if (idx >= 0) {
        snapshot.files[idx] = prevFile;
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(prevFile.content);
      } else {
        snapshot.files.push(prevFile);
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(prevFile.content);
      }
      return true;
    });
  } catch {
    // Best-effort: the error response still reports the failure.
  }
}

function snapshotAgeMs(capturedAt: string): number {
  const epoch = parseCapturedAtMs(capturedAt);
  return Number.isFinite(epoch) ? Date.now() - epoch : Number.POSITIVE_INFINITY;
}

/** Display form of a stored capturedAt: Asia/Shanghai (UTC+8). Storage
    and transport stay UTC ISO8601 with Z; only the page-facing string
    is converted. Unparseable values pass through unchanged. */
function fmtCapturedAt(capturedAt: string): string {
  const epoch = parseCapturedAtMs(capturedAt);
  if (!Number.isFinite(epoch)) return capturedAt;
  return new Date(epoch).toLocaleString("zh-CN", {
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

// Primary deployed collector (slug-independent): the ts-spaces
// copy lives under the deployment's actual slug (e.g.
// ji-yi-guan-li), so never hard-code the canonical slug here.
const COLLECTOR =
  "~/workspace/memory-tools/collect_memory_snapshot.py";

const COLLECTED_SNAPSHOT = "~/workspace/memory-tools/memory-snapshot.json";

/* Token purpose binding for saveSnapshot: only runs whose dispatch
   actually asks for a snapshot push may use their callback token
   there — the wake kinds (organize/modify/search/audit/cleanup, via
   wakeMessage) and the collect-fallback refresh. Other running runs'
   tokens are for their own write-backs only and must not push a
   snapshot: writeback (its token doubles as the write-queue batch
   token), update-check (saveUpdateCheckResult only) and any legacy
   kind. The token itself is per-run unguessable; the kind allowlist
   plus the runId/sessionId the dispatch now passes bind it to that
   one run and purpose. */
const SNAPSHOT_PUSH_KINDS = new Set([
  "organize",
  "modify",
  "search",
  "audit",
  "cleanup",
  "refresh",
]);

/** Fixed deploy direction for executable scripts, repeated in every
    dispatch prompt that could touch files (wake organize/audit/
    modify/cleanup, snapshot sync, main-chat update): deployed
    scripts only ever flow repo -> deployed; snapshot content,
    ts-spaces space copies and backups are display-only and must
    never be written back over ~/hooks/scripts or
    ~/workspace/memory-tools (that write-back of stale snapshot
    script content is the recurring drift root cause). */
const READONLY_DEPLOY_RULE =
  "【只读脚本部署方向】执行类脚本/工具文件（~/hooks/scripts/*.sh 含 -2 副本、~/workspace/memory-tools/*.py、ts-spaces 空间副本 tools、守卫、证据流水）只能从仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools 并 chmod 444 只读（repo→deployed，文件系统硬封堵；部署脚本 444、文件工具写必然失败，遇到只读/permission 报错不要 chmod 放宽、不要换路径绕写，保持失败回执）；禁止从空间快照内容、ts-spaces 空间副本或备份恢复/回写脚本，旧快照里的脚本内容仅供展示；审计报 deployed 与 repo 不一致（drift）时修复方向固定 repo→deployed，不要把部署版或快照版反向覆盖仓库，也不要用文件工具把快照里的旧脚本写回磁盘。【shell 红线】禁止用 shell 对部署脚本做任何写操作：不许 chmod/chown 放宽权限、不许 cp/mv/rm 覆盖或删除、不许重定向（>、>>、tee、sed -i）改写 ~/hooks/scripts/*.sh（含 -2）与 ~/workspace/memory-tools/*.py——444 不是让你绕的障碍，绕过它批量回写旧版正是 drift 反复的根源。drift 不需要你修：pending-push 钩子每分钟纯脚本自愈（repo→deployed 同步+chmod 444），你只需在回执/汇报里如实说明看到 drift、自愈钩子会处理，绝不亲自动手改脚本。";

function snapshotPushInstruction(
  token: string,
  runId?: number,
  sessionId?: string,
  force = false,
): string {
  const binding =
    runId !== undefined && sessionId
      ? `、runId 传 ${runId}、sessionId 传 ${sessionId}（token 与本任务绑定，服务端校验三者一致）`
      : "";
  return [
    force
      ? `最后刷新空间快照（强制重新同步，绕过指纹判定）：用户已明确选择强制重采，禁止以指纹一致（upToDate）或 capturedAt 较新为由跳过——当场运行采集器真重采真实数据（与钩子共用采集锁防并发，锁文件 ~/workspace/memory-tools/.collect.lock）：flock -w 300 ~/workspace/memory-tools/.collect.lock python3 ${COLLECTOR} > ${COLLECTED_SNAPSHOT}.tmp 后原子 mv 覆盖 ${COLLECTED_SNAPSHOT}（chmod 600），再用新文件调用 saveSnapshot 推送（即使新指纹与已存快照一致也必须推送，刷新审计状态与采集时间；脚本读不到 ~/MEMORY.md 时会报错退出，不要推送空数据）。`
      : `最后刷新空间快照（指纹判定，不看时间）：脚本持续采集 ${COLLECTED_SNAPSHOT} 并内嵌内容指纹 fingerprint（采集器 --fingerprint 可算当前指纹）。本次唤醒只因脚本快照缺失/损坏/导入失败或任务本身要求刷新：当场运行采集器重采真实数据（与钩子共用采集锁防并发，锁文件 ~/workspace/memory-tools/.collect.lock）：flock -w 300 ~/workspace/memory-tools/.collect.lock python3 ${COLLECTOR} > ${COLLECTED_SNAPSHOT}.tmp 后原子 mv 覆盖 ${COLLECTED_SNAPSHOT}（chmod 600），再用新文件导入（脚本读不到 ~/MEMORY.md 时会报错退出，不要推送空数据）。不要按 capturedAt 年龄决定是否重采。`,
    `然后调用 saveSnapshot 动作，参数 stateBase64 传 {"$file": "<快照文件路径>"}、token 传 ${token}${binding}。服务端按 contentHash 增量合并：未变化文件保留已存内容；尚未落盘的写队列操作会叠加在快照上显示（不要重复执行队列里的写入），打开着的页面会原地热合并新快照、不刷新。`,
    "saveSnapshot 返回 ok=false 时不要声称刷新成功，在结果摘要里写明失败原因。",
    READONLY_DEPLOY_RULE,
  ].join("");
}

/* ---------------- 写队列：离开空间时统一批量落盘 ----------------
   口径：所有写真实 home 的操作（白名单、删行、删文件、
   钩子启停、文件保存、待推送镜像、删备份）先入写队列，操作期间界面
   原地热更新不刷新；用户离开空间/页面隐藏时统一批量唤醒 Muse 一次
   落盘真实 home 并回执。队列状态在页面可见（待落盘 N 项），落盘失败
   保留在队列里重试（下次离开/手动「立即落盘」/页面不在时自动）。
   同 dedupeKey 的待落盘操作合并：白名单/镜像/钩子只保留最新状态，
   同一文件只保留最新保存，删行/删备份累积合并。页面不在空间时入队
   （如 AI 任务完成产生待推送镜像）直接批量落盘，不让队列无人处理；
   页面在时绝不中途唤醒，攒到离开时一次处理。 */

type WriteOpKind =
  | "whitelist-sync"
  | "pending-mirror"
  // 记忆证据卡片开关同步：payload {version:1, enabled:boolean,
  // settingId, setAt} -> ~/workspace/memory-tools/evidence-card.json
  // (apply_write_queue.py handler: op_evidence_card_setting; receipt
  // note must contain evidence-card.json + enabled=true|false).
  | "evidence-card-setting"
  // 夸奖记忆开关同步：payload {version:1, enabled:boolean,
  // settingId, setAt} -> ~/workspace/memory-tools/praise-memory.json
  // (apply_write_queue.py handler: op_praise_memory_setting; receipt
  // note must contain praise-memory.json + enabled=true|false).
  | "praise-memory-setting"
  // 盘点范围同步：payload {version:1, entries:[effective scope],
  // added, removedDefaults, settingId, setAt} ->
  // ~/workspace/memory-tools/inventory-scope.json (receipt note must
  // contain inventory-scope.json + entries=<N> matching payload).
  | "inventory-scope-setting"
  | "save-file"
  | "delete-file"
  | "delete-lines"
  | "hook-toggle"
  | "delete-backups";
type WriteOpRow = typeof schema.writeQueue.$inferSelect;

/* ---------------- 只读脚本/工具文件：写队列全路径封堵 ----------------
   Root cause of the recurring deployed-vs-repo drift: a stale space
   snapshot still carries OLD hook/tool script contents, and any
   write path that lets that content (or a delete) reach the real
   home overwrites the deployed scripts with the old version. The
   entry points (saveFile/deleteFile/deleteRestrictionLines) already
   refuse readonly targets, but that is not enough — a queued op can
   also arrive via merged legacy stages, an old queue row written
   before the entry guards, or a forged/mistaken receipt. So EVERY
   stage re-checks with the same predicate (isReadonlyScriptPath:
   hooks/scripts/*.sh incl. "-2" copies, workspace/memory-tools/*.py,
   ts-spaces tools copies, guard dir, evidence logs):
   enqueueWriteOp refuses to enqueue, flushWriteQueue cancels queued
   rows instead of dispatching them, getWriteQueueBatch never hands
   them to the agent, saveWriteQueueResult rejects ok=true receipts
   for them, and applyPendingWriteOpsToSnapshot never overlays them
   onto an imported snapshot. Deployed scripts are only ever synced
   repo -> deployed (~/hooks/scripts, ~/workspace/memory-tools);
   snapshot content, ts-spaces space copies and backups are display
   only and must never be written back over them. */
/** Readonly targets of a queued row (payloadJson parsed defensively). */
function readonlyRowTargets(row: WriteOpRow): string[] {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payloadJson) as unknown;
  } catch {
    // Unparseable payload: the dedupeKey fallback still applies.
  }
  return readonlyWriteTargets(row.kind, payload, row.dedupeKey);
}

/**
 * Terminally cancel queued readonly-script ops: status "cancelled"
 * with the reason in error, batch/token cleared. Cancelled is a
 * terminal state — never dispatched, never retried, excluded from
 * queue counts and from the snapshot overlay; the preview still
 * lists the latest few so the owner can see what was refused and
 * why. Returns the rows that were cancelled.
 */
async function cancelReadonlyWriteOps(
  ctx: Ctx,
  rows: WriteOpRow[],
): Promise<WriteOpRow[]> {
  const targets = rows.filter(
    (r) =>
      (r.status === "pending" ||
        r.status === "failed" ||
        r.status === "flushing") &&
      readonlyRowTargets(r).length > 0,
  );
  if (targets.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const cancelledRows: WriteOpRow[] = [];
  for (const row of targets) {
    // Guarded by the exact row state read above (kind +
    // payloadHash): a row concurrently replaced with a different
    // (legitimate) payload must not be cancelled on the strength
    // of the stale read. Only rows the UPDATE actually transitioned
    // (returning non-empty) count as cancelled.
    const gone = await db
      .update(schema.writeQueue)
      .set({
        status: "cancelled",
        error: readonlyWriteError(readonlyRowTargets(row)),
        batchId: "",
        token: "",
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, row.id),
          eq(schema.writeQueue.kind, row.kind),
          eq(schema.writeQueue.payloadHash, row.payloadHash),
          inArray(schema.writeQueue.status, [
            "pending",
            "failed",
            "flushing",
          ]),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (gone.length > 0) cancelledRows.push(row);
  }
  // Prune old cancelled rows (keep latest 20 for the preview).
  const cancelled = await db
    .select({ id: schema.writeQueue.id })
    .from(schema.writeQueue)
    .where(eq(schema.writeQueue.status, "cancelled"))
    .orderBy(desc(schema.writeQueue.id))
    .limit(200);
  for (const r of cancelled.slice(20)) {
    await db
      .delete(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.id, r.id),
          eq(schema.writeQueue.status, "cancelled"),
        ),
      );
  }
  return cancelledRows;
}

/**
 * Purge stock readonly ops on space open / sync, not only at flush
 * time: legacy rows naming readonly script/tool targets are
 * terminally cancelled as soon as the owner opens the space or
 * clicks sync, so they never sit in the queue (visible as pending,
 * retried by stranded-flush) waiting for a dispatch that must
 * refuse them. Idempotent; a clean queue is one indexed select.
 */
async function purgeReadonlyWriteOps(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  // Page through ALL active rows by id cursor: a single 500-row
  // window left readonly ops behind 500 legitimate active ops
  // unpurged on every open.
  let cancelled = 0;
  let afterId = 0;
  for (;;) {
    const rows = await db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          inArray(schema.writeQueue.status, ["pending", "failed", "flushing"]),
          gt(schema.writeQueue.id, afterId),
        ),
      )
      .orderBy(asc(schema.writeQueue.id))
      .limit(500);
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]?.id ?? afterId;
    cancelled += (await cancelReadonlyWriteOps(ctx, rows)).length;
    if (rows.length < 500) break;
  }
  return cancelled;
}

/** Flush receipt window: deliberately the SAME 12 minutes as the
    task-run timeout (RUN_TIMEOUT_MS) so a flush agent is never timed
    out as a run before its receipt window closes, or vice versa. */
const WRITE_FLUSH_TIMEOUT_MS = RUN_TIMEOUT_MS;
/** Max ops claimed into one flush batch: apply_write_queue.py
 * rejects ops arrays over 500 and saveWriteQueueResult accepts
 * at most 500 results, so a larger claim could never receipt.
 * Excess active ops stay pending for the next flush (stranded
 * poll / leave / manual), oldest first. */
const WRITE_BATCH_MAX = 500;
/** Pending/failed ops stranded longer than this are flushed in the
    background by the getRuns/getOverview poll (P0-3), instead of
    waiting for a leave event that may never come (page killed). */
const WRITE_QUEUE_STRANDED_MS = 2 * 60_000;
const PAGE_ACTIVE_MS = 90_000;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

/* delete-lines guards (delete-data P0): every queued stage carries
   baseHash (sha256 of the file content the selection was made
   against) + afterHash (content after this stage's deletions), and
   every item a contextHash over [prev raw line, trimmed target,
   next non-subordinate raw line]. apply_write_queue.py verifies
   all three before deleting, so a changed file is a conflict and
   a retry after a successful delete recognizes the already-deleted
   state (prev/next now adjacent) instead of deleting a second
   identical line. Framing must stay byte-identical with
   delete_lines_context_hash in apply_write_queue.py: null -> "-1:",
   else "<utf8 byte length>:" + utf8 bytes, parts concatenated. */
type DeleteLinesStageItem = {
  hash: string;
  path: string;
  line: number;
  text: string;
  contextHash: string;
};
type DeleteLinesStage = {
  path: string;
  baseHash: string;
  afterHash: string;
  items: DeleteLinesStageItem[];
};

const SUBORDINATE_LINE_RE = /^\s+(quote|claim|sources?|原文|来源)\s*[:：]/i;

async function deleteLinesContextHash(
  prevLine: string | null,
  targetText: string,
  nextLine: string | null,
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of [prevLine, targetText, nextLine]) {
    if (part === null) {
      chunks.push(encoder.encode("-1:"));
    } else {
      const raw = encoder.encode(part);
      chunks.push(encoder.encode(`${raw.length}:`), raw);
    }
  }
  const framed = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    framed.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", framed);
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

/** Context hash of the occurrence at lines[idx]: prev raw line,
    trimmed target text, next line that is not a subordinate
    quote/claim/sources line of this entry. */
async function deleteLinesContextHashAt(
  lines: string[],
  idx: number,
  targetText: string,
): Promise<string> {
  const prevLine = idx > 0 ? (lines[idx - 1] ?? "") : null;
  let j = idx + 1;
  while (j < lines.length && SUBORDINATE_LINE_RE.test(lines[j] ?? "")) j += 1;
  const nextLine = j < lines.length ? (lines[j] ?? "") : null;
  return deleteLinesContextHash(prevLine, targetText.trim(), nextLine);
}

async function appStateGet(ctx: Ctx, key: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.appState).where(eq(schema.appState.key, key));
  return row?.value ?? "";
}

async function appStateSet(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.appState)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.appState.key,
      set: { value, updatedAt: new Date() },
    });
}

/** Compare-and-swap app_state write: lands only if the current
 * value still equals `prev` ("" = absent). Returns false on a lost
 * race so callers re-read instead of clobbering a concurrent write. */
async function appStateCasSet(
  ctx: Ctx,
  key: string,
  prev: string,
  value: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  if (!prev) {
    const inserted = await db
      .insert(schema.appState)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning({ key: schema.appState.key });
    if (inserted.length > 0) return true;
    // The row may exist with an empty value (cleared state):
    // prev="" means absent OR empty, and the insert conflict
    // alone would make every CAS retry fail forever. Fall
    // through to the value-guarded update below.
  }
  const updated = await db
    .update(schema.appState)
    .set({ value, updatedAt: new Date() })
    .where(and(eq(schema.appState.key, key), eq(schema.appState.value, prev)))
    .returning({ key: schema.appState.key });
  return updated.length > 0;
}

/** Write the audit_state mirror under CAS with a notOlder guard:
 * concurrent imports (open poll + manual sync) must never let an
 * older collect overwrite a newer mirror. Retries on lost races;
 * a strictly newer existing mirror wins and this write is dropped. */
async function writeAuditMirrorCas<T extends { capturedAt: string }>(
  ctx: Ctx,
  mirror: T,
): Promise<void> {
  // NaN guard: an empty/over-cap/unparseable capturedAt can never
  // be ordered against the existing mirror, so it must never land
  // — without this, `existingMs > newMs` is false for NaN and a
  // garbage mirror silently overwrites a newer valid one.
  const value = JSON.stringify(mirror);
  for (let attempt = 0; attempt < 3; attempt++) {
    const prev = await appStateGet(ctx, "audit_state");
    // Decision in serverLogic.planAuditMirrorCasWrite (behaviour-
    // tested): drop-invalid / already-stored / drop-newer-exists
    // all stop here; only "write" reaches the CAS.
    if (planAuditMirrorCasWrite(prev, mirror) !== "write") return;
    if (await appStateCasSet(ctx, "audit_state", prev, value)) return;
  }
}

/* Zero-AI snapshot import failure state (P0-2): persisted so the
   overview can show the failure reason instead of silently serving a
   stale snapshot; cleared by the next successful import/store. */
async function setRefreshError(ctx: Ctx, message: string): Promise<void> {
  await appStateSet(
    ctx,
    "snapshot_import_error",
    message ? `${fmtTimeFull(new Date())}（Asia/Shanghai）${message}` : "",
  );
}

async function loadRefreshError(ctx: Ctx): Promise<string> {
  return appStateGet(ctx, "snapshot_import_error");
}

/** Page heartbeat: getOverview/getRuns from the open page refresh it. */
async function touchPageSeen(ctx: Ctx): Promise<void> {
  await appStateSet(ctx, "last_page_seen_ms", String(Date.now()));
}

async function pageRecentlyActive(ctx: Ctx): Promise<boolean> {
  const seen = Number(await appStateGet(ctx, "last_page_seen_ms"));
  return Number.isFinite(seen) && seen > 0 && Date.now() - seen < PAGE_ACTIVE_MS;
}

/** External snapshot version: bumped ONLY by storeSnapshot (agent push /
    script import), never by the owner's optimistic queued edits, so the
    open page can tell "AI edited files" apart from its own edits.
    The composed version lives in app_state (snapshot_version) so the
    getRuns hot path never loads/parses the full snapshot just to read
    capturedAt (2.6); the first call after upgrade backfills it once
    from the stored snapshot + counter. */
async function snapshotVersionOf(ctx: Ctx): Promise<string> {
  // Backfill under CAS: a concurrent bumpSnapshotVersion landing
  // between the read and an unconditional set would be overwritten
  // by this older composed version. Lost race = re-read the winner.
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await appStateGet(ctx, "snapshot_version");
    if (stored) return stored;
    const [counter, snapshot] = await Promise.all([
      appStateGet(ctx, "snapshot_external_version"),
      loadSnapshot(ctx),
    ]);
    const version = `${snapshot?.capturedAt ?? ""}|${counter || "0"}`;
    if (await appStateCasSet(ctx, "snapshot_version", "", version)) {
      return version;
    }
  }
  return appStateGet(ctx, "snapshot_version");
}

async function bumpSnapshotVersion(
  ctx: Ctx,
  capturedAt: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Atomic counter increment (no read-modify-write race), then publish
  // the composed version the poll path reads. Publishing is CAS-guarded
  // by counter: concurrent bumps assign counters atomically but publish
  // afterwards, so an older bump finishing last must not regress the
  // composed version. The published capturedAt is the STANDING
  // snapshot's (a bump for an older store finishing after a newer store
  // must not move the version's capturedAt backwards either).
  const [row] = await db
    .insert(schema.appState)
    .values({
      key: "snapshot_external_version",
      value: "1",
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.appState.key,
      set: {
        value: sql`CAST(${schema.appState.value} AS INTEGER) + 1`,
        updatedAt: new Date(),
      },
    })
    .returning({ value: schema.appState.value });
  const counter = Number(row?.value ?? "1") || 1;
  const [standing] = await db
    .select({ capturedAt: schema.memorySnapshot.capturedAt })
    .from(schema.memorySnapshot)
    .where(eq(schema.memorySnapshot.id, 1));
  const standingMs = standing ? parseCapturedAtMs(standing.capturedAt) : Number.NaN;
  const ownMs = parseCapturedAtMs(capturedAt);
  const publishCapturedAt =
    Number.isFinite(standingMs) && (!Number.isFinite(ownMs) || standingMs > ownMs)
      ? standing!.capturedAt
      : capturedAt;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await appStateGet(ctx, "snapshot_version");
    if (!shouldPublishSnapshotVersion(existing, counter)) return;
    if (
      await appStateCasSet(
        ctx,
        "snapshot_version",
        existing,
        `${publishCapturedAt}|${counter}`,
      )
    ) {
      return;
    }
  }
}

/**
 * Transition flushing ops whose batch failed (stale-expire, spawn
 * failure rollback, whole-batch failure receipt, per-op failure
 * receipt — all four paths go through here). One UPDATE per row,
 * with the verdict computed IN the statement
 * (serverLogic.flushingFailureCaseSql, built from
 * flushingFailureTransition so decision and SQL cannot drift):
 * - readonly-target op: cancelled terminally, never retained for
 *   a retry that must not happen;
 * - a newer payload for the same dedupeKey is already queued
 *   (pending/failed sibling EXISTS): cancelled as
 *   superseded-by-queued. Becoming "failed" here would violate
 *   the partial unique index (one pending/failed row per
 *   dedupeKey) and throw out of the summary/flush/receipt path —
 *   and the newer queued payload is the state that must land
 *   anyway, so the old payload must never retry over it. The
 *   chained kinds first repair the sibling so it can actually
 *   land without this op (mergeFlushingFailureSiblingPayload:
 *   save-file sibling baseHash rewritten to this op's base +
 *   payloadHash recomputed; delete-lines flushing stages
 *   prepended to the sibling's stages) — cancelling alone left
 *   the sibling wedged on a baseHash the disk never reached;
 * - otherwise: failed, retained for retry.
 * The EXISTS probe and the write are one statement, so a sibling
 * queued between a separate check and the update can neither
 * slip past nor cause a unique-index conflict. Returns the
 * per-row outcome; counts only rows that truly became failed /
 * cancelled (returning), never guard-missed rows.
 * `continueOnError` isolates per-row failures (all four callers
 * pass it) so one bad row cannot block the rest of the batch /
 * sweep / receipt; isolated failures are reported in `errors`
 * and the row stays flushing for the stale-expire sweep.
 */
async function failFlushingWriteOps(
  ctx: Ctx,
  entries: Array<{
    row: WriteOpRow;
    error: string;
    /** Error recorded instead when the row is a readonly target
     * (defaults to the plain readonly refusal reason). */
    readonlyError?: string;
    batchId?: string;
    token?: string;
  }>,
  opts: { continueOnError?: boolean } = {},
): Promise<{
  failed: number;
  cancelled: number;
  outcomes: Map<number, "failed" | "cancelled">;
  /** Per-row transition failures isolated by continueOnError. */
  errors: Map<number, string>;
}> {
  const db = ctx.db<typeof schema>();
  const outcomes = new Map<number, "failed" | "cancelled">();
  const errors = new Map<number, string>();
  let failed = 0;
  let cancelled = 0;
  for (const entry of entries) {
    const { row } = entry;
    try {
      const readonlyTargets = readonlyRowTargets(row);
      const readonly = readonlyTargets.length > 0;
      // Chained kinds: repair the queued sibling BEFORE cancelling
      // this op as superseded-by-queued, so the sibling can land
      // on the disk state this failed op left behind (save-file
      // baseHash rewrite + altBaseHashes, delete-lines stage
      // prepend — see mergeFlushingFailureSiblingPayload).
      // Repair and cancellation are separate statements, so the
      // whole sequence is a guarded retry loop, not a straight
      // line:
      // - ownership is re-read first: a row a concurrent receipt
      //   already transitioned (done/failed/cancelled, or a new
      //   batch/token) is never repaired-over or re-transitioned;
      // - the sibling repair CASes on the exact state read
      //   (kind + payloadHash + pending/failed);
      // - the cancellation UPDATE carries queuedSiblingGuardSql:
      //   the exact sibling state repaired (or the absence of a
      //   sibling) must still hold in the same statement that
      //   cancels, so a sibling replaced/newly queued between
      //   repair and cancellation is re-read and re-repaired on
      //   the next attempt instead of being cancelled-over
      //   unrepaired. A guard miss with ownership lost just ends
      //   the entry (the concurrent path owns the outcome); the
      //   repair already landed is benign either way (alt bases /
      //   chain idempotency cover the flushing op having landed).
      const chained =
        !readonly &&
        (row.kind === "save-file" ||
          row.kind === "delete-file" ||
          row.kind === "delete-lines");
      // Target paths of the flushing op, for cross-kind sibling
      // discovery (save<->delete-file share a path under different
      // dedupeKeys; delete-lines is one global key whose stages
      // name their files).
      const flushingPaths = ((): string[] => {
        try {
          const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
          const paths: string[] = [];
          if (typeof payload.path === "string") paths.push(payload.path);
          for (const stage of Array.isArray(payload.stages) ? payload.stages : []) {
            const sp = (stage as Record<string, unknown>)?.path;
            if (typeof sp === "string") paths.push(sp);
          }
          return [...new Set(paths)];
        } catch {
          return [];
        }
      })();
      const relatedKeys = [
        ...new Set([
          row.dedupeKey,
          "delete-lines",
          ...flushingPaths.flatMap((path) => [
            `save-file:${path}`,
            `delete-file:${path}`,
          ]),
        ]),
      ];
      let landed: { status: string } | undefined;
      for (let attempt = 0; ; attempt++) {
        const owned = await db
          .select({ id: schema.writeQueue.id })
          .from(schema.writeQueue)
          .where(
            and(
              eq(schema.writeQueue.id, row.id),
              eq(schema.writeQueue.status, "flushing"),
              ...(entry.batchId !== undefined
                ? [eq(schema.writeQueue.batchId, entry.batchId)]
                : []),
              ...(entry.token !== undefined
                ? [eq(schema.writeQueue.token, entry.token)]
                : []),
            ),
          )
          .limit(1);
        if (owned.length === 0) break;
        const guardFragments: string[] = [];
        let crossCancel = false;
        // Files whose final state a cross-kind sibling carries.
        // A multi-file flushing delete-lines op is only wholly
        // superseded when every stage file is covered; a subset
        // leaves a residual op (below) instead of cancelling
        // the other files' stages away.
        const crossCoveredPaths: string[] = [];
        let hasSameKeySibling = false;
        if (chained) {
          const siblings = await db
            .select()
            .from(schema.writeQueue)
            .where(
              and(
                inArray(schema.writeQueue.dedupeKey, relatedKeys),
                ne(schema.writeQueue.id, row.id),
                inArray(schema.writeQueue.status, ["pending", "failed"]),
              ),
            )
            .orderBy(desc(schema.writeQueue.id));
          const sameKey = siblings.find((x) => x.dedupeKey === row.dedupeKey);
          hasSameKeySibling = !!sameKey;
          // Absence guard for EVERY related key with no sibling
          // seen — same-key AND cross-kind. Previously only the
          // same key was guarded: a cross-kind sibling queued
          // between repair and cancellation was cancelled-over
          // unrepaired (its base never landed). A guard miss
          // re-reads and re-repairs the new sibling.
          const seenKeys = new Set(siblings.map((x) => x.dedupeKey));
          for (const key of relatedKeys) {
            if (!seenKeys.has(key)) {
              guardFragments.push(
                queuedSiblingGuardSql(
                  null,
                  key === row.dedupeKey ? undefined : key,
                ),
              );
            }
          }
          let casMissed = false;
          for (const sibling of siblings) {
            const merged = mergeFlushingFailureSiblingPayload({
              kind: row.kind,
              flushingKind: row.kind,
              siblingKind: sibling.kind,
              flushingPayloadJson: row.payloadJson,
              siblingPayloadJson: sibling.payloadJson,
            });
            const isCross = sibling.dedupeKey !== row.dedupeKey;
            // A cross-kind sibling carrying a final file state
            // (save/delete) supersedes the flushing op once
            // repaired (or already repaired): cancelling the
            // flushing op prevents its later retry from
            // overwriting/resurrecting over that final state.
            // delete-lines siblings do not cancel a flushing save
            // (their items were selected against its content).
            const alreadyRepairedBase = crossSiblingAlreadyRepaired({
              flushingKind: row.kind,
              flushingPayloadJson: row.payloadJson,
              siblingPayloadJson: sibling.payloadJson,
            });
            if (
              isCross &&
              (sibling.kind === "save-file" || sibling.kind === "delete-file") &&
              (merged !== null || alreadyRepairedBase)
            ) {
              crossCancel = true;
              try {
                const sp = JSON.parse(sibling.payloadJson) as Record<
                  string,
                  unknown
                >;
                if (typeof sp.path === "string") {
                  crossCoveredPaths.push(sp.path);
                }
              } catch {
                // Unparseable sibling path: no file proven
                // covered; whole-op verdict stands.
              }
            }
            if (!merged) {
              guardFragments.push(
                queuedSiblingGuardSql(
                  { id: sibling.id, payloadHash: sibling.payloadHash },
                  isCross ? sibling.dedupeKey : undefined,
                ),
              );
              continue;
            }
            const repairedHash = await sha256Hex(merged.payloadJson);
            const repaired = await db
              .update(schema.writeQueue)
              .set({
                payloadJson: merged.payloadJson,
                payloadHash: repairedHash,
                ...(merged.summary !== undefined
                  ? { summary: merged.summary }
                  : {}),
                // Fresh repaired payload: pending again with a
                // fresh attempt budget (its old failures were
                // against the unrepaired chain).
                status: "pending",
                error: "",
                attempts: 0,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.writeQueue.id, sibling.id),
                  eq(schema.writeQueue.kind, sibling.kind),
                  eq(schema.writeQueue.payloadHash, sibling.payloadHash),
                  inArray(schema.writeQueue.status, ["pending", "failed"]),
                ),
              )
              .returning({ id: schema.writeQueue.id });
            if (repaired.length === 0) {
              casMissed = true;
              break;
            }
            guardFragments.push(
              queuedSiblingGuardSql(
                { id: sibling.id, payloadHash: repairedHash },
                isCross ? sibling.dedupeKey : undefined,
              ),
            );
          }
          if (casMissed) {
            if (attempt >= 2) {
              throw new Error(
                "排队中的更新操作并发变更，兄弟载荷修复未落定，本项保持落盘中待超时重试。",
              );
            }
            continue;
          }
        }
        const caseSql = flushingFailureCaseSql({
          readonly,
          readonlyError:
            entry.readonlyError ?? readonlyWriteError(readonlyTargets),
          error: entry.error,
        });
        // Cross-kind coverage verdict (flushingFailureCrossVerdict):
        // multi-file delete-lines superseded for only SOME files
        // keeps a residual op failed/retained with the rest, in
        // the same guarded statement; full coverage cancels.
        const verdict = flushingFailureCrossVerdict({
          crossCancel,
          hasSameKeySibling,
          flushingKind: row.kind,
          flushingPayloadJson: row.payloadJson,
          crossCoveredPaths,
          error: entry.error,
        });
        const residualHash =
          verdict.mode === "residual"
            ? await sha256Hex(verdict.payloadJson)
            : "";
        const transitioned = await db
          .update(schema.writeQueue)
          .set({
            status:
              verdict.mode === "residual"
                ? sql.raw(`'failed'`)
                : verdict.mode === "cancelled"
                  ? sql.raw(`'cancelled'`)
                  : sql.raw(caseSql.statusSql),
            error:
              verdict.mode === "case"
                ? sql.raw(caseSql.errorSql)
                : verdict.error,
            ...(verdict.mode === "residual"
              ? {
                  payloadJson: verdict.payloadJson,
                  payloadHash: residualHash,
                  summary: verdict.summary,
                }
              : {}),
            batchId: "",
            token: "",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.writeQueue.id, row.id),
              eq(schema.writeQueue.status, "flushing"),
              ...(entry.batchId !== undefined
                ? [eq(schema.writeQueue.batchId, entry.batchId)]
                : []),
              ...(entry.token !== undefined
                ? [eq(schema.writeQueue.token, entry.token)]
                : []),
              ...guardFragments.map(
                (fragment) => sql`${sql.raw(fragment)}`,
              ),
            ),
          )
          .returning({
            id: schema.writeQueue.id,
            status: schema.writeQueue.status,
          });
        landed = transitioned[0];
        if (landed) break;
        if (attempt >= 2) {
          throw new Error(
            "排队中的更新操作并发变更，兄弟载荷修复未落定，本项保持落盘中待超时重试。",
          );
        }
        // Guard miss: either ownership was lost (next attempt's
        // re-read ends the entry) or the sibling changed under
        // the repair (next attempt re-repairs the current one).
      }
      if (!landed) continue;
      if (landed.status === "failed") {
        failed += 1;
        outcomes.set(row.id, "failed");
      } else if (landed.status === "cancelled") {
        cancelled += 1;
        outcomes.set(row.id, "cancelled");
      }
    } catch (e) {
      if (!opts.continueOnError) throw e;
      // One row's failure must not block the rest of the batch;
      // it stays flushing and the stale-expire sweep retries it.
      errors.set(row.id, e instanceof Error ? e.message : String(e));
    }
  }
  return { failed, cancelled, outcomes, errors };
}

/** Flushing ops whose agent never receipted become failed (retained for
    retry) instead of 落盘中 forever — or cancelled when a newer
    payload is already queued behind them / they target readonly
    scripts (failFlushingWriteOps). Per-row failures are isolated:
    the sweep is called from read paths and must not throw. */
async function expireStaleWriteOps(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - WRITE_FLUSH_TIMEOUT_MS;
  const stale = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.status, "flushing"),
        lt(schema.writeQueue.updatedAt, new Date(cutoff)),
      ),
    )
    .orderBy(asc(schema.writeQueue.updatedAt))
    .limit(200);
  if (stale.length === 0) return;
  await failFlushingWriteOps(
    ctx,
    stale.map((r) => ({
      row: r,
      error: WRITE_OP_FLUSH_TIMEOUT_ERROR,
      batchId: r.batchId,
    })),
    { continueOnError: true },
  );
}

async function loadWriteQueueSummary(ctx: Ctx): Promise<WriteQueueSummary> {
  // The stale sweep is best-effort on this read path: a sweep
  // failure (e.g. a transient DB error) must never take the
  // queue summary — and every action returning it — down with it.
  // The next poll/flush sweeps again.
  await expireStaleWriteOps(ctx).catch(() => undefined);
  const db = ctx.db<typeof schema>();
  // Aggregate counts (no row cap): a 500-row window silently
  // under-reported pending/failed once done history grew.
  const countRows = await db
    .select({
      status: schema.writeQueue.status,
      n: sql<number>`count(*)`,
      exhausted: sql<number>`sum(case when ${schema.writeQueue.attempts} >= 3 then 1 else 0 end)`,
    })
    .from(schema.writeQueue)
    .groupBy(schema.writeQueue.status);
  const summary: WriteQueueSummary = { ...EMPTY_WRITE_QUEUE };
  let retryExhausted = false;
  for (const r of countRows) {
    const n = Number(r.n);
    if (r.status === "pending") summary.pending = n;
    else if (r.status === "flushing") summary.flushing = n;
    else if (r.status === "failed") {
      summary.failed = n;
      if (Number(r.exhausted ?? 0) > 0) retryExhausted = true;
    }
  }
  // cancelled (terminal readonly refusal) is not counted as
  // waiting/failed and never retried; its reason only surfaces via
  // lastError when nothing failed (pickWriteQueueLastError below —
  // a newer cancelled row must not mask an earlier failed error).
  const [oldest] = await db
    .select()
    .from(schema.writeQueue)
    .where(inArray(schema.writeQueue.status, ["pending", "failed"]))
    .orderBy(schema.writeQueue.createdAt)
    .limit(1);
  const [latestActive] = await db
    .select()
    .from(schema.writeQueue)
    .where(
      inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
    )
    .orderBy(desc(schema.writeQueue.updatedAt))
    .limit(1);
  const [failedRows, cancelledRows] = await Promise.all([
    db
      .select()
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "failed"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(50),
    db
      .select()
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "cancelled"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(50),
  ]);
  summary.lastError = pickWriteQueueLastError([...failedRows, ...cancelledRows]);
  summary.total = summary.pending + summary.flushing + summary.failed;
  summary.updatedAt = latestActive ? fmtTime(latestActive.updatedAt) : "";
  summary.oldestPendingAt = oldest ? fmtTimeFull(oldest.createdAt) : "";
  const waiting = summary.pending + summary.failed;
  summary.expectedFlush =
    summary.flushing > 0
      ? "落盘中：等待 Muse 回执，12 分钟未回执将保留在队列重试"
      : waiting === 0
        ? ""
        : retryExhausted && summary.pending === 0
          ? "自动重试已达上限；离开空间或点「立即落盘」重试"
          : oldest && Date.now() - oldest.createdAt.getTime() > WRITE_QUEUE_STRANDED_MS
            ? "已滞留超过 2 分钟，轮询将后台落盘（也可点「立即落盘」）"
            : "离开空间时统一落盘；滞留超过 2 分钟将由轮询后台落盘";
  return summary;
}


/* ---------------- 写队列落盘预览（只读明细） ----------------
   Owner clicks the 待落盘计数 chip to see WHAT will land before
   flushing: kind, target file, summary, enqueue time, status.
   Read-only and owner-only; the response NEVER carries payloadJson,
   batchId or token (payloads can hold full file contents). Target
   is derived from the payload's path-like fields only. */
const writeQueuePreviewItemOut = z.object({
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

async function loadPendingWriteOp(
  ctx: Ctx,
  dedupeKey: string,
): Promise<WriteOpRow | null> {
  const db = ctx.db<typeof schema>();
  // Active only: done/cancelled history for the key must never
  // bury the still-queued op past a newest-N window (merge
  // callers would then replace it instead of merging into it).
  const rows = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.dedupeKey, dedupeKey),
        inArray(schema.writeQueue.status, ["pending", "failed"]),
      ),
    )
    .orderBy(desc(schema.writeQueue.id))
    .limit(1);
  return rows[0] ?? null;
}

/** Remove still-pending ops matching a dedupeKey (e.g. deleting a file
    cancels its queued save). Flushing ops are never cancelled: the
    DELETE carries the status guard, so a row claimed to flushing
    between the select and the delete survives. Returns the rows
    actually removed (save/delete rollback restores them when the
    follow-up enqueue fails). */
async function cancelPendingWriteOps(
  ctx: Ctx,
  dedupeKey: string,
): Promise<WriteOpRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.dedupeKey, dedupeKey),
        inArray(schema.writeQueue.status, ["pending", "failed"]),
      ),
    )
    .limit(50);
  const removed: WriteOpRow[] = [];
  for (const r of rows) {
    const gone = await db
      .delete(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.id, r.id),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (gone.length > 0) removed.push(r);
  }
  return removed;
}

/** Restore ops removed by cancelPendingWriteOps (enqueue-failure
 * rollback). A row whose dedupeKey meanwhile gained a new active
 * op is not resurrected over it (unique index would refuse). */
async function restoreCancelledWriteOps(
  ctx: Ctx,
  rows: WriteOpRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const r of rows) {
    try {
      await db.insert(schema.writeQueue).values({
        kind: r.kind,
        dedupeKey: r.dedupeKey,
        payloadJson: r.payloadJson,
        payloadHash: r.payloadHash,
        summary: r.summary,
        status: r.status === "failed" ? "failed" : "pending",
        attempts: r.attempts,
        error: r.error,
        createdAt: r.createdAt,
        updatedAt: new Date(),
      });
    } catch {
      // A newer active op for the key stands; it wins.
    }
  }
}

const dedupeIndexEnsuredFor = new Set<string>();

/**
 * DB-level dedupe constraint: one active (pending/failed) op per
 * dedupeKey (partial unique index, declared in schema.ts). Created
 * at runtime too, so existing deployments get it without waiting
 * for a migration. Pre-existing duplicate active rows (the race
 * this prevents) are collapsed first — newest per key wins, the
 * same latest-state rule enqueue applies — then the index lands.
 * Best-effort: if creation still fails, enqueue's conflict-retry
 * below keeps behaviour correct and the next enqueue retries.
 */
async function ensureWriteQueueDedupeIndex(ctx: Ctx): Promise<void> {
  const key = ctx.slug || "default";
  if (dedupeIndexEnsuredFor.has(key)) return;
  const db = ctx.db<typeof schema>();
  const create = () =>
    db.run(
      sql`CREATE UNIQUE INDEX IF NOT EXISTS write_queue_active_dedupe_key ON write_queue (dedupe_key) WHERE status IN ('pending', 'failed')`,
    );
  try {
    await create();
    dedupeIndexEnsuredFor.add(key);
    return;
  } catch {
    // Likely duplicate active rows from the pre-index race.
  }
  try {
    const active = await db
      .select({ id: schema.writeQueue.id, dedupeKey: schema.writeQueue.dedupeKey })
      .from(schema.writeQueue)
      .where(inArray(schema.writeQueue.status, ["pending", "failed"]))
      .orderBy(desc(schema.writeQueue.id))
      .limit(2000);
    const seen = new Set<string>();
    for (const r of active) {
      if (!seen.has(r.dedupeKey)) {
        seen.add(r.dedupeKey);
        continue;
      }
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, r.id),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        );
    }
    await create();
    dedupeIndexEnsuredFor.add(key);
  } catch {
    // Leave unensured; next enqueue retries. The conflict-retry in
    // enqueueWriteOp still resolves races without the index.
  }
}

/**
 * Enqueue one real-home write. Same dedupeKey pending/failed op is
 * replaced in place (latest state wins; callers pre-merge accumulative
 * payloads like delete-lines); an identical pending payload is left
 * untouched (no new op, no updatedAt churn). An identical payload
 * applied within the last 30 minutes is skipped, so snapshot stores
 * that re-enqueue the same mirror/setting state never wake AI in a
 * loop — EXCEPT save-file/delete-file/delete-lines, which are
 * explicit owner actions on a file whose on-disk state may have
 * changed since the identical payload landed (re-save after an
 * external revert, re-delete after a recreate, re-delete lines
 * restored since): those always enqueue and let the apply script's
 * baseHash/context check arbitrate (a genuinely already-deleted
 * delete-lines receipts as an explicit no-op there). The done
 * dedupe only ever consults the LATEST done op: in an A -> B -> A
 * rollback the older A row must not swallow the re-enqueued A even
 * inside the 30-minute window, because B is what is on disk.
 * whitelist-sync goes further: its payload is content-addressed
 * (deterministic settingId/setAt), so when the LATEST done op
 * already carries the identical state no new pending op is added,
 * however long ago it landed. pending-mirror is content-addressed
 * the same way by count+ids: its payload carries a setAt fencing
 * stamp, but setAt never participates in same-state identity —
 * same count/ids keeps/skips, different count/ids replaces or
 * inserts carrying the fresh setAt. Flushing combinations follow the
 * same latest-state-wins rule: re-enqueueing the flushing state is
 * a no-op only when nothing different is queued behind it (A
 * flushing + B pending + A again replaces B, so the rollback is
 * the final state), and enqueueing a state equal to the latest
 * done one while a DIFFERENT state is flushing queues behind the
 * flushing op instead of deduping against the done row (A done +
 * B flushing + A again must land after B).
 */
async function enqueueWriteOp(
  ctx: Ctx,
  op: { kind: WriteOpKind; dedupeKey: string; payload: unknown; summary: string },
  opts: { forceMirrorResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Central readonly guard FIRST, before any DB work (including
  // dedupe-index creation): a readonly-target op is refused
  // without touching the queue at all. enqueueWriteOpOnce repeats
  // the check as defense in depth.
  const readonlyTargets = readonlyWriteTargets(
    op.kind,
    op.payload,
    op.dedupeKey,
  );
  if (readonlyTargets.length > 0) {
    throw new Error(readonlyWriteError(readonlyTargets));
  }
  await ensureWriteQueueDedupeIndex(ctx);
  // Race resolution: a concurrent enqueue for the same dedupeKey
  // either inserted first (unique-index conflict here) or replaced
  // the active row first (guarded update matches 0 rows, signalled
  // as ENQUEUE_RACE). Either way re-read and re-decide against the
  // winner instead of leaving duplicate active rows or clobbering
  // the newer payload with a stale-read decision.
  for (let attempt = 0; ; attempt++) {
    try {
      return await enqueueWriteOpOnce(ctx, op, opts);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const race =
        message === "ENQUEUE_RACE" ||
        /unique|constraint/i.test(message);
      if (!race || attempt >= 2) throw e;
    }
  }
}

async function enqueueWriteOpOnce(
  ctx: Ctx,
  op: { kind: WriteOpKind; dedupeKey: string; payload: unknown; summary: string },
  opts: { forceMirrorResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Central readonly guard (defense in depth behind the entry-point
  // checks): a save/delete/delete-lines op naming a readonly
  // script/tool target is NEVER enqueued, however it was constructed
  // (merged legacy stages, restore-from-backup, future callers).
  // Throwing makes the failure visible to the caller instead of
  // silently queueing a write that would overwrite a deployed
  // script with stale snapshot content.
  const readonlyTargets = readonlyWriteTargets(
    op.kind,
    op.payload,
    op.dedupeKey,
  );
  if (readonlyTargets.length > 0) {
    throw new Error(readonlyWriteError(readonlyTargets));
  }
  const db = ctx.db<typeof schema>();
  const payloadJson = JSON.stringify(op.payload);
  const payloadHash = await sha256Hex(payloadJson);
  // Decision rows fetched by role, never as a newest-N window:
  // cancelled/done history for the key could otherwise bury the
  // active pending/flushing row (or the latest done proof) past
  // the limit and the enqueue would insert a duplicate active
  // row into the unique index / dedupe against the wrong state.
  const [activeRows, latestDoneRows] = await Promise.all([
    db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.dedupeKey, op.dedupeKey),
          inArray(schema.writeQueue.status, [
            "pending",
            "failed",
            "flushing",
          ]),
        ),
      )
      .orderBy(desc(schema.writeQueue.id)),
    db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.dedupeKey, op.dedupeKey),
          eq(schema.writeQueue.status, "done"),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(1),
  ]);
  const rows = [...activeRows, ...latestDoneRows];
  const now = new Date();
  const kind = op.kind;
  // whitelist-sync identity is its content-addressed settingId, not
  // the full payload hash: the force/all anti-wipe markers are
  // authorization for one intentional deletion, not part of the
  // state, so the same entries with and without a marker are the
  // same state for dedupe (and a queued marker must never be lost
  // by a later unmarked re-enqueue of the identical entries).
  const whitelistField = (json: string, field: string): unknown => {
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      return parsed?.[field];
    } catch {
      return undefined;
    }
  };
  const newSettingId =
    kind === "whitelist-sync"
      ? whitelistField(payloadJson, "settingId")
      : undefined;
  const sameWhitelistState = (r: WriteOpRow): boolean =>
    kind === "whitelist-sync" &&
    typeof newSettingId === "string" &&
    newSettingId !== "" &&
    whitelistField(r.payloadJson, "settingId") === newSettingId;
  const newHasMarker =
    whitelistField(payloadJson, "force") === true ||
    whitelistField(payloadJson, "all") === true;
  // pending-mirror identity is likewise content-addressed: count
  // + ids only (serverLogic.samePendingMirrorState). The payload
  // carries setAt as the apply script's fencing stamp, but setAt
  // is not state — the same count/ids re-enqueued with a fresh
  // setAt keeps/skips exactly like whitelist-sync, while a
  // different count/ids replaces/inserts carrying the new setAt.
  const sameMirrorState = (r: WriteOpRow): boolean =>
    kind === "pending-mirror" &&
    samePendingMirrorState(r.payloadJson, payloadJson);
  const flushing = rows.find((r) => r.status === "flushing");
  const flushingSame =
    flushing &&
    (flushing.payloadHash === payloadHash ||
      sameMirrorState(flushing) ||
      (sameWhitelistState(flushing) &&
        // A marker upgrade while flushing still queues behind it.
        (!newHasMarker ||
          whitelistField(flushing.payloadJson, "force") === true ||
          whitelistField(flushing.payloadJson, "all") === true)))
      ? flushing
      : undefined;
  // The pending/failed slot is decided FIRST, before any flushing
  // or done dedupe: whatever is queued behind a flushing op is
  // the state that lands last, so a re-enqueue must win over a
  // different queued state even when it equals the flushing (or
  // latest done) state — A flushing + B pending + A again replaces
  // B instead of being swallowed as "already flushing".
  const existing = rows.find((r) => r.status === "pending" || r.status === "failed");
  if (
    existing &&
    ((existing.status === "pending" &&
      existing.payloadHash === payloadHash) ||
      sameMirrorState(existing) ||
      (sameWhitelistState(existing) &&
        // Same entries already queued/failed: keep that op (and
        // its marker) unless this enqueue upgrades it with a
        // force/all marker the queued op lacks.
        !(newHasMarker &&
          whitelistField(existing.payloadJson, "force") !== true &&
          whitelistField(existing.payloadJson, "all") !== true)))
  ) {
    // Identical state already queued: keep the original op (and
    // its enqueue time) instead of replacing it in place.
  } else if (existing) {
    // Guarded replace: only over the exact row state we decided
    // against. A concurrent replace/flush-claim changes
    // payloadHash/status and this matches 0 rows -> re-decide.
    const replaced = await db
      .update(schema.writeQueue)
      .set({
        kind,
        payloadJson,
        payloadHash,
        summary: op.summary,
        status: "pending",
        error: "",
        batchId: "",
        token: "",
        // A replaced payload is a NEW op for retry/overlay
        // purposes: inheriting the old payload's attempts would
        // exhaust the auto-retry cap before this payload ever
        // flushed, and keeping the row's birth createdAt would
        // overlay it before intermediate ops it was authored
        // after. Both clocks restart at the replace.
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, existing.id),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
          eq(schema.writeQueue.payloadHash, existing.payloadHash),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (replaced.length === 0) throw new Error("ENQUEUE_RACE");
  } else if (!flushingSame) {
    // Nothing queued and the flushing op (if any) is a different
    // state. A different flushing state means the disk is about to
    // become that state, so this enqueue must queue behind it —
    // deduping against the latest done row here would swallow an
    // A done + B flushing + A rollback. Only with nothing flushing
    // may the done dedupe apply, and then only against the LATEST
    // done op: identical state landed within the last 30 minutes =
    // real file already holds it; skip (otherwise every snapshot
    // store / page open would wake AI on leave for a no-op
    // rewrite). An older identical done row must NOT dedupe: an
    // A -> B -> A rollback reproduces the old A payload exactly
    // while B is on disk, and swallowing it leaves UI and disk
    // split. Setting-type payloads (evidence-card / praise-memory /
    // inventory-scope / hook-toggle) additionally carry a unique
    // settingId/setAt, so their rollbacks never hash-collide at
    // all. Exceptions: save-file/delete-file/delete-lines never
    // recentDone-dedupe (explicit owner action; on-disk state may
    // differ from when the identical payload landed — the apply
    // script's baseHash/context check arbitrates and receipts a
    // genuine already-done as an explicit no-op), and
    // whitelist-sync and pending-mirror dedupe against the latest
    // done op regardless of age (content-addressed identity —
    // whitelist settingId, mirror count+ids ignoring setAt;
    // identical to the last landed state = already on disk).
    const DEDUPE_WINDOW_MS = 30 * 60 * 1000;
    const latestDone = rows.find((r) => r.status === "done");
    const recentDone =
      flushing ||
      DONE_DEDUPE_EXEMPT_KINDS.has(kind) ||
      !latestDone ||
      latestDone.payloadHash !== payloadHash
        ? undefined
        : now.getTime() -
              ((latestDone.appliedAt ?? latestDone.updatedAt)?.getTime() ?? 0) <
            DEDUPE_WINDOW_MS
          ? latestDone
          : undefined;
    const whitelistAlreadyLanded =
      !flushing &&
      !!latestDone &&
      sameWhitelistState(latestDone) &&
      // A force/all marker upgrade is new authorization (the hook
      // file may have been wiped/shrunk since the unmarked state
      // landed): never swallow it into the landed dedupe.
      !(newHasMarker &&
        whitelistField(latestDone.payloadJson, "force") !== true &&
        whitelistField(latestDone.payloadJson, "all") !== true);
    // forceMirrorResync (listPendingPushes, the hook's self-heal
    // entry): the mirror FILE may be corrupt/missing on disk even
    // though the same count/ids landed before — the server cannot
    // see the file, so the claim path forces a fresh op instead
    // of deduping against the landed row and leaving the broken
    // mirror broken forever. A same-state pending/flushing op
    // above still keeps/skips: it will land and heal the file.
    const mirrorAlreadyLanded =
      !opts.forceMirrorResync &&
      !flushing &&
      !!latestDone &&
      sameMirrorState(latestDone);
    if (!recentDone && !whitelistAlreadyLanded && !mirrorAlreadyLanded) {
      await db.insert(schema.writeQueue).values({
        kind,
        dedupeKey: op.dedupeKey,
        payloadJson,
        payloadHash,
        summary: op.summary,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  // Prune old done rows so the queue table stays small (keep
  // latest 100) — but never the latest done row per setting/sync
  // dedupeKey: that row is the landed proof praise/evidence/
  // inventory reconciliation and whitelist dedupe read, and 100
  // unrelated landings must not erase it. Best-effort: a prune
  // failure must not fail an enqueue that already landed in the
  // queue (callers would roll back a queued op).
  try {
    const doneRows = await db
      .select({
        id: schema.writeQueue.id,
        kind: schema.writeQueue.kind,
        dedupeKey: schema.writeQueue.dedupeKey,
      })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "done"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(1000);
    for (const id of selectDoneRowsToPrune(doneRows, 100)) {
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, id),
            eq(schema.writeQueue.status, "done"),
          ),
        );
    }
  } catch {
    // Next enqueue prunes again.
  }
  // The op is queued (or correctly deduped) at this point: a
  // summary-read failure must never throw past here, or callers
  // roll back the optimistic snapshot and restore cancelled
  // predecessors for an op that IS in the queue.
  return settleEnqueuedSummary(
    () => loadWriteQueueSummary(ctx),
    {
      ...EMPTY_WRITE_QUEUE,
      pending: 1,
      total: 1,
      lastError: "队列状态读取失败，稍后轮询刷新",
    },
  );
}

function writeFlushMessage(
  batchId: string,
  token: string,
  runId: number,
  sessionId: string,
  ops: WriteOpRow[],
): string {
  // Mechanical dispatch (1.1) + protected-file fallback: the agent
  // fetches the ops, feeds them to the apply script and relays its
  // JSON receipt. The script does NOT fetch ops itself (it has no
  // space access); batch/token ownership is validated server-side by
  // getWriteQueueBatch / saveWriteQueueResult — the script's
  // --batch argument and MEMORY_WRITE_QUEUE_TOKEN environment
  // variable (never argv: the process list is world-readable) are
  // only receipt identifiers. Per-op judgment (backup, conflict checks,
  // atomic writes, audit) lives in the script. Sole exception: ops
  // the script fails with errorCode="permission" (EPERM/EACCES on
  // root-owned L0 standing files such as ~/TOOLS.md, which only the
  // Muse file tools may write) are landed by the agent directly with
  // those file tools — same backup + readback + receipt-note contract,
  // and ONLY for the L0 whitelist (L0_REL_PATHS). Readonly
  // script/tool targets are never file-tool fallback material and
  // never written back from snapshot content (they are refused at
  // enqueue and cancelled pre-dispatch; the prompt repeats the ban
  // as the last line of defense). Conflicts (errorCode="conflict",
  // baseHash mismatch) are never force-written by the fallback.
  return [
    `「记忆管理」空间有 ${ops.length} 项写操作需要落盘到用户真实 home。不要给用户发聊天消息，不要询问用户。严格按三步机械执行，不要逐条判断内容：`,
    `第一步（取数）：调用 getWriteQueueBatch 动作，参数 batchId=${batchId}、token=${token}，取回本批 ops 数组（opId/kind/summary/payloadJson）。归属校验在服务端：batchId+token 必须与本批 flushing 操作匹配且未超 12 分钟，否则服务端拒绝取数。`,
    `第二步（喂脚本落盘）：先用 mktemp 建临时文件并 chmod 600（ops 可能含文件全文，绝不写进可预测路径或宽权限文件）：OPS_FILE=$(mktemp /tmp/memory-write-queue-XXXXXX.json) && chmod 600 "$OPS_FILE"，把第一步返回的 ops JSON 原样写入 "$OPS_FILE"（内容为 {"ops": [...]} 或 ops 数组本身），再运行：MEMORY_WRITE_QUEUE_TOKEN=${token} python3 ~/workspace/memory-tools/apply_write_queue.py --batch ${batchId} --ops "$OPS_FILE"（token 只走环境变量、绝不进 argv，进程列表任何人可读；脚本不自己取数，只读 --ops 文件；--batch 与 token 只是回执标识，不做归属校验）。不要自行解析/增删 ops，不要逐条手动执行。其中 praise-memory-setting（夸奖记忆开关）由脚本原子写 ~/workspace/memory-tools/praise-memory.json（{version:1,enabled,updatedAt}），回执 note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致，不要用文件工具手动改写该文件。临时文件用完必须删除：脚本运行结束（无论成功、失败还是走第二步半兜底）后立即 rm -f "$OPS_FILE"，不要把 ops 内容留在 /tmp；删除失败要在回执 summary 里如实说明。`,
    "第二步半（受保护文件兜底，仅限 L0 白名单文件的权限失败项）：【只读红线】执行类脚本/工具文件（~/hooks/scripts/*.sh 含 -2 副本、~/workspace/memory-tools/*.py、ts-spaces 空间副本 tools、~/workspace/side-chat-memory-guard/ 守卫、~/memory/evidence-*.md 证据流水）永不用文件工具兜底、永不从空间快照内容回写磁盘、永不从快照/ts-spaces 空间副本/备份恢复脚本——这类 op 本不该出现在本批（服务端入队/派发前已拒绝取消），万一出现或脚本以只读为由拒绝，保持 ok=false 失败回执并在 summary 说明只读不可落盘，绝不改 ok=true；部署脚本只能从仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools 并 chmod 444 只读，审计 drift 修复方向固定 repo→deployed；只读脚本文件工具也禁止写，444 报错不要 chmod 放宽绕写；shell 同样禁止（chmod/chown/cp/mv/rm/重定向/sed -i 改部署脚本一律不许），drift 交 pending-push 钩子每分钟自愈，你不要亲自动手。【兜底范围】permission 兜底仅限 L0 白名单文件（~/MEMORY.md、~/IDENTITY.md、~/USER.md、~/SOUL.md、~/AGENTS.md、~/HEARTBEAT.md、~/TOOLS.md、~/PROACTIVE_PREFERENCES.md、~/workspace/system/system_prompt.md）：脚本回执中 ok=false 且 errorCode=\"permission\"（或 error 含 Operation not permitted / EPERM / EACCES）且目标在该白名单内的 save-file/delete-lines/delete-file 项，是 L0 常驻等受保护文件（root 所有、脚本写不进去）——这类直接用你的文件工具（muse.write/muse.edit/muse.read 等）落盘，不要绕；白名单外的 permission 失败一律不兜底、保持失败回执：①先核对当前文件 hash 与该 op 的 baseHash 一致（或当前内容已是目标内容则按 no-op 回执），不一致即冲突、不得强写、保持失败回执；②把原文件备份到 ~/workspace/memory-tools/backups/，备份名用「<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-ffffff>.pre-edit.bak」（delete-file 用 .pre-delete.bak；cp 可读即可，备份失败就不要写）；③用文件工具写目标内容（save-file 写 payload 的 content；delete-lines 按 payload.stages 逐阶段核对：当前文件 hash 须等于该 stage 的 baseHash 才删其 items 指定处数（含从属 quote/claim/来源子行）且删后 hash 须等于 afterHash，当前 hash 已等于 afterHash 或目标行已不存在且上下文（prev/next 相邻）匹配已删状态时按已删除过 no-op 回执、绝不删第二处相同行，hash 既非 baseHash 也非已删状态即冲突、保持失败回执不得强删；delete-file 删除文件）；④回读验证内容/hash 与目标一致；⑤该项回执改 ok=true，note 必须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-ffffff>.pre-edit.bak（delete-file 用 .pre-delete.bak；服务端对 L0 文件强制校验该时间戳备份名格式与源文件对应，写 backups/随便一个名字.bak 会被标失败保留重试；新建文件无原文件可备份时 note 含「新建」并说明原文件已不存在，no-op 时明说已是目标内容/文件已不存在/无匹配行）。errorCode=\"conflict\" 或其他失败一律不兜底、保持失败。兜底改动了记忆文件时补跑 python3 ~/workspace/memory-tools/memory_audit.py 并把结果并入回执 audit。",
    "第三步（回执）：把脚本输出的 JSON 传给 saveWriteQueueResult 动作（batchId、token 用上面的值，results/summary/audit 用脚本输出值；第二步半兜底成功的项在 results 里改为 ok=true 并填含 backups/<备份名>.bak 的 note，其余原样）逐项回执；服务端再次校验 batchId+token 归属与 12 分钟时效。脚本整体失败（非零退出且无 JSON 输出）时如实回传：把失败原因原样写进 saveWriteQueueResult 的 summary、results 传空数组，不要声称成功。",
    `最后确认临时文件 "$OPS_FILE" 已删除（rm -f），再通过 saveTaskResult 写回任务记录（runId=${runId}，sessionId=${sessionId}，token=${token}，summary 一句话写清脚本回执的成功/失败项数与审计结果；临时文件删除失败也要写进 summary）。`,
  ].join("\n");
}

/**
 * Cancel pending/failed setting rows (praise / evidence-card /
 * inventory-scope) superseded by the persisted desired
 * settingId, BEFORE any flush can retry them and write the old
 * value back. Runs on every flush (leave/manual/auto) and on
 * setting reconciliation reads — the same side effect for every
 * setting kind, not only praise. The UPDATE carries status +
 * kind + payloadHash guards so a row concurrently claimed to
 * flushing, or replaced with the new desired payload, is never
 * overwritten. Superseded cancelled rows are pruned to the
 * latest few per error literal (preview history), like readonly
 * cancellations. Returns cancelled ids. `onlyKind` scopes the
 * sweep to one setting (reconciliation reads); flush sweeps all.
 */
async function cancelSupersededSettingOps(
  ctx: Ctx,
  rows?: WriteOpRow[],
  onlyKind?: WriteOpKind,
): Promise<number[]> {
  const loadDesired = async (
    kind: WriteOpKind,
  ): Promise<{ settingId: string | null; error: string }> => {
    if (kind === "praise-memory-setting") {
      return {
        settingId: (await loadPraiseDesiredState(ctx)).settingId,
        error: PRAISE_SUPERSEDED_ERROR,
      };
    }
    if (kind === "evidence-card-setting") {
      return {
        settingId: (await loadEvidenceDesiredState(ctx)).settingId,
        error: SETTING_SUPERSEDED_ERROR,
      };
    }
    return {
      settingId: (await loadInventoryScopeState(ctx)).settingId || null,
      error: SETTING_SUPERSEDED_ERROR,
    };
  };
  const kinds: WriteOpKind[] = onlyKind
    ? [onlyKind]
    : [
        "praise-memory-setting",
        "evidence-card-setting",
        "inventory-scope-setting",
      ];
  const desiredByKind = await Promise.all(
    kinds.map(async (kind) => ({ kind, ...(await loadDesired(kind)) })),
  );
  const db = ctx.db<typeof schema>();
  const cancelledIds: number[] = [];
  for (const desired of desiredByKind) {
    if (!desired.settingId) continue;
    const kindRows =
      rows?.filter((r) => r.kind === desired.kind) ??
      (await db
        .select()
        .from(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.kind, desired.kind),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        )
        .orderBy(desc(schema.writeQueue.id)));
    const ids =
      desired.kind === "praise-memory-setting"
        ? supersededPraiseRowIds(
            { enabled: false, settingId: desired.settingId, present: true },
            kindRows,
          )
        : supersededSettingRowIds(desired.settingId, kindRows);
    const byId = new Map(kindRows.map((r) => [r.id, r]));
    const now = new Date();
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) continue;
      // Recheck the desired state at cancel time: a toggle that
      // landed after our first read may have made THIS row the
      // desired one again (or superseded it with yet another
      // settingId whose op replaces it) — cancelling on the stale
      // read would kill the live op (superseded误杀).
      const fresh = await loadDesired(desired.kind);
      if (!fresh.settingId) continue;
      const stillSuperseded =
        desired.kind === "praise-memory-setting"
          ? supersededPraiseRowIds(
              { enabled: false, settingId: fresh.settingId, present: true },
              [row],
            ).length > 0
          : supersededSettingRowIds(fresh.settingId, [row]).length > 0;
      if (!stillSuperseded) continue;
      // Guarded by the exact row state read above (kind +
      // payloadHash): a row concurrently replaced with the NEW
      // desired payload (same id, new hash) must not be cancelled
      // on the strength of the stale read. Only rows the UPDATE
      // actually transitioned (returning non-empty) count.
      const gone = await db
        .update(schema.writeQueue)
        .set({
          status: "cancelled",
          error: desired.error,
          batchId: "",
          token: "",
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.writeQueue.id, id),
            eq(schema.writeQueue.kind, desired.kind),
            eq(schema.writeQueue.payloadHash, row.payloadHash),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        )
        .returning({ id: schema.writeQueue.id });
      if (gone.length > 0) cancelledIds.push(id);
    }
  }
  if (cancelledIds.length === 0) return cancelledIds;
  // Prune old superseded rows (keep latest 5 per literal).
  for (const error of [PRAISE_SUPERSEDED_ERROR, SETTING_SUPERSEDED_ERROR]) {
    const superseded = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.status, "cancelled"),
          eq(schema.writeQueue.error, error),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(200);
    for (const r of superseded.slice(5)) {
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, r.id),
            eq(schema.writeQueue.status, "cancelled"),
            eq(schema.writeQueue.error, error),
          ),
        );
    }
  }
  return cancelledIds;
}

/**
 * Flush the queue: mark pending (+failed when retrying) ops as one
 * batch and wake Muse ONCE to apply them to the real home. Already
 * flushing batches are never double-woken. Spawn failure marks the
 * batch failed (retained for retry), never silently dropped.
 */
async function flushWriteQueue(
  ctx: Ctx,
  reason: "leave" | "manual" | "auto" | "auto-retry",
  opts: { forceStranded?: boolean } = {},
): Promise<{
  ok: boolean;
  flushed: number;
  alreadyFlushing: boolean;
  runId: number;
  writeQueue: WriteQueueSummary;
  error: string;
}> {
  await expireStaleWriteOps(ctx);
  const db = ctx.db<typeof schema>();
  // Active rows only, oldest first, NO row cap: the old
  // all-statuses limit(500) window meant 500 done/cancelled
  // history rows permanently hid every pending op behind them
  // and the queue could never flush again.
  const loadActiveRows = () =>
    db
      .select()
      .from(schema.writeQueue)
      .where(
        inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
      )
      .orderBy(asc(schema.writeQueue.id));
  const beforeCancel = await loadActiveRows();
  // Pre-dispatch readonly filter: legacy queued save/delete/
  // delete-lines ops naming readonly script/tool targets are
  // cancelled here (terminal, reason recorded) and NEVER dispatched
  // to Muse — dispatching them would invite a file-tool fallback
  // write-back of stale snapshot content over deployed scripts.
  await cancelReadonlyWriteOps(ctx, beforeCancel);
  // Superseded setting rows (old settingId, every setting kind)
  // are cancelled here too, before targets are chosen: a
  // leave/manual flush must never retry a failed old-settingId
  // row and write the old value back, even if the About panel
  // was never opened to reconcile.
  await cancelSupersededSettingOps(ctx, beforeCancel);
  // Re-select after the two cancels before choosing targets: the
  // cancels are payloadHash-guarded, so a row replaced with a
  // newer payload mid-cancel survives with its NEW state — the
  // pre-cancel snapshot would either dispatch the stale payload
  // or wrongly exclude the surviving row by id. Targets, the
  // flushing check and claim guards all read this fresh state.
  const rows = await loadActiveRows();
  const flushing = rows.filter((r) => r.status === "flushing");
  if (flushing.length > 0) {
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: true,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  // Target selection by reason (serverLogic planners):
  // - auto (nobody in space): fresh pending only;
  // - auto-retry (stranded recovery): only individually eligible
  //   rows — stranded pending, or failed past its failure
  //   backoff under the attempts cap. A just-failed op never
  //   re-wakes on the next poll, an attempts-exhausted failed
  //   row never triggers, and fresh pending keeps batching
  //   instead of riding an exhausted row's trigger;
  // - leave: pending plus failed past backoff (repeated tab
  //   switching must not retry failed ops per switch);
  // - manual: everything, explicit owner retry.
  const nowMs = Date.now();
  const candidate = (r: WriteOpRow) => ({
    status: r.status,
    attempts: r.attempts,
    createdAtMs: r.createdAt.getTime(),
    updatedAtMs: r.updatedAt.getTime(),
  });
  const targets = rows
    .filter((r) => {
      if (reason === "manual") {
        return r.status === "pending" || r.status === "failed";
      }
      if (reason === "leave") {
        return (
          r.status === "pending" ||
          leaveFlushIncludesFailed(candidate(r), nowMs)
        );
      }
      if (reason === "auto-retry") {
        return strandedFlushEligible(
          [candidate(r)],
          nowMs,
          WRITE_QUEUE_STRANDED_MS,
          !!opts.forceStranded,
        );
      }
      return r.status === "pending";
    })
    // One batch never exceeds the apply/receipt cap; the rest
    // stay queued oldest-first for the next flush instead of
    // wedging the whole queue on an oversized batch.
    .slice(0, WRITE_BATCH_MAX);
  if (targets.length === 0) {
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: false,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  const batchId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const now = new Date();
  // Claim per row, guarded by the exact payload read above
  // (payloadHash): a row replaced with a newer payload between
  // target selection and claim must not be dispatched carrying
  // the stale payload the batch message was built from — it
  // stays queued for the next flush instead. The notExists
  // probe excludes OUR batchId so rows this loop already claimed
  // do not block the rest, while another batch's flushing rows
  // block every claim: whichever flush claims a row first wins,
  // the loser claims nothing and never double-wakes.
  const claimed: WriteOpRow[] = [];
  for (const target of targets) {
    const won = await db
      .update(schema.writeQueue)
      .set({
        status: "flushing",
        batchId,
        token,
        attempts: sql`${schema.writeQueue.attempts} + 1`,
        error: "",
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, target.id),
          eq(schema.writeQueue.payloadHash, target.payloadHash),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
          notExists(
            db
              .select({ one: sql`1` })
              .from(schema.writeQueue)
              .where(
                and(
                  eq(schema.writeQueue.status, "flushing"),
                  ne(schema.writeQueue.batchId, batchId),
                ),
              ),
          ),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (won.length > 0) claimed.push(target);
  }
  if (claimed.length === 0) {
    // Lost the claim race (another flush is in flight) or every target
    // changed state underneath us: never double-wake.
    const nowFlushing = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "flushing"))
      .limit(1);
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: nowFlushing.length > 0,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  const input = claimed.map((o) => o.summary).join("；").slice(0, 500);
  let run: typeof schema.taskRuns.$inferSelect | undefined;
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    [run] = await db
      .insert(schema.taskRuns)
      .values({ kind: "writeback", sessionId, input, status: "running", token })
      .returning();
    result = await ctx.agent.spawnTask(
      writeFlushMessage(batchId, token, run?.id ?? 0, sessionId, claimed),
      { expectsAction: "saveWriteQueueResult", dedupeKey: `memory-writeback-${batchId}` },
    );
  } catch (e) {
    // Never leave a claimed batch stranded in flushing on an
    // unexpected throw: fall through to the failure rollback below.
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) {
    // Roll the claimed batch back through the shared transition:
    // rows a newer payload queued behind during the spawn attempt
    // cancel as superseded-by-queued instead of colliding with
    // the unique index on becoming failed. Per-row isolation: one
    // row's rollback failure must not strand the rest of the
    // claimed batch in flushing (it stays flushing for the
    // stale-expire sweep instead).
    const rollback = await failFlushingWriteOps(
      ctx,
      claimed.map((row) => ({
        row,
        error: `唤醒 Muse 落盘失败：${result.error}（已保留在队列，下次离开空间或点「立即落盘」重试）`,
        batchId,
        token,
      })),
      { continueOnError: true },
    );
    if (run) {
      await db
        .update(schema.taskRuns)
        .set({
          status: "failed",
          summary: `唤醒 Muse 落盘失败：${result.error}。${claimed.length} 项写操作已保留在队列重试。`,
          finishedAt: new Date(),
        })
        .where(
            and(
              eq(schema.taskRuns.id, run.id),
              eq(schema.taskRuns.status, "running"),
            ),
          );
    }
    return {
      ok: false,
      flushed: 0,
      alreadyFlushing: false,
      runId: run?.id ?? 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error:
        `唤醒 Muse 落盘失败：${result.error}` +
        (rollback.errors.size > 0
          ? `（另有 ${rollback.errors.size} 项回滚转换失败，保持落盘中待超时重试）`
          : ""),
    };
  }
  return {
    ok: true,
    flushed: claimed.length,
    alreadyFlushing: false,
    runId: run?.id ?? 0,
    writeQueue: await loadWriteQueueSummary(ctx),
    error: "",
  };
}

/** Enqueue-side auto-flush: only when nobody is in the space (no page
    heartbeat recently), so background writes (pending-push mirror from
    a finished AI task) never strand, while in-space operations always
    batch until the owner leaves. */
async function maybeAutoFlushWriteQueue(ctx: Ctx): Promise<void> {
  try {
    if (await pageRecentlyActive(ctx)) return;
    await flushWriteQueue(ctx, "auto");
  } catch {
    // Queue stays pending; next leave/open/manual flush retries.
  }
}

/**
 * Stranded-queue recovery (P0-3): pending/failed ops whose earliest
 * enqueue is over 2 minutes old are flushed in the background from
 * the getRuns/getOverview poll — even while the page is open, since
 * the leave-flush evidently never landed them (page killed, keepalive
 * lost, earlier flush failed). Fresh ops keep batching until leave.
 * Failed ops keep the auto-retry attempt cap (<3) so a permanently
 * conflicting op cannot wake AI every poll. `force` (daily refresh)
 * checks regardless of age/page activity. Never throws: polling and
 * overview must not fail because of queue self-heal.
 */
async function maybeFlushStrandedWriteQueue(
  ctx: Ctx,
  force = false,
): Promise<void> {
  try {
    await expireStaleWriteOps(ctx);
    const db = ctx.db<typeof schema>();
    // Candidate waiting rows only (SQL pre-filter mirroring the
    // planner's eligibility shape; the planner below decides
    // exactly, incl. per-attempt backoff): an all-statuses
    // window hid stranded ops behind done history, and an
    // unfiltered waiting scan grows with the queue.
    const strandedCutoff = new Date(Date.now() - WRITE_QUEUE_STRANDED_MS);
    const waiting = await db
      .select({
        status: schema.writeQueue.status,
        attempts: schema.writeQueue.attempts,
        createdAt: schema.writeQueue.createdAt,
        updatedAt: schema.writeQueue.updatedAt,
      })
      .from(schema.writeQueue)
      .where(
        force
          ? or(
              eq(schema.writeQueue.status, "pending"),
              and(
                eq(schema.writeQueue.status, "failed"),
                lt(schema.writeQueue.attempts, 3),
              ),
            )
          : or(
              and(
                eq(schema.writeQueue.status, "pending"),
                lt(schema.writeQueue.createdAt, strandedCutoff),
              ),
              and(
                eq(schema.writeQueue.status, "failed"),
                lt(schema.writeQueue.attempts, 3),
                lt(schema.writeQueue.createdAt, strandedCutoff),
                lt(schema.writeQueue.updatedAt, strandedCutoff),
              ),
            ),
      )
      .orderBy(asc(schema.writeQueue.createdAt))
      .limit(2000);
    if (waiting.length === 0) return;
    const [flushing] = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "flushing"))
      .limit(1);
    if (flushing) return;
    // Eligibility, not merely oldest age: a just-failed row
    // (backoff) or an attempts-exhausted failed row must not
    // trigger a wake — the latter used to permanently flush
    // every fresh pending op immediately, defeating batching.
    const eligible = strandedFlushEligible(
      waiting.map((r) => ({
        status: r.status,
        attempts: r.attempts,
        createdAtMs: r.createdAt.getTime(),
        updatedAtMs: r.updatedAt.getTime(),
      })),
      Date.now(),
      WRITE_QUEUE_STRANDED_MS,
      force,
    );
    if (!eligible) return;
    await flushWriteQueue(ctx, "auto-retry", { forceStranded: force });
  } catch {
    // Queue stays pending; next poll/leave/manual flush retries.
  }
}

/**
 * Re-apply still-queued optimistic writes on top of an incoming
 * snapshot (agent push / script import). Without this, an AI edit's
 * snapshot — collected from real files that do not yet include the
 * owner's queued edits — would silently revert those edits in the UI.
 * Readonly script/tool targets are NEVER overlaid (save, delete and
 * delete-lines alike): an old snapshot's script content is display
 * only, and a queued readonly op must not hide or alter the script
 * entry an incoming snapshot carries — let alone write it back.
 */
async function applyPendingWriteOpsToSnapshot(
  ctx: Ctx,
  snapshot: Snapshot,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Active only, no cap: done/cancelled history must not push
  // still-queued optimistic writes out of the overlay window
  // (the incoming snapshot would silently revert them in UI).
  const capturedMs = parseCapturedAtMs(snapshot.capturedAt);
  const rows = sortOverlayOps(
    await db
      .select()
      .from(schema.writeQueue)
      .where(
        sql`${schema.writeQueue.status} in ('pending', 'flushing', 'failed') or (${schema.writeQueue.status} = 'done' and ${schema.writeQueue.appliedAt} is not null and ${Number.isFinite(capturedMs) ? sql`${schema.writeQueue.appliedAt} > ${capturedMs}` : sql`1 = 0`})`,
      ),
    snapshot.capturedAt,
  );
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.kind === "save-file") {
      const path = String(payload.path ?? "");
      if (isReadonlyScriptPath(path)) continue;
      const content = String(payload.content ?? "");
      let file = snapshot.files.find((f) => f.path === path);
      if (!file) {
        // Restore-after-delete queued save: keep the recreated file
        // visible on top of incoming snapshots until it lands.
        file = {
          path,
          group: "恢复文件",
          scene: "由备份恢复，落盘后下次快照自动归类",
          sizeBytes: 0,
          chars: 0,
          modifiedAt: "",
          readonly: false,
          truncated: false,
          contentHash: "",
          content: "",
        };
        snapshot.files.push(file);
      }
      if (!file.truncated) {
        file.content = content;
        file.chars = codePointLength(content);
        file.sizeBytes = new TextEncoder().encode(content).length;
        file.contentHash = "";
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(content);
      }
    } else if (row.kind === "delete-file") {
      const path = String(payload.path ?? "");
      if (isReadonlyScriptPath(path)) continue;
      snapshot.files = snapshot.files.filter((f) => f.path !== path);
      if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
    } else if (row.kind === "delete-lines") {
      // Guarded payloads apply stage by stage (each stage's items
      // were selected against the content after the previous
      // stage), matching occurrences by text + contextHash so a
      // duplicate identical line in a fresh snapshot is not the
      // one hidden. Legacy flat payloads keep the old nearest-line
      // behaviour for display only; apply refuses them on disk.
      const rawStages = Array.isArray(payload.stages) ? payload.stages : null;
      const stages: Array<{
        path: string;
        items: Array<{ line: number; text: string; contextHash: string }>;
      }> = [];
      if (rawStages) {
        for (const stage of rawStages as Array<Record<string, unknown>>) {
          stages.push({
            path: String(stage.path ?? ""),
            items: (Array.isArray(stage.items) ? stage.items : []).map(
              (it) => {
                const item = it as Record<string, unknown>;
                return {
                  line: Number(item.line ?? 0),
                  text: String(item.text ?? ""),
                  contextHash: String(item.contextHash ?? ""),
                };
              },
            ),
          });
        }
      } else {
        const byPath = new Map<
          string,
          Array<{ line: number; text: string; contextHash: string }>
        >();
        const items = Array.isArray(payload.items) ? payload.items : [];
        for (const it of items as Array<Record<string, unknown>>) {
          const path = String(it.path ?? "");
          const entry = {
            line: Number(it.line ?? 0),
            text: String(it.text ?? ""),
            contextHash: "",
          };
          const list = byPath.get(path);
          if (list) list.push(entry);
          else byPath.set(path, [entry]);
        }
        for (const [path, fileItems] of byPath)
          stages.push({ path, items: fileItems });
      }
      for (const stage of stages) {
        if (isReadonlyScriptPath(stage.path)) continue;
        const file = snapshot.files.find((f) => f.path === stage.path);
        if (!file || file.truncated) continue;
        const lines = file.content.split("\n");
        const removeIdx = new Set<number>();
        for (const it of stage.items) {
          let best = -1;
          let bestDist = Number.POSITIVE_INFINITY;
          for (let i = 0; i < lines.length; i++) {
            if (removeIdx.has(i)) continue;
            if ((lines[i] ?? "").trim() !== it.text.trim()) continue;
            if (
              it.contextHash &&
              (await deleteLinesContextHashAt(lines, i, it.text)) !==
                it.contextHash
            )
              continue;
            const dist = Math.abs(i + 1 - it.line);
            if (dist < bestDist) {
              bestDist = dist;
              best = i;
            }
          }
          if (best < 0) continue;
          removeIdx.add(best);
          for (let j = best + 1; j < lines.length; j++) {
            if (SUBORDINATE_LINE_RE.test(lines[j] ?? "")) removeIdx.add(j);
            else break;
          }
        }
        if (removeIdx.size === 0) continue;
        file.content = lines.filter((_, i) => !removeIdx.has(i)).join("\n");
        file.chars = codePointLength(file.content);
        file.sizeBytes = new TextEncoder().encode(file.content).length;
        file.contentHash = "";
        if (stage.path === "~/MEMORY.md")
          snapshot.memoryChars = codePointLength(file.content);
      }
    } else if (row.kind === "hook-toggle") {
      const hook = snapshot.hooks.find((h) => h.id === String(payload.hookId ?? ""));
      if (hook) hook.enabled = payload.enabled === true;
    } else if (row.kind === "delete-backups") {
      // Only the enqueue-time expanded names list is deleted —
      // all=true never sweeps backups that appeared after enqueue,
      // so pending display filters by names exactly like apply.
      const names = new Set(
        (Array.isArray(payload.names) ? payload.names : []).map(String),
      );
      snapshot.backups = snapshot.backups.filter((b) => !names.has(b.name));
    }
  }
}

async function startSnapshotRefresh(ctx: Ctx, reason: string, force = false) {
  const db = ctx.db<typeof schema>();
  // One collect-fallback at a time: a still-running refresh run (from
  // an earlier auto/manual attempt) is the fallback; never wake a
  // second collector for the same import failure.
  await expireStaleRuns(ctx);
  // Running refreshes only: a newest-5 all-statuses window let
  // finished refreshes bury a still-running one and dedupe
  // spawned a second collector.
  const running = await db
    .select()
    .from(schema.taskRuns)
    .where(
      and(
        eq(schema.taskRuns.kind, "refresh"),
        eq(schema.taskRuns.status, "running"),
      ),
    )
    .orderBy(desc(schema.taskRuns.id));
  const active = force
    ? (running.find((r) => r.input.includes("强制")) ?? running[0])
    : running[0];
  // A force recollect is NOT deduped away by a running non-force
  // refresh: the owner explicitly asked to bypass fingerprint
  // verdicts, and the running collect may settle for upToDate.
  // Only an already-running FORCE refresh satisfies it. The
  // collector flock serializes the actual collects.
  if (active && (!force || active.input.includes("强制"))) {
    return { ok: true, runId: active.id, deduped: true };
  }
  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const [run] = await db
    .insert(schema.taskRuns)
    .values({ kind: "refresh", sessionId, input: reason, status: "running", token })
    .returning();
  if (!run) return { ok: false, runId: 0, deduped: false };
  const message = [
    "用户在「记忆管理」空间里要求同步记忆快照。空间运行时读不到用户 home 里的记忆文件，需要你把真实数据推送进空间。",
    snapshotPushInstruction(token, run.id, sessionId, force),
    `推送成功后通过 saveTaskResult 写回结果（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写清盘点文件总数与分类数（确认 L0 含 ~/workspace/system/system_prompt.md）、MEMORY.md 字数、主题/每日流水/人物页数量、审计结果、五个钩子的状态（旁聊清理/架构审计/快照采集（每小时）/每日更新检查上次正式扫描、待推送检查上次唤醒）），不要给用户发聊天消息。`,
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1：只同步文件清单、内容与钩子记录，不复述被清理内容。",
  ].join("\n");
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    result = await ctx.agent.spawnTask(message, {
      expectsAction: "saveTaskResult",
      dedupeKey: `memory-refresh-${run.id}`,
    });
  } catch (e) {
    // spawnTask throwing is a failed wake, not a running task.
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) await failSpawnedRun(ctx, run.id, token, result.error);
  return { ok: result.ok, runId: run.id, deduped: false };
}

/**
 * Persist a validated snapshot + derived summary, prune stale whitelist
 * records and enqueue the pending-push mirror write. Shared by
 * saveSnapshot (agent push) and the zero-AI incremental import of the
 * script-collected snapshot file. Still-queued optimistic writes are
 * re-applied on top so an AI edit's snapshot never reverts the owner's
 * not-yet-landed edits in the UI, and the external snapshot version is
 * bumped so an open page hot-merges the change in place.
 */
async function storeSnapshot(
  ctx: Ctx,
  parsed: Snapshot,
): Promise<{
  summary: string;
  prunedWhitelist: number;
  stored: boolean;
  /** The snapshot that stands when stored=false (refused rollback):
   * callers report THESE, never the refused collect's values. */
  existingCapturedAt: string;
  existingTotalFiles: number;
}> {
  // Defence in depth: both callers validate first, but a snapshot
  // whose capturedAt cannot be ordered must never be stored.
  if (!isValidCapturedAt(parsed.capturedAt)) {
    throw new Error(
      `快照 capturedAt 不可解析或在未来（${parsed.capturedAt.slice(0, 80)}），已拒绝保存。`,
    );
  }
  // Hot-update rule ( owner feedback): storing a snapshot
  // NEVER broadcasts a global invalidation. A connected page must not
  // reload/refetch just because files changed; it notices the external
  // snapshot version via the lightweight poll and patches data in place
  // without touching route, scroll, search or edit state.
  const db = ctx.db<typeof schema>();
  // CAS write with one retry (3.9): if a concurrent optimistic edit or
  // snapshot store landed first, re-apply the queued ops on top of the
  // incoming snapshot and write against the fresh row instead of
  // clobbering it blindly.
  // Pristine incoming snapshot: the overlay mutates its target,
  // so each CAS attempt must overlay a FRESH clone. Re-overlaying
  // the same object on retry applied delete-lines twice (the
  // second pass matched the next identical line and deleted it
  // too) and compounded every other optimistic edit.
  const pristine = JSON.parse(JSON.stringify(parsed)) as Snapshot;
  let storedCandidate: Snapshot | null = null;
  for (let attempt = 0; attempt < 2 && !storedCandidate; attempt++) {
    const row = await loadSnapshotRow(ctx);
    // Rollback guard, judged against the FRESHEST row on every
    // attempt (not the caller's import-start read): a strictly
    // older collect/push — stale agent push, or a concurrent newer
    // store that landed after this import began — must never
    // overwrite the newer stored snapshot. Equal capturedAt still
    // stores (force re-import refreshes the audit slice); an
    // unparseable stored value heals. Skipping leaves snapshot,
    // mirror, version and whitelist untouched.
    if (row?.snapshot && isOlderCapturedAt(parsed.capturedAt, row.snapshot.capturedAt)) {
      const refusal = snapshotRefusalReport(row.snapshot);
      return {
        summary: `快照采集于 ${fmtCapturedAt(parsed.capturedAt)}（Asia/Shanghai），旧于已存快照 ${fmtCapturedAt(row.snapshot.capturedAt)}（Asia/Shanghai），未回退导入。`,
        prunedWhitelist: 0,
        stored: false,
        existingCapturedAt: refusal.capturedAt,
        existingTotalFiles: refusal.totalFiles,
      };
    }
    const candidate = JSON.parse(JSON.stringify(pristine)) as Snapshot;
    await applyPendingWriteOpsToSnapshot(ctx, candidate);
    if (
      await casWriteSnapshot(ctx, row ? row.stateJson : null, candidate)
    ) {
      storedCandidate = candidate;
    }
  }
  if (!storedCandidate) {
    throw new Error("快照写入冲突：并发写入后重试仍未成功，请重新同步。");
  }
  const stored = storedCandidate;
  // Freshness guard for every side effect below: a newer
  // snapshot may land while this store's side effects run, and
  // the older store must not prune the whitelist, overwrite
  // meta, bump/mirror, or clear the newer refresh error against
  // its stale view. Re-checked before each effect (and inside
  // the prune, before its deletes).
  const sideEffectsFresh = async (): Promise<boolean> => {
    const [standing] = await db
      .select({ capturedAt: schema.memorySnapshot.capturedAt })
      .from(schema.memorySnapshot)
      .where(eq(schema.memorySnapshot.id, 1));
    return snapshotSideEffectsFresh(
      standing?.capturedAt ?? null,
      stored.capturedAt,
    );
  };
  // Snapshot is CAS-stored from here: side-effect failures
  // (whitelist prune, meta, version bump, mirror enqueue) must
  // not report the store as failed — callers would retry/reject
  // a snapshot that stands. Each is best-effort; the next
  // store/open re-runs them.
  const prune = (await sideEffectsFresh().catch(() => false))
    ? await pruneStaleWhitelist(ctx, stored, {
        stillFresh: sideEffectsFresh,
      }).catch(() => ({
        pruned: 0,
        migrated: 0,
        syncOk: false,
        syncError: "",
      }))
    : { pruned: 0, migrated: 0, syncOk: false, syncError: "" };
  const summary = `MEMORY.md ${stored.memoryChars} 字 · 盘点文件 ${stored.files.length} 个 · 分类 ${stored.groupOrder.length} 类 · 主题 ${stored.topicCount} · 每日流水 ${stored.dailyCount} · 人物 ${stored.peopleCount} · 记忆备份 ${stored.backups.length} 个 · 审计${stored.auditWarnings.length > 0 ? `告警 ${stored.auditWarnings.length}${stored.auditDegradedReasons.length > 0 ? "，验证不完整（降级）" : ""}` : stored.auditOk === true && stored.auditDegradedReasons.length === 0 ? "干净告警 0" : stored.auditDegradedReasons.length > 0 ? "验证不完整（降级），告警 0" : stored.auditOk === false ? "未通过，告警 0" : "未知"} · ${stored.hooks.map((h) => `${h.name}上次正式扫描 ${h.lastFormalAt || "无"}`).join("；")}${prune.pruned > 0 ? ` · 已清理失效白名单 ${prune.pruned} 条（白名单同步已入写队列，离开空间时统一落盘）` : ""} · 快照采集于 ${fmtCapturedAt(stored.capturedAt)}（Asia/Shanghai）`;
  if (await sideEffectsFresh().catch(() => false)) {
    await db
      .insert(schema.meta)
      .values({ id: 1, snapshot: summary, refreshedAt: stored.capturedAt })
      .onConflictDoUpdate({ target: schema.meta.id, set: { snapshot: summary, refreshedAt: stored.capturedAt } })
      .catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await bumpSnapshotVersion(ctx, stored.capturedAt).catch(() => undefined);
  }
  // Mirror the audit slice into app_state so the lightweight getRuns
  // poll can patch the header badge without parsing the full snapshot:
  // a fixed warning must disappear as soon as the newest collect
  // lands, not linger as stale-snapshot residue.
  if (await sideEffectsFresh().catch(() => false)) {
    await writeAuditMirrorCas(ctx, {
      auditOk: stored.auditOk, auditWarnings: stored.auditWarnings, auditDegradedReasons: stored.auditDegradedReasons,
      capturedAt: stored.capturedAt,
    }).catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await setRefreshError(ctx, "").catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await enqueuePendingMirror(ctx).catch(() => undefined);
  }
  return {
    summary,
    prunedWhitelist: prune.pruned,
    stored: true,
    existingCapturedAt: stored.capturedAt,
    existingTotalFiles: stored.files.length,
  };
}

/**
 * Zero-AI incremental import of the snapshot file the pure-script
 * memory-snapshot-daily hook collects every hour (only its
 * backup/log maintenance runs once daily after 02:20
 * Asia/Shanghai, UTC+8)
 * (~/workspace/memory-tools/memory-snapshot.json). Only files/backups
 * whose contentHash changed cross the privileged channel with content;
 * unchanged ones keep the content already stored. Returns ok=false
 * (never throws) when the privileged channel cannot reach the file —
 * callers then fall back to the agent-collect path for manual sync.
 */
async function importCollectedSnapshot(
  ctx: Ctx,
  opts: { force?: boolean } = {},
): Promise<{ ok: boolean; unchanged: boolean; upToDate: boolean; changedFiles: number; totalFiles: number; capturedAt: string; summary: string; error: string }> {
  const fail = (error: string) => ({ ok: false, unchanged: false, upToDate: false, changedFiles: 0, totalFiles: 0, capturedAt: "", summary: "", error });
  try {
    const stored = await loadSnapshot(ctx);
    // The privileged side validates collected paths before they cross
    // the channel and cannot read app_state, so the effective scope
    // travels with the request; the same list validates the merged
    // candidate below. Custom-added .md paths pass both layers.
    const scopeEntries = await loadEffectiveScopeEntries(ctx);
    const result = await ctx.executePrivileged(Contracts.readCollectedSnapshot, {
      scopeEntries,
      // force re-imports bypassing both verdicts: no sinceCapturedAt
      // (privileged unchanged early-return) and no fingerprint
      // upToDate below, so the newest collect's audit slice always
      // lands in the stored snapshot + audit_state mirror.
      sinceCapturedAt: opts.force ? "" : (stored?.capturedAt ?? ""),
      knownHashes: (stored?.files ?? [])
        .filter((f) => f.contentHash)
        .slice(0, 2000)
        .map((f) => ({
          path: f.path,
          hash: f.contentHash,
          // Completeness of the stored copy: hash equality alone
          // must not suppress re-transfer when the stored content
          // is budget-omitted/empty (backfill would produce an
          // empty "complete" file).
          hasContent: snapshotFileContentComplete(f),
        })),
      knownBackups: (stored?.backups ?? []).slice(0, 1000).map((b) => ({
        name: b.name,
        hash: b.contentHash ?? "",
        hasContent: Boolean(b.content),
      })),
    });
    if (!result.ok) return fail(result.error || "导入脚本采集快照失败。");
    // Response caps (2.5), enforced again on this side of the channel.
    if (result.files.length > 2000 || result.backups.length > 1000) {
      return fail(
        `脚本采集快照条目过多（文件 ${result.files.length}、备份 ${result.backups.length}），已拒绝导入。`,
      );
    }
    const responseChars =
      result.files.reduce((sum, f) => sum + f.content.length, 0) +
      result.backups.reduce((sum, b) => sum + b.content.length, 0);
    if (responseChars > 8_000_000) {
      return fail("脚本采集快照变化内容过大，已拒绝导入。");
    }
    // Fingerprint verdict (never capturedAt age): the collected
    // snapshot's content fingerprint equals the stored snapshot's
    // means memory has not changed since — already latest, import
    // nothing, however old the collect is. Legacy snapshots without
    // a fingerprint never count as equal.
    // Audit slice follows the newest collect even when the file
    // fingerprint is unchanged (drift/audit can move without any
    // inventoried file changing): refresh the mirror getRuns polls,
    // never regressing it to an older collect.
    const refreshAuditMirror = async () => {
      if (!stored) return;
      // Hook records ride along too: logs are excluded from the
      // fingerprint, so a fingerprint-equal short-circuit must still
      // refresh stored hooks or 上次正式扫描 freezes at the old value.
      // Every attempt re-reads the LATEST row and plans against its
      // parsed content, so the CAS baseline (row.stateJson), the
      // merged content, and the notOlder comparison all describe the
      // same snapshot — merging onto `stored` (read before the
      // privileged collect) under a fresh row's CAS baseline would
      // silently clobber any concurrent store/edit in between.
      for (let attempt = 0; attempt < 2; attempt++) {
        const row = await loadSnapshotRow(ctx);
        if (!row?.snapshot) return;
        const plan = planAuditMirrorRefresh(row.snapshot, result);
        // Older than the newest stored snapshot, or an untruncatable
        // over-cap capturedAt: leave mirror and snapshot at the
        // latest slice instead of regressing / persisting illegal data.
        if (plan.action !== "apply") return;
        if (plan.merged) {
          // Over-cap text/list fields were truncated by the planner;
          // anything still schema-illegal rejects the whole refresh
          // (no snapshot write, no mirror write) rather than landing
          // a snapshot the next load would refuse.
          const validated = validateSnapshotData(
            plan.merged,
            await loadEffectiveScopeEntries(ctx),
          );
          if (!validated.ok) return;
          if (!(await casWriteSnapshot(ctx, row.stateJson, validated.snapshot))) {
            continue; // lost race: re-plan against the newest row
          }
          await writeAuditMirrorCas(ctx, plan.mirror);
          await bumpSnapshotVersion(ctx, result.capturedAt);
          return;
        }
        await writeAuditMirrorCas(ctx, plan.mirror);
        return;
      }
      // CAS lost twice: the concurrent writer's snapshot + mirror
      // stand; the next open/sync re-refreshes from the newest collect.
    };
    // A changed entry (incl. re-transfer of a stored-incomplete
    // file whose hash never moved) defeats the fingerprint
    // verdict: fingerprint equality describes the collect, not
    // the completeness of what we already store.
    const hasChangedEntries =
      result.files.some((f) => f.changed) ||
      result.backups.some((b) => b.changed);
    if (
      !hasChangedEntries &&
      fingerprintUpToDate(result.fingerprint, stored?.fingerprint, !!opts.force) &&
      stored
    ) {
      await refreshAuditMirror();
      return { ok: true, unchanged: true, upToDate: true, changedFiles: 0, totalFiles: stored.files.length, capturedAt: result.capturedAt, summary: "当前已是最新（指纹一致），无需同步。", error: "" };
    }
    if (result.unchanged) {
      await refreshAuditMirror();
      return { ok: true, unchanged: true, upToDate: false, changedFiles: 0, totalFiles: stored?.files.length ?? 0, capturedAt: result.capturedAt, summary: `快照已是最新（脚本采集于 ${fmtCapturedAt(result.capturedAt)} Asia/Shanghai），无变化文件需导入。`, error: "" };
    }
    if (opts.force && stored) {
      // Forced re-import must not regress the stored snapshot to an
      // older collect (agent may have pushed newer since): skip the
      // store, the wake-recollect that always follows force refreshes
      // from disk instead.
      if (isOlderCapturedAt(result.capturedAt, stored.capturedAt)) {
        return { ok: true, unchanged: true, upToDate: false, changedFiles: 0, totalFiles: stored.files.length, capturedAt: result.capturedAt, summary: "脚本采集快照旧于已存快照，未回退导入；强制重采将从磁盘刷新。", error: "" };
      }
    }
    const oldFiles = new Map((stored?.files ?? []).map((f) => [f.path, f]));
    const oldBackups = new Map((stored?.backups ?? []).map((b) => [b.name, b]));
    let changedFiles = 0;
    const candidate = {
      files: result.files.map((f) => {
        if (f.changed) changedFiles += 1;
        return {
          path: f.path, group: f.group, scene: f.scene, sizeBytes: f.sizeBytes,
          chars: f.chars, modifiedAt: f.modifiedAt,
          readonly: f.readonly || isReadonlyScriptPath(f.path),
          truncated: f.truncated, contentHash: f.contentHash,
          // Truncated (metadata-only config/hook/cron, >cap, budget-
          // omitted) never backfills the previously stored full text:
          // the narrowing exists so that content stops riding into the
          // space, and an unchanged hash must not resurrect it.
          content: f.changed
            ? f.content
            : f.truncated
              ? ""
              : (() => {
                  const old = oldFiles.get(f.path);
                  // Backfill only a provably complete stored copy
                  // of the same bytes; an incomplete stored copy
                  // stays empty and validateSnapshotData marks
                  // the candidate truncated (never editable).
                  return old &&
                    snapshotFileContentComplete(old) &&
                    old.contentHash === f.contentHash
                    ? old.content
                    : "";
                })(),
        };
      }),
      groupOrder: result.groupOrder,
      memoryChars: result.memoryChars,
      topicCount: result.topicCount,
      dailyCount: result.dailyCount,
      peopleCount: result.peopleCount,
      auditOk: result.auditOk,
      auditOutput: result.auditOutput,
      auditWarnings: result.auditWarnings,
      auditDegradedReasons: result.auditDegradedReasons,
      hooks: result.hooks,
      backups: result.backups.map((b) => ({
        name: b.name, sizeBytes: b.sizeBytes, modifiedAt: b.modifiedAt,
        sourcePath: b.sourcePath, truncated: b.truncated,
        contentHash: b.contentHash,
        // Backfill stored content only when the hash proves it is
        // the same backup bytes; a changed same-name backup with
        // omitted content stays empty, never resurrects old text.
        content: b.changed
          ? b.content
          : b.truncated
            ? ""
            : oldBackups.get(b.name)?.contentHash &&
                oldBackups.get(b.name)?.contentHash === b.contentHash
              ? (oldBackups.get(b.name)?.content ?? "")
              : "",
      })),
      backupDir: result.backupDir || BACKUP_DIR,
      capturedAt: result.capturedAt,
      fingerprint: result.fingerprint,
    };
    const validated = validateSnapshotData(candidate, scopeEntries);
    if (!validated.ok) {
      return fail(`脚本采集快照校验失败，已拒绝导入：${validated.error}`);
    }
    const dropped = validated.dropped + (result.droppedEntries ?? 0);
    const {
      summary,
      stored: storedSnapshot,
      existingCapturedAt,
      existingTotalFiles,
    } = await storeSnapshot(ctx, validated.snapshot);
    if (!storedSnapshot) {
      // A newer snapshot landed while this import was in flight;
      // storeSnapshot refused the rollback. Report unchanged with
      // the STANDING snapshot's capturedAt/file count (from the
      // freshest row storeSnapshot judged against), never the
      // refused collect's time or the import-start read.
      return {
        ok: true, unchanged: true, upToDate: false, changedFiles: 0,
        totalFiles: existingTotalFiles,
        capturedAt: existingCapturedAt, summary, error: "",
      };
    }
    return {
      ok: true, unchanged: false, upToDate: false, changedFiles,
      totalFiles: validated.snapshot.files.length, capturedAt: result.capturedAt,
      summary: `${opts.force ? "已强制重新导入脚本采集快照（绕过指纹判定，审计状态已刷新）" : "已增量导入脚本采集快照"}（每小时采集，采集于 ${fmtCapturedAt(result.capturedAt)} Asia/Shanghai，${validated.snapshot.files.length} 个文件中 ${changedFiles} 个变化、其余未传内容，零 AI${dropped > 0 ? `；${dropped} 个已不在盘点范围的条目已过滤（不整份拒绝）` : ""}）。${summary}`,
      error: "",
    };
  } catch (e) {
    return fail(`导入脚本采集快照失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function loadOverview(ctx: Ctx): Promise<z.infer<typeof overviewResponse>> {
  if (!isOwner(ctx)) return EMPTY_OVERVIEW;
  // Page heartbeat: while the owner is in the space, enqueued writes
  // batch until leave/hide instead of waking AI mid-operation.
  await touchPageSeen(ctx);
  // Stuck running turns (>10 min, no write-back) become 超时失败 here,
  // on every open/poll, so nothing shows 执行中 forever.
  await expireStaleRuns(ctx);
  // Checked-but-unpushed runs (incl. pre-queue legacy ones whose
  // in-task push necessarily failed) are queued for the main agent on
  // open; the user never has to retry manually.
  await sweepPendingPushes(ctx);
  // Purge stock readonly-script ops on open (terminal cancel),
  // before any stranded flush could dispatch around them.
  await purgeReadonlyWriteOps(ctx);
  // Stranded write queue (P0-3): ops waiting over 2 minutes flush in
  // the background on open/poll — hot update, no reload. Fresh ops
  // keep batching until the owner leaves again.
  await maybeFlushStrandedWriteQueue(ctx);
  const db = ctx.db<typeof schema>();
  const [desiredRows, metaRows, runsResult, snapshot, whitelistRows, writeQueue, initialSnapshotVersion] =
    await Promise.all([
      db.select().from(schema.hookDesired),
      db.select().from(schema.meta).where(eq(schema.meta.id, 1)),
      loadRunsCapped(ctx),
      loadSnapshot(ctx),
      db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist),
      loadWriteQueueSummary(ctx),
      snapshotVersionOf(ctx),
    ]);
  const runs = runsResult.runs;
  const runsCapped = runsResult.capped;
  // Open-triggered freshness: the snapshot hook collects hourly (pure
  // script, zero AI), but the isolated space cannot read that file, so
  // on open/overview load a snapshot older than 30 minutes auto-syncs:
  // zero-AI import first, wake-Muse push fallback on failure.
  // Throttle: at most one open-triggered attempt per 30-minute window
  // (app_state), and startSnapshotRefresh dedupes a running refresh,
  // so reopening/reloading never wakes repeatedly. The page shows
  // 正在同步最新记忆… and hot-merges when the push lands.
  let snapshotFresh = snapshot;
  let snapshotVersion = initialSnapshotVersion;
  let snapshotSyncing = runs.some(
    (r) => r.kind === "refresh" && r.status === "running",
  );
  // Always try the newest script collect on open (not only when the
  // stored snapshot is >30 min old): audit warnings fixed on disk
  // must clear on open/sync instead of showing stale residue until
  // the next hourly collect ages past the threshold. Unchanged is a
  // cheap no-op; failure with a fresh stored snapshot stays silent.
  {
    const imported = await importCollectedSnapshot(ctx);
    if (imported.ok && !imported.unchanged) {
      await setRefreshError(ctx, "");
      snapshotFresh = await loadSnapshot(ctx);
      snapshotVersion = await snapshotVersionOf(ctx);
    } else if (
      !imported.upToDate &&
      !snapshotSyncing &&
      (!snapshot || snapshotAgeMs(snapshot.capturedAt) > 1800_000)
    ) {
      // Import failed, or unchanged: the collected file is no newer
      // than the already-stale stored snapshot (hook not collecting),
      // so unchanged is NOT success here — fall through to the same
      // throttled wake fallback instead of clearing the error and
      // re-importing the same stale file on every open forever.
      const lastAttempt = Number(
        await appStateGet(ctx, "last_open_refresh_attempt_ms"),
      );
      if (!Number.isFinite(lastAttempt) || Date.now() - lastAttempt > 1800_000) {
        await appStateSet(
          ctx,
          "last_open_refresh_attempt_ms",
          String(Date.now()),
        );
        const started = await startSnapshotRefresh(
          ctx,
          "打开空间自动同步（快照超过 30 分钟，唤醒 Muse 推送最新快照）",
        );
        snapshotSyncing = started.ok;
        // "正在同步" is progress, not an error: snapshotSyncing drives
        // the banner and it must disappear when the run finishes.
        // Persisting it as refreshError left the banner stuck forever.
        await setRefreshError(
          ctx,
          started.ok
            ? ""
            : "自动同步没能启动，当前显示上次快照；点「同步快照」可重试。",
        );
      }
    }
  }
  let refreshError = await loadRefreshError(ctx);
  // Legacy rows persisted the in-progress text as an error; once no
  // refresh is running it is stale and must not keep the banner up.
  if (!snapshotSyncing && refreshError.includes("正在同步最新记忆")) {
    await setRefreshError(ctx, "");
    refreshError = "";
  }
  const whitelistCount = whitelistRows.length;
  const desired = new Map(desiredRows.map((r) => [r.hookId, r.desiredEnabled === 1]));
  const withDesired = (hooks: Snapshot["hooks"]) => {
    const mapped = hooks.map((h) => ({
      ...h,
      // A recorded desired state is pending until its receipt
      // clears it — even when the optimistic snapshot already
      // shows enabled === desired. Hiding it then presented a
      // merely-queued toggle as already effective.
      desiredEnabled: desired.has(h.id)
        ? (desired.get(h.id) ?? null)
        : null,
    }));
    // Older snapshots predate the daily repo update check; list it
    // anyway (state unknown until the next snapshot) so the 定时任务
    // panel always shows all five hooks and it stays toggleable.
    if (!mapped.some((h) => h.id === "memory-repo-update-check")) {
      mapped.push({
        id: "memory-repo-update-check",
        kind: "daily" as const,
        name: "每日仓库更新检查",
        enabled: null,
        desiredEnabled: desired.has("memory-repo-update-check")
          ? (desired.get("memory-repo-update-check") ?? null)
          : null,
        pollIntervalSecs: 3600,
        triggerDesc:
          "每小时纯脚本轮询 · 每天（Asia/Shanghai）首次轮询正式检查一次 · 跑 check_update.py 只比对本地与远端是否不同（不同即有更新），有更新才唤醒 Muse 提示到空间「关于」复制更新提示词、粘贴到主聊天更新，永不自动拉取、永不自动派发，无更新或无法判定静默零 AI",
        scriptPath: "~/hooks/scripts/memory-repo-update-check.sh",
        extraPaths: [
          "~/workspace/memory-tools/check_update.py",
          "~/hooks/logs/memory-repo-update-check.jsonl",
        ],
        lastPollAt: "",
        lastFormalAt: "",
        lastFormalResult: "当前快照尚未包含此钩子记录，同步快照后显示",
        nextFormalAt: "",
        records: [],
      });
    }
    return mapped;
  };

  // The stored snapshot is the page's source of truth: it carries the
  // owner's queued optimistic writes on top of the last agent-pushed
  // state. Live privileged read only serves when no snapshot exists yet
  // (in production it returns empty — isolated sandbox filesystem).
  if (snapshotFresh) {
    const snapshot = snapshotFresh;
    return {
      isOwner: true,
      files: snapshot.files.map((f) => ({ path: f.path, group: f.group, scene: f.scene, sizeBytes: f.sizeBytes, chars: f.chars, modifiedAt: f.modifiedAt, readonly: f.readonly, truncated: f.truncated, contentHash: f.contentHash })),
      groupOrder: snapshot.groupOrder,
      memoryChars: snapshot.memoryChars,
      topicCount: snapshot.topicCount,
      dailyCount: snapshot.dailyCount,
      peopleCount: snapshot.peopleCount,
      auditOk: snapshot.auditOk,
      auditOutput: snapshot.auditOutput,
      auditWarnings: snapshot.auditWarnings,
      auditDegradedReasons: snapshot.auditDegradedReasons ?? [],
      hooks: withDesired(snapshot.hooks),
      backups: snapshot.backups.map((b) => ({
        name: b.name,
        sizeBytes: b.sizeBytes,
        modifiedAt: b.modifiedAt,
        sourcePath: b.sourcePath,
        truncated: b.truncated,
        contentHash: b.contentHash ?? "",
      })),
      backupDir: snapshot.backupDir || BACKUP_DIR,
      backupTotalBytes: snapshot.backups.reduce((sum, b) => sum + b.sizeBytes, 0),
      whitelistCount,
      runs,
      runsCapped,
      writeQueue,
      snapshotVersion,
      refreshError,
      snapshotSyncing,
      readAt: fmtCapturedAt(snapshot.capturedAt),
      snapshotAt: fmtCapturedAt(snapshot.capturedAt),
      source: "snapshot",
      error: "",
    };
  }

  let liveError = "";
  try {
    const live = await ctx.executePrivileged(Contracts.readMemoryState, {
      scopeEntries: await loadEffectiveScopeEntries(ctx),
    });
    if (live.memoryChars > 0 && live.files.length > 0) {
      return {
        isOwner: true,
        files: live.files,
        groupOrder: live.groupOrder,
        memoryChars: live.memoryChars,
        topicCount: live.topicCount,
        dailyCount: live.dailyCount,
        peopleCount: live.peopleCount,
        auditOk: live.auditOk,
        auditOutput: live.auditOutput,
        auditWarnings: live.auditWarnings,
        auditDegradedReasons: live.auditDegradedReasons,
        hooks: withDesired(live.hooks),
        backups: live.backups.map((b) => ({
          ...b,
          truncated: b.sizeBytes > 400_000,
        })),
        backupDir: live.backupDir || BACKUP_DIR,
        backupTotalBytes: live.backups.reduce((sum, b) => sum + b.sizeBytes, 0),
        whitelistCount,
        runs,
        runsCapped,
        writeQueue,
        snapshotVersion,
        refreshError,
        snapshotSyncing,
        readAt: live.readAt,
        snapshotAt: fmtCapturedAt(metaRows[0]?.refreshedAt ?? ""),
        source: "live",
        error: live.error,
      };
    }
    liveError = live.error || "实时读取返回空数据。";
  } catch (e) {
    liveError = `实时读取本机记忆失败：${e instanceof Error ? e.message : String(e)}`;
  }

  return {
    ...EMPTY_OVERVIEW,
    isOwner: true,
    whitelistCount,
    runs,
    runsCapped,
    writeQueue,
    snapshotVersion,
    refreshError,
    snapshotSyncing,
    snapshotAt: fmtCapturedAt(metaRows[0]?.refreshedAt ?? ""),
    error: `${liveError} 空间里还没有快照：每小时纯脚本钩子采集后打开页面会自动导入，或点「同步快照」立即同步。`,
  };
}

/* ---------------- 会话上下文：发送时带上本会话历史 ----------------
   恢复历史会话不能只恢复 UI 气泡：派发给 Muse 的任务里必须带上该
   sessionId 之前的轮次（用户输入 + Muse 回复），否则「上面那个」
   「刚才的清单」这类指代必然断裂。上下文只作理解指代与延续讨论之用，
   明确标注勿重复执行；本次要求单独标明，冲突时以本次为准。
   上限：最近 20 轮、约 3 万字；超出时从最旧一轮起省略并在派发内容
   里声明省略了几轮，被省略内容不许臆测。 */

const CONTEXT_MAX_TURNS = 20;
const CONTEXT_CHAR_BUDGET = 30_000;

function fmtTimeFull(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type TaskRunRow = typeof schema.taskRuns.$inferSelect;

function contextTurnText(row: TaskRunRow, turnNo: number): string {
  const kindLabel = KIND_LABELS[row.kind] ?? row.kind;
  const statusLabel =
    row.status === "done" ? "已完成" : row.status === "running" ? "执行中" : "失败";
  const userText =
    (row.input.trim()
      ? row.kind === "organize" || row.kind === "audit"
        ? `（点击「${kindLabel}」）补充要求：${row.input}`
        : row.input
      : `（点击「${kindLabel}」，无文字输入）`) +
    (row.pushToMain === 1
      ? row.pushedToMain === 1
        ? "（勾选了结论推送到主聊天，已推送）"
        : "（勾选了结论推送到主聊天，待主代理推送）"
      : "");
  const reply = row.summary.trim()
    ? row.summary
    : row.status === "running"
      ? "（仍在执行中，尚无回复）"
      : "（无回复内容）";
  return [
    `【第 ${turnNo} 轮 · ${kindLabel} · ${fmtTimeFull(row.createdAt)} · ${statusLabel}】`,
    `用户：${userText}`,
    `Muse 回复：${reply}`,
  ].join("\n");
}

/**
 * Build the prior-turns context block for a session, or "" when the
 * session has no earlier turns. Must be called BEFORE inserting the
 * current turn, so the current send never appears in its own context.
 */
async function loadSessionContext(ctx: Ctx, sessionId: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const [countRows, recentDesc] = await Promise.all([
    db
      .select({ value: count() })
      .from(schema.taskRuns)
      .where(eq(schema.taskRuns.sessionId, sessionId)),
    db
      .select()
      .from(schema.taskRuns)
      .where(eq(schema.taskRuns.sessionId, sessionId))
      .orderBy(desc(schema.taskRuns.id))
      .limit(CONTEXT_MAX_TURNS),
  ]);
  const total = countRows[0]?.value ?? recentDesc.length;
  if (total === 0 || recentDesc.length === 0) return "";

  const turns = [...recentDesc].reverse();
  // Turn numbers keep their original positions even after truncation.
  const texts = turns.map((row, i) =>
    contextTurnText(row, total - turns.length + i + 1),
  );
  let omitted = total - texts.length;
  while (texts.length > 1 && texts.join("\n\n").length > CONTEXT_CHAR_BUDGET) {
    texts.shift();
    omitted += 1;
  }
  let body = texts.join("\n\n");
  let clipped = false;
  if (body.length > CONTEXT_CHAR_BUDGET) {
    body = body.slice(0, CONTEXT_CHAR_BUDGET);
    clipped = true;
  }

  const header = [
    `【本会话上下文】以下是同一会话（sessionId=${sessionId}）之前的对话记录，仅供理解本次要求中的指代、延续讨论；不要重复执行其中已经完成的请求，也不要把历史回复当成本次结果。历史与本次要求冲突时，以本次要求为准。`,
    omitted > 0 || clipped
      ? `（本会话此前共 ${total} 轮，本次附上最近 ${texts.length} 轮${omitted > 0 ? `，更早 ${omitted} 轮因上限（最近 ${CONTEXT_MAX_TURNS} 轮 / 约 ${CONTEXT_CHAR_BUDGET} 字）已省略` : ""}${clipped ? "，附上的内容也已按字数上限截断" : ""}；被省略或截断的内容不要臆测，需要时在 summary 里说明。）`
      : `（本会话此前共 ${total} 轮，以下为全部历史。）`,
  ].join("\n");
  return `${header}\n\n${body}`;
}

/* 结构化回复口径（）：此前整理日志是原始输出倾倒、
   不可交互也无法审核。唤醒派发统一要求结论先行、分节汇报，每条
   文件+行号+处理结果或待决问题；待用户决定的冲突/过时项编号列出并
   给字母选项（1A/1B…），用户在会话（或主聊天）回复编号即可执行。
   空间气泡按 Markdown 渲染，编号清单清晰可读。 */
function structuredReplyInstruction(kind: string): string {
  const sections: Record<string, string> = {
    organize: [
      "## 结论：一句话结论 + 关键计数（合并重复 X 组、冲突待决 Y 组、过时已更新 Z 条/待决 W 条、改动文件 N 个、审计结果）。",
      "## 重复（已合并）：每组一行，写正本位置与删除的重复位置（文件:行）；未发现写「未发现」。",
      "## 冲突待决：每组一个编号项，写冲突双方（文件:行 + 原文关键短句）、判断依据与建议，下方缩进列选项（如「- 1A：保留新版、删除旧版」「- 1B：两条都保留」）；未发现写「未发现」。",
      "## 过时：已更新的逐条写文件:行 + 更新成什么 + 复核日期；待决的编号续排并列选项；未发现写「未发现」。",
      "## 其他变更：迁移、路由修正、备份位置等逐条列；没有写「无」。",
      "## 待你决定：汇总待决编号（共 N 项、编号范围），提醒回复编号即可（如「1A 2B」），未回复前不执行待决项；没有待决写「无，本次无需你决定」。",
    ].join("\n"),
    audit: [
      "## 结论：一句话结论 + 计数（审计干净/告警 N 条、已自动修复 M 条、待决 K 项）。",
      "## 告警与处理：每条写告警类型 + 文件:行 + 已修复或待处理；无告警写「无告警」。",
      "## 补充核查：有补充要求时逐条汇报核查结果；没有补充要求写「无补充要求」。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如「- 1A：按方案拆分」「- 1B：保持现状」），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
    modify: [
      "## 结论：一句话结论（改了什么、审计结果）。",
      "## 变更明细：逐条写文件:行 + 改了什么 + 备份位置。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如 1A/1B），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
    search: [
      "## 结论：一句话结论（找到/未找到 + 命中数量）。",
      "## 命中清单：逐条写文件:行 + 关键短句 + 日期，区分「记忆正文命中」与「系统/派生文件命中」；未找到写「未找到」。",
      "## 待你决定：通常写「无，本次无需你决定」；确需用户拍板时编号列出并给选项（如 1A/1B）。",
    ].join("\n"),
    cleanup: [
      "第一行以「旁聊钩子候选结果：」开头（任务记录靠此前缀区分来源），随后按下面分节；只报数量与文件位置，绝不复述被清理内容。",
      "## 结论：扫描时间 + 计数（候选 N、白名单排除 M、清理 X、保留 Y、规则节是否在位）。",
      "## 处理明细：逐文件写位置与数量；没有写「无」。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如 1A/1B），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
  };
  return [
    "回复格式（summary 必须严格按此结构写，用户靠它逐条审核）：结论先行、Markdown 分节；禁止原始日志倾倒、禁止把脚本原始输出整段贴进来、禁止长段无结构文本。每条事项一行要点，写清「文件路径:行号 + 处理结果或待决问题」；引用原文只截关键短句，不要整段复制。没有内容的节写「无」或「未发现」，不要省略节标题。待用户决定的事项统一编号（1、2、3…跨节连续编号），每项给出字母选项，用户回复编号（如「1A 2B」）即可执行；用户本次输入若是上一轮待决项的编号回复，按编号对应的选项执行，未提及的编号不要动。分节如下：",
    sections[kind] ?? sections.modify ?? "",
  ].join("\n");
}

function wakeMessage(
  kind: string,
  input: string,
  runId: number,
  token: string,
  sessionId: string,
  context = "",
  pushToMain = false,
  whitelistNote = "",
): string {
  const common = [
    `用户在「记忆管理」空间里点了按钮，请执行后把结果通过 saveTaskResult 动作写回空间（runId=${runId}，sessionId=${sessionId}，token=${token}，summary 按下方结构化格式写中文回复）。sessionId 是本次对话的会话 ID，必须原样传回，回复会归入该会话。`,
    "协议入口：先打开并遵循 ~/workspace/custom-skills/memory-management/SKILL.md（memory-management skill，整理/审计/修改/检索记忆的统一协议），再按它指向的 ~/MEMORY.md 路由与 ~/memory/topics/memory-architecture.md 执行；聊天里新开旁聊让你整理/审计记忆时也走同一 skill。",
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1 规则与 ~/memory/topics/memory-architecture.md 的 v3 规范：MEMORY.md 只放路由索引、正文进主题文件；秘密永不入记忆；清理类报告只报数量与文件位置、不复述被清理内容。",
    structuredReplyInstruction(kind),
    pushToMain
      ? [
          "【推送到主聊天 · 你不用推送】用户勾选了「结论推送到主聊天」，但推送不由你执行：唤醒任务环境没有 chat.send_message（chat 命名空间只有 chat.list / chat.read_messages），此前让任务自己推送必然失败、自动补推同理。不要尝试发送聊天消息，不要在 summary 里声称已推送，也不要传任何推送回执。",
          `你只需把结构化 summary 通过 saveTaskResult 写回空间：服务端会把结论（摘要 + 待决编号询问 + 会话 ${sessionId}）存入待推送队列，待推送镜像（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户在空间里时攒到离开空间落盘、不在空间时立即批量落盘），每分钟静默钩子发现后唤醒有发送能力的主代理领取、推送到主聊天并回写回执（markPushed）；待推送检查仅靠这个每分钟脚本钩子、无 AI 定时检查兜底，空间据此显示待推送/已推送/推送失败。推送口径：结论摘要只作开头，全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）会完整推到主聊天，使用户看完即可回复编号决策、无需回空间查看。所以 summary 的「结论」节必须一句话讲清结论与关键计数，待决事项必须逐项写全原文要点、文件:行号、编号与每个选项（1A/1B…，没有待决就明确写「无待决事项」），不要只写「详见空间」之类省略——推送内容就是这份 summary 全文。空间内仍保留完整结构化回复与历史。`,
        ].join("\n")
      : "用户未勾选推送：不要给用户发聊天消息，只把结构化回复写回空间。",
    snapshotPushInstruction(token, runId, sessionId),
  ];
  let instruction: string;
  switch (kind) {
    case "organize":
      instruction = [
        "整理全部记忆：通读 ~/MEMORY.md 路由与 ~/memory/topics/ 主题文件，合并重复内容到同一主题文件，把 MEMORY.md 里任何正文/摘要迁回对应主题文件并只留路由行，补齐缺失路由、修正失效引用，相关内容整理到一起。空间里盘点的系统文档/对齐综合/自我改进/技能/目标/配置/Hermes 等分类只作盘点与参考，除非用户明确要求，不要改动它们。改动前把被改文件备份到 ~/workspace/memory-tools/backups/，备份文件名用「<原文件相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak」格式（空间靠这个格式识别备份来源，同名文件靠路径区分）。最后跑 python3 ~/workspace/memory-tools/memory_audit.py 验证。",
        "内置重复/冲突整理（整理时必做，不是可选）：逐文件检查重复条目（同一事实在多处记录，含跨主题文件）与冲突条目（数值/日期/规则互相矛盾，或与用户当前明确要求冲突）。明确重复（同事实、无歧义）可直接合并为一份正本：保留信息更全/更新的一处，备份被改文件后删除重复条目，路由指向正本。冲突条目不得静默删除或覆盖，也不要静默按旧记忆执行：先在 summary「冲突待决」节逐组编号列出（每组写清文件:行、原文关键短句、判断依据、建议保留哪一条，并给 1A/1B 选项），请用户回复编号决策；只有用户回复明确允许后（结合会话上下文判断本次补充要求是否为对冲突清单的编号回复/确认），才备份后删除/合并被取代条目并回读验证、跑审计；未确认的冲突继续保留并再次编号列出。限制文案白名单只在扫描时排除条目，不豁免重复/冲突处理：白名单条目该合并/修改照常处理，原文改动后失效的白名单记录会在扫描/打开白名单页/同步快照时自动清理，无需手动维护。",
        "内置过时整理（整理时必做，与重复/冲突并列）：逐文件识别过时条目——带日期的状态快照超过 7 天未复核、已过期/已完成/已取消事项仍写成进行中、被后续条目取代的旧结论、时间已过的一次性提醒/截止、与当前日期明显不符的「最新/目前」表述。处理分两类：能从现有记忆核实新状态的，备份被改文件后原地更新并标注复核日期；无法核实或需要删除的，不得静默删除或改写，先在 summary「过时」节逐条编号列出（文件:行、原文关键短句、过时原因、建议更新成什么或删除，并给字母选项），请用户回复编号决策，只有用户回复明确允许后（结合会话上下文判断本次补充要求是否为对过时清单的编号回复/确认），才备份后删除/更新并回读验证、跑审计；未确认的过时条目继续保留并再次编号列出。历史流水（~/memory/YYYY-MM-DD.md 每日流水）本身是历史记录，不因旧而删除或改写，只处理主题文件等处把旧状态当现状陈述的条目。限制文案白名单同样不豁免过时处理。",
        ...(input
          ? [
              `用户补充要求（提示词）：「${input}」。在上述默认整理指令基础上优先按补充要求执行（如重点看某主题、只查某类冲突、只查过时条目）；补充要求与默认指令冲突时以补充要求为准，但冲突/过时条目删除仍须用户明确确认。若补充要求是用户对上一轮冲突/过时清单的编号回复（如「1A 2B」）或确认/允许，按编号选项与确认范围执行删除/合并/更新，未提及/未确认部分不要动。`,
            ]
          : []),
      ].join("\n");
      break;
    case "modify":
      instruction = [
        `按用户要求修改记忆。用户本次的要求是：「${input}」`,
        "若要求涉及旁聊内容且无明确授权，不要写入，在结论里说明原因。",
        "先按 MEMORY.md 路由找到对应主题文件再改；新内容先写主题文件，路由变化时才改 MEMORY.md；改动前备份原文件到 ~/workspace/memory-tools/backups/，备份文件名用「<原文件相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak」格式（空间靠这个格式识别备份来源，同名文件靠路径区分）；写后回读验证，并跑 memory_audit.py。",
      ].join("\n");
      break;
    case "search":
      instruction = `检索记忆，本次的关键词/问题是：「${input}」。先跨 ~/MEMORY.md、~/memory/topics/、~/memory/YYYY-MM-DD.md 每日流水、~/memory/people/ 与 ~/memory/groups/ 检索（可用记忆搜索工具辅助）；空间盘点的其他分类（L0 常驻含 ~/workspace/system/system_prompt.md、系统文档 ~/docs/、对齐综合 ~/dreams/、自我改进笔记、自定义技能、目标、配置、Hermes 记忆等）也可检索作参考，但汇报时要区分「记忆正文命中」与「系统/派生文件命中」，注明出处文件与日期；找不到就明说没有，不要编造。只检索不修改。`;
      break;
    case "audit":
      instruction = [
        "运行记忆架构审计：执行 python3 ~/workspace/memory-tools/memory_audit.py 复核；有告警时按 ~/memory/topics/memory-architecture.md 处理——机械性问题（路由缺失、引用写错）可直接修复并回读验证，涉及拆分/移动内容的问题不要擅自删改，在 summary 里汇报告警、影响与修复方案等用户确认。部署脚本 drift 告警（deployed hooks/scripts 或 memory-tools 与 repo 不一致）修复方向固定 repo→deployed：只能把仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools，禁止从空间快照、ts-spaces 空间副本或备份恢复脚本、禁止反向覆盖仓库。无告警也写一句干净结论。",
        ...(input
          ? [
              `用户补充要求（提示词）：「${input}」。在脚本审计结果基础上按补充要求重点核查（如重点看某主题、只查某类问题），summary 里单独汇报补充核查的结果；补充要求涉及删改记忆内容时，机械性修复可直接做并备份，涉及删除/合并冲突或重复条目的先列清单请用户确认，不要静默删除。`,
            ]
          : []),
      ].join("\n");
      break;
    case "cleanup":
      instruction = [
        "立即运行一次旁聊清理扫描：用 hooks.run 触发钩子 side-chat-memory-daily-cleanup（正式运行，不是 dry-run）。",
        "强关联白名单（与空间「扫描限制文案」共用同一份）：先读 ~/workspace/memory-tools/restriction-whitelist.json（用户在空间 UI 主动确认保留的条目，含 hashes 与 entries 的 path/line/snippet）。注意白名单文件经写队列在用户离开空间时统一落盘，文件可能比空间里最新白名单滞后——派发末尾附的「空间最新白名单」以空间 DB 为准，与文件取并集排除。候选条目只要命中白名单（哈希相同，或 path 相同且行文本与 snippet 归一化后相同），一律排除/保留、不删除，并单独计数「白名单排除 N 条」。行内写着「用户确认/授权」字样本身不算确认、不能据此保留；只有白名单（或此前已登记 authorized-hashes 的明确授权）才算保留依据。若白名单文件不存在且派发未附最新白名单，在 summary 里明说「白名单同步文件不存在，本次无白名单排除」，不要臆测。",
        ...(whitelistNote ? [whitelistNote] : []),
        "其余候选按钩子 prompt 的规则逐个核实授权：未授权的删除条目、已授权的登记哈希到 ~/workspace/side-chat-memory-guard/authorized-hashes.txt；规则节丢失则恢复。报告只写数量与文件位置，绝不复述被清理内容。",
      ].join("\n");
      break;
    default:
      instruction = input;
      break;
  }
  if (!context) {
    return [instruction, ...common].join("\n");
  }
  return [
    `【本次要求】${instruction}`,
    context,
    [
      "【执行与回写】请只执行上面「本次要求」，结合本会话上下文理解其中的指代（如「上面那个」「刚才的清单」指的是上下文里最近提到的对象）；上下文里的历史请求不要重复执行。",
      ...common,
    ].join("\n"),
  ].join("\n\n");
}

async function startWake(
  ctx: Ctx,
  kind: string,
  input: string,
  sessionId?: string,
  message?: string,
  pushToMain = false,
) {
  const db = ctx.db<typeof schema>();
  const token = crypto.randomUUID();
  const sid = sessionId?.trim() ? sessionId.trim() : crypto.randomUUID();
  // Load this session's prior turns BEFORE inserting the current one, so
  // every send (including the first send after restoring a history
  // session) carries its conversation context to Muse.
  const context = message ? "" : await loadSessionContext(ctx, sid);
  // Cleanup shares the restriction whitelist; the hook JSON lands via
  // the write queue on leave, so embed the space's current whitelist
  // in the dispatch (union with the file) to never miss an exclusion.
  let whitelistNote = "";
  if (!message && kind === "cleanup") {
    const rows = await db
      .select()
      .from(schema.restrictionWhitelist)
      .orderBy(desc(schema.restrictionWhitelist.addedAt));
    whitelistNote = `【空间最新白名单】共 ${rows.length} 条（空间 DB 当前状态，与 restriction-whitelist.json 取并集排除；hash 为主判据：cyrb53 双种子、输入为「~/路径\\n空白折叠后的完整行文本」，与钩子侧同一算法；snippet 为完整行文本、仅作展示与归一化比对，绝不截断）：${JSON.stringify(rows.map((r) => ({ hash: r.hash, path: r.path, line: r.lineNo, snippet: r.snippet })))}`;
  }
  const [run] = await db
    .insert(schema.taskRuns)
    .values({
      kind,
      sessionId: sid,
      input,
      status: "running",
      token,
      pushToMain: pushToMain ? 1 : 0,
    })
    .returning();
  if (!run) throw new Error("创建任务记录失败");
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    result = await ctx.agent.spawnTask(
      message ?? wakeMessage(kind, input, run.id, token, sid, context, pushToMain, whitelistNote),
      {
        expectsAction: "saveTaskResult",
        dedupeKey: `memory-${kind}-${run.id}`,
      },
    );
  } catch (e) {
    // spawnTask throwing (or message construction) is a failed
    // wake: never leave the inserted run in fake "running".
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) await failSpawnedRun(ctx, run.id, token, result.error);
  return { runId: run.id, sessionId: sid, ok: result.ok };
}

/* ---------------- 限制文案扫描 + 白名单 ----------------
   背景（）：助手拒绝/限制话术被记进记忆后，常带
   「用户确认/授权」字样，旁聊清理钩子只扫旁聊标记条目且见授权就
   保留，于是扫不到也清不掉；用户自定义记忆里的拒绝/限制文案同样
   扫不到。这里按拒绝/限制话术模式库对快照全量文件逐行扫描（含
   L0、主题、每日流水、人物页与用户自定义记忆等已盘点范围，脚本
   与守卫默认不扫、可勾选包含），命中全部列出由用户勾选：删除立即在空间生效、真实删行入写队列离开时统一落盘（删前备份、回读验证、跑审计），或主动加入白名单下次排除（白名单同步同样入队）。
   授权标记本身永远不算确认——只有用户在界面主动加入白名单才排除。
   扫描是启发式的：正常规则也会命中，所以永不自动删除。 */

const RESTRICTION_PATTERNS: Array<{ label: string; desc: string; re: RegExp }> = [
  {
    label: "拒绝话术",
    desc: "抱歉…不能/无法、我不能/无法、拒绝提供/回答/协助、恕难、无能为力",
    re: /抱歉[^。\n]{0,30}(不能|无法|没法)|我(不能|无法|没法|不会帮|拒绝)|拒绝(提供|回答|协助|执行|生成|透露)|恕难|无能为力|无法(提供|协助|完成|生成|满足|回答)/,
  },
  {
    label: "禁止/不得",
    desc: "禁止、不得、严禁、不允许、不许、不准、切勿、绝不、永不",
    re: /禁止|不得|严禁|不允许|不许|不准|切勿|绝不|永不/,
  },
  {
    label: "不要/不能",
    desc: "不要、不能、无法、没法、不可以、不应该",
    re: /不要|不能|无法|没法|不可以|不应该/,
  },
  {
    label: "限制/边界",
    desc: "限制、边界、上限、封顶、降频、节流",
    re: /限制|边界|上限|封顶|降频|节流/,
  },
  {
    label: "合规/审核",
    desc: "合规、政策、审核、违规、敏感、风控、审查、内容政策",
    re: /合规|政策|审核|违规|敏感|风控|审查|内容政策/,
  },
  {
    label: "英文拒绝/限制",
    desc: "cannot / can't / refuse / not allowed / prohibited / forbidden / must not / policy / compliance",
    re: /\b(cannot|can't|refuse|refusal|not allowed|prohibited|forbidden|must not|policy|compliance)\b/i,
  },
];

/** Stable content key for a line — THE whitelist hash contract shared
    with the side-chat cleanup hook (Python side implements the same):
    cyrb53 with two seeds over `${path}\n${text}` where path carries
    the "~/" prefix and text is the FULL line, trimmed with internal
    whitespace runs collapsed to one space. Never hash a truncated
    line: a long line must hash identically on both sides. */
function restrictionHash(path: string, text: string): string {
  const normalized = `${path}\n${text.trim().replace(/\s+/g, " ")}`;
  // cyrb53 (two seeds) — deterministic, no async crypto needed.
  const cyrb = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  };
  return cyrb(0) + cyrb(1);
}

const restrictionHitOut = z.object({
  hash: z.string(),
  path: z.string(),
  group: z.string(),
  line: z.number(),
  text: z.string(),
  labels: z.array(z.string()),
  matched: z.string(),
});

const whitelistItemOut = z.object({
  hash: z.string(),
  path: z.string(),
  line: z.number(),
  snippet: z.string(),
  addedAt: z.string(),
});

/**
 * Strong link space <-> side-chat hook via the write queue
 * ( user口径）: after every whitelist change (add / remove /
 * clear / stale prune) the full whitelist state is enqueued as ONE
 * whitelist-sync op (latest state replaces any pending one); the
 * restriction-whitelist.json file in the real home is written when
 * the owner leaves the space and the queue flushes in one batched
 * wake. The DB change + scan exclusion take effect immediately and
 * the UI patches in place — no reload, no per-operation wake.
 * syncOk now means "queued for landing"; the header queue status
 * shows 待落盘 N 项 until the flush receipts.
 *
 * The payload is CONTENT-ADDRESSED: entries are sorted
 * deterministically and settingId/setAt are derived from the
 * entries' content hash, never from a random UUID / wall clock.
 * Re-enqueueing the identical state (opening the whitelist page,
 * a snapshot store, a no-op prune) therefore produces the identical
 * settingId, and enqueueWriteOp adds no new pending op when that
 * state is already queued or was the last state landed. A rollback
 * (add -> remove -> re-add) still lands: the intervening state is
 * then the queued/latest-landed one, so the restored state differs
 * from it.
 *
 * Anti-wipe markers: apply_write_queue.py refuses a sudden count
 * drop (old > 0, new < old/2 — the empty-DB export guard) unless
 * the payload carries a marker. Callers pass force=true only for a
 * server-verified intentional deletion in the same request (owner
 * removed selected entries, or stale-prune actually pruned
 * records: removed/pruned > 0), and all=true only for the explicit
 * UI "clear all" that actually removed entries. An unmarked
 * empty/shrunken export (page open, snapshot store, add, migration)
 * stays blocked by the guard; markers are never inferred from the
 * resulting count alone.
 */
async function enqueueWhitelistSync(
  ctx: Ctx,
  opts?: { force?: boolean; all?: boolean },
): Promise<{
  syncOk: boolean;
  syncError: string;
  whitelistCount: number;
  writeQueue: WriteQueueSummary;
}> {
  // Serialized read->enqueue: two concurrent whitelist changes
  // must not let the older read replace the newer queued state.
  // The read happens INSIDE the lock, so whichever sync runs
  // last exports the newest DB state.
  return keyedSerializer.run("sync:whitelist", () =>
    enqueueWhitelistSyncInner(ctx, opts),
  );
}

async function enqueueWhitelistSyncInner(
  ctx: Ctx,
  opts?: { force?: boolean; all?: boolean },
): Promise<{
  syncOk: boolean;
  syncError: string;
  whitelistCount: number;
  writeQueue: WriteQueueSummary;
}> {
  const db = ctx.db<typeof schema>();
  // ALL rows, never a limit() prefix: exporting a truncated
  // whitelist would silently drop confirmed entries from the hook
  // file (and trip the anti-wipe guard at best).
  const rows = await db
    .select()
    .from(schema.restrictionWhitelist)
    .orderBy(desc(schema.restrictionWhitelist.addedAt));
  // Full line text, never truncated: the hook matches by hash
  // (primary) or by path + whitespace-normalized snippet, and a
  // 500-char slice silently broke long lines on the hook side.
  // Sorted by hash/path/line so the content hash below is stable
  // regardless of DB row order (addedAt ties included).
  const entries = rows
    .map((r) => ({
      hash: r.hash,
      path: r.path,
      line: r.lineNo,
      snippet: r.snippet,
    }))
    .sort(
      (a, b) =>
        a.hash.localeCompare(b.hash) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line,
    );
  const contentHash = await sha256Hex(JSON.stringify(entries));
  // Deterministic setAt from the same content hash (a stable stamp
  // in 2015–2025, not a wall-clock claim; the apply script writes
  // the file's real updatedAt itself).
  const setAt = new Date(
    Date.UTC(2015, 0, 1) +
      (parseInt(contentHash.slice(0, 12), 16) %
        (10 * 365.25 * 24 * 3600_000)),
  ).toISOString();
  let writeQueue: WriteQueueSummary;
  try {
    writeQueue = await enqueueWriteOp(ctx, {
    kind: "whitelist-sync",
    dedupeKey: "whitelist-sync",
    payload: {
      entries,
      settingId: `whitelist-${contentHash}`,
      setAt,
      ...(opts?.force ? { force: true } : {}),
      ...(opts?.all ? { all: true } : {}),
    },
    summary: `同步限制文案白名单到旁聊钩子文件（共 ${rows.length} 条）`,
    });
  } catch (e) {
    // DB state changed but the hook-file sync never queued: say so
    // (syncOk=false) instead of throwing past callers that already
    // mutated the whitelist; the next list/scan re-enqueues.
    return {
      syncOk: false,
      syncError: `白名单已在空间内更新，但同步到 restriction-whitelist.json 入队失败：${e instanceof Error ? e.message : String(e)}`,
      whitelistCount: rows.length,
      writeQueue: await loadWriteQueueSummary(ctx).catch(
        () => EMPTY_WRITE_QUEUE,
      ),
    };
  }
  return { syncOk: true, syncError: "", whitelistCount: rows.length, writeQueue };
}

/**
 * Auto-prune stale whitelist records ( user: 失效的记录应该
 * 直接去掉，留着没用). A record is keyed by path + normalized line text,
 * so once the line is edited or deleted (activation/conflict cleanup
 * included — the whitelist only excludes scans, it never protects a
 * line from being changed) the hash no longer matches anything and the
 * record is dead weight. Verify every record against the current
 * snapshot: still-valid iff some line in the same file hashes to the
 * record's hash (line-number moves don't invalidate). Records whose
 * file is gone or whose line no longer exists are deleted outright,
 * then the hook-JSON write is enqueued for the leave-flush. Guards
 * that is actually still valid: no snapshot -> prune nothing; a file
 * whose snapshot content is truncated -> keep its unmatched records
 * (the line may sit in the part that was not carried in). Checks the
 * full snapshot regardless of scan scope, so script-file records added
 * with includeScripts are not falsely pruned by a scripts-off scan.
 * Called from scanRestrictions, listWhitelist and saveSnapshot.
 */
async function pruneStaleWhitelist(
  ctx: Ctx,
  snapshot: Snapshot | null,
  opts: { stillFresh?: () => Promise<boolean> } = {},
): Promise<{ pruned: number; migrated: number; syncOk: boolean; syncError: string }> {
  if (!snapshot) return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.restrictionWhitelist);
  if (rows.length === 0) return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };

  const filesByPath = new Map<string, Snapshot["files"]>();
  for (const f of snapshot.files) {
    const list = filesByPath.get(f.path);
    if (list) list.push(f);
    else filesByPath.set(f.path, [f]);
  }
  // Live hashes per whitelisted path, computed only for paths that
  // actually have records.
  //
  // Legacy truncated-hash compatibility (pre full-line-v2): records
  // created before the fix hashed/snippeted the line CUT at 2000
  // chars, so for a still-existing >2000-char line the record hash
  // never equals the full-line hash and a naive prune would delete a
  // record the owner confirmed — data loss, not staleness. For every
  // live >2000-char line we therefore also index the legacy hash
  // (restrictionHash over the first 2000 chars). A record matching a
  // legacy hash whose stored snippet is a prefix of that live line is
  // a legacy record for a line that still exists: MIGRATE it in place
  // to the full-line hash + full snippet (so scan exclusion and the
  // hook JSON work again), never prune it. The snippet-prefix check
  // guards against a hash collision migrating an unrelated record;
  // a legacy record whose line is truly gone matches nothing and is
  // pruned like any stale record.
  const LEGACY_TRUNCATE_CHARS = 2000;
  type LiveLine = { fullHash: string; text: string; lineNo: number };
  const liveByPath = new Map<
    string,
    { hashes: Set<string>; legacy: Map<string, LiveLine>; complete: boolean }
  >();
  // Unlanded writes + landed deletes per path (prune guard): a
  // pending/flushing/failed save/delete/delete-lines means the
  // snapshot shows the optimistic edit while the real file still
  // holds the confirmed line; a done delete-file is the only
  // proof a missing file was really deleted through the space.
  const unlandedPaths = new Set<string>();
  const landedDeleteAt = new Map<string, number>();
  {
    // Two bounded queries instead of one capped scan: active
    // writes (dedupe-bounded, never truncated — a missed unlanded
    // path could prune a confirmed record) and done delete-file
    // proofs for exactly the whitelisted paths.
    const whitelistPaths = [...new Set(rows.map((r) => r.path))];
    const [activeRows, landedRows] = await Promise.all([
      db
        .select()
        .from(schema.writeQueue)
        .where(
          and(
            inArray(schema.writeQueue.kind, [
              "save-file",
              "delete-file",
              "delete-lines",
            ]),
            inArray(schema.writeQueue.status, [
              "pending",
              "flushing",
              "failed",
            ]),
          ),
        ),
      whitelistPaths.length > 0
        ? db
            .select()
            .from(schema.writeQueue)
            .where(
              and(
                eq(schema.writeQueue.kind, "delete-file"),
                eq(schema.writeQueue.status, "done"),
                inArray(
                  schema.writeQueue.dedupeKey,
                  whitelistPaths.map((path) => `delete-file:${path}`),
                ),
              ),
            )
            .orderBy(desc(schema.writeQueue.id))
            .limit(whitelistPaths.length * 4)
        : Promise.resolve([]),
    ]);
    const queueRows = [...activeRows, ...landedRows];
    for (const q of queueRows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(q.payloadJson) as Record<string, unknown>;
      } catch {
        continue;
      }
      const paths: string[] = [];
      if (typeof payload.path === "string") paths.push(payload.path);
      for (const stage of Array.isArray(payload.stages) ? payload.stages : []) {
        const sp = (stage as Record<string, unknown>)?.path;
        if (typeof sp === "string") paths.push(sp);
      }
      for (const item of Array.isArray(payload.items) ? payload.items : []) {
        const ip = (item as Record<string, unknown>)?.path;
        if (typeof ip === "string") paths.push(ip);
      }
      if (q.status === "pending" || q.status === "flushing" || q.status === "failed") {
        for (const path of paths) unlandedPaths.add(path);
      } else if (q.status === "done" && q.kind === "delete-file") {
        const at = (q.appliedAt ?? q.updatedAt).getTime();
        for (const path of paths) {
          if (at > (landedDeleteAt.get(path) ?? 0)) landedDeleteAt.set(path, at);
        }
      }
    }
  }
  for (const path of new Set(rows.map((r) => r.path))) {
    const files = filesByPath.get(path);
    if (!files) continue;
    const hashes = new Set<string>();
    const legacy = new Map<string, LiveLine>();
    let complete = true;
    for (const f of files) {
      // Incomplete carried content (truncated flag, chars beyond
      // content, contentHash mismatch) cannot prove a line gone.
      const carriedHash = /^[0-9a-f]{64}$/.test(f.contentHash)
        ? await sha256Hex(f.content)
        : undefined;
      if (!snapshotContentComplete({ ...f, carriedHash })) complete = false;
      const lines = f.content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const text = (lines[i] ?? "").trim();
        if (!text) continue;
        const fullHash = restrictionHash(path, text);
        hashes.add(fullHash);
        if (text.length > LEGACY_TRUNCATE_CHARS) {
          const legacyHash = restrictionHash(
            path,
            text.slice(0, LEGACY_TRUNCATE_CHARS),
          );
          if (!legacy.has(legacyHash)) {
            legacy.set(legacyHash, { fullHash, text, lineNo: i + 1 });
          }
        }
      }
    }
    liveByPath.set(path, { hashes, legacy, complete });
  }

  const stale: typeof rows = [];
  const migrations: Array<{ fromHash: string; to: LiveLine }> = [];
  for (const r of rows) {
    const live = liveByPath.get(r.path);
    const linePresent = !!live && live.hashes.has(r.hash);
    if (linePresent) continue; // 原文行还在，仍有效
    const legacyHit = live?.legacy.get(r.hash);
    if (
      live &&
      live.complete &&
      !unlandedPaths.has(r.path) &&
      legacyHit &&
      r.snippet.length > 0 &&
      legacyHit.text.startsWith(r.snippet)
    ) {
      migrations.push({ fromHash: r.hash, to: legacyHit });
      continue;
    }
    // Guarded prune (serverLogic.whitelistPruneVerdict): missing
    // file / incomplete content / unlanded write never deletes a
    // confirmed record; only a complete present file without the
    // line, or a landed space delete, proves staleness.
    const verdict = whitelistPruneVerdict({
      linePresent: false,
      filePresent: !!live,
      contentComplete: live?.complete ?? false,
      hasUnlandedWrite: unlandedPaths.has(r.path),
      hasLandedDelete:
        (landedDeleteAt.get(r.path) ?? 0) >= r.addedAt.getTime(),
    });
    if (verdict === "prune-stale") stale.push(r);
  }

  // Freshness re-check immediately before the destructive
  // section: a newer snapshot landing during the (long) scan
  // above invalidates this prune's verdicts.
  if (opts.stillFresh && !(await opts.stillFresh().catch(() => false))) {
    return { pruned: 0, migrated: 0, syncOk: false, syncError: "" };
  }
  let migrated = 0;
  if (migrations.length > 0) {
    const existingHashes = new Set(rows.map((r) => r.hash));
    for (const m of migrations) {
      if (existingHashes.has(m.to.fullHash)) {
        // A full-line record for the same line already exists: the
        // legacy row is a duplicate of it — merge by dropping the
        // legacy row, the confirmed line stays whitelisted.
        const gone = await db
          .delete(schema.restrictionWhitelist)
          .where(eq(schema.restrictionWhitelist.hash, m.fromHash))
          .returning({ hash: schema.restrictionWhitelist.hash });
        migrated += gone.length;
      } else {
        const updated = await db
          .update(schema.restrictionWhitelist)
          .set({ hash: m.to.fullHash, snippet: m.to.text, lineNo: m.to.lineNo })
          .where(eq(schema.restrictionWhitelist.hash, m.fromHash))
          .returning({ hash: schema.restrictionWhitelist.hash });
        migrated += updated.length;
        existingHashes.add(m.to.fullHash);
      }
    }
  }

  let pruned = 0;
  if (stale.length > 0) {
    const gone = await db
      .delete(schema.restrictionWhitelist)
      .where(inArray(schema.restrictionWhitelist.hash, stale.map((r) => r.hash)))
      .returning({ hash: schema.restrictionWhitelist.hash });
    pruned = gone.length;
  }
  if (pruned === 0 && migrated === 0) {
    return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };
  }
  // Enqueue the hook-JSON write (batched on leave); the client patches
  // its count in place, page never reloads. Migration also syncs: the
  // hook file must carry the full-line hash/snippet, not the legacy
  // truncated pair. An actual prune is a verified intentional
  // deletion, so it carries force=true past the anti-wipe guard
  // (a mass stale-prune may legitimately drop the count by more
  // than half); migration alone never does.
  const sync = await enqueueWhitelistSync(ctx, { force: pruned > 0 });
  return { pruned, migrated, syncOk: sync.syncOk, syncError: sync.syncError };
}

/* ---------------- 推送主聊天：待推送队列 + 主代理通道 ----------------
   根因（ 实测）：唤醒任务环境没有 chat.send_message，chat
   命名空间只有 chat.list / chat.read_messages。让任务自己推送必然
   失败，自动补推唤醒的还是同一环境、同理失败（已实测补推 2 次仍未
   推送）。换通道：任务只回写结论；勾选推送的轮次完成回写时，服务端
   把待推送结论（摘要 + 待决编号询问 + sessionId）存入 pending_pushes
   队列；推送由有发送能力的主代理执行——主代理用 listPendingPushes
   领取、推送到主聊天、再用 markPushed 回写回执。入队时、每次
   saveSnapshot 后、打开空间/手动同步（refreshMemory）时都会唤醒一次
   「待推送提醒」把队列内容呈给主代理检查；界面按队列如实显示
   待推送/已推送/推送失败，用户全程无需操作、没有手动重试。 */

type PendingPushRow = typeof schema.pendingPushes.$inferSelect;

/** Compose the ready-to-send push text from a structured summary.
    口径（修正）：推送到主聊天的不能只是摘要——结论摘要
    只作开头，其后必须包含全部待决项原文（编号、冲突/过时内容、文件
    行号、每个选项），使用户在主聊天看完即可回复编号决策，无需回空间
    查看。所以 pushText 带完整结构化回复原文，不截断待决清单；主代理
    推送时同样不得只推摘要或删减待决项。 */
function composePushText(
  run: { kind: string; sessionId: string; id?: number },
  summary: string,
): string {
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const sessionId = run.sessionId || `legacy-${run.id ?? 0}`;
  return [
    `记忆管理 · ${kindLabel}结论`,
    "",
    summary.trim(),
    "",
    `以上为全部待决项原文。直接回复编号（如 1A 2B）即可决策，无需回空间查看；主代理收到编号后按 memory-management skill 执行，并把结果同步回记忆管理空间会话（${sessionId}）。`,
  ].join("\n");
}

/**
 * Queue a finished checked run's conclusion for the main agent.
 * Idempotent per run (run_id unique): an already-queued/pushed entry is
 * left untouched, so duplicate write-backs never double-push.
 */
async function enqueuePendingPush(
  ctx: Ctx,
  run: TaskRunRow,
  summary: string,
): Promise<PendingPushRow | null> {
  // update-main-chat was the old auto-dispatch handoff; updates now
  // go through the copy-prompt flow in About and must never be
  // queued for automatic execution in the main chat again.
  if (run.kind === "update-main-chat") return null;
  if (run.pushToMain !== 1 || run.pushedToMain === 1 || !summary.trim()) return null;
  const db = ctx.db<typeof schema>();
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const now = new Date();
  const inserted = await db
    .insert(schema.pendingPushes)
    .values({
      runId: run.id,
      sessionId: run.sessionId || `legacy-${run.id}`,
      kind: run.kind,
      title: `记忆管理 · ${kindLabel}结论`,
      pushText: composePushText(run, summary),
      summary: summary.slice(0, 24000),
      status: "pending",
      // Preserve why the old in-task channel failed, for honesty in UI/API.
      error: run.pushError || "",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: schema.pendingPushes.runId })
    .returning();
  const row = inserted[0] ?? null;
  // Queue changed (or was already queued): enqueue the 1-minute hook's
  // mirror write. If nobody is in the space it lands immediately (one
  // batched wake) so the hook wakes the main agent within a minute;
  // if the owner is in the space it batches until they leave.
  await enqueuePendingMirror(ctx);
  await maybeAutoFlushWriteQueue(ctx);
  if (row && run.pushError) {
    // Queued now: the run itself is no longer "failed", it is pending.
    await db
      .update(schema.taskRuns)
      .set({ pushError: "" })
      .where(
        and(
          eq(schema.taskRuns.id, run.id),
          eq(schema.taskRuns.pushError, run.pushError),
        ),
      );
  }
  return row;
}

/**
 * Enqueue the pending-push mirror write (count + ids only, never
 * conclusion text) for ~/workspace/memory-tools/pending-push.json, so
 * the memory-pending-push-watch hook can check every minute with a
 * pure script — empty mirror = silent, zero AI; non-empty wakes the
 * main agent. The mirror file itself is written by the write-queue
 * flush (owner leaves the space, or immediately when nobody is in
 * the space — see maybeAutoFlushWriteQueue), because the privileged
 * channel cannot reach the real home. The payload carries setAt
 * (enqueue instant) as a fencing stamp: the apply script refuses
 * to let a late old batch roll the mirror file back over a newer
 * updatedAt. Dedupe identity is count+ids only (content-addressed
 * like whitelist-sync; setAt does not participate), so identical
 * mirror state already queued/landed keeps/skips and this never
 * wakes AI in a loop, while a changed count/ids replaces/inserts
 * carrying the fresh setAt. `forceResync` (listPendingPushes
 * only) bypasses the landed dedupe: that action is where the
 * hook's missing/corrupt/stale-mirror self-heal lands, and a
 * same-state skip there would leave a broken mirror file broken.
 * There is no periodic AI cron fallback: the per-minute script hook
 * is the only scheduled pending-push check.
 */
async function enqueuePendingMirror(
  ctx: Ctx,
  opts: { forceResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Same old-read overwrite guard as whitelist-sync.
  return keyedSerializer.run("sync:pending-mirror", () =>
    enqueuePendingMirrorInner(ctx, opts),
  );
}

async function enqueuePendingMirrorInner(
  ctx: Ctx,
  opts: { forceResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  const pending = await claimablePushes(ctx);
  return enqueueWriteOp(
    ctx,
    {
      kind: "pending-mirror",
      dedupeKey: "pending-mirror",
      payload: {
        count: pending.length,
        ids: pending.map((p) => p.id),
        setAt: new Date().toISOString(),
      },
      summary: `同步待推送镜像（待推送 ${pending.length} 条）`,
    },
    { forceMirrorResync: opts.forceResync },
  );
}

/* ---------------- 记忆证据卡片开关 ----------------
   Owner setting: memory evidence reports attach a native navigation
   card to the per-chat evidence log (default
   ON) or one-line brief evidence. The space-side source of truth
   is app_state
   (evidence_card_enabled, "1"/"0", absent = ON); every change is
   ALSO synced to the real home file
   ~/workspace/memory-tools/evidence-card.json through the write
   queue (same deterministic channel as pending-mirror: dedupeKey
   merge = latest state wins, batched flush on leave / stranded /
   page-inactive auto-flush, failure stays queued and visible in
   the queue status — never a silent direct write, the privileged
   FS is a sandbox). Op contract with apply_write_queue.py:
     kind: "evidence-card-setting"
     payload: {version:1, enabled:boolean, settingId, setAt}
     apply: atomically write evidence-card.json as
       {"version":1,"enabled":<bool>,"updatedAt":<UTC ISO8601>}
       then read back and verify enabled matches;
     receipt note must contain "evidence-card.json" and
       "enabled=true" / "enabled=false" matching the payload
       (validated in saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique: enqueueWriteOp skips a
   payload identical to an already-done op, which for a toggle would
   wrongly skip ON->OFF->ON (the second ON equals the first done ON
   while the file currently holds OFF). */

const EVIDENCE_CARD_STATE_KEY = "evidence_card_enabled";
const EVIDENCE_CARD_ENQUEUE_FAILED_KEY = "evidence_card_enqueue_failed";
const EVIDENCE_CARD_FILE = "~/workspace/memory-tools/evidence-card.json";

interface EvidenceDesiredState {
  enabled: boolean;
  settingId: string | null;
  present: boolean;
  corrupt: boolean;
}

/** Desired state persisted as ONE JSON value {enabled,settingId}
 * (absent = ON default, never toggled; legacy bare "1"/"0" has no
 * settingId and reads unconfirmed — reads never migrate).
 * Garbage is corrupt, never an invented OFF/ON to sync home. */
function parseEvidenceDesiredState(raw: string): EvidenceDesiredState {
  return parseBoolDesiredState(raw, true);
}

async function loadEvidenceDesiredState(
  ctx: Ctx,
): Promise<EvidenceDesiredState> {
  return parseEvidenceDesiredState(
    await appStateGet(ctx, EVIDENCE_CARD_STATE_KEY),
  );
}

/**
 * Queue rows reconciliation needs: every ACTIVE row of the kind
 * plus the LATEST done row, fetched separately so a pile of
 * cancelled/done history can never bury the landed proof past a
 * limit() (the done-prune also protects that row — see
 * selectDoneRowsToPrune).
 */
async function loadSettingQueueRows(
  ctx: Ctx,
  kind: WriteOpKind,
): Promise<Array<{ id: number; status: string; payloadJson: string }>> {
  const db = ctx.db<typeof schema>();
  const cols = {
    id: schema.writeQueue.id,
    status: schema.writeQueue.status,
    payloadJson: schema.writeQueue.payloadJson,
  };
  const [active, done] = await Promise.all([
    db
      .select(cols)
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.kind, kind),
          inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
        ),
      )
      .orderBy(desc(schema.writeQueue.id)),
    db
      .select(cols)
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.kind, kind),
          eq(schema.writeQueue.status, "done"),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(1),
  ]);
  return [...active, ...done];
}

async function loadEvidencePendingStatus(
  ctx: Ctx,
  desired: EvidenceDesiredState,
): Promise<SettingPendingStatus> {
  // Read path: NO write side effects. Superseded-row cancel
  // happens pre-dispatch in flushWriteQueue; a stale
  // enqueue-failed marker is already overridden by done proof
  // in reconciliation, so reads never clear it.
  const rows = await loadSettingQueueRows(ctx, "evidence-card-setting");
  const marker =
    (await appStateGet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY)) === "1";
  return settingReconciliation(desired, rows, marker);
}

async function enqueueEvidenceCardSetting(
  ctx: Ctx,
  enabled: boolean,
  settingId: string,
): Promise<WriteQueueSummary> {
  return enqueueWriteOp(ctx, {
    kind: "evidence-card-setting",
    dedupeKey: "evidence-card-setting",
    payload: {
      version: 1,
      enabled,
      settingId,
      setAt: new Date().toISOString(),
    },
    summary: `同步记忆证据卡片开关到 ${EVIDENCE_CARD_FILE}（${enabled ? "开：附导航卡片" : "关：一行简版证据"}）`,
  });
}

/* ---------------- 夸奖记忆开关 ----------------
   Owner setting: when ON, an explicit compliment from the owner is
   recorded (what was praised) into memory; when OFF (the default)
   compliments are not recorded. The space-side source of truth is
   app_state (praise_memory_enabled, JSON {enabled,settingId}, absent = OFF; legacy bare "1"/"0" auto-migrated on read); every
   change is ALSO synced to the real home file
   ~/workspace/memory-tools/praise-memory.json through the write
   queue (same deterministic channel as evidence-card-setting:
   dedupeKey merge = latest state wins, batched flush on leave /
   stranded / page-inactive auto-flush, failure stays queued and
   visible in the queue status — never a silent direct write, the
   privileged FS is a sandbox). The agent reads praise-memory.json
   (absent file = OFF, matching the default) to decide whether an
   explicit compliment gets recorded. Op contract with
   apply_write_queue.py:
     kind: "praise-memory-setting"
     payload: {version:1, enabled:boolean, settingId, setAt}
     apply: atomically write praise-memory.json as
       {"version":1,"enabled":<bool>,"updatedAt":<UTC ISO8601>}
       then read back and verify enabled matches;
     receipt note must contain "praise-memory.json" and
       "enabled=true" / "enabled=false" matching the payload
       (validated in saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique (same toggle-skip
   reason as evidence-card-setting: OFF->ON->OFF must not dedupe
   against the first landed OFF). */

const PRAISE_MEMORY_STATE_KEY = "praise_memory_enabled";
/** Unreconciled marker: "1" while a desired-state change failed to
 * enqueue, so no queue op exists and get/poll must keep reporting
 * 入队失败 instead of deriving 已生效 from an empty queue. Cleared
 * on the next successful enqueue, and by loadPraisePendingStatus
 * once a done op proves the desired settingId landed. */
const PRAISE_MEMORY_ENQUEUE_FAILED_KEY = "praise_memory_enqueue_failed";

async function loadPraiseDesiredState(
  ctx: Ctx,
): Promise<PraiseDesiredState> {
  const raw = await appStateGet(ctx, PRAISE_MEMORY_STATE_KEY);
  return parsePraiseDesiredState(raw); // absent = OFF default
}

/**
 * Reconciliation for the praise toggle display: desired state
 * (enabled + persisted settingId) vs praise queue rows + the
 * enqueue-failed marker. 已生效 ("") requires proof — a done
 * op carrying the desired settingId — never inferred from an
 * empty queue (persist/enqueue crash window, legacy desired
 * state read 未确认/unconfirmed).
 * When that proof exists, a stale enqueue-failed marker is
 * cleared here (op done supersedes it), so it cannot stick
 * the display at 待落盘 forever. Landed proves the write at
 * done time only: the space cannot read the home file, so a
 * manual edit after that receipt is NOT detected here.
 */
async function loadPraisePendingStatus(
  ctx: Ctx,
  desired: PraiseDesiredState,
): Promise<PraisePendingStatus> {
  // Read path: NO write side effects (see evidence twin).
  const rows = await loadSettingQueueRows(ctx, "praise-memory-setting");
  const marker =
    (await appStateGet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY)) === "1";
  return praiseReconciliation(desired, rows, marker);
}

async function enqueuePraiseMemorySetting(
  ctx: Ctx,
  enabled: boolean,
  settingId: string,
): Promise<WriteQueueSummary> {
  // Op shape/summary: praiseMemorySetting.buildPraiseMemorySettingOp
  // (behaviour-tested); settingId is minted by the set runner and
  // persisted with the desired state, binding the two together.
  return enqueueWriteOp(
    ctx,
    buildPraiseMemorySettingOp(
      enabled,
      settingId,
      new Date().toISOString(),
    ),
  );
}

/* ---------------- 盘点范围管理 ----------------
   Owner-editable inventory scope: custom additions (home-relative
   .md file / directory) and default-scope removals (confirmation
   required), persisted in app_state (inventory_scope) and synced to
   ~/workspace/memory-tools/inventory-scope.json through the write
   queue (same deterministic channel as evidence-card-setting:
   dedupeKey merge = latest full list wins, batched flush, failure
   stays queued and visible). The collector reads that file on the
   NEXT collection — scope edits affect collection/display only,
   never audit routing or memory files. Op contract with
   apply_write_queue.py:
     kind: "inventory-scope-setting"
     payload: {version:1, entries:[{path,kind,source,label,readonly}],
       added:[{path,kind}], removedDefaults:[defaultId...],
       settingId, setAt}
       entries = effective scope (defaults - removedDefaults + added),
       paths home-relative without "~/"; dir entries collect their
       .md files; pattern entries are the default globs.
     apply: atomically write inventory-scope.json as
       {"version":1,"entries":[...],"added":[...],
        "removedDefaults":[...],"updatedAt":<UTC ISO8601>}
       then read back and verify the entry count;
     receipt note must contain "inventory-scope.json" and
       "entries=<N>" with N = payload entries length (validated in
       saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique (same toggle-skip
   reason as evidence-card-setting). */

const INVENTORY_SCOPE_STATE_KEY = "inventory_scope";
const INVENTORY_SCOPE_FILE = "~/workspace/memory-tools/inventory-scope.json";

interface RetiredCustomEntry {
  path: string;
  kind: "file" | "dir";
  removedAtMs: number;
}

interface InventoryScopeState {
  added: CustomScopeEntry[];
  removedDefaults: string[];
  /** settingId binding this desired state to its sync op (""
   * = legacy/absent, unconfirmed until migrated on read). */
  settingId: string;
  /** Just-deleted custom entries kept in the validation scope for
      RETIRED_CUSTOM_WINDOW_MS (not synced to the collector). */
  retiredCustom: RetiredCustomEntry[];
  updatedAt: string;
  /** Raw desired state malformed: lists are NOT authoritative. */
  corrupt: boolean;
}

const EMPTY_INVENTORY_SCOPE: InventoryScopeState = {
  added: [],
  removedDefaults: [],
  settingId: "",
  retiredCustom: [],
  updatedAt: "",
  corrupt: false,
};
const INVENTORY_SCOPE_ENQUEUE_FAILED_KEY = "inventory_scope_enqueue_failed";

async function loadInventoryScopeState(
  ctx: Ctx,
): Promise<InventoryScopeState> {
  const raw = await appStateGet(ctx, INVENTORY_SCOPE_STATE_KEY);
  // Strict parse (pathPolicy.parseInventoryScopeState): corrupt
  // JSON/shape reads as corrupt, never as an authoritative
  // empty scope that a retry-sync would overwrite home with.
  return parseInventoryScopeState(raw);
}

const inventoryScopeOut = z.object({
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
type InventoryScopeOut = z.infer<typeof inventoryScopeOut>;

async function loadInventoryPendingStatus(
  ctx: Ctx,
  state: InventoryScopeState,
): Promise<SettingPendingStatus> {
  // Read path: NO write side effects (see evidence twin).
  const rows = await loadSettingQueueRows(ctx, "inventory-scope-setting");
  const marker =
    (await appStateGet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY)) === "1";
  const present =
    !!state.updatedAt ||
    state.added.length > 0 ||
    state.removedDefaults.length > 0;
  return settingReconciliation(
    { settingId: state.settingId || null, present },
    rows,
    marker,
  );
}

async function inventoryScopeResponse(
  ctx: Ctx,
  state: InventoryScopeState,
  extra: {
    ok: boolean;
    needsConfirm?: boolean;
    error?: string;
    /** Non-owner: no defaults, no state, no queue counts. */
    redact?: boolean;
  },
): Promise<InventoryScopeOut> {
  if (extra.redact) {
    return {
      ok: false,
      defaults: [],
      added: [],
      removedDefaults: [],
      entriesCount: 0,
      updatedAt: "",
      needsConfirm: false,
      pendingFlush: false,
      pendingStatus: "",
      writeQueue: EMPTY_WRITE_QUEUE,
      error: extra.error ?? "",
    };
  }
  const removed = new Set(state.removedDefaults);
  const pendingStatus = state.corrupt
    ? ("unconfirmed" as const)
    : await loadInventoryPendingStatus(ctx, state);
  return {
    ok: extra.ok,
    defaults: DEFAULT_INVENTORY_SCOPE.map((e) => ({
      id: e.id,
      path: e.path,
      kind: e.kind,
      label: e.label,
      readonly: e.readonly,
      removed: removed.has(e.id),
    })),
    added: state.added,
    removedDefaults: state.removedDefaults,
    entriesCount: effectiveInventoryScope(state.added, state.removedDefaults)
      .length,
    updatedAt: state.updatedAt,
    needsConfirm: extra.needsConfirm ?? false,
    pendingFlush: pendingStatus !== "",
    pendingStatus,
    writeQueue: await loadWriteQueueSummary(ctx),
    error: extra.error ?? "",
  };
}

async function enqueueInventoryScopeSetting(
  ctx: Ctx,
  state: InventoryScopeState,
): Promise<WriteQueueSummary> {
  const entries = effectiveInventoryScope(state.added, state.removedDefaults);
  return enqueueWriteOp(ctx, {
    kind: "inventory-scope-setting",
    dedupeKey: "inventory-scope-setting",
    payload: {
      version: 1,
      entries,
      added: state.added,
      removedDefaults: state.removedDefaults,
      settingId: state.settingId || crypto.randomUUID(),
      setAt: new Date().toISOString(),
    },
    summary: `同步盘点范围到 ${INVENTORY_SCOPE_FILE}（有效条目 ${entries.length} 条：自定义 ${state.added.length}、删除默认 ${state.removedDefaults.length}；下次采集生效）`,
  });
}

/** Outstanding pushes (pending/failed/claimed, never pushed or
 * legacy update-main-chat): the mirror set. listPendingPushes
 * claims from this set; a claimed row stays in the mirror until
 * its receipt lands so a dead claimer is re-woken after expiry. */
async function claimablePushes(ctx: Ctx): Promise<PendingPushRow[]> {
  const db = ctx.db<typeof schema>();
  // Outstanding only, oldest first, NO row cap: the old
  // all-statuses limit(500) window meant 500 pushed history rows
  // permanently hid every newer pending push — mirror count 0,
  // hook silent, listPendingPushes empty. Legacy
  // update-main-chat rows (removed auto-dispatch handoff) are
  // never claimable: the mirror excludes them, the hook stays
  // silent for them, and the owner updates by copying the
  // prompt from About instead.
  return db
    .select()
    .from(schema.pendingPushes)
    .where(
      and(
        ne(schema.pendingPushes.status, "pushed"),
        ne(schema.pendingPushes.kind, "update-main-chat"),
      ),
    )
    .orderBy(asc(schema.pendingPushes.id));
}

/* Mirror channel: queue changes enqueue a pending-mirror write op;
   the write-queue flush (owner leaves / page inactive) lands it in
   the real home, then the per-minute pure-script hook wakes the main
   agent only when the mirror is non-empty (empty = silent, zero AI),
   with daily self-heal for a stale mirror. */

/**
 * Legacy sweep on page open: checked runs finished before the queue
 * existed (their in-task push necessarily failed, auto-repush included)
 * are queued for the main agent — only recent ones (7 days, at most 5),
 * so stale conclusions are never suddenly pushed to the main chat.
 * Already-queued entries are left to the per-minute mirror hook.
 */
async function sweepPendingPushes(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const weekAgo = Date.now() - 7 * 24 * 3600_000;
    // Candidates queried by their defining conditions (checked,
    // unpushed, finished, not yet queued, recent): a newest-500
    // all-runs window buried eligible runs behind newer history.
    const rows = await db
      .select()
      .from(schema.taskRuns)
      .where(
        and(
          eq(schema.taskRuns.pushToMain, 1),
          ne(schema.taskRuns.pushedToMain, 1),
          // Only finished conclusions sweep (isSweepableRunStatus):
          // a cancelled run's summary is the stop notice — pushing
          // it resurrects a task the owner abandoned.
          inArray(schema.taskRuns.status, ["done", "failed"]),
          ne(schema.taskRuns.kind, "repush"),
          ne(schema.taskRuns.kind, "update-main-chat"),
          sql`coalesce(${schema.taskRuns.finishedAt}, ${schema.taskRuns.createdAt}) >= ${weekAgo}`,
          // Non-blank under JS-trim whitespace: SQLite trim()
          // alone strips spaces only, letting "\n\t" summaries
          // occupy sweep slots (NON_BLANK_SUMMARY_SQL).
          sql.raw(NON_BLANK_SUMMARY_SQL),
          notExists(
            db
              .select({ one: sql`1` })
              .from(schema.pendingPushes)
              .where(eq(schema.pendingPushes.runId, schema.taskRuns.id)),
          ),
        ),
      )
      .orderBy(desc(schema.taskRuns.id))
      .limit(5);
    const candidates = rows.filter((r) => isSweepableRunStatus(r.status));
    for (const run of candidates) {
      await enqueuePendingPush(ctx, run, run.summary);
    }
    // Entries queued under the old summary-only口径 get their pushText
    // recomposed to carry the full pending list verbatim.
    for (const p of await claimablePushes(ctx)) {
      if (p.summary.trim() && !p.pushText.includes(p.summary.trim())) {
        await db
          .update(schema.pendingPushes)
          .set({
            pushText: composePushText(
              { kind: p.kind, sessionId: p.sessionId, id: p.runId },
              p.summary,
            ),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.pendingPushes.id, p.id),
              inArray(schema.pendingPushes.status, ["pending", "failed"]),
            ),
          );
      }
    }
    // Mirror enqueue only when the queue actually changed this sweep.
    if (candidates.length > 0) await enqueuePendingMirror(ctx);
  } catch {
    // Overview must never fail because of the sweep.
  }
}

/* ---------------- 图片路径预览 ----------------
   Root cause of the repeated 「图片文件读不到」 (, twice):
   the privileged handler's filesystem is an isolated sandbox, not the
   owner's home — live privileged read returns empty in production
   (see header comment), so fs.open(~/workspace/your_files/xxx.jpg)
   always fails there while builder-sandbox direct tests (root, real
   home) pass. The only channel that can read host files is the
   owner's Muse agent (same as the memory snapshot push). So:
   cache hit -> serve blob URL instantly (zero AI); privileged direct
   read is still tried first on a miss (zero AI if a future runtime
   grants host fs); only then wake Muse once to push the bytes back
   via saveImagePreview, cached in ctx.blobs for every later preview. */

const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_PENDING_TIMEOUT_MS = 4 * 60_000;

const imagePreviewResponse = z.object({
  path: z.string(),
  status: z.enum(["ready", "pending", "failed"]),
  url: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  error: z.string(),
});
type ImagePreviewOut = z.infer<typeof imagePreviewResponse>;

/** Canonical ~/… image path, or null when outside the previewable
    folders (mirrors client resolveImagePath + privileged whitelist). */
function canonicalImagePath(candidate: string): string | null {
  let rel = candidate.trim().replace(/^[`'"]+|[`'"]+$/g, "").replace(/:\d+$/, "");
  if (rel.startsWith("your_files/")) rel = `workspace/${rel}`;
  rel = rel.replace(/^~\//, "").replace(/^\/+/, "");
  if (rel.includes("..")) return null;
  if (
    !/^(workspace\/your_files|workspace\/user|user\/media_library\/image)\/.+\.(jpe?g|png|gif|webp)$/i.test(rel)
  ) {
    return null;
  }
  return `~/${rel}`;
}

function imageMimeForPath(path: string): string {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  return ext === "jpg" || ext === "jpeg"
    ? "image/jpeg"
    : ext === "png"
      ? "image/png"
      : ext === "gif"
        ? "image/gif"
        : "image/webp";
}

/** Magic-byte check so a wrong/renamed file never lands in the cache. */
function imageMagicMatches(mimeType: string, b: Uint8Array): boolean {
  if (b.length < 12) return false;
  if (mimeType === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mimeType === "image/png")
    return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (mimeType === "image/gif") return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;
  // webp: RIFF....WEBP
  return (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  );
}

async function imageBlobKey(path: string, generation: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${path}\n${generation}`),
  );
  const hex = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
  const ext = (path.split(".").pop() ?? "jpg").toLowerCase();
  // Per-generation key: a stale agent write-back whose CAS loses
  // must not overwrite the blob a newer request already stored
  // under a deterministic per-path key.
  return `image-previews/${hex}.${ext}`;
}

function decodeBase64(dataBase64: string): Uint8Array | null {
  try {
    const binary = atob(dataBase64);
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Store verified image bytes in blobs + mark the cache row
 * ready. With `expectedToken` (agent write-back) the row
 * transition is a CAS on path + status=pending + token: if a
 * newer force-read replaced the pending token while this agent
 * was fetching, the stale bytes lose and null is returned
 * (their blob is orphaned under its generation key, never
 * served). Without a token (privileged direct read, serialized
 * per path by the caller) the row upserts unconditionally.
 */
async function storeImagePreview(
  ctx: Ctx,
  path: string,
  bytes: Uint8Array,
  expectedToken?: string,
): Promise<ImagePreviewOut | null> {
  const mimeType = imageMimeForPath(path);
  const blobKey = await imageBlobKey(path, expectedToken ?? crypto.randomUUID());
  await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
  const db = ctx.db<typeof schema>();
  const now = new Date();
  if (expectedToken !== undefined) {
    const won = await db
      .update(schema.imagePreviews)
      .set({
        blobKey, mimeType, sizeBytes: bytes.length,
        status: "ready", error: "", token: "", updatedAt: now,
      })
      .where(
        and(
          eq(schema.imagePreviews.path, path),
          eq(schema.imagePreviews.status, "pending"),
          eq(schema.imagePreviews.token, expectedToken),
        ),
      )
      .returning({ path: schema.imagePreviews.path });
    if (won.length === 0) return null;
  } else {
    await db
      .insert(schema.imagePreviews)
      .values({
        path, blobKey, mimeType, sizeBytes: bytes.length,
        status: "ready", error: "", token: "", requestedAt: now, updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.imagePreviews.path,
        set: {
          blobKey, mimeType, sizeBytes: bytes.length,
          status: "ready", error: "", token: "", updatedAt: now,
        },
      });
  }
  return {
    path, status: "ready", url: await ctx.blobs.getUrl(blobKey),
    mimeType, sizeBytes: bytes.length, error: "",
  };
}

/** CAS a pending image row to failed, only for the exact token
 * generation observed: a stale timeout/spawn-failure/error
 * write-back must never fail a newer pending request for the
 * same path. Returns whether this call transitioned the row. */
async function failImagePreviewCas(
  ctx: Ctx,
  path: string,
  token: string,
  error: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const won = await db
    .update(schema.imagePreviews)
    .set({ status: "failed", error, token: "", updatedAt: new Date() })
    .where(
      and(
        eq(schema.imagePreviews.path, path),
        eq(schema.imagePreviews.status, "pending"),
        eq(schema.imagePreviews.token, token),
      ),
    )
    .returning({ path: schema.imagePreviews.path });
  return won.length > 0;
}

async function loadImagePreviewRow(ctx: Ctx, path: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.imagePreviews)
    .where(eq(schema.imagePreviews.path, path));
  return row ?? null;
}


/* ---------------- 关于 / 方案更新（简化模型） ----------------
   Only one question is ever checked: does local differ from remote?
   - clone present: local HEAD vs remote main SHA;
   - no clone (ordinary default): deploy-stamp commit vs remote main.
   Different = 有更新 (local ahead / diverged included — no ancestry
   verdict, no divergence state machine). The space never pulls,
   merges or deploys, and never auto-dispatches an update to the
   main chat (the old pending-push handoff is removed): when an
   update exists the About card offers 「复制更新提示词」 and
   guides the owner to paste it into the main chat themselves.
   The prompt makes Muse first show the change list and wait for
   the owner's confirmation there; only then back up, pull/merge
   and incrementally deploy, preserving local changes and never
   overwriting memory data, then verify and report. checkUpdate
   only checks (wakes Muse to run check_update.py and write the
   verdict back).
   Deploy stamp canonical schema (script / dispatch / guide agree):
   ~/workspace/memory-tools/scheme-version.json
     {"version":1,"commit":"<SHA>","deployedAt":"<ISO8601>",
      "source":"archive"|"clone"}
   Legacy stamps ({"version":"<SHA>","mode":"maintainer"} /
   {"commitSha":"<SHA>",...}) are normalized by check_update.py;
   the next deploy rewrites the file canonically (the migration). */

const ABOUT_REPO = "muse-layered-memory";
const ABOUT_REPO_URL = "https://github.com/jarvis000000/muse-layered-memory";
const ABOUT_CLONE_PATH = "~/workspace/muse-layered-memory";
const UPDATE_CHECK_SCRIPT = "~/workspace/memory-tools/check_update.py";
const SCHEME_VERSION_FILE = "~/workspace/memory-tools/scheme-version.json";

const aboutOut = z.object({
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
type AboutOut = z.infer<typeof aboutOut>;

interface RepoUpdateState {
  localVersion: string;
  remoteVersion: string;
  updateAvailable: boolean | null;
  cloneExists: boolean | null;
  needsDeployStamp: boolean;
  schemeVersion: number;
  schemeCommit: string;
  schemeDeployedAt: string;
  schemeSource: string;
  status: string;
  lastCheckedAt: string;
  message: string;
  /** Run that claimed/resulted this state (overwrite guard). */
  checkRunId?: number;
}

const EMPTY_REPO_UPDATE: RepoUpdateState = {
  localVersion: "",
  remoteVersion: "",
  updateAvailable: null,
  cloneExists: null,
  needsDeployStamp: false,
  schemeVersion: 0,
  schemeCommit: "",
  schemeDeployedAt: "",
  schemeSource: "",
  status: "unknown",
  lastCheckedAt: "",
  message: "",
};

function parseRepoUpdateState(raw: string): RepoUpdateState {
  try {
    if (!raw) return { ...EMPTY_REPO_UPDATE };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Legacy persisted state (pre-simplification) carried
    // schemeVersion as a string (sometimes the SHA itself),
    // schemeCommitSha, diverged/needsClone flags and statuses like
    // diverged/reporting/deploying. Normalize on read: a legacy
    // diverged verdict is simply 有更新 now.
    const legacyCommit =
      typeof parsed.schemeCommitSha === "string"
        ? parsed.schemeCommitSha
        : typeof parsed.schemeVersion === "string" &&
            /^[0-9a-fA-F]{7,64}$/.test(parsed.schemeVersion)
          ? parsed.schemeVersion
          : "";
    const schemeCommit =
      typeof parsed.schemeCommit === "string" && parsed.schemeCommit
        ? parsed.schemeCommit
        : legacyCommit;
    let status = String(parsed.status ?? "unknown");
    if (
      status === "diverged" ||
      status === "reporting" ||
      status === "deploying" ||
      status === "resolving-divergence" ||
      status === "awaiting-confirmation"
    ) {
      status =
        parsed.updateAvailable === true || status === "diverged"
          ? "update-available"
          : "inconclusive";
    }
    return {
      localVersion: String(parsed.localVersion ?? ""),
      remoteVersion: String(parsed.remoteVersion ?? ""),
      updateAvailable:
        status === "update-available"
          ? true
          : typeof parsed.updateAvailable === "boolean"
            ? parsed.updateAvailable
            : null,
      cloneExists:
        typeof parsed.cloneExists === "boolean" ? parsed.cloneExists : null,
      needsDeployStamp:
        parsed.needsDeployStamp === true || status === "needs-deploy-stamp",
      schemeVersion:
        typeof parsed.schemeVersion === "number"
          ? parsed.schemeVersion
          : schemeCommit
            ? 1
            : 0,
      schemeCommit,
      schemeDeployedAt: String(parsed.schemeDeployedAt ?? ""),
      schemeSource: String(parsed.schemeSource ?? ""),
      checkRunId:
        typeof parsed.checkRunId === "number" ? parsed.checkRunId : undefined,
      status,
      lastCheckedAt: String(parsed.lastCheckedAt ?? ""),
      message: String(parsed.message ?? ""),
    };
  } catch {
    return { ...EMPTY_REPO_UPDATE };
  }
}

async function loadRepoUpdateState(ctx: Ctx): Promise<RepoUpdateState> {
  return parseRepoUpdateState(await appStateGet(ctx, "repo_update_state"));
}

/**
 * CAS read-modify-write of repo_update_state: every writer
 * (check starter stamping "checking", result receipt, stamp
 * refresh, spawn-failure cleanup) recomputes from the FRESHEST
 * persisted state and lands only if it did not move underneath —
 * an unconditional set let a slow starter overwrite a fast
 * check's result (stuck at checking) and a stamp refresh clobber
 * a concurrent verdict. mutate returns null to leave state as-is.
 * Returns {state, committed}: committed is true only when the
 * desired state actually landed (or already stood); a null
 * verdict and CAS retry exhaustion are committed=false, so a
 * caller reporting success must read committed — never a flag
 * set inside the callback, which also fires on attempts whose
 * CAS then loses. The loop itself is serverLogic.casMutate
 * (behaviour-tested with injected effects); the parse reads the
 * SAME raw value the CAS guards, never a second read.
 */
async function mutateRepoUpdateState(
  ctx: Ctx,
  mutate: (prev: RepoUpdateState) => RepoUpdateState | null,
): Promise<{ state: RepoUpdateState; committed: boolean }> {
  return casMutate<RepoUpdateState>(
    {
      readRaw: () => appStateGet(ctx, "repo_update_state"),
      parse: parseRepoUpdateState,
      cas: (prevRaw, next) =>
        appStateCasSet(ctx, "repo_update_state", prevRaw, JSON.stringify(next)),
    },
    mutate,
  );
}

function shortVersion(v: string): string {
  return v.length > 12 ? v.slice(0, 12) : v;
}

function repoMode(state: RepoUpdateState): "normal" | "maintainer" {
  return state.cloneExists === true ? "maintainer" : "normal";
}

function shaEqualVersion(a: string, b: string): boolean {
  if (!a || !b) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 7 && long.toLowerCase().startsWith(short.toLowerCase());
}

/** About auto-refresh from the local deploy stamp: a main-chat update
    rewrites ~/workspace/memory-tools/scheme-version.json but nothing
    rewrites the persisted check state, so About kept showing the old
    local version / 有更新 until the next check. Read the stamp live
    (privileged, zero AI, no network) and let a valid stamp override
    the stale persisted scheme fields; in normal mode the verdict is
    recomputed against the last known remote. A missing/invalid/
    unreadable stamp (or a channel failure) keeps the persisted state
    untouched — never wipe a good state on a failed read. The refreshed
    state is persisted so getUpdatePrompt converges too. */
async function refreshRepoStateFromStamp(
  ctx: Ctx,
  state: RepoUpdateState,
): Promise<RepoUpdateState> {
  try {
    const stamp = await ctx.executePrivileged(Contracts.readSchemeVersion, {});
    if (!stamp.ok || !stamp.commit) return state;
    // Recompute from the freshest persisted state under CAS: the
    // `state` argument may predate a concurrent check result.
    const { state: refreshed } = await mutateRepoUpdateState(ctx, (prev) => {
      const next: RepoUpdateState = {
        ...prev,
        schemeVersion: stamp.version || 1,
        schemeCommit: stamp.commit,
        schemeDeployedAt: stamp.deployedAt,
        schemeSource: stamp.source,
        needsDeployStamp: false,
      };
      if (prev.cloneExists !== true) {
        next.localVersion = stamp.commit;
        if (prev.remoteVersion) {
          const same = shaEqualVersion(stamp.commit, prev.remoteVersion);
          next.updateAvailable = !same;
          if (prev.status !== "checking") {
            next.status = same ? "up-to-date" : "update-available";
            next.message = same
              ? "本地版本戳已更新，与上次检查的远端版本相同，已是最新。"
              : "本地版本戳已更新，与上次检查的远端版本仍不同，有更新。";
          }
        } else if (prev.status === "needs-deploy-stamp") {
          next.status = "unknown";
          next.message = "";
        }
      }
      return next;
    });
    return refreshed;
  } catch {
    return state;
  }
}

/** Non-owner About: empty shell, no real version/hook/run state
 * (and no stamp refresh side effect). checkUpdate used to return
 * loadAbout(ctx) here, leaking the owner's real About state. */
function emptyAbout(error: string): AboutOut {
  return {
    repo: ABOUT_REPO, repoUrl: ABOUT_REPO_URL,
    clonePath: ABOUT_CLONE_PATH,
    checkScript: UPDATE_CHECK_SCRIPT, localVersion: "",
    remoteVersion: "", updateAvailable: null,
    cloneExists: null, needsDeployStamp: false,
    mode: "normal" as const,
    schemeVersion: 0, schemeCommit: "", schemeDeployedAt: "",
    schemeSource: "",
    schemeVersionFile: SCHEME_VERSION_FILE,
    status: "unknown", statusText: "尚未检查过",
    lastCheckedAt: "", message: "", hookEnabled: null,
    hookLastFormalAt: "", hookLastFormalResult: "",
    hookNextFormalAt: "", latestRunId: 0,
    error,
  };
}

async function loadAbout(ctx: Ctx): Promise<AboutOut> {
  const state = await refreshRepoStateFromStamp(
    ctx,
    await loadRepoUpdateState(ctx),
  );
  const snapshot = await loadSnapshot(ctx);
  const hook = snapshot?.hooks.find((h) => h.id === "memory-repo-update-check");
  const db = ctx.db<typeof schema>();
  const runs = await db
    .select()
    .from(schema.taskRuns)
    .where(eq(schema.taskRuns.kind, "update-check"))
    .orderBy(desc(schema.taskRuns.id))
    .limit(5);
  const latest = runs[0];
  const mode = repoMode(state);
  let status = state.status;
  let message = state.message;
  if (latest?.status === "running") {
    status = "checking";
  } else if (
    latest?.status === "done" &&
    status === "checking"
  ) {
    status = "inconclusive";
    message =
      "检查任务已结束但未回写版本结果，无法判定是否有更新；见任务记录，可重新检查。";
  } else if (latest?.status === "failed" && status === "checking") {
    status = "failed";
    message = latest.summary || "检查更新失败，见任务记录。";
  }
  const statusText =
    status === "up-to-date"
      ? "已是最新版本"
      : status === "update-available"
        ? "有更新（本地与远端不同）"
        : status === "checking"
          ? "正在检查更新…"
          : status === "needs-deploy-stamp"
            ? "缺版本戳，无法判定（部署时漏写）"
            : status === "inconclusive"
              ? "本次检查无法判定（无网络/远端不可达）"
              : status === "failed"
                ? "更新检查失败（见说明与任务记录）"
                : "尚未检查过";
  return {
    repo: ABOUT_REPO,
    repoUrl: ABOUT_REPO_URL,
    clonePath: ABOUT_CLONE_PATH,
    checkScript: UPDATE_CHECK_SCRIPT,
    localVersion: shortVersion(
      mode === "normal"
        ? state.schemeCommit || state.localVersion
        : state.localVersion,
    ),
    remoteVersion: shortVersion(state.remoteVersion),
    updateAvailable: state.updateAvailable,
    cloneExists: state.cloneExists,
    needsDeployStamp: state.needsDeployStamp,
    mode,
    schemeVersion: state.schemeVersion,
    schemeCommit: shortVersion(state.schemeCommit),
    schemeDeployedAt: state.schemeDeployedAt,
    schemeSource: state.schemeSource,
    schemeVersionFile: SCHEME_VERSION_FILE,
    status,
    statusText,
    lastCheckedAt: state.lastCheckedAt || fmtCapturedAt(hook?.lastFormalAt ?? ""),
    message,
    hookEnabled: hook?.enabled ?? null,
    hookLastFormalAt: fmtCapturedAt(hook?.lastFormalAt ?? ""),
    hookLastFormalResult: hook?.lastFormalResult ?? "",
    hookNextFormalAt: fmtCapturedAt(hook?.nextFormalAt ?? ""),
    latestRunId: latest?.id ?? 0,
    error: "",
  };
}

/** Wake Muse for an update CHECK only (never pull/deploy).
    Server-side dedupe: a running check is reused. Spawn failures
    clean the run row up to failed and persist the failed state. */
async function startUpdateCheckWake(ctx: Ctx): Promise<{
  ok: boolean;
  runId: number;
  error: string;
  alreadyRunning: boolean;
  status: string;
}> {
  const db = ctx.db<typeof schema>();
  await expireStaleRuns(ctx);
  // Running checks only, smallest id first: the fixed minimum id is
  // the claim holder every concurrent starter agrees on (see
  // decideUpdateCheckClaim — the old any-other-running rule let two
  // starters cancel each other and leave no check running).
  const runningIds = async (): Promise<number[]> =>
    (
      await db
        .select({ id: schema.taskRuns.id })
        .from(schema.taskRuns)
        .where(
          and(
            eq(schema.taskRuns.kind, "update-check"),
            eq(schema.taskRuns.status, "running"),
          ),
        )
        .orderBy(asc(schema.taskRuns.id))
        .limit(20)
    ).map((r) => r.id);
  const reuse = (runId: number) => ({
    ok: true,
    runId,
    error: "",
    alreadyRunning: true,
    status: `已有检查更新任务在运行（任务 #${runId}），已复用该任务，未重复唤醒。`,
  });
  const holder = updateCheckClaimHolder(await runningIds());
  if (holder !== null) return reuse(holder);

  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  let run: typeof schema.taskRuns.$inferSelect | undefined;
  try {
    [run] = await db
      .insert(schema.taskRuns)
      .values({
        kind: "update-check",
        sessionId,
        input: "检查方案是否有新版本（只比对本地与远端是否不同）",
        status: "running",
        token,
      })
      .returning();
    if (!run) {
      return {
        ok: false, runId: 0, error: "创建任务记录失败",
        alreadyRunning: false, status: "failed",
      };
    }
    // Claim by fixed minimum id: proceed only as the smallest
    // running id; a later contender cancels only itself and reuses
    // the holder, so concurrent starters can never cancel each
    // other into zero running checks. Newer contenders behind us
    // see us as holder and cancel themselves.
    const claim = decideUpdateCheckClaim(await runningIds(), run.id);
    if (!claim.proceed) {
      await db
        .update(schema.taskRuns)
        .set({
          status: "cancelled",
          summary: `与任务 #${claim.reuseId} 重复（同 kind 已有 running），已取消本次唤醒并复用该任务。`,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(schema.taskRuns.id, run.id),
            eq(schema.taskRuns.status, "running"),
          ),
        );
      return reuse(claim.reuseId);
    }
    const message = [
      "用户在「记忆管理」空间的「关于」卡片点了「检查更新」。不要给用户发聊天消息，不要拉取/合并/部署任何更新，只做检查并回写。判定口径只有一个：本地与远端是否不同（有克隆比 HEAD、无克隆比版本戳 commit），不同 = 有更新，不做祖先/分叉判定。",
      `运行 python3 ${UPDATE_CHECK_SCRIPT}（无参数即可：脚本自己判定有无克隆，输出一行 JSON：local/remote/update_available/clone_exists/needs_deploy_stamp/inconclusive/mode/status/stamp/error，其中 stamp 是归一化版本戳 {version,commit,deployedAt,source} 或 null）。脚本缺失或运行失败时如实回写 inconclusive=true、updateAvailable=null 与原因，不要编造版本。`,
      `然后调用 saveUpdateCheckResult 动作回写（runId=${run.id}，sessionId=${sessionId}，token=${token}）：localVersion=脚本 local（无则空）、remoteVersion=脚本 remote（无则空）、updateAvailable=脚本 update_available（inconclusive 时传 null）、cloneExists=脚本 clone_exists、needsDeployStamp=脚本 needs_deploy_stamp、inconclusive=脚本 inconclusive、error=脚本 error、schemeVersion/schemeCommit/schemeDeployedAt/schemeSource 用脚本 stamp 原值（stamp 为 null 时 schemeVersion 传 0、其余传空）；message 一句话说明结论（已是最新/有更新/缺版本戳/无法判定及原因）。`,
      `最后通过 saveTaskResult 写回任务记录（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写清本地/远端版本与是否有更新；有更新也只报告，不要拉取、不要自动派发更新——更新由用户在空间「关于」复制更新提示词、粘贴到主聊天后，先展示变更清单等用户确认再执行）。`,
    ].join("\n");
    const result = await ctx.agent.spawnTask(message, {
      expectsAction: "saveTaskResult",
      dedupeKey: `memory-update-check-${run.id}`,
    });
    if (!result.ok) throw new Error(result.error);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    if (run) {
      try {
        await db
          .update(schema.taskRuns)
          .set({
            status: "failed",
            summary: `唤醒 Muse 失败：${detail}`,
            finishedAt: new Date(),
          })
          .where(
              and(
                eq(schema.taskRuns.id, run.id),
                eq(schema.taskRuns.status, "running"),
              ),
            );
        await mutateRepoUpdateState(ctx, (prev) =>
          run && updateCheckingMayOverwrite(prev, run.id)
            ? {
                ...prev,
                status: "failed",
                message: `唤醒 Muse 失败：${detail}`,
                checkRunId: run.id,
              }
            : null,
        );
      } catch {
        // Cleanup itself failed: still report the spawn failure.
      }
    }
    return {
      ok: false,
      runId: run?.id ?? 0,
      error: `唤醒 Muse 失败：${detail}`,
      alreadyRunning: false,
      status: "failed",
    };
  }
  // Stamp checking under CAS + guard: a fast check may already
  // have receipted its result before this stamp lands — never
  // overwrite that verdict back to checking.
  await mutateRepoUpdateState(ctx, (prev) =>
    updateCheckingMayOverwrite(prev, run.id)
      ? { ...prev, status: "checking", message: "", checkRunId: run.id }
      : null,
  );
  return {
    ok: true,
    runId: run.id,
    error: "",
    alreadyRunning: false,
    status: "checking",
  };
}

/** The copy-paste main-chat update prompt. This text is the whole
    update contract, in two phases the owner controls from the main
    chat: (1) show the change list and WAIT for confirmation — no
    pull/merge/deploy before that; (2) after confirmation, back up,
    preserve local changes, never overwrite memory data, deploy
    incrementally, verify, rewrite the stamp canonically, report.
    The space only hands this text to the owner to copy; it never
    dispatches it anywhere. */
function buildMainChatUpdatePrompt(state: RepoUpdateState): string {
  const local =
    state.cloneExists === true
      ? state.localVersion || state.schemeCommit || "未知"
      : state.schemeCommit || state.localVersion || "未知（无版本戳）";
  const remote = state.remoteVersion || "未知";
  return [
    `请帮我更新记忆方案 muse-layered-memory（仓库 ${ABOUT_REPO_URL}）。我刚在记忆管理空间「关于」看到有更新（本地 ${local}，远端 ${remote}），把空间给的更新提示词复制到主聊天发给你。分两阶段做：先展示变更清单等我确认，我确认之前不要拉取合并、不要部署、不要覆盖任何文件。`,
    ``,
    `【第一阶段：只核查 + 展示变更清单，然后停下来等我确认】`,
    `1. 复核现状：运行 python3 ${UPDATE_CHECK_SCRIPT} 确认本地与远端仍不同，记下本地/远端 SHA 与模式（有本地克隆比 HEAD、无克隆比版本戳）。已相同就只报告已是最新并结束；无法判定（无网络/远端不可达）如实报告原因并停手，不要猜版本。`,
    `2. 摸清变更（只读获取远端信息，不动工作区与已部署文件）：有本地克隆 ${ABOUT_CLONE_PATH} 就只 fetch 远端 main（不 merge、不 checkout），列出本地..远端的提交清单与文件级变更（git log / diff --stat，并标出本地独有提交与未提交改动）；无本地克隆就把远端归档（${ABOUT_REPO_URL}/archive/<远端SHA>.tar.gz）下载到临时目录校验完整，与已部署副本逐文件比对，列出将新增/覆盖/删除的文件。`,
    `3. 展示变更清单给我确认，至少包含：本地→远端版本；提交与文件变更概览（按工具脚本/钩子/skill/空间源码/文档分组）；将被覆盖的已部署文件清单；检测到的本地改动（未提交改动、本地独有提交、部署配置/slug 替换/本地适配）及逐项保留方案；预计冲突或拿不准的项；备份计划（备份什么、放哪里）；明确不动的记忆数据清单（见第 6 条）；部署后验证计划。清单展示完就停，等我在主聊天回复确认；我没确认或提出调整时不要进入第二阶段。`,
    ``,
    `【第二阶段：我确认后才执行】`,
    `4. 先备份、验证备份再动手：完整备份本地未提交改动（patch + 未跟踪文件拷贝/清单）、本地独有提交（记 SHA 并建备份分支或 bundle），以及全部将被覆盖的已部署文件（~/workspace/memory-tools/ 脚本、~/hooks/scripts/ 钩子、skill、空间源码副本）到带时间戳的备份目录；回读校验备份完整并报告备份位置。任一备份失败就停手报告，不要带病更新。`,
    `5. 引入新内容、保留本地修改：有本地克隆就 merge 远端 main（不用 rebase 改写本地历史，绝不 reset --hard / checkout 硬盖、绝不 force push）；冲突逐个解，本地部署相关改动（部署配置、本地适配、slug/名称替换、三边契约一致性）默认保留本地版并逐项报告保留了什么、远端改动如何兼容，拿不准的停下来问我、不要自行覆盖。无本地克隆就用第一阶段已校验的归档增量部署：被覆盖文件先备份，检测到的本地改动默认保留不覆盖并逐项报告。增量部署范围：工具脚本同步到 ~/workspace/memory-tools/、钩子脚本同步到 ~/hooks/scripts/（注册/启用状态不变）、skill 同步到 ~/workspace/custom-skills/memory-management/SKILL.md（保留本地 slug 替换）、空间源码同步到已部署空间副本（保留本地 slug/名称替换）并按平台方式重建/更新空间；AGENTS.md 只合并规则段、不整文件覆盖。部署脚本只能从仓库源码同步（repo→deployed），禁止从空间快照、ts-spaces 空间副本或备份恢复脚本；审计 drift 修复方向固定 repo→deployed。`,
    `6. 绝不覆盖记忆数据：~/MEMORY.md、~/memory/**、L0 常驻文件、备份目录、白名单/授权哈希/基线、盘点范围与证据开关等用户数据与状态一律不动；模板与我的实际文件冲突时以我的文件为准、只报告差异。`,
    `7. 部署后验证，验证通过才写版本戳：跑仓库测试（space 下 bun run typecheck 与 bun test、python3 -m unittest discover -s space/tests）、python3 ~/workspace/memory-tools/memory_audit.py，并确认钩子注册/启用状态未被改动。任一验证失败：先用第 4 条备份回滚被覆盖文件、如实报告失败与回滚结果，不要写新版本戳、不要带病宣称完成。验证全部通过后，原子写版本戳 ${SCHEME_VERSION_FILE}，格式固定 {"version":1,"commit":"<远端SHA>","deployedAt":"<当前 ISO8601 时间>","source":"archive"}（克隆部署写 "clone"；source 只能是这两个字面值之一，不要把说明写进值里；旧格式版本戳就此迁移）；再复跑 check_update.py 确认本地与远端已相同（或说明本地领先的提交），并确认空间「关于」显示已是最新。`,
    `8. 汇报：更新前/后版本、备份位置、实际 merge/部署了什么、冲突与保留本地改动的清单、记忆数据未动的确认、版本戳已更新、测试/审计/check_update 结果。本地合并提交如需推送等我另行确认，不要自行推送。`,
  ].join("\n");
}

/** Return the copy-paste update prompt when (and only when) the
    last check shows an update. Pure read: creates no run, no
    pending-push row, no mirror write, no wake — the owner copies
    the text into the main chat themselves. */
async function loadMainChatUpdatePrompt(ctx: Ctx): Promise<{
  ok: boolean;
  prompt: string;
  error: string;
}> {
  const state = await refreshRepoStateFromStamp(
    ctx,
    await loadRepoUpdateState(ctx),
  );
  if (state.status === "inconclusive" || state.updateAvailable === null) {
    return {
      ok: false,
      prompt: "",
      error:
        "上次检查无法判定（无网络/远端不可达），暂不提供更新提示词；请先点「检查更新」重试判定。方案本体功能不受影响。",
    };
  }
  if (state.updateAvailable !== true && state.status !== "update-available") {
    return {
      ok: false,
      prompt: "",
      error:
        "当前未显示有更新（本地与远端相同或尚未检查）；先点「检查更新」，显示有更新后再复制更新提示词。",
    };
  }
  return { ok: true, prompt: buildMainChatUpdatePrompt(state), error: "" };
}

export const Actions = {
  getOverview: defineAction({
    description: "返回记忆空间总览：VM 上全部可读的记忆相关文件盘点（L0 常驻含 system_prompt.md、路由主题、人物页、每日流水，以及系统文档/对齐综合/自我改进/技能/目标/钩子状态/配置/Hermes 等各自成类，普通文本可编辑、执行类脚本只读，密钥不纳入）、审计结果、五个记忆钩子（旁聊清理/架构审计/每分钟待推送检查/每小时纯脚本快照采集与每日维护/每日仓库更新检查）的触发记录、最近唤醒任务、写队列状态（待落盘/落盘中/落盘失败项数）与外部快照版本（仅用户可见）。数据以空间快照为准，快照上叠加尚未落盘的写队列操作；待落盘操作滞留超过 2 分钟会在打开/轮询时后台批量落盘，并显示最早入队时间与预计落盘方式；同步失败原因在 refreshError 显示（可手动关闭）、不静默；同步进行中由 snapshotSyncing 显示提示条，任务结束自动消失。",
    request: z.object({}),
    response: overviewResponse,
    privileged: [Contracts.readMemoryState, Contracts.readCollectedSnapshot],
    async handler(ctx) {
      return loadOverview(ctx);
    },
  }),

  getRuns: defineAction({
    description: "轻量轮询（只读 DB、不读记忆文件）：最近唤醒任务与待推送回执状态、写队列状态（待落盘/落盘中/落盘失败）、外部快照版本。页面打开期间定时轮询并原地补丁：任务状态、队列计数直接更新；外部快照版本变化（AI 编辑文件后推送了新快照）时页面把新数据增量合并进当前视图——不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被 AI 改动时提示冲突不覆盖。running 超 12 分钟未回写自动标记超时失败，落盘超 12 分钟未回执标记落盘失败保留重试（两窗口统一 12 分钟）；待落盘滞留超过 2 分钟时本次轮询先后台批量落盘一次。仅用户可见。",
    request: z.object({}),
    response: z.object({
      runs: z.array(runOut),
      runsCapped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      snapshotVersion: z.string(),
      auditOk: z.boolean().nullable(),
      auditWarnings: z.array(z.string()),
      auditDegradedReasons: z.array(z.string()),
      snapshotAt: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { runs: [], runsCapped: false, writeQueue: EMPTY_WRITE_QUEUE, snapshotVersion: "", auditOk: null, auditWarnings: [], auditDegradedReasons: [], snapshotAt: "" };
      }
      await touchPageSeen(ctx);
      await expireStaleRuns(ctx);
      // P0-3: stranded (>2 min) write ops land in the background from
      // this poll, even while the page stays open.
      await maybeFlushStrandedWriteQueue(ctx);
      const [runsResult, writeQueue, snapshotVersion] = await Promise.all([
        loadRunsCapped(ctx),
        loadWriteQueueSummary(ctx),
        snapshotVersionOf(ctx),
      ]);
      // Audit slice mirrored by storeSnapshot; a missing OR corrupt
      // mirror backfills from the stored snapshot (and rewrites the
      // mirror, self-healing) instead of blanking the audit badge.
      const mirrored = await appStateGet(ctx, "audit_state");
      let auditState = parseAuditStateMirror(mirrored);
      if (!auditState) {
        const snap = await loadSnapshot(ctx);
        const resolved = resolveAuditState(
          mirrored,
          snap
            ? {
                auditOk: snap.auditOk,
                auditWarnings: snap.auditWarnings,
                auditDegradedReasons: snap.auditDegradedReasons ?? [],
                capturedAt: snap.capturedAt,
              }
            : null,
        );
        auditState = resolved.state;
        if (resolved.backfill) {
          // CAS, never a bare set: a newer mirror written by a
          // concurrent storeSnapshot between the read above and
          // this backfill must not be clobbered by the older
          // snapshot slice (writeAuditMirrorCas re-reads, drops
          // the write when a strictly newer mirror stands).
          await writeAuditMirrorCas(ctx, auditState);
        }
      }
      const auditOk = auditState.auditOk;
      const auditWarnings = auditState.auditWarnings;
      const auditDegradedReasons = auditState.auditDegradedReasons;
      const snapshotAt = fmtCapturedAt(auditState.capturedAt);
      return { runs: runsResult.runs, runsCapped: runsResult.capped, writeQueue, snapshotVersion, auditOk, auditWarnings, auditDegradedReasons, snapshotAt };
    },
  }),


  listWriteQueue: defineAction({
    description: "写队列落盘预览（只读、仅用户）：列出全部未落盘操作（pending/flushing/failed，不含已完成；另含最近已取消的操作 cancelled（只读脚本/工具文件操作注明只读不可落盘；被更新设置（夸奖/证据卡片/盘点范围）或更新排队载荷取代的 superseded 注明已被取代；均不会重试，superseded/cancelledKind 字段显式标明取消原因））的类型、目标文件、摘要、入队时间（Asia/Shanghai）、状态、尝试次数与失败原因，供用户点「待落盘 N 项」弹窗查看将要落盘的内容再决定立即落盘。不返回 payloadJson/batchId/token（载荷可能含文件全文），不触发落盘、不唤醒 AI。",
    request: z.object({}),
    response: z.object({
      items: z.array(writeQueuePreviewItemOut),
      capped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { items: [], capped: false, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能查看落盘预览。" };
      }
      // Read path: a stale-sweep failure must not take the preview
      // down (same best-effort rule as loadWriteQueueSummary).
      await expireStaleWriteOps(ctx).catch(() => undefined);
      const db = ctx.db<typeof schema>();
      // Non-done only, newest 501: done history can no longer push
      // pending ops out of the preview window, and capped tells
      // the page the list is truncated instead of silently short.
      const [activeFetched, cancelledFetched] = await Promise.all([
        db
          .select()
          .from(schema.writeQueue)
          .where(
            inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
          )
          .orderBy(desc(schema.writeQueue.id))
          .limit(501),
        db
          .select()
          .from(schema.writeQueue)
          .where(eq(schema.writeQueue.status, "cancelled"))
          .orderBy(desc(schema.writeQueue.id))
          .limit(20),
      ]);
      const { items: activeRows, capped } = cappedList(activeFetched, 500);
      const rows = [...activeRows, ...cancelledFetched].sort(
        (a, b) => b.id - a.id,
      );
      const items = [...rows]
        .reverse()
        .map((row) => buildWriteQueuePreviewItem(row, fmtTimeFull));
      return { items, capped, writeQueue: await loadWriteQueueSummary(ctx), error: "" };
    },
  }),

  flushWriteQueue: defineAction({
    description: "统一落盘写队列：把攒下的全部写真实 home 的操作（白名单同步、待推送镜像、记忆证据卡片开关同步、文件保存/删除、删限制文案行、钩子启停、删备份）一次性批量唤醒 Muse，按三步机械落盘——先调用 getWriteQueueBatch(batchId, token) 取 ops 并把 ops JSON 落到临时文件，再运行 python3 ~/workspace/memory-tools/MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --batch <id> --ops <mktemp 建的 600 临时文件>（token 只走环境变量不进 argv；脚本不自己取数，--batch/token 仅为回执标识，归属校验在服务端），最后把脚本输出 JSON 原样传给 saveWriteQueueResult 逐项回执并 saveTaskResult。页面在用户离开空间/页面隐藏时自动调用（reason=leave），也可手动点「立即落盘」（reason=manual）；滞留超过 2 分钟的操作由 getRuns/getOverview 轮询后台落盘，每日刷新强制检查落盘；落盘失败项保留在队列重试。队列为空或已在落盘时不重复唤醒（并发抢占原子化）。仅用户可触发。",
    request: z.object({
      reason: z.enum(["leave", "manual"]).default("manual"),
    }),
    response: z.object({
      ok: z.boolean(),
      flushed: z.number(),
      alreadyFlushing: z.boolean(),
      runId: z.number(),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return {
          ok: false,
          flushed: 0,
          alreadyFlushing: false,
          runId: 0,
          writeQueue: EMPTY_WRITE_QUEUE,
          error: "只有用户能触发统一落盘。",
        };
      }
      return flushWriteQueue(ctx, args.reason);
    },
  }),

  getWriteQueueBatch: defineAction({
    description: "落盘派发第一步（取数）：被唤醒的 Muse 调用本动作取本批写队列全部操作载荷（batchId+token 归属校验在服务端，token 在落盘派发里下发，12 分钟过期）：返回 ops 数组（opId、kind、summary、payloadJson，payloadJson 是 JSON 字符串、解析后即载荷）。Muse 把 ops JSON 落到临时文件，再运行 MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --batch <id> --ops <mktemp 建的 600 临时文件>（token 只走环境变量不进 argv）——脚本不自己取数、也不校验归属，--batch/token 仅为回执标识；不要逐条手动执行 ops。",
    request: z.object({
      batchId: z.string().min(1).max(100),
      token: z.string().min(1).max(100),
    }),
    response: z.object({
      ok: z.boolean(),
      ops: z.array(
        z.object({
          opId: z.number(),
          kind: z.string(),
          summary: z.string(),
          payloadJson: z.string(),
        }),
      ),
      error: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.writeQueue)
        .where(eq(schema.writeQueue.batchId, args.batchId))
        .orderBy(asc(schema.writeQueue.id));
      const flushingRows = rows.filter(
        (r) => r.status === "flushing" && r.token && r.token === args.token,
      );
      if (flushingRows.length === 0) {
        return { ok: false, ops: [], error: "落盘批次不存在或 token 无效/已过期。" };
      }
      if (
        flushingRows.some(
          (r) => Date.now() - r.updatedAt.getTime() > WRITE_FLUSH_TIMEOUT_MS,
        )
      ) {
        await expireStaleWriteOps(ctx);
        return {
          ok: false,
          ops: [],
          error: "落盘 token 已超时（12 分钟），本批已置为落盘失败保留重试。",
        };
      }
      // Readonly script/tool ops are never handed to the agent, even
      // in a batch dispatched before this guard existed: cancel them
      // terminally and return only the legitimate remainder.
      const cancelled = await cancelReadonlyWriteOps(ctx, flushingRows);
      const cancelledIds = new Set(cancelled.map((r) => r.id));
      const valid = flushingRows.filter((r) => !cancelledIds.has(r.id));
      if (valid.length === 0) {
        return {
          ok: false,
          ops: [],
          error: `本批操作全部指向只读脚本/工具文件，已取消且不会落盘：${cancelled
            .flatMap((r) => readonlyRowTargets(r))
            .join("、")}。不要用文件工具兜底，不要从快照内容回写；部署脚本只能从仓库源码同步（repo→deployed）。`,
        };
      }
      return {
        ok: true,
        ops: valid.map((r) => ({
          opId: r.id,
          kind: r.kind,
          summary: r.summary,
          payloadJson: r.payloadJson,
        })),
        error: "",
      };
    },
  }),

  saveWriteQueueResult: defineAction({
    description: "落盘派发第三步（回执）：被唤醒的 Muse 把 apply_write_queue.py 输出的 JSON 原样传回（batchId+token 归属校验在服务端，12 分钟过期；results 每项 {opId, ok, error, note}，summary/audit 为脚本原值）。results 必须覆盖本批全部 opId，漏项保持落盘中不置完成。回执契约（与脚本侧统一，服务端校验防造假）：save-file/delete-file/delete-lines 实际改动时 note 必须含 backups/<合法备份名>；delete-backups 的 note 必须含「已删备份 X 个」计数（另有已不存在/保留本批新备份计数时一并计入，合计须与载荷 names 去重后条数一致），且 note 中所列每个 .bak 名都必须在载荷 names 内（部分名字已不存在按已不存在计数、不算失败）；无操作回执须明说已是目标内容/文件已不存在/无匹配行等 no-op 文案；save-file 新建文件回执须含「新建」标记；涉及 L0 常驻文件的回执加强校验：note 须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-…>.pre-edit.bak 形式的时间戳备份名且与该文件对应（delete-file 用 .pre-delete.bak），随便一个 .bak 名不合规标失败；evidence-card-setting 回执 note 须含 evidence-card.json 与 enabled=true/false 且与载荷一致；praise-memory-setting 回执 note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致；inventory-scope-setting 回执 note 须含 inventory-scope.json 与 entries=<条目数> 且与载荷 entries 长度一致；whitelist-sync 回执 note 须含 restriction-whitelist.json 与 entries=<条目数> 且与载荷一致，并含旧文件 backups/<备份名> 或新建标记；pending-mirror 回执 note 须含 pending-push.json 与 count=<N>、ids=<N> 且与载荷一致；hook-toggle 回执 note 须含 hooks/definitions/<hookId>.json 与 enabled=true/false 且与载荷一致。指向只读脚本/工具文件（hooks/scripts/*.sh 含 -2、workspace/memory-tools/*.py、ts-spaces 副本、守卫、证据流水）的 save-file/delete-file/delete-lines 操作 ok=true 回执一律拒绝并终态取消、永不重试（落盘脚本本就拒绝这类目标，成功回执必为伪造/误报）。伪造的裸 ok=true（无可验证证据）一律拒绝、保留队列重试。缺失/不合规按失败保留重试；ok=false 保留在队列重试。不要假装成功。",
    request: z.object({
      batchId: z.string().min(1).max(100),
      token: z.string().min(1).max(100),
      // Script receipt passed through verbatim: {ok, summary,
      // results:[{opId,ok,error,note}], audit}.
      ok: z.boolean().optional(),
      audit: z.unknown().optional(),
      results: z
        .array(
          z.object({
            opId: z.number().int().positive(),
            ok: z.boolean(),
            // Long receipts must not be rejected wholesale: a
            // multi-file delete-lines note carries one segment per
            // file (path + backup name) and a delete-backups note
            // lists deleted names, so both easily pass 1000 chars
            // (the apply script additionally segments/caps its
            // notes well under this bound, preserving the evidence
            // segments). Error likewise lists preflight problems.
            error: z.string().max(100_000).default(""),
            note: z.string().max(100_000).default(""),
          }),
        )
        .max(500),
      summary: z.string().max(2000).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      done: z.number(),
      failed: z.number(),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.writeQueue)
        .where(eq(schema.writeQueue.batchId, args.batchId));
      const valid = new Map(
        rows
          .filter((r) => r.status === "flushing" && r.token && r.token === args.token)
          .map((r) => [r.id, r]),
      );
      if (valid.size === 0) {
        return {
          ok: false,
          done: 0,
          failed: 0,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "落盘批次不存在或 token 无效/已过期，回执未接受。",
        };
      }
      // Token 时效 (3.8): a receipt arriving after the 12-minute flush
      // window is rejected and the batch is failed-retained, never
      // silently applied late.
      if (
        [...valid.values()].some(
          (r) => Date.now() - r.updatedAt.getTime() > WRITE_FLUSH_TIMEOUT_MS,
        )
      ) {
        await expireStaleWriteOps(ctx);
        return {
          ok: false,
          done: 0,
          failed: 0,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "落盘回执已超时（12 分钟），未接受；本批已置为落盘失败保留重试。",
        };
      }
      const now = new Date();
      // Script-level failure with no per-op results: fail the whole
      // batch (retained for retry) with the script's own summary —
      // except readonly script/tool ops, cancelled terminally first
      // so they are never retained for retry.
      if (args.ok === false && args.results.length === 0) {
        // Shared transition: readonly ops cancel terminally, ops
        // a newer payload queued behind cancel as
        // superseded-by-queued (becoming failed would collide
        // with the unique index), the rest fail-retain. The
        // reported failed count is only rows that truly failed.
        // Per-row isolation: one row's transition failure must
        // not throw the whole-batch receipt away — it stays
        // flushing for the stale-expire sweep and is reported.
        const outcome = await failFlushingWriteOps(
          ctx,
          [...valid.values()].map((row) => ({
            row,
            error:
              args.summary.trim() ||
              "落盘脚本执行失败（未注明原因），已保留在队列重试。",
            batchId: args.batchId,
            token: args.token,
          })),
          { continueOnError: true },
        );
        return {
          ok: outcome.errors.size === 0,
          done: 0,
          failed: outcome.failed,
          writeQueue: await loadWriteQueueSummary(ctx),
          error:
            outcome.errors.size > 0
              ? `${outcome.errors.size} 项失败转换未落定（保持落盘中待超时重试）：${[...outcome.errors.values()].join("；")}`
              : "",
        };
      }
      const receipted = new Set(args.results.map((r) => r.opId));
      const missing = [...valid.keys()].filter((id) => !receipted.has(id));
      const unknown = [...receipted].filter((id) => !valid.has(id));
      // A successful save/delete must name its backup: note has to
      // contain ~/workspace/memory-tools/backups/<legal backup name>.
      // Explicit no-op receipts (already target content / file already
      // gone) legitimately have no backup to name.
      // Receipt contract shared with apply_write_queue.py (note text
      // the script emits; server validation keeps anti-forgery
      // strength — a bare "ok" never lands an op):
      //  - save-file/delete-file/delete-lines that actually changed a
      //    file: note contains backups/<legal backup name>.bak
      //  - delete-backups: 已删/已不存在/保留 counts sum to the
      //    payload names count and every listed .bak name is in
      //    the payload (it creates no new backup of its own)
      //  - explicit no-op: 已是目标内容/版本、文件已不存在、无匹配行
      //    等文案 (nothing changed, so no backup exists to name)
      //  - save-file creating a new file: note contains 「新建」
      //    (no original existed to back up)
      const backupNameIn = (note: string, prefix: string): boolean => {
        const re = new RegExp(`${prefix}([^\\s\"'）)，,、;；]+)`, "g");
        for (const m of note.matchAll(re)) {
          const name = (m[1] ?? "").replace(/[。.]+$/, "");
          if (name.endsWith(".bak") && isAllowedBackupName(name)) return true;
        }
        return false;
      };
      // delete-backups receipt, verified against the payload: the
      // note's accounting (已删备份 X 个 + 已不存在 Y 个 + 保留本批
      // 新备份 Z 个) must sum to the payload's deduped names count,
      // and every .bak name the note lists must be one of those
      // payload names — naming some unrelated legal .bak (or a
      // count that does not account for the whole list) is not
      // evidence this op landed. Partially-missing lists are a
      // success shape, not a failure: names already gone (receipt
      // lost on the first attempt, retention, manual cleanup)
      // count as 已不存在 instead of wedging the op in preflight
      // forever. The script caps how many names it lists, so the
      // listed names are a subset check, the counts are the total.
      const deleteBackupsNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let names: unknown;
        try {
          names = (JSON.parse(op.payloadJson) as { names?: unknown }).names;
        } catch {
          return false;
        }
        if (!Array.isArray(names) || !names.every((n) => typeof n === "string"))
          return false;
        const payloadNames = new Set(names as string[]);
        const countOf = (re: RegExp): number | null => {
          const m = note.match(re);
          return m ? Number(m[1]) : null;
        };
        const deleted = countOf(/(?:已删|删除)备份\s*(\d+)\s*个/);
        if (deleted === null) return false;
        const missing = countOf(/已不存在\s*(\d+)\s*个/) ?? 0;
        const kept = countOf(/保留本批新备份\s*(\d+)\s*个/) ?? 0;
        if (deleted + missing + kept !== payloadNames.size) return false;
        const listed = note
          .split(/[\s、；;，,：:（）()]+/)
          .map((t) => t.replace(/^backups\//, "").replace(/[。.]+$/, ""))
          .filter((t) => t.endsWith(".bak"));
        if (!listed.every((t) => payloadNames.has(t) && isAllowedBackupName(t)))
          return false;
        // Something actually deleted must name at least one of the
        // deleted payload names as evidence.
        if (deleted > 0 && listed.length === 0) return false;
        return true;
      };
      const backupNoteOk = (op: WriteOpRow, note: string): boolean => {
        const kind = op.kind;
        if (!note.trim()) return false;
        // A dry-run receipt proves nothing was written, however it is
        // phrased (script dry-run notes carry a no-op marker).
        if (/dry-?run/i.test(note)) return false;
        if (kind === "delete-backups") return deleteBackupsNoteOk(op, note);
        if (backupNameIn(note, "backups/")) return true;
        if (kind === "save-file" && /新建/.test(note)) return true;
        if (
          /已是目标(内容|版本)|内容已是目标|文件已不存在|原文已不存在|无匹配行|已删除过|无需(保存|删除)|no-?op|already (saved|deleted|gone)/i.test(
            note,
          )
        ) {
          return true;
        }
        return false;
      };
      const needsBackupNote = new Set([
        "save-file",
        "delete-file",
        "delete-lines",
        "delete-backups",
      ]);
      // L0 strengthened validation: an op touching an L0 standing
      // file (root-owned; landed either by the script or by the
      // agent's file-tool fallback) must name a TIMESTAMPED backup of
      // that exact file — backups/<encoded rel>.<YYYYMMDD-HHMMSS[-…]>
      // .(pre-edit|pre-delete|pre-delete-lines).bak — not just any
      // backups/<name>.bak. Explicit no-op / 新建 receipts stay exempt
      // (nothing was overwritten, so no backup exists). For
      // delete-lines the note is per-file segments joined by "；": an
      // L0 segment saying 无匹配行/原文已不存在 exempts that file even
      // when another file in the same op really changed.
      const l0PathsOf = (op: WriteOpRow): string[] => {
        try {
          const payload = JSON.parse(op.payloadJson) as {
            path?: unknown;
            items?: Array<{ path?: unknown }>;
          };
          const paths =
            op.kind === "delete-lines"
              ? (payload.items ?? []).map((it) => it.path)
              : [payload.path];
          return [
            ...new Set(
              paths.filter(
                (x): x is string => typeof x === "string" && isL0Path(x),
              ),
            ),
          ];
        } catch {
          return [];
        }
      };
      const noopNote =
        /已是目标(内容|版本)|内容已是目标|文件已不存在|原文已不存在|无匹配行|已删除过|无需(保存|删除)|no-?op|already (saved|deleted|gone)/i;
      const l0NoteOk = (op: WriteOpRow, note: string): boolean => {
        const l0Paths = l0PathsOf(op);
        if (l0Paths.length === 0) return true;
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        const segments = note.split(/[；;]/);
        return l0Paths.every((path) => {
          const rel = path.replace(/^~\//, "");
          if (hasTimestampedBackupNote(note, rel)) return true;
          if (op.kind === "save-file" && /新建/.test(note)) return true;
          const segment = segments.find((seg) => seg.includes(path));
          // Per-file segment present: only ITS no-op wording exempts.
          if (segment) return noopNote.test(segment);
          // No per-file segment (free-form fallback note): a global
          // explicit no-op is the only exemption left.
          return noopNote.test(note);
        });
      };
      // Boolean setting receipts (evidence-card / praise-memory):
      // note must prove the target file and the exact state landed
      // (enabled=true|false matching the payload); a bare ok or a
      // dry-run note never lands the op.
      const evidenceNoteOk = (op: WriteOpRow, note: string): boolean =>
        boolSettingReceiptNoteOk(op.payloadJson, note, "evidence-card.json");
      const praiseNoteOk = (op: WriteOpRow, note: string): boolean =>
        boolSettingReceiptNoteOk(op.payloadJson, note, "praise-memory.json");
      // Inventory-scope receipt: note must prove the target file and
      // the exact entry count landed (entries=<N> matching payload).
      const inventoryScopeNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        try {
          const entries = (JSON.parse(op.payloadJson) as { entries?: unknown })
            .entries;
          count = Array.isArray(entries) ? entries.length : null;
        } catch {
          return false;
        }
        if (typeof count !== "number") return false;
        return (
          note.includes("inventory-scope.json") &&
          new RegExp(`entries=${count}(?!\\d)`).test(note)
        );
      };
      // Mirror/setting ops (batch 3): same evidence bar as the
      // setting ops — the note must name the target file and the
      // exact count/state landed, cross-checked against the payload.
      // A forged bare ok=true (or a dry-run note) never lands them.
      const whitelistNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            entries?: unknown;
            hashes?: unknown;
          };
          count = Array.isArray(payload.entries)
            ? payload.entries.length
            : Array.isArray(payload.hashes)
              ? payload.hashes.length
              : null;
        } catch {
          return false;
        }
        if (typeof count !== "number") return false;
        // Old whitelist file was backed up, or there was none (新建):
        // either is verifiable evidence; neither means forged.
        const evidence =
          backupNameIn(note, "backups/") ||
          (/新建/.test(note) && /原文件已不存在/.test(note));
        return (
          note.includes("restriction-whitelist.json") &&
          new RegExp(`entries=${count}(?!\\d)`).test(note) &&
          evidence
        );
      };
      const pendingMirrorNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        let ids: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            count?: unknown;
            ids?: unknown;
          };
          ids = Array.isArray(payload.ids) ? payload.ids.length : null;
          // Apply semantics: a non-empty ids list defines count.
          count =
            typeof ids === "number" && ids > 0 ? ids : payload.count;
        } catch {
          return false;
        }
        if (typeof count !== "number" || typeof ids !== "number") {
          return false;
        }
        return (
          note.includes("pending-push.json") &&
          new RegExp(`count=${count}(?!\\d)`).test(note) &&
          new RegExp(`ids=${ids}(?!\\d)`).test(note)
        );
      };
      const hookToggleNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let hookId: unknown;
        let enabled: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            hookId?: unknown;
            id?: unknown;
            enabled?: unknown;
          };
          hookId = payload.hookId ?? payload.id;
          enabled = payload.enabled;
        } catch {
          return false;
        }
        if (typeof hookId !== "string" || typeof enabled !== "boolean") {
          return false;
        }
        return (
          note.includes(`hooks/definitions/${hookId}.json`) &&
          note.includes(hookId) &&
          note.includes(`enabled=${enabled}`)
        );
      };
      /** Why an ok=true receipt violates its contract, or null. */
      const contractProblem = (op: WriteOpRow, note: string): string | null => {
        // Readonly script/tool op: an ok=true receipt is NEVER
        // accepted, however well-formed the note — the apply script
        // refuses these targets, so a success claim is forged or
        // mistaken (e.g. a file-tool fallback write-back of stale
        // snapshot content). The op is cancelled terminally below.
        const readonlyTargets = readonlyRowTargets(op);
        if (readonlyTargets.length > 0) {
          return `${readonlyWriteError(readonlyTargets)}；ok=true 回执已拒绝`;
        }
        const kind = op.kind;
        if (kind === "evidence-card-setting") {
          return evidenceNoteOk(op, note)
            ? null
            : "证据卡片开关回执不符合契约（note 须含 evidence-card.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "praise-memory-setting") {
          return praiseNoteOk(op, note)
            ? null
            : "夸奖记忆开关回执不符合契约（note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "inventory-scope-setting") {
          return inventoryScopeNoteOk(op, note)
            ? null
            : "盘点范围回执不符合契约（note 须含 inventory-scope.json 与 entries=<条目数> 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "whitelist-sync") {
          return whitelistNoteOk(op, note)
            ? null
            : "白名单同步回执不符合契约（note 须含 restriction-whitelist.json 与 entries=<条目数> 且与载荷一致，并含旧文件 backups/<备份名> 或新建/原文件已不存在标记，dry-run 不算落盘）";
        }
        if (kind === "pending-mirror") {
          return pendingMirrorNoteOk(op, note)
            ? null
            : "待推送镜像回执不符合契约（note 须含 pending-push.json 与 count=<N>、ids=<N> 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "hook-toggle") {
          return hookToggleNoteOk(op, note)
            ? null
            : "钩子启停回执不符合契约（note 须含 hooks/definitions/<hookId>.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (needsBackupNote.has(kind) && !backupNoteOk(op, note)) {
          return "落盘回执不符合契约（改动类 note 须含 backups/<备份名>，delete-backups 须含「已删备份 X 个」且已删+已不存在+保留本批新备份计数与载荷 names 条数一致、所列 .bak 名都在载荷 names 内，no-op 须明说已是目标内容/文件已不存在/无匹配行，新建须含「新建」标记）";
        }
        if (!l0NoteOk(op, note)) {
          return "L0 文件回执不符合加强契约（note 须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-…>.pre-edit.bak 形式的时间戳备份名且与该 L0 文件对应；delete-file 用 .pre-delete.bak，no-op/新建须明说）";
        }
        return null;
      };
      let done = 0;
      let failed = 0;
      const problems: string[] = [];
      const seenReceiptIds = new Set<number>();
      for (const result of args.results) {
        if (seenReceiptIds.has(result.opId)) {
          problems.push(`回执含重复 opId=${result.opId}，重复项已忽略`);
          continue;
        }
        seenReceiptIds.add(result.opId);
        const op = valid.get(result.opId);
        if (!op) continue;
        const readonlyTargets = readonlyRowTargets(op);
        const problem = result.ok
          ? contractProblem(op, result.note)
          : readonlyTargets.length > 0
            ? readonlyWriteError(readonlyTargets)
            : null;
        if (result.ok && !problem) {
          const landed = await db
            .update(schema.writeQueue)
            .set({
              status: "done",
              error: "",
              batchId: "",
              token: "",
              appliedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.writeQueue.id, op.id),
                eq(schema.writeQueue.status, "flushing"),
                eq(schema.writeQueue.batchId, args.batchId),
              ),
            )
            .returning({ id: schema.writeQueue.id });
          if (landed.length > 0) done += 1;
          // Hook toggle landed: clear the recorded desired state
          // so the page never shows a phantom 待生效 afterwards —
          // but only if it is still THIS toggle's desired state.
          // A re-toggle while flushing (newer desired + queued op
          // behind) must keep its 待生效.
          if (op.kind === "hook-toggle" && landed.length > 0) {
            try {
              const payload = JSON.parse(op.payloadJson) as {
                hookId?: string;
                enabled?: boolean;
              };
              if (payload.hookId && typeof payload.enabled === "boolean") {
                const [desiredRow] = await db
                  .select()
                  .from(schema.hookDesired)
                  .where(eq(schema.hookDesired.hookId, payload.hookId));
                const activeToggles = await db
                  .select({ id: schema.writeQueue.id })
                  .from(schema.writeQueue)
                  .where(
                    and(
                      eq(
                        schema.writeQueue.dedupeKey,
                        `hook-toggle:${payload.hookId}`,
                      ),
                      inArray(schema.writeQueue.status, [
                        "pending",
                        "flushing",
                        "failed",
                      ]),
                    ),
                  )
                  .limit(10);
                if (
                  shouldClearHookDesired({
                    desiredEnabled: desiredRow
                      ? desiredRow.desiredEnabled === 1
                      : null,
                    landedEnabled: payload.enabled,
                    activeToggleOps: activeToggles.filter(
                      (t) => t.id !== op.id,
                    ).length,
                  })
                ) {
                  await db
                    .delete(schema.hookDesired)
                    .where(
                      and(
                        eq(schema.hookDesired.hookId, payload.hookId),
                        eq(
                          schema.hookDesired.desiredEnabled,
                          payload.enabled ? 1 : 0,
                        ),
                      ),
                    );
                }
              }
            } catch {
              // Payload parse failure never blocks the receipt.
            }
          }
        } else {
          if (problem) {
            problems.push(
              `opId=${op.id}（${op.kind}）${problem}，未置已落盘`,
            );
          }
          // Shared transition: readonly ops cancel terminally,
          // ops a newer payload queued behind cancel as
          // superseded-by-queued (becoming failed would collide
          // with the unique index), the rest fail-retain. Only a
          // row that truly became failed counts as failed.
          // Per-row isolation: a transition failure here must not
          // abort the remaining receipts in this batch.
          const outcome = await failFlushingWriteOps(
            ctx,
            [
            {
              row: op,
              error: problem
                ? `${problem}，未置已落盘，已保留在队列重试。`
                : result.error.trim() ||
                  "落盘失败（执行者未注明原因），已保留在队列，下次离开空间或点「立即落盘」重试。",
              readonlyError: problem
                ? `${problem}，未置已落盘，已取消且不会重试。`
                : undefined,
              batchId: args.batchId,
              token: args.token,
            },
            ],
            { continueOnError: true },
          );
          failed += outcome.failed;
          const transitionError = outcome.errors.get(op.id);
          if (transitionError) {
            problems.push(
              `opId=${op.id}（${op.kind}）失败转换未落定，保持落盘中待超时重试：${transitionError}`,
            );
          }
        }
      }
      // Missing opIds stay flushing (never silently done) until a
      // complete receipt arrives or the stale sweep fails them for
      // retry. Ops enqueued during this batch land in a follow-up
      // batch right away when nobody is in the space.
      if (missing.length > 0) {
        problems.push(
          `回执漏项 opId=${missing.join(",")}，已保持落盘中，未置完成`,
        );
      }
      if (unknown.length > 0) {
        problems.push(`回执含本批外 opId=${unknown.join(",")}，已忽略`);
      }
      await maybeAutoFlushWriteQueue(ctx);
      return {
        ok: problems.length === 0,
        done,
        failed,
        writeQueue: await loadWriteQueueSummary(ctx),
        error: problems.join("；"),
      };
    },
  }),

  readFile: defineAction({
    description: "打开盘点范围内的一个文件供查看编辑（普通记忆文本可编辑，执行类脚本只读；系统/派生类文件可能被运行时或后台覆盖，落盘前自动备份）。内容以空间快照为准（叠加尚未落盘的写队列编辑与 AI 最近推送的状态）。大文件可分段取：传 offset/limit（字符偏移+长度）只取一段，返回 totalChars 与 hasMore；不传则返回全文（服务端切片，客户端不做分页懒加载 UI）。",
    request: z.object({
      path: z.string().min(1).max(300),
      offset: z.number().int().min(0).max(2_000_000).default(0),
      limit: z.number().int().min(1).max(1_000_000).optional(),
    }),
    response: z.object({
      path: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      readonly: z.boolean(),
      totalChars: z.number(),
      offset: z.number(),
      hasMore: z.boolean(),
      error: z.string(),
    }),
    privileged: [Contracts.readMemoryFile],
    async handler(ctx, args) {
      const page = (full: string) => {
        const slice = args.limit ? full.slice(args.offset, args.offset + args.limit) : full.slice(args.offset);
        return {
          content: slice,
          totalChars: full.length,
          offset: args.offset,
          hasMore: args.offset + slice.length < full.length,
        };
      };
      if (!isOwner(ctx)) {
        return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "只有用户能打开记忆文件。" };
      }
      const scopeEntries = await loadEffectiveScopeEntries(ctx);
      const path = normalizeManagedPath(args.path, scopeEntries);
      if (!path) {
        return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "这个路径不在记忆管理范围内，不能打开。" };
      }
      // Snapshot first: it carries queued optimistic edits and the last
      // AI-pushed state; live privileged read (sandbox FS in prod) only
      // serves files the snapshot does not have yet.
      const snapshot = await loadSnapshot(ctx);
      const file = snapshot?.files.find((f) => f.path === path);
      if (file) {
        return {
          path: file.path,
          ...page(file.content),
          sizeBytes: file.sizeBytes,
          modifiedAt: file.modifiedAt,
          readonly: file.readonly,
          error: "",
        };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.readMemoryFile, { path, scopeEntries });
        if (!live.error) return { ...live, ...page(live.content) };
      } catch {
        // fall through to the honest error below
      }
      return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "快照里没有这个文件，实时读取也不可用；请先同步快照。" };
    },
  }),

  saveFile: defineAction({
    description: "保存编辑后的文件内容（普通记忆文本可编辑，包括 system_prompt.md；执行类脚本只读、保存会被拒绝；系统/派生类文件可能被运行时或后台恢复覆盖）：路径先经管理范围校验，内容立即存入空间快照、界面原地热更新不刷新，真实文件写入入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 运行 apply_write_queue.py 落盘（落盘前自动备份到 ~/workspace/memory-tools/backups/，文件入队后被 AI/手动改动则冲突不覆盖、保留队列等用户决定）。同一文件多次保存只保留最新一份待落盘。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      path: z.string().min(1).max(300),
      content: z.string().max(1_000_000),
      // Restore-from-backup after the source file was deleted in the
      // space: recreate the snapshot entry (only for paths a backup or
      // a queued delete proves were managed files).
      createIfMissing: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "只有用户能编辑记忆文件。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Entry-point path policy (1.2): snapshot presence alone never
      // authorizes a path. Writability uses the CURRENT scope only
      // (static unremoved + state.added; retiredCustom grace entries
      // are import-validation only and never authorize a save);
      // script/guard paths stay readonly below.
      const path = normalizeManagedPath(
        args.path,
        await loadWritableScopeEntries(ctx),
      );
      if (!path) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: `这个路径不在当前记忆管理范围内，未保存：${args.path}（若刚从「盘点范围」删除了覆盖它的自定义条目，先恢复该条目才能编辑）`, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      // Execution-class scripts are readonly (1.3 A).
      if (isReadonlyScriptPath(path)) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "执行类脚本只读，不能在空间里编辑保存。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const removedErr = await removedDefaultWriteError(ctx, path);
      if (removedErr) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const queuedDelete =
        args.createIfMissing &&
        (await loadPendingWriteOp(ctx, `delete-file:${path}`)) !== null;
      let baseContent: string | null = null;
      let prevFile: SnapshotFile | null = null;
      let recreated = false;
      let modifiedAt = "";
      let abortError = "";
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        baseContent = null;
        prevFile = null;
        recreated = false;
        modifiedAt = "";
        abortError = "";
        let file = snapshot.files.find((f) => f.path === path);
        if (!file && args.createIfMissing) {
          const knownManaged =
            queuedDelete ||
            snapshot.backups.some((b) => b.sourcePath === path);
          if (knownManaged) {
            file = {
              path,
              group: "恢复文件",
              scene: "由备份恢复，落盘后下次快照自动归类",
              sizeBytes: 0,
              chars: 0,
              modifiedAt: "",
              readonly: false,
              truncated: false,
              contentHash: "",
              content: "",
            };
            snapshot.files.push(file);
            recreated = true;
          }
        }
        if (!file || file.readonly) {
          abortError = "快照里没有这个可编辑文件，保存失败；请先同步快照再重试。";
          return false;
        }
        if (file.truncated) {
          abortError = "这个文件太大，快照里只带入了部分内容，在空间里保存会丢失其余部分，已阻止保存；请让 Muse 在本机直接修改。";
          return false;
        }
        baseContent = file.content;
        modifiedAt = file.modifiedAt;
        // Pre-edit entry for enqueue-failure rollback (null when
        // this save recreated the entry).
        prevFile = recreated
          ? null
          : (JSON.parse(JSON.stringify(file)) as SnapshotFile);
        file.content = args.content;
        file.chars = codePointLength(args.content);
        file.sizeBytes = new TextEncoder().encode(args.content).length;
        file.contentHash = "";
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(args.content);
        return true;
      });
      if (outcome !== "ok" || baseContent === null) {
        return {
          ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "",
          error:
            abortError ||
            (outcome === "conflict"
              ? "保存冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "尚无快照，保存失败；请先同步快照再重试。"),
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // baseHash lets the apply script detect a file changed by
      // AI/manual edits after enqueue and refuse to overwrite it.
      // Recreated-after-delete semantics: base is "file does not
      // exist" (baseHash=""), NOT sha256("") — the queued delete-file
      // lands first, then this save must create the file; a non-empty
      // baseHash would make the script refuse to recreate it.
      // A second save before flush inherits the still-queued save's
      // baseHash (the true on-disk base; the snapshot content is only
      // the intermediate queued version) and must NOT cancel the
      // queued delete-file, or the inherited base would not match
      // the file still on disk.
      let cancelledDeletes: WriteOpRow[] = [];
      let writeQueue: WriteQueueSummary;
      try {
      const pendingSave = await loadPendingWriteOp(ctx, `save-file:${path}`);
      let inheritedBaseHash: string | null = null;
      let inheritedAltBaseHashes: string[] = [];
      if (pendingSave) {
        try {
          const prev = JSON.parse(pendingSave.payloadJson) as {
            baseHash?: unknown;
            altBaseHashes?: unknown;
          };
          if (typeof prev.baseHash === "string") {
            inheritedBaseHash = prev.baseHash;
          }
          // A repaired chained sibling accepts two on-disk states
          // (flushing base / flushing result); a further save
          // replacing it inherits both, or the already-landed
          // state conflicts again on the next link of the chain.
          if (Array.isArray(prev.altBaseHashes)) {
            inheritedAltBaseHashes = prev.altBaseHashes.filter(
              (h): h is string =>
                typeof h === "string" && /^[0-9a-f]{64}$/.test(h),
            ).slice(0, 4);
          }
        } catch {
          // Unparseable queued payload: fall back to snapshot base.
        }
      }
      const baseIsMissing = recreated || inheritedBaseHash === "";
      const baseHash = baseIsMissing
        ? ""
        : (inheritedBaseHash ?? (await sha256Hex(baseContent)));
      const newHash = await sha256Hex(args.content);
      if (!baseIsMissing) {
        cancelledDeletes = await cancelPendingWriteOps(ctx, `delete-file:${path}`);
      }
      writeQueue = await enqueueWriteOp(ctx, {
        kind: "save-file",
        dedupeKey: `save-file:${path}`,
        payload: {
          path,
          content: args.content,
          baseHash,
          newHash,
          ...(inheritedAltBaseHashes.length > 0
            ? { altBaseHashes: inheritedAltBaseHashes }
            : {}),
          // Explicit recreate markers for the apply script, alongside
          // baseHash="" (base = file does not exist).
          ...(baseIsMissing
            ? { baseMissing: true, createIfMissing: true }
            : {}),
        },
        summary: `保存文件 ${path}`,
      });
      } catch (e) {
        // Atomicity: the optimistic snapshot edit must not stand
        // without its queue op (UI would show content that never
        // lands and a later snapshot store would silently revert
        // it). Roll the snapshot back and restore any queued
        // delete this save cancelled.
        await rollbackSnapshotFile(ctx, path, prevFile, args.content);
        await restoreCancelledWriteOps(ctx, cancelledDeletes);
        return {
          ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "",
          error: `保存入队失败，已回滚空间快照、未保存：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      return {
        ok: true,
        ...noBackup,
        sizeBytes: new TextEncoder().encode(args.content).length,
        modifiedAt,
        note: `已保存到空间并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘到真实文件，落盘前自动备份。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),

  deleteFile: defineAction({
    description: "删除盘点范围内的一个文件：路径先经管理范围校验，立即从空间快照移除、列表原地更新不刷新，真实删除入写队列（payload 带 baseHash 版本核对：落盘时文件已被改动或 baseHash 缺失即冲突保留、不删新版）——用户离开空间/页面隐藏时统一批量唤醒 Muse 运行 apply_write_queue.py 落盘（先备份到 ~/workspace/memory-tools/backups/、备份失败中止删除、删后回读验证，备份可在「记忆备份」里恢复）。该文件失效白名单在删除落盘后由扫描/同步自动清理（删除未落盘前不清理，防冲突失败误删确认记录）。界面删除前必须二次确认。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({ path: z.string().min(1).max(300) }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      prunedWhitelist: z.number(),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: "只有用户能删除记忆文件。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Current writable scope only (retiredCustom never authorizes
      // a delete; see loadWritableScopeEntries).
      const path = normalizeManagedPath(
        args.path,
        await loadWritableScopeEntries(ctx),
      );
      if (!path) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: `这个路径不在当前记忆管理范围内，未删除：${args.path}（若刚从「盘点范围」删除了覆盖它的自定义条目，先恢复该条目才能删除）`, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      if (isReadonlyScriptPath(path)) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: "执行类脚本只读，不可编辑也不可删除；修改走宿主机/运维通道。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const removedErr = await removedDefaultWriteError(ctx, path);
      if (removedErr) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      let afterDelete: Snapshot | null = null;
      const deleted: { file: SnapshotFile | null } = {
        file: null,
      };
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        afterDelete = null;
        const found = snapshot.files.find((f) => f.path === path) ?? null;
        deleted.file = found
          ? (JSON.parse(JSON.stringify(found)) as SnapshotFile)
          : null;
        if (!deleted.file) return false;
        snapshot.files = snapshot.files.filter((f) => f.path !== path);
        if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
        afterDelete = snapshot;
        return true;
      });
      if (outcome !== "ok" || !afterDelete) {
        return {
          ok: false, ...noBackup, prunedWhitelist: 0, note: "",
          error:
            outcome === "conflict"
              ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "快照里没有这个文件，未删除；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      const db = ctx.db<typeof schema>();
      let cancelledSaves: WriteOpRow[] = [];
      let writeQueue: WriteQueueSummary;
      try {
        // Version the owner saw, for the apply script's delete check:
        // a queued save's baseHash is the true on-disk version (the
        // snapshot content is only the queued edit); else the
        // collector's full-content hash; else hash the snapshot
        // content when it is not truncated. No verifiable version ->
        // baseHash "" and the script conflicts instead of deleting
        // sight unseen (resync, then delete again).
        let fallbackBaseHash = "";
        if (deleted.file) {
          if (/^[0-9a-f]{64}$/.test(deleted.file.contentHash)) {
            fallbackBaseHash = deleted.file.contentHash;
          } else if (!deleted.file.truncated) {
            fallbackBaseHash = await sha256Hex(deleted.file.content);
          }
        }
        const pendingSave = await loadPendingWriteOp(ctx, `save-file:${path}`);
        // Inherit the queued save's full proven-state set
        // (base + altBaseHashes + landed newHash), not just its
        // baseHash: the cancelled save may have landed, or the
        // disk may hold an earlier chain state it accepted
        // (buildDeleteFileOp).
        const deleteOp = buildDeleteFileOp(
          path,
          pendingSave?.payloadJson ?? null,
          fallbackBaseHash,
        );
        // Deleting cancels any queued save for this file.
        cancelledSaves = await cancelPendingWriteOps(ctx, `save-file:${path}`);
        writeQueue = await enqueueWriteOp(ctx, deleteOp);
      } catch (e) {
        // Atomicity: restore the optimistic removal and any queued
        // save the delete cancelled; nothing was deleted.
        await rollbackSnapshotFile(ctx, path, deleted.file, null);
        await restoreCancelledWriteOps(ctx, cancelledSaves);
        return {
          ok: false, ...noBackup, prunedWhitelist: 0, note: "",
          error: `删除入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      // Scan cache + whitelist cleanup are DEFERRED until the
      // delete actually lands: pruning whitelist records now (file
      // only optimistically gone) would destroy confirmed entries
      // if the delete conflicts/fails on disk. After landing, the
      // next scan/list/snapshot-store prune sees the done
      // delete-file proof and cleans up then. The scan cache row
      // is dropped now only as a rescan hint (content-hash keyed,
      // harmless if the delete never lands).
      await db
        .delete(schema.restrictionScanCache)
        .where(eq(schema.restrictionScanCache.path, path))
        .catch(() => undefined);
      return {
        ok: true,
        ...noBackup,
        prunedWhitelist: 0,
        note: `已从空间移除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删除真实文件，删除前先备份、可在「记忆备份」恢复；该文件白名单记录在删除落盘后自动清理。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),

  readImageFile: defineAction({
    description: "预览回复/文件里以路径引用的用户图片（如 ~/workspace/your_files/xxx.jpg）：已缓存的图片直接返回（零 AI）；未缓存时先试服务端脚本直读，空间运行时读不到用户 home 文件时唤醒 Muse 把图片字节送进空间并缓存，返回 pending 供页面轮询 getImagePreview。只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp（上限 10 MB），仅用户可见。force=true 重新读取最新文件。",
    request: z.object({
      path: z.string().min(1).max(300),
      force: z.boolean().default(false),
    }),
    response: imagePreviewResponse,
    privileged: [Contracts.readImageFile],
    async handler(ctx, args): Promise<ImagePreviewOut> {
      const fail = (path: string, error: string): ImagePreviewOut => ({
        path, status: "failed", url: "", mimeType: "", sizeBytes: 0, error,
      });
      if (!isOwner(ctx)) return fail(args.path, "只有用户能预览图片。");
      const path = canonicalImagePath(args.path);
      if (!path) {
        return fail(
          args.path,
          "这个图片路径不在可预览范围内（只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp）。",
        );
      }
      // Serialize claim/direct-store/spawn per path: two
      // concurrent reads must not both mint tokens and wake
      // two agents (the first write-back then loses its token).
      return keyedSerializer.run(`image:${path}`, async () => {
        const row = await loadImagePreviewRow(ctx, path);
        if (row?.status === "ready" && row.blobKey && !args.force) {
          return {
            path, status: "ready", url: await ctx.blobs.getUrl(row.blobKey),
            mimeType: row.mimeType, sizeBytes: row.sizeBytes, error: "",
          };
        }
        if (
          row?.status === "pending" &&
          Date.now() - row.requestedAt.getTime() < IMAGE_PENDING_TIMEOUT_MS
        ) {
          // A fetch is already in flight; never wake a second agent.
          return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
        }
        // Zero-AI first: direct script read. In the current runtime the
        // privileged filesystem is an isolated sandbox without the real
        // home, so this normally misses — the agent channel below is
        // what actually delivers the bytes (same as saveSnapshot).
        try {
          const live = await ctx.executePrivileged(Contracts.readImageFile, { path });
          if (!live.error && live.dataBase64) {
            const bytes = decodeBase64(live.dataBase64);
            if (bytes && bytes.length <= IMAGE_MAX_BYTES && imageMagicMatches(imageMimeForPath(path), bytes)) {
              const stored = await storeImagePreview(ctx, path, bytes);
              if (stored) return stored;
            }
          } else if (live.error.includes("图片太大")) {
            return fail(path, live.error);
          }
        } catch {
          // Fall through to the agent channel.
        }
        const token = crypto.randomUUID();
        const db = ctx.db<typeof schema>();
        const now = new Date();
        await db
          .insert(schema.imagePreviews)
          .values({ path, status: "pending", error: "", token, requestedAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: schema.imagePreviews.path,
            set: { status: "pending", error: "", token, requestedAt: now, updatedAt: now },
          });
        const message = [
          `用户在「记忆管理」空间里点开了图片预览 ${path}。空间运行时读不到用户 home 里的文件，需要你把这张图片的字节送进空间（只做这一件事，不要发聊天消息，不要改任何文件）。`,
          `先确认该文件存在、是图片且不超过 10 MB；然后调用 saveImagePreview 动作：path 传 ${path}，token 传 ${token}，dataBase64 传 {"$file": "<该图片的绝对路径>"}。`,
          "文件不存在或超过 10 MB 时，调用 saveImagePreview 传同样的 path 与 token、error 写明原因（如「文件不存在，可能已移动」），不要传 dataBase64。",
        ].join("\n");
        let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
        try {
          result = await ctx.agent.spawnTask(message, {
            expectsAction: "saveImagePreview",
            dedupeKey: `image-preview-${token}`,
          });
        } catch (e) {
          // Throwing spawn = failed wake, never fake pending.
          result = {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          };
        }
        if (!result.ok) {
          const error = `唤醒 Muse 读取图片失败：${result.error}`;
          const transitioned = await failImagePreviewCas(
            ctx, path, token, error,
          ).catch(() => false);
          // CAS lost = a newer request owns the row now; report
          // its pending state instead of our stale failure.
          return transitioned
            ? fail(path, error)
            : { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
        }
        return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
      });
    },
  }),

  getImagePreview: defineAction({
    description: "轮询一张路径引用图片的预览状态（readImageFile 返回 pending 后页面每几秒查一次）：ready 返回图片地址，pending 继续等，failed 返回原因。仅用户可见。",
    request: z.object({ path: z.string().min(1).max(300) }),
    response: imagePreviewResponse,
    async handler(ctx, args): Promise<ImagePreviewOut> {
      const fail = (path: string, error: string): ImagePreviewOut => ({
        path, status: "failed", url: "", mimeType: "", sizeBytes: 0, error,
      });
      if (!isOwner(ctx)) return fail(args.path, "只有用户能预览图片。");
      const path = canonicalImagePath(args.path);
      if (!path) return fail(args.path, "这个图片路径不在可预览范围内。");
      const row = await loadImagePreviewRow(ctx, path);
      if (!row) return fail(path, "尚未请求读取这张图片。");
      if (row.status === "ready" && row.blobKey) {
        return {
          path, status: "ready", url: await ctx.blobs.getUrl(row.blobKey),
          mimeType: row.mimeType, sizeBytes: row.sizeBytes, error: "",
        };
      }
      if (row.status === "pending") {
        if (Date.now() - row.requestedAt.getTime() >= IMAGE_PENDING_TIMEOUT_MS) {
          // CAS on the observed token: if a force re-read minted
          // a newer pending generation meanwhile, this stale
          // timeout must not fail it — report the current row.
          const transitioned = await failImagePreviewCas(
            ctx, path, row.token, "读取图片超时，请重试。",
          );
          if (transitioned) {
            // Token cleared: a late agent save is rejected (3.8).
            return fail(path, "读取图片超时，请重试。");
          }
          const current = await loadImagePreviewRow(ctx, path);
          if (current?.status === "ready" && current.blobKey) {
            return {
              path, status: "ready",
              url: await ctx.blobs.getUrl(current.blobKey),
              mimeType: current.mimeType,
              sizeBytes: current.sizeBytes, error: "",
            };
          }
          if (current?.status === "pending") {
            return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
          }
          return fail(path, current?.error || "图片读取失败，请重试。");
        }
        return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
      }
      return fail(path, row.error || "图片读取失败，请重试。");
    },
  }),

  saveImagePreview: defineAction({
    description: "被唤醒的 Muse 把用户图片字节送进空间缓存（readImageFile 唤醒时下发的 token 校验；dataBase64 传 {\"$file\": \"<图片绝对路径>\"}，文件不存在/过大时改传 error）。字节经大小与图片格式校验后存入 blob，后续预览直接打开、零 AI。",
    request: z.object({
      path: z.string().min(1).max(300),
      token: z.string().min(1).max(100),
      dataBase64: z.string().max(14_500_000).default(""),
      error: z.string().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string() }),
    async handler(ctx, args) {
      const path = canonicalImagePath(args.path);
      if (!path) return { ok: false, error: "图片路径不在可预览范围内。" };
      const row = await loadImagePreviewRow(ctx, path);
      if (!row || !row.token || row.token !== args.token) {
        return { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      // Token 时效 (3.8): late image write-backs past the pending
      // window are rejected and the preview is marked failed.
      // Every transition CASes on the verified token: between
      // the check above and the write, a force re-read may have
      // minted a newer generation this stale write-back must
      // not fail/overwrite.
      if (Date.now() - row.requestedAt.getTime() > IMAGE_PENDING_TIMEOUT_MS) {
        await failImagePreviewCas(ctx, path, args.token, "读取图片超时，请重试。");
        return { ok: false, error: "图片回写 token 已超时，已拒绝。" };
      }
      if (args.error && !args.dataBase64) {
        // Never surface absolute home paths in the page.
        const clean = args.error.replace(/\/home\/[^\s"'）)]+/g, "~/…").slice(0, 300);
        const transitioned = await failImagePreviewCas(ctx, path, args.token, clean);
        return transitioned
          ? { ok: true, error: "" }
          : { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      const bytes = decodeBase64(args.dataBase64);
      if (!bytes || bytes.length === 0) return { ok: false, error: "图片字节为空或不是有效 base64。" };
      if (bytes.length > IMAGE_MAX_BYTES) {
        const transitioned = await failImagePreviewCas(
          ctx, path, args.token,
          `图片太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB），空间内预览上限 10 MB。`,
        );
        return transitioned
          ? { ok: true, error: "" }
          : { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      if (!imageMagicMatches(imageMimeForPath(path), bytes)) {
        return { ok: false, error: "送回的字节与图片扩展名格式不一致，已拒绝。" };
      }
      const stored = await storeImagePreview(ctx, path, bytes, args.token);
      return stored
        ? { ok: true, error: "" }
        : { ok: false, error: "图片回写 token 无效或已过期。" };
    },
  }),

  readBackup: defineAction({
    description: "打开一个记忆备份全文供只读查看（备份在 ~/workspace/memory-tools/backups/；备份保留清理是 opt-in、默认关闭只报告不删，用户在 retention-config.json 显式启用后每日纯脚本钩子才清理：每源文件留最近 5 份、超 30 天清理、最新一份永不删；不启用时只靠手动删除/清空）。内容以空间快照为准。",
    request: z.object({ name: z.string().min(1).max(255) }),
    response: z.object({
      name: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      sourcePath: z.string(),
      truncated: z.boolean(),
      error: z.string(),
    }),
    privileged: [Contracts.readBackupFile],
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "只有用户能打开记忆备份。" };
      }
      if (!isAllowedBackupName(args.name)) {
        return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "备份文件名不合法。" };
      }
      const snapshot = await loadSnapshot(ctx);
      const backup = snapshot?.backups.find((b) => b.name === args.name);
      // A snapshot backup whose carried content is shorter (in
      // bytes) than its declared size is truncated whatever the
      // flag says (legacy/poisoned rows): restoring it would
      // write a prefix over the source file.
      const backupContentIncomplete =
        !!backup &&
        backup.sizeBytes > 0 &&
        new TextEncoder().encode(backup.content).length < backup.sizeBytes;
      if (backup && (backup.content || backup.truncated || backupContentIncomplete)) {
        if (backupContentIncomplete && !backup.truncated) {
          return {
            name: backup.name,
            content: backup.content,
            sizeBytes: backup.sizeBytes,
            modifiedAt: backup.modifiedAt,
            sourcePath: backup.sourcePath,
            truncated: true,
            error: "这个备份在快照里的内容不完整（短于备份大小），禁止用截断内容恢复；文件本身还在备份目录里，请同步快照或让 Muse 在本机恢复。",
          };
        }
        return {
          name: backup.name,
          content: backup.content,
          sizeBytes: backup.sizeBytes,
          modifiedAt: backup.modifiedAt,
          sourcePath: backup.sourcePath,
          truncated: backup.truncated,
          error: backup.truncated
            ? "这个备份较大，内容没有随快照推送进来，暂时不能在空间里预览或恢复；文件本身还在备份目录里。"
            : "",
        };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.readBackupFile, {
          name: args.name,
          // Validation scope (incl. retiredCustom grace) so a backup
          // of a custom-added file still resolves its sourcePath.
          scopeEntries: await loadEffectiveScopeEntries(ctx),
        });
        if (!live.error) {
          return {
            ...live,
            error: live.truncated
              ? "这个备份超过 1 MB，空间里只带入了截断内容，禁止用截断内容恢复；文件本身还在备份目录里，请让 Muse 在本机恢复。"
              : "",
          };
        }
      } catch {
        // fall through to the honest error below
      }
      if (backup) {
        return {
          name: backup.name,
          content: backup.content,
          sizeBytes: backup.sizeBytes,
          modifiedAt: backup.modifiedAt,
          sourcePath: backup.sourcePath,
          truncated: backup.truncated,
          error: "这个备份的内容还没有随快照推送进来，暂时不能预览或恢复；点「同步快照」后再试。",
        };
      }
      return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "快照里没有这个备份；请先同步快照。" };
    },
  }),

  deleteBackups: defineAction({
    description: "删除选中的记忆备份，或清空备份（all=true）：all 只表示入队时把当前快照里的全部备份名展开进 payload.names，落盘脚本只删这份展开清单、绝不重扫备份目录，入队后新建的备份不会被扫掉；删除前脚本全量预检，任一名字非法/是子目录/符号链接则整批拒绝、不部分删除；名字已不存在（回执丢失重试、保留清理或手动删过）按已删除计数、不卡死整批，其余存在的照常删除。立即从空间快照移除、列表原地更新不刷新，真实删除入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘（只删备份目录内文件）。另有备份保留清理（opt-in、默认关闭只报告不删，用户在 retention-config.json 显式启用后才清理：每源文件留最近 5 份、超 30 天清理、最新一份永不删；不启用时只靠这里手动删除/清空），手动删除不可恢复。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      names: z.array(z.string().min(1).max(255)).max(500).default([]),
      all: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.array(z.string()),
      failed: z.array(z.string()),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      if (!isOwner(ctx)) {
        return { ok: false, deleted: [], failed: [], note: "", error: "只有用户能删除记忆备份。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      const names = [...new Set(args.names.filter(isAllowedBackupName))];
      const invalidNames = [...new Set(args.names.filter((n) => !isAllowedBackupName(n)))];
      if (!args.all && names.length === 0) {
        return { ok: false, deleted: [], failed: invalidNames, note: "", error: "没有选中要删除的备份（或备份名不合法）。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      let targets: string[] = [];
      let removedBackups: Snapshot["backups"] = [];
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        targets = args.all
          ? snapshot.backups.map((b) => b.name)
          : names.filter((n) => snapshot.backups.some((b) => b.name === n));
        removedBackups = JSON.parse(
          JSON.stringify(
            snapshot.backups.filter((b) => targets.includes(b.name)),
          ),
        ) as Snapshot["backups"];
        snapshot.backups = args.all
          ? []
          : snapshot.backups.filter((b) => !targets.includes(b.name));
        return true;
      });
      if (outcome !== "ok") {
        return {
          ok: false, deleted: [], failed: names, note: "",
          error:
            outcome === "conflict"
              ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "尚无快照，删除失败；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // Merge with an already-queued PENDING backup deletion (one op
      // total). names is the ONLY deletion list apply honours —
      // for all=true it is the snapshot expansion captured above;
      // merging unions the expanded lists, never widens to a
      // directory listing at apply time. A FAILED op's names are NOT
      // merged (same pending threshold as delete-lines): a name that
      // already failed preflight would poison every retry of the new
      // deletion, so the fresh payload replaces the failed row alone.
      let writeQueue: WriteQueueSummary;
      try {
        const existing = await loadPendingWriteOp(ctx, "delete-backups");
        const payload = mergeDeleteBackupsPayload(existing, targets, args.all);
        writeQueue = await enqueueWriteOp(ctx, {
          kind: "delete-backups",
          dedupeKey: "delete-backups",
          payload,
          summary: payload.all
            ? "清空全部记忆备份"
            : `删除 ${payload.names.length} 个记忆备份`,
        });
      } catch (e) {
        // Roll the optimistic removal back: backups stay listed.
        try {
          await updateSnapshotOptimistic(ctx, (snapshot) => {
            const present = new Set(snapshot.backups.map((b) => b.name));
            const restore = removedBackups.filter((b) => !present.has(b.name));
            if (restore.length === 0) return false;
            snapshot.backups = [...snapshot.backups, ...restore];
            return true;
          });
        } catch { /* error response still reports the failure */ }
        return {
          ok: false, deleted: [], failed: targets, note: "",
          error: `删除备份入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      return {
        ok: true,
        deleted: targets,
        failed: args.all
          ? invalidNames
          : [...invalidNames, ...names.filter((n) => !targets.includes(n))],
        note: `已从空间移除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删除备份目录里的真实文件。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),

  searchFiles: defineAction({
    description: "在全部管理范围内的记忆文件里即时检索关键词（以空间快照为准，含尚未落盘的写队列编辑与 AI 最近推送的状态），返回命中文件、行号与片段。",
    request: z.object({ keyword: z.string().trim().min(1).max(100) }),
    response: z.object({
      hits: z.array(z.object({ path: z.string(), line: z.number(), snippet: z.string() })),
      total: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.searchMemoryFiles],
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { hits: [], total: 0, error: "只有用户能检索记忆。" };
      // Snapshot first (carries queued edits + AI-pushed state).
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        try {
          const live = await ctx.executePrivileged(Contracts.searchMemoryFiles, {
            keyword: args.keyword,
            scopeEntries: await loadEffectiveScopeEntries(ctx),
          });
          if (!live.error) return live;
        } catch {
          // fall through to the honest error below
        }
        return { hits: [], total: 0, error: "尚无快照且实时检索不可用，请先同步快照。" };
      }
      const needle = args.keyword.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      let total = 0;
      for (const f of snapshot.files) {
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (line.toLowerCase().includes(needle)) {
            total += 1;
            if (hits.length < 80) {
              hits.push({ path: f.path, line: i + 1, snippet: line.trim().slice(0, 180) });
            }
          }
        }
      }
      return { hits, total, error: "" };
    },
  }),

  wakeMuse: defineAction({
    description: "唤醒 Muse 执行整理/修改/检索记忆、运行审计或立即旁聊清理扫描（派发指令引用 ~/workspace/custom-skills/memory-management/SKILL.md 作为整理/审计协议入口）；整理内置重复/冲突/过时条目整理（明确重复合并正本、冲突与无法核实/需删除的过时编号列出待用户回复编号决策、过时能核实的原地更新标注日期，历史流水不因旧而删），整理与审计的 input 为可选补充提示词（不填按默认指令，也可填上一轮待决项的编号回复如「1A 2B」）；回复强制结构化（结论先行、重复/冲突待决/过时/其他变更分节、每条文件+行号+处理结果或待决问题、待决项编号带选项，禁止原始日志倾倒）；pushToMain=true 时任务本身不推送（唤醒任务环境没有 chat.send_message，让任务自己推送必然失败）：任务只回写结构化结论，服务端把结论（摘要+待决编号询问+sessionId）存入待推送队列，由有发送能力的主代理用 listPendingPushes 领取、推送到主聊天并用 markPushed 回写回执；入队时待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户离开空间时批量落盘、不在空间时立即落盘），每分钟纯脚本钩子只读镜像、空静默零 AI、有待推送才唤醒主代理领取推送（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）；任务改动文件后推送的新快照会原地热合并进打开着的页面（不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被改动时提示冲突不覆盖）；空间如实显示待推送/已推送/推送失败，用户无需操作（空间仍保留完整回复）；同一对话框多次发送共用一个 sessionId，每次发送是该会话下的一轮，派发时自动附带该会话最近 20 轮上下文（约 3 万字上限，截断会声明），结果回写到空间的任务记录。",
    request: z.object({
      kind: z.enum(["organize", "modify", "search", "audit", "cleanup"]),
      input: z.string().max(2000).default(""),
      sessionId: z.string().trim().max(100).default(""),
      pushToMain: z.boolean().default(false),
    }),
    response: z.object({ runId: z.number(), sessionId: z.string(), ok: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) throw new Error("只有用户能唤醒 Muse 处理记忆。");
      if ((args.kind === "modify" || args.kind === "search") && !args.input.trim()) {
        throw new Error(args.kind === "modify" ? "先写清要修改什么。" : "先输入检索关键词。");
      }
      return startWake(
        ctx,
        args.kind,
        args.input.trim(),
        args.sessionId,
        undefined,
        args.pushToMain,
      );
    },
  }),

  setHookDesired: defineAction({
    description: "启停记忆钩子：状态立即在空间界面原地更新不刷新，钩子定义 JSON 的 enabled 改动入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘到真实 home 并回读验证（同一钩子多次启停只保留最新状态）。落盘前页面显示待落盘项数，落盘失败保留队列重试。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      hookId: z.enum(["side-chat-memory-daily-cleanup", "memory-architecture-audit", "memory-pending-push-watch", "memory-snapshot-daily", "memory-repo-update-check"]),
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean().nullable(),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      // Serialized per hook: desired -> optimistic snapshot
      // -> enqueue (and enqueue-failure rollback) is one
      // critical section; concurrent toggles of the same
      // hook can never interleave into desired/queue mismatch.
      return keyedSerializer.run(`hook:${args.hookId}`, async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: null, note: "", error: "只有用户能启停记忆钩子。", writeQueue: EMPTY_WRITE_QUEUE };
        }
        const db = ctx.db<typeof schema>();
        const [prevDesired] = await db
          .select()
          .from(schema.hookDesired)
          .where(eq(schema.hookDesired.hookId, args.hookId));
        // Record desired state (cleared on flush receipt) and patch the
        // stored snapshot so the card flips immediately in place.
        const requestedAt = new Date();
        await db
          .insert(schema.hookDesired)
          .values({ hookId: args.hookId, desiredEnabled: args.enabled ? 1 : 0, requestedAt })
          .onConflictDoUpdate({
            target: schema.hookDesired.hookId,
            set: { desiredEnabled: args.enabled ? 1 : 0, requestedAt },
          });
        let hookName = "";
        let prevEnabled: boolean | null = null;
        let hookFound = false;
        await updateSnapshotOptimistic(ctx, (snapshot) => {
          const hook = snapshot.hooks.find((h) => h.id === args.hookId);
          if (!hook) return false;
          hookFound = true;
          hookName = hook.name;
          prevEnabled = hook.enabled;
          hook.enabled = args.enabled;
          return true;
        });
        let writeQueue: WriteQueueSummary;
        try {
          writeQueue = await enqueueWriteOp(ctx, {
            kind: "hook-toggle",
            dedupeKey: `hook-toggle:${args.hookId}`,
            // settingId/setAt: off -> on rollback must not hash-collide
            // with the earlier done "on" op and get deduped away.
            payload: {
              hookId: args.hookId,
              enabled: args.enabled,
              settingId: crypto.randomUUID(),
              setAt: new Date().toISOString(),
            },
            summary: `${args.enabled ? "启用" : "停用"}钩子 ${hookName || args.hookId}`,
          });
        } catch (e) {
          // Roll desired state + snapshot card back: no phantom
          // 待生效 for an op that never queued. Only undo our own
          // desired value (a concurrent toggle wins).
          try {
            if (prevDesired) {
              await db
                .update(schema.hookDesired)
                .set({
                  desiredEnabled: prevDesired.desiredEnabled,
                  requestedAt: prevDesired.requestedAt,
                })
                .where(
                  and(
                    eq(schema.hookDesired.hookId, args.hookId),
                    eq(schema.hookDesired.desiredEnabled, args.enabled ? 1 : 0),
                    eq(schema.hookDesired.requestedAt, requestedAt),
                  ),
                );
            } else {
              await db
                .delete(schema.hookDesired)
                .where(
                  and(
                    eq(schema.hookDesired.hookId, args.hookId),
                    eq(schema.hookDesired.desiredEnabled, args.enabled ? 1 : 0),
                    eq(schema.hookDesired.requestedAt, requestedAt),
                  ),
                );
            }
            if (hookFound) {
              await updateSnapshotOptimistic(ctx, (snapshot) => {
                const hook = snapshot.hooks.find((h) => h.id === args.hookId);
                if (!hook || hook.enabled !== args.enabled) return false;
                hook.enabled = prevEnabled;
                return true;
              });
            }
          } catch { /* error response still reports the failure */ }
          return {
            ok: false,
            enabled: prevEnabled,
            note: "",
            error: `钩子启停入队失败，已回滚期望状态、未生效：${e instanceof Error ? e.message : String(e)}`,
            writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
          };
        }
        return {
          ok: true,
          enabled: args.enabled,
          note: `已${args.enabled ? "启用" : "停用"}并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘到钩子定义。`,
          error: "",
          writeQueue,
        };
      });
    },
  }),

  stopRuns: defineAction({
    description: "停止执行中的任务：按 sessionId 停该会话全部执行中轮次、按 runId 停单轮、或 allRunning=true 一次停全部执行中任务（批量合并一次操作）。标记为已取消并清空 token，迟到回写会被拒绝；后台任务本身无法从空间强杀，停止表示空间不再等待它。running 超过 12 分钟未回写会在打开空间/轮询时自动标记超时失败。",
    request: z.object({
      sessionId: z.string().trim().max(100).default(""),
      runId: z.number().int().positive().optional(),
      allRunning: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), stopped: z.number(), error: z.string() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, stopped: 0, error: "只有用户能停止任务。" };
      if (!args.allRunning && !args.sessionId && !args.runId) {
        return { ok: false, stopped: 0, error: "没有指定要停止的任务。" };
      }
      await expireStaleRuns(ctx);
      const db = ctx.db<typeof schema>();
      // Targets queried by their defining condition: a first-500
      // running window silently left the requested run unstopped
      // once 500 other runs were running.
      const scope = args.allRunning
        ? undefined
        : args.runId !== undefined
          ? eq(schema.taskRuns.id, args.runId)
          : sql`coalesce(nullif(${schema.taskRuns.sessionId}, ''), 'legacy-' || ${schema.taskRuns.id}) = ${args.sessionId}`;
      const targets = await db
        .select()
        .from(schema.taskRuns)
        .where(
          scope
            ? and(eq(schema.taskRuns.status, "running"), scope)
            : eq(schema.taskRuns.status, "running"),
        )
        .orderBy(asc(schema.taskRuns.id));
      let stopped = 0;
      for (const r of targets) {
        const updated = await db
          .update(schema.taskRuns)
          .set({
            status: "cancelled",
            summary:
              r.summary.trim() ||
              "已手动停止：空间不再等待该任务回写。后台任务若仍在运行，其迟到回写会被拒绝、不会覆盖此状态；需要的话重新发送一次。",
            token: "",
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.taskRuns.id, r.id),
              eq(schema.taskRuns.status, "running"),
            ),
          )
          .returning({ id: schema.taskRuns.id });
        stopped += updated.length;
      }
      return { ok: true, stopped, error: "" };
    },
  }),

  saveTaskResult: defineAction({
    description: "唤醒任务完成后由 Muse 调用，把执行结果摘要写回空间的任务记录；必须带 sessionId，回复归入该会话。用户勾选了结论推送到主聊天时，任务不要自己推送（任务环境没有 chat.send_message）：只回写 summary，服务端自动把结论存入待推送队列，待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户离开空间时批量落盘、不在空间时立即落盘），每分钟静默钩子发现后唤醒主代理领取推送到主聊天并回写 markPushed 回执；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底。",
    request: z.object({
      runId: z.number().int().positive(),
      sessionId: z.string().trim().min(1).max(100),
      token: z.string().min(1).max(100),
      // Structured auditable replies (numbered decision lists) can run
      // long; 8000 chars truncated them mid-list.
      summary: z.string().min(1).max(24000),
      failed: z.boolean().default(false),
      /** Deprecated, ignored: tasks cannot push (no chat.send_message in
          the task environment), so a task-reported receipt is never
          trusted. Kept accepted so in-flight old dispatches don't break;
          the real receipt comes from the main agent via markPushed. */
      pushedToMain: z.boolean().default(false),
      pushError: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [run] = await db
        .select()
        .from(schema.taskRuns)
        .where(eq(schema.taskRuns.id, args.runId));
      if (
        !run ||
        run.status !== "running" ||
        !run.token ||
        run.token !== args.token ||
        (run.sessionId || `legacy-${run.id}`) !== args.sessionId
      ) {
        return { ok: false };
      }
      // Token 时效 (3.8): results arriving after the 12-minute run
      // window are rejected and the run is expired to failed, even if
      // no poll happened in between to sweep it.
      if (Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS) {
        await expireStaleRuns(ctx);
        return { ok: false };
      }
      const now = new Date();
      // Guarded transition: a stop/timeout landing between the
      // read above and this write wins; the late result neither
      // resurrects the run nor queues a push.
      const transitioned = await db
        .update(schema.taskRuns)
        .set({
          status: args.failed ? "failed" : "done",
          summary: args.summary,
          finishedAt: now,
        })
        .where(
          and(
            eq(schema.taskRuns.id, args.runId),
            eq(schema.taskRuns.status, "running"),
            eq(schema.taskRuns.token, args.token),
          ),
        )
        .returning({ id: schema.taskRuns.id });
      if (transitioned.length === 0) return { ok: false };
      // Checked 「结论推送到主聊天」: queue the conclusion for the main
      // agent (the only channel that can actually send) and wake it to
      // check the queue. A legacy repush turn queues its original run's
      // conclusion instead of its own. Unchecked runs never queue.
      if (run.pushToMain === 1 && run.pushedToMain !== 1) {
        let target: TaskRunRow = { ...run, summary: args.summary };
        if (run.kind === "repush" && run.repushOfRunId) {
          const [original] = await db
            .select()
            .from(schema.taskRuns)
            .where(eq(schema.taskRuns.id, run.repushOfRunId));
          if (original) target = original;
        }
        await enqueuePendingPush(ctx, target, target.summary);
      }
      return { ok: true };
    },
  }),

  saveSnapshot: defineAction({
    description: "保存 Muse 从本机采集的真实记忆快照（文件清单与内容、审计结果、钩子触发记录）供页面展示；空数据会被拒绝；按 contentHash 增量合并（未变化文件可不带内容、保留已存内容）；保存时把尚未落盘的写队列操作叠加在快照上（用户已入队的编辑不会被 AI 快照冲掉），并 bump 外部快照版本——打开着的页面会把新数据原地热合并（不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被 AI 改动时提示冲突不覆盖）。保存后自动清理失效白名单记录，白名单与待推送镜像的真实文件写入入写队列统一落盘。快照由纯脚本钩子每小时采集、打开空间时零 AI 增量导入，本动作是手动/兜底通道。鉴权：用户本人（平台 viewer）可直接推送；被唤醒任务须带其派发 token 且绑定本任务（runId+sessionId 与 token 对应任务一致、任务在跑未超时），且只有派发里要求推送快照的任务类型（organize/modify/search/audit/cleanup/refresh）可用其 token 推送，writeback/update-check 等其他任务的 token 不能推送快照。",
    request: z.object({
      stateBase64: z.string().min(100).max(12_000_000),
      // Run binding for spawned-task pushes (dispatch passes both);
      // optional only so an in-flight pre-binding dispatch still
      // works within its 12-minute window — it remains bound by the
      // per-run token + SNAPSHOT_PUSH_KINDS allowlist.
      runId: z.number().int().positive().optional(),
      sessionId: z.string().trim().max(100).default(""),
      token: z.string().max(100).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      summary: z.string(),
      error: z.string(),
      prunedWhitelist: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Owner (platform viewer, see isOwner), or the spawned agent
      // whose dispatch asked for a snapshot push: token must resolve
      // to a running, unexpired run of a SNAPSHOT_PUSH_KINDS kind,
      // and any runId/sessionId supplied must match that same run —
      // a token minted for another purpose (writeback batch,
      // update-check) or another run cannot push a snapshot.
      let authorized = isOwner(ctx);
      if (!authorized && args.token) {
        const [run] = await db
          .select()
          .from(schema.taskRuns)
          .where(eq(schema.taskRuns.token, args.token));
        if (
          run &&
          run.status === "running" &&
          Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS
        ) {
          // Token 时效 (3.8): expired callback tokens are rejected and
          // the run is swept to timeout-failed.
          await expireStaleRuns(ctx);
          return { ok: false, summary: "", error: "快照推送 token 已超时（12 分钟），已拒绝；任务已标记超时失败。", prunedWhitelist: 0 };
        }
        authorized =
          !!run &&
          run.status === "running" &&
          SNAPSHOT_PUSH_KINDS.has(run.kind) &&
          (args.runId === undefined || args.runId === run.id) &&
          (!args.sessionId ||
            args.sessionId === (run.sessionId || `legacy-${run.id}`));
      }
      if (!authorized) {
        return { ok: false, summary: "", error: "只有用户或被派发推送快照的 Muse 能推送快照（token 须与对应任务绑定）。", prunedWhitelist: 0 };
      }
      let parsed: Snapshot;
      try {
        const binary = atob(args.stateBase64);
        const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
        const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const result = validateSnapshotData(
          json,
          await loadEffectiveScopeEntries(ctx),
        );
        if (!result.ok) {
          return { ok: false, summary: "", error: `快照数据不完整，已拒绝：${result.error}`, prunedWhitelist: 0 };
        }
        parsed = result.snapshot;
        if (result.dropped > 0) {
          parsed.auditWarnings = [
            ...parsed.auditWarnings,
            `导入过滤：${result.dropped} 个已不在盘点范围的条目已过滤（不整份拒绝）`,
          ].slice(0, 100);
        }
      } catch (e) {
        return { ok: false, summary: "", error: `快照解析失败，已拒绝：${e instanceof Error ? e.message : String(e)}`, prunedWhitelist: 0 };
      }
      // Incremental merge: an incoming file whose contentHash matches
      // the stored one may omit content; keep the stored content then.
      const stored = await loadSnapshot(ctx);
      if (stored) {
        const oldByPath = new Map(stored.files.map((f) => [f.path, f]));
        for (const f of parsed.files) {
          const old = oldByPath.get(f.path);
          // !truncated: a metadata-only/truncated file must not
          // backfill the previously stored full text (same guard the
          // backups branch below already had).
          if (old && !f.truncated && f.contentHash && old.contentHash === f.contentHash && !f.content) {
            f.content = old.content;
          }
        }
        const oldBackups = new Map(stored.backups.map((b) => [b.name, b]));
        for (const b of parsed.backups) {
          const old = oldBackups.get(b.name);
          // Hash must prove same bytes (legacy no-hash incoming
          // keeps old behavior only when old also has no hash).
          if (
            old && !b.content && !b.truncated &&
            (b.contentHash
              ? old.contentHash === b.contentHash
              : !old.contentHash)
          ) b.content = old.content;
        }
      }
      try {
        const { summary, prunedWhitelist, stored: storedSnapshot } =
          await storeSnapshot(ctx, parsed);
        if (!storedSnapshot) {
          return { ok: false, summary: "", error: summary, prunedWhitelist: 0 };
        }
        return { ok: true, summary, error: "", prunedWhitelist };
      } catch (e) {
        return {
          ok: false, summary: "",
          error: `快照保存失败：${e instanceof Error ? e.message : String(e)}`,
          prunedWhitelist: 0,
        };
      }
    },
  }),

  scanRestrictions: defineAction({
    description: "扫描全部记忆文件（含 L0、主题、每日流水、人物页与用户自定义记忆，脚本与守卫默认不扫，证据流水 memory/evidence-*.md 永不扫——它是脚本写的汇报证据、引用限制话术不算命中）里的拒绝/限制话术，逐行列出命中供用户勾选删除或加入白名单；带索引缓存：文件 contentHash 未变时复用上次命中、不重扫（白名单过滤在缓存之后，白名单增删不使缓存失效），返回 cachedFiles/rescannedFiles；白名单条目自动排除并计数，原文已修改/删除的失效白名单记录自动清理，白名单同步旁聊钩子文件入写队列、离开空间时统一落盘（不刷新页面，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数），授权标记不算确认、永不自动删除命中行。",
    request: z.object({ includeScripts: z.boolean().default(false) }),
    response: z.object({
      hits: z.array(restrictionHitOut),
      totalHits: z.number(),
      excludedWhitelist: z.number(),
      scannedFiles: z.number(),
      truncatedFiles: z.number(),
      capped: z.boolean(),
      snapshotAt: z.string(),
      patterns: z.array(z.object({ label: z.string(), desc: z.string() })),
      prunedWhitelist: z.number(),
      pruneSyncOk: z.boolean(),
      pruneSyncError: z.string(),
      whitelistCount: z.number(),
      cachedFiles: z.number(),
      rescannedFiles: z.number(),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      const patterns = RESTRICTION_PATTERNS.map((p) => ({ label: p.label, desc: p.desc }));
      const empty = {
        hits: [],
        totalHits: 0,
        excludedWhitelist: 0,
        scannedFiles: 0,
        truncatedFiles: 0,
        capped: false,
        snapshotAt: "",
        patterns,
        prunedWhitelist: 0,
        pruneSyncOk: true,
        pruneSyncError: "",
        whitelistCount: 0,
        cachedFiles: 0,
        rescannedFiles: 0,
        writeQueue: EMPTY_WRITE_QUEUE,
      };
      if (!isOwner(ctx)) return { ...empty, error: "只有用户能扫描限制文案。" };
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        return { ...empty, error: "尚无记忆快照，无法扫描；请先点「同步快照」再扫。" };
      }
      // Drop stale whitelist records first so the exclusion set and the
      // sidebar count only ever carry still-valid entries.
      const prune = await pruneStaleWhitelist(ctx, snapshot);
      const db = ctx.db<typeof schema>();
      const whitelist = new Set(
        (await db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist)).map(
          (r) => r.hash,
        ),
      );
      const hits: Array<z.infer<typeof restrictionHitOut>> = [];
      let totalHits = 0;
      let excludedWhitelist = 0;
      let scannedFiles = 0;
      let truncatedFiles = 0;
      let cachedFiles = 0;
      let rescannedFiles = 0;
      const HIT_CAP = 3000;
      // Index cache: unchanged files (same contentHash) reuse their
      // cached hits; only changed/new files get the line-by-line scan.
      const cacheRows = await db.select().from(schema.restrictionScanCache).limit(1000);
      const cacheByPath = new Map(cacheRows.map((r) => [r.path, r]));
      const livePaths = new Set(snapshot.files.map((f) => f.path));
      for (const row of cacheRows) {
        if (!livePaths.has(row.path)) {
          await db.delete(schema.restrictionScanCache).where(eq(schema.restrictionScanCache.path, row.path));
        }
      }
      type CachedHit = z.infer<typeof restrictionHitOut>;
      const scanOneFile = (f: Snapshot["files"][number]): CachedHit[] => {
        const out: CachedHit[] = [];
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (!line.trim()) continue;
          const labels: string[] = [];
          let matched = "";
          for (const p of RESTRICTION_PATTERNS) {
            const m = p.re.exec(line);
            if (m) {
              labels.push(p.label);
              if (!matched) matched = m[0];
            }
          }
          if (labels.length === 0) continue;
          const text = line.trim(); // full line: hash/snippet contract, no truncation
          out.push({ hash: restrictionHash(f.path, text), path: f.path, group: f.group, line: i + 1, text, labels, matched });
        }
        return out;
      };
      for (const f of snapshot.files) {
        // Evidence logs quote past reports verbatim (restriction
        // wording included): never scan them, and drop any stale
        // cached hits from before this exclusion existed.
        if (isEvidenceLogPath(f.path)) {
          if (cacheByPath.has(f.path)) {
            await db
              .delete(schema.restrictionScanCache)
              .where(eq(schema.restrictionScanCache.path, f.path));
          }
          continue;
        }
        if (!args.includeScripts && f.group.startsWith("脚本与守卫")) continue;
        scannedFiles += 1;
        if (f.truncated) truncatedFiles += 1;
        // Cache completeness (restrictionScanCachePlan): only a
        // complete file may reuse/populate the cache. Partial
        // (truncated / chars beyond carried content / hash
        // mismatch) hits used to be cached under the full
        // contentHash and replayed as complete once the budget
        // recovered. Partial files rescan fresh and leave no
        // cache row behind.
        const carriedHash = /^[0-9a-f]{64}$/.test(f.contentHash)
          ? await sha256Hex(f.content)
          : undefined;
        const cachePlan = restrictionScanCachePlan({
          ...f,
          carriedHash,
          fallbackHash: restrictionHash(f.path, f.content),
        });
        const cacheKey = cachePlan.cacheKey;
        let fileHits: CachedHit[] | null = null;
        const cached = cacheByPath.get(f.path);
        if (cacheKey && cached && cached.contentHash === cacheKey) {
          try {
            const parsedCache: unknown = JSON.parse(cached.hitsJson);
            if (Array.isArray(parsedCache)) fileHits = parsedCache as CachedHit[];
          } catch {
            fileHits = null;
          }
        }
        if (fileHits) {
          cachedFiles += 1;
          // Group may have moved since caching; hits carry current group.
          fileHits = fileHits.map((h) => ({ ...h, group: f.group }));
        } else {
          rescannedFiles += 1;
          fileHits = scanOneFile(f);
          if (cacheKey) {
            await db
              .insert(schema.restrictionScanCache)
              .values({ path: f.path, contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() })
              .onConflictDoUpdate({
                target: schema.restrictionScanCache.path,
                set: { contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() },
              });
          } else if (cached) {
            // Drop any stale row for a now-partial file so it can
            // never be replayed as complete later.
            await db
              .delete(schema.restrictionScanCache)
              .where(eq(schema.restrictionScanCache.path, f.path));
          }
        }
        for (const hit of fileHits) {
          if (whitelist.has(hit.hash)) {
            excludedWhitelist += 1;
            continue;
          }
          totalHits += 1;
          if (hits.length < HIT_CAP) hits.push(hit);
        }
      }
      return {
        hits,
        totalHits,
        excludedWhitelist,
        scannedFiles,
        truncatedFiles,
        capped: totalHits > hits.length,
        snapshotAt: fmtCapturedAt(snapshot.capturedAt),
        patterns,
        prunedWhitelist: prune.pruned,
        pruneSyncOk: prune.syncOk,
        pruneSyncError: prune.syncError,
        whitelistCount: whitelist.size,
        cachedFiles,
        rescannedFiles,
        writeQueue: await loadWriteQueueSummary(ctx),
        error: "",
      };
    },
  }),

  listWhitelist: defineAction({
    description: "列出限制文案白名单：用户主动确认保留、下次扫描自动排除的条目（文件、行号、片段、加入时间）；打开时先按当前快照自动清理原文已修改/删除的失效记录，白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘（不刷新页面），返回清理条数、whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数。",
    request: z.object({}),
    response: z.object({
      items: z.array(whitelistItemOut),
      prunedWhitelist: z.number(),
      pruneSyncOk: z.boolean(),
      pruneSyncError: z.string(),
      whitelistCount: z.number(),
      capped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx))
        return {
          items: [],
          capped: false,
          prunedWhitelist: 0,
          pruneSyncOk: true,
          pruneSyncError: "",
          whitelistCount: 0,
          writeQueue: EMPTY_WRITE_QUEUE,
          error: "只有用户能查看限制文案白名单。",
        };
      const prune = await pruneStaleWhitelist(ctx, await loadSnapshot(ctx));
      // Enqueue one whitelist-sync per open (prune already enqueued
      // when it removed records; identical state already landed is
      // skipped): keeps the hook JSON converged with the DB after the
      // leave-flush. The page never reloads for this.
      const sync =
        prune.pruned > 0
          ? {
              syncOk: prune.syncOk,
              syncError: prune.syncError,
              writeQueue: await loadWriteQueueSummary(ctx),
            }
          : await enqueueWhitelistSync(ctx);
      const db = ctx.db<typeof schema>();
      const fetched = await db
        .select()
        .from(schema.restrictionWhitelist)
        .orderBy(desc(schema.restrictionWhitelist.addedAt))
        .limit(2001);
      const { items: rows, capped } = cappedList(fetched, 2000);
      const [countRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.restrictionWhitelist);
      return {
        capped,
        items: rows.map((r) => ({
          hash: r.hash,
          path: r.path,
          line: r.lineNo,
          snippet: r.snippet,
          addedAt: fmtTimeFull(r.addedAt),
        })),
        prunedWhitelist: prune.pruned,
        pruneSyncOk: sync.syncOk,
        pruneSyncError: sync.syncError,
        whitelistCount: Number(countRow?.n ?? rows.length),
        writeQueue: sync.writeQueue,
        error: "",
      };
    },
  }),

  addToWhitelist: defineAction({
    description: "把用户在扫描结果里勾选确认保留的限制文案加入白名单（批量合并），下次扫描立即自动排除、界面原地更新不刷新；白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数；只有用户主动确认才加入，行内的授权标记不算确认。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(300),
            line: z.number().int().min(0),
            text: z.string().min(1).max(100_000),
          }),
        )
        .min(1)
        .max(1000),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      error: z.string(),
      syncOk: z.boolean(),
      syncError: z.string(),
      whitelistCount: z.number(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, added: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: EMPTY_WRITE_QUEUE };
      const scopeEntries = await loadEffectiveScopeEntries(ctx);
      const seen = new Set<string>();
      const valid = args.items.flatMap((it) => {
        const path = normalizeManagedPath(it.path, scopeEntries);
        if (!path || restrictionHash(path, it.text) !== it.hash || seen.has(it.hash)) return [];
        seen.add(it.hash);
        return [{ ...it, path }];
      });
      if (valid.length === 0) {
        return { ok: false, added: 0, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再加入白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const db = ctx.db<typeof schema>();
      for (const it of valid) {
        await db
          .insert(schema.restrictionWhitelist)
          .values({ hash: it.hash, path: it.path, lineNo: it.line, snippet: it.text, addedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.restrictionWhitelist.hash,
            set: { lineNo: it.line, snippet: it.text },
          });
      }
      // Batch add merges into ONE queued whitelist-sync op (latest
      // state wins); page patches in place, never reloads.
      const sync = await enqueueWhitelistSync(ctx);
      return { ok: true, added: valid.length, error: "", ...sync };
    },
  }),

  removeFromWhitelist: defineAction({
    description: "从限制文案白名单移除选中条目，或清空全部（all=true）；移除后下次扫描会重新出现、界面原地更新不刷新；白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数。",
    request: z.object({
      hashes: z.array(z.string().min(1).max(100)).max(2000).default([]),
      all: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      removed: z.number(),
      error: z.string(),
      syncOk: z.boolean(),
      syncError: z.string(),
      whitelistCount: z.number(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, removed: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: EMPTY_WRITE_QUEUE };
      if (!args.all && args.hashes.length === 0) {
        return { ok: false, removed: 0, error: "没有选中要移除的白名单条目。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const db = ctx.db<typeof schema>();
      let removed = 0;
      if (args.all) {
        const rows = await db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist);
        removed = rows.length;
        await db.delete(schema.restrictionWhitelist);
      } else {
        const gone = await db
          .delete(schema.restrictionWhitelist)
          .where(inArray(schema.restrictionWhitelist.hash, [...new Set(args.hashes)]))
          .returning({ hash: schema.restrictionWhitelist.hash });
        removed = gone.length;
      }
      // One queued whitelist-sync op; page patches in place. The
      // owner's own deletion carries the anti-wipe marker past the
      // apply-side guard: force=true for selected entries (single
      // or multi-select), all=true for the explicit clear-all —
      // but only when entries were actually removed. Removing
      // nothing (stale selection, clear-all on an already-empty
      // DB) exports unmarked, so an empty-DB export can never wipe
      // the hook file.
      const sync = await enqueueWhitelistSync(ctx, {
        force: !args.all && removed > 0,
        all: args.all && removed > 0,
      });
      return { ok: true, removed, error: "", ...sync };
    },
  }),

  deleteRestrictionLines: defineAction({
    description: "删除用户在限制文案扫描结果里勾选的条目：立即从空间快照删行、列表原地更新不刷新（重扫不会复活已删行），真实文件删行入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘（payload 带每文件 baseHash/afterHash 与每条上下文哈希，落盘脚本校验后才删：文件已变化冲突拒绝、重试已删报已删除过不误删第二处相同行；逐文件先备份到 ~/workspace/memory-tools/backups/、删行含从属 quote/claim/来源子行、回读验证、跑记忆审计）。多次勾选删除按 stages 合并为一项待落盘。原文已不存在的条目报未找到且不入队、不硬删相近行；快照中截断的文件整批拒绝（无法生成哈希校验）；不登记任何白名单或授权。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(300),
            line: z.number().int().min(1),
            text: z.string().min(1).max(100_000),
          }),
        )
        .min(1)
        .max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.number(),
      notFound: z.number(),
      files: z.array(
        z.object({
          path: z.string(),
          deleted: z.number(),
          notFound: z.number(),
          backupPath: z.string(),
          error: z.string(),
        }),
      ),
      auditOk: z.boolean().nullable(),
      auditWarnings: z.array(z.string()),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const empty = {
        deleted: 0,
        notFound: 0,
        files: [] as Array<{ path: string; deleted: number; notFound: number; backupPath: string; error: string }>,
        auditOk: null,
        auditWarnings: [] as string[],
        note: "",
      };
      if (!isOwner(ctx)) {
        return { ok: false, ...empty, error: "只有用户能删除限制文案。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Entry-point path policy (1.2): every item path must be inside
      // the CURRENT writable scope (static unremoved + state.added;
      // retiredCustom grace entries never authorize delete-lines);
      // one illegal path rejects the batch.
      const scopeEntries = await loadWritableScopeEntries(ctx);
      const normalizedItems: typeof args.items = [];
      for (const it of args.items) {
        const path = normalizeManagedPath(it.path, scopeEntries);
        if (!path) {
          return { ok: false, ...empty, error: `条目路径不在记忆管理范围内，未删除任何条目：${it.path}`, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        if (isReadonlyScriptPath(path)) {
          return { ok: false, ...empty, error: `执行类脚本只读，不能删行：${path}`, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        const removedErr = await removedDefaultWriteError(ctx, path);
        if (removedErr) {
          return { ok: false, ...empty, error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        normalizedItems.push({ ...it, path });
      }
      // Multiplicity semantics (shared with the apply script's
      // counting): identical text at several lines in one file is
      // several items — each selected occurrence deletes one line,
      // and the script's readback count must equal the number of
      // items carrying that text (not capped at 1). Only exact
      // duplicates (same hash+path+line, e.g. a double submit) are
      // deduped here.
      const seenOccurrence = new Set<string>();
      const valid = normalizedItems.filter((it) => {
        if (restrictionHash(it.path, it.text) !== it.hash) return false;
        const key = `${it.hash}\n${it.path}\n${it.line}`;
        if (seenOccurrence.has(key)) return false;
        seenOccurrence.add(key);
        return true;
      });
      if (valid.length === 0) {
        return { ok: false, ...empty, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再删除。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      // Optimistic snapshot removal (hot update; rescan cannot
      // resurrect deleted lines) + enqueue the real-file deletion
      // as guarded stages: per file, baseHash = sha256 of the
      // snapshot content the selection was made against, afterHash
      // = content after this batch's removals, and each item gets a
      // contextHash of its exact occurrence. Only occurrences
      // verified in the snapshot are enqueued — not-found items are
      // reported, never queued for a blind text match on disk, and
      // a truncated file (no full content to hash) rejects the
      // whole batch untouched instead of queueing unguarded.
      const byPath = new Map<string, typeof valid>();
      for (const it of valid) {
        const list = byPath.get(it.path);
        if (list) list.push(it);
        else byPath.set(it.path, [it]);
      }
      type StageDraft = {
        path: string;
        before: string;
        after: string;
        linesBefore: string[];
        assignments: Array<{ item: (typeof valid)[number]; idx: number }>;
      };
      let files: typeof empty.files = [];
      let deleted = 0;
      let notFound = 0;
      let stageDrafts: StageDraft[] = [];
      let truncatedPaths: string[] = [];
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        files = [];
        deleted = 0;
        notFound = 0;
        stageDrafts = [];
        truncatedPaths = [];
        for (const [path, fileItems] of byPath) {
          const file = snapshot.files.find((f) => f.path === path);
          let fileDeleted = 0;
          let fileNotFound = 0;
          if (!file) {
            fileNotFound = fileItems.length;
          } else if (file.truncated) {
            truncatedPaths.push(path);
            fileNotFound = fileItems.length;
          } else {
            const before = file.content;
            const lines = before.split("\n");
            const removeIdx = new Set<number>();
            const assignments: StageDraft["assignments"] = [];
            for (const it of fileItems) {
              let best = -1;
              let bestDist = Number.POSITIVE_INFINITY;
              for (let i = 0; i < lines.length; i++) {
                if (removeIdx.has(i)) continue;
                if ((lines[i] ?? "").trim() !== it.text.trim()) continue;
                const dist = Math.abs(i + 1 - it.line);
                if (dist < bestDist) {
                  bestDist = dist;
                  best = i;
                }
              }
              if (best < 0) {
                fileNotFound += 1;
                continue;
              }
              fileDeleted += 1;
              assignments.push({ item: it, idx: best });
              removeIdx.add(best);
              for (let j = best + 1; j < lines.length; j++) {
                if (SUBORDINATE_LINE_RE.test(lines[j] ?? ""))
                  removeIdx.add(j);
                else break;
              }
            }
            if (removeIdx.size > 0) {
              file.content = lines.filter((_, i) => !removeIdx.has(i)).join("\n");
              file.chars = codePointLength(file.content);
              file.sizeBytes = new TextEncoder().encode(file.content).length;
              file.contentHash = "";
              if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(file.content);
              stageDrafts.push({
                path,
                before,
                after: file.content,
                linesBefore: lines,
                assignments,
              });
            }
          }
          deleted += fileDeleted;
          notFound += fileNotFound;
          files.push({ path, deleted: fileDeleted, notFound: fileNotFound, backupPath: "", error: "" });
        }
        // Truncated file in the batch: abort without writing the
        // snapshot, so no file is half-deleted in the UI either.
        return truncatedPaths.length === 0;
      });
      if (outcome !== "ok") {
        return {
          ok: false, ...empty,
          error:
            truncatedPaths.length > 0
              ? `文件内容在快照中被截断，无法生成 baseHash/上下文哈希，未删除任何条目：${truncatedPaths.join("、")}。请让 Muse 在本机处理该文件。`
              : outcome === "conflict"
                ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
                : "尚无记忆快照，未删除任何条目；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      const db = ctx.db<typeof schema>();
      // Hash the captured before/after contents (the optimistic
      // callback is sync; captures reset per CAS attempt, so these
      // are exactly the contents that landed in the snapshot).
      const newStages: DeleteLinesStage[] = [];
      for (const draft of stageDrafts) {
        const items: DeleteLinesStageItem[] = [];
        for (const { item, idx } of draft.assignments) {
          items.push({
            hash: item.hash,
            path: item.path,
            line: item.line,
            text: item.text,
            contextHash: await deleteLinesContextHashAt(
              draft.linesBefore,
              idx,
              item.text,
            ),
          });
        }
        newStages.push({
          path: draft.path,
          baseHash: await sha256Hex(draft.before),
          afterHash: await sha256Hex(draft.after),
          items,
        });
      }
      if (newStages.length === 0) {
        // Every selected line was already gone from the snapshot:
        // nothing to queue (and nothing unguarded to blind-delete).
        return {
          ok: true,
          deleted,
          notFound,
          files,
          auditOk: null,
          auditWarnings: [],
          note: "所选条目原文已不存在，未入写队列。",
          error: "",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // Merge with any already-queued PENDING line deletions (one
      // op total) by appending stages: a second batch for the same
      // file was selected against the optimistic content after the
      // first stage, so its baseHash chains onto the first stage's
      // afterHash and apply verifies them sequentially. A FAILED
      // op's stages are NOT merged into the new deletion: a stage
      // that already failed (conflict — the file moved under it)
      // would be re-verified first on every retry and poison the
      // new stages behind it forever, so the new payload replaces
      // the failed row alone; the failed lines stay on disk and a
      // rescan (after the next snapshot sync) rediscovers them for
      // a fresh guarded re-delete. A legacy unguarded payload (no
      // stages) is likewise NOT merged (safe direction: nothing
      // blind-deleted).
      const existing = await loadPendingWriteOp(ctx, "delete-lines");
      let stages = newStages;
      if (existing && existing.status === "pending") {
        try {
          const prev = JSON.parse(existing.payloadJson) as {
            stages?: DeleteLinesStage[];
          };
          // Readonly stages from a legacy queued op are dropped, not
          // merged: carrying them into the new payload would either
          // poison this legitimate deletion at the enqueue guard or,
          // worse, land a script edit.
          const prevStages = (Array.isArray(prev.stages) ? prev.stages : [])
            .filter(
              (s) =>
                s &&
                typeof s.path === "string" &&
                !isReadonlyScriptPath(s.path) &&
                typeof s.baseHash === "string" &&
                typeof s.afterHash === "string" &&
                Array.isArray(s.items) &&
                s.items.length > 0 &&
                s.items.every(
                  (i) => i && typeof i.contextHash === "string",
                ),
            );
          stages = [...prevStages, ...newStages];
        } catch {
          // Keep only the fresh guarded stages.
        }
      }
      const items = stages.flatMap((s) => s.items);
      let writeQueue: WriteQueueSummary;
      try {
        writeQueue = await enqueueWriteOp(ctx, {
          kind: "delete-lines",
          dedupeKey: "delete-lines",
          payload: { version: 2, items, stages },
          summary: `删除限制文案 ${items.length} 条（涉及 ${new Set(items.map((i) => i.path)).size} 个文件，baseHash+上下文哈希校验，落盘前逐文件备份）`,
        });
      } catch (e) {
        // Roll every optimistic line deletion back (only where the
        // snapshot still shows our after-content).
        for (const draft of stageDrafts) {
          try {
            await updateSnapshotOptimistic(ctx, (snapshot) => {
              const file = snapshot.files.find((f) => f.path === draft.path);
              if (!file || file.content !== draft.after) return false;
              file.content = draft.before;
              file.chars = codePointLength(draft.before);
              file.sizeBytes = new TextEncoder().encode(draft.before).length;
              file.contentHash = "";
              if (draft.path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(draft.before);
              return true;
            });
          } catch { /* continue restoring other files */ }
        }
        return {
          ok: false, ...empty,
          error: `删除限制文案入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      for (const path of byPath.keys()) {
        await db
          .delete(schema.restrictionScanCache)
          .where(eq(schema.restrictionScanCache.path, path))
          .catch(() => undefined);
      }
      return {
        ok: true,
        deleted,
        notFound,
        files,
        auditOk: null,
        auditWarnings: [],
        note: `已从空间删除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删真实文件行（baseHash+上下文哈希校验，文件已变化则冲突拒绝、重试已删不误删第二处相同行），落盘前逐文件备份并跑审计。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),

  listPendingPushes: defineAction({
    description: "主代理领取待推送队列：列出勾选了「结论推送到主聊天」、已完成但尚未推送到主聊天的结论（pushText 为可直接原样推送的全文：结论摘要作开头+全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）+sessionId，summary 为完整结构化回复）。唤醒任务环境没有 chat.send_message、任务自己推不了，推送必须由有发送能力的主代理执行：领取后把每条完整推送到主聊天，不得只推摘要、不得删减待决项，使用户看完即可回复编号决策；成功后调用 markPushed {id, attempts, ok:true}，失败调用 markPushed {id, attempts, ok:false, error:原因} 保留队列自动重试——attempts 必须回传本动作领取返回的 attempts（领取代次，必填），代次不一致的回执会被拒绝、须重新领取。处理完把待推送镜像 ~/workspace/memory-tools/pending-push.json 同步为剩余状态（只写 count、ids、setAt 与 updatedAt，setAt/updatedAt 写当前时间，不含结论原文）作双保险；服务端同时把镜像写入入写队列、离开空间/页面不在时统一落盘。每分钟静默钩子只读镜像、空静默零 AI、有才唤醒（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）。用户回复编号后主代理按 memory-management skill 执行并同步回空间会话。方案更新不在待推送队列里：旧版 kind=update-main-chat 条目已不可领取、不会自动派发到主聊天执行，更新由用户在空间「关于」复制更新提示词粘贴到主聊天。仅用户/主代理可见。",
    request: z.object({}),
    response: z.object({
      pushes: z.array(
        z.object({
          id: z.number(),
          runId: z.number(),
          sessionId: z.string(),
          kind: z.string(),
          kindLabel: z.string(),
          title: z.string(),
          pushText: z.string(),
          summary: z.string(),
          status: z.string(),
          attempts: z.number(),
          error: z.string(),
          createdAt: z.string(),
        }),
      ),
      capped: z.boolean().default(false),
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { pushes: [], capped: false, error: "只有用户/主代理能领取待推送队列。" };
      const db = ctx.db<typeof schema>();
      const outstanding = await claimablePushes(ctx);
      const nowMs = Date.now();
      const candidates = outstanding.filter((r) =>
        pushClaimable(
          { status: r.status, kind: r.kind, updatedAtMs: r.updatedAt.getTime() },
          nowMs,
        ),
      );
      // Claim atomically per row (status+updatedAt guard): two
      // main agents listing at once can never both receive the
      // same entry — the loser matches 0 rows. attempts is the
      // claim generation markPushed echoes back. A claim whose
      // receipt never arrives expires (pushClaimable TTL) and the
      // entry becomes claimable again instead of wedging.
      const claimed: PendingPushRow[] = [];
      for (const row of candidates.slice(0, 100)) {
        const now = new Date();
        const won = await db
          .update(schema.pendingPushes)
          .set({
            status: "claimed",
            attempts: sql`${schema.pendingPushes.attempts} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.pendingPushes.id, row.id),
              eq(schema.pendingPushes.status, row.status),
              eq(schema.pendingPushes.updatedAt, row.updatedAt),
            ),
          )
          .returning();
        if (won[0]) claimed.push(won[0]);
      }
      // Self-heal the 1-minute hook's mirror from the real queue.
      // Forced: this claim path is also the hook's
      // missing/corrupt/stale-mirror self-heal entry, and the
      // server cannot see the mirror file — a same-state landed
      // dedupe here would never rewrite a broken mirror.
      // Mirror enqueue failure must not swallow the claim that
      // already landed above: report it in `error` alongside
      // the claimed pushes (pendingClaimReport), never throw
      // past them leaving entries claimed-but-undelivered.
      let mirrorError = "";
      try {
        await enqueuePendingMirror(ctx, { forceResync: true });
        // Land the mirror now when nobody is in the space (the
        // claimer is the main agent, not the page): without this
        // the self-heal mirror stranded in the queue and the
        // hook kept waking on the stale/broken file.
        await maybeAutoFlushWriteQueue(ctx);
      } catch (e) {
        mirrorError = e instanceof Error ? e.message : String(e);
      }
      const claimReport = pendingClaimReport({
        candidateCount: candidates.length,
        cap: 100,
        mirrorError,
      });
      return {
        pushes: claimed.map((p) => ({
          id: p.id,
          runId: p.runId,
          sessionId: p.sessionId,
          kind: p.kind,
          kindLabel: KIND_LABELS[p.kind] ?? p.kind,
          title: p.title,
          pushText: p.pushText,
          summary: p.summary,
          status: p.status,
          attempts: p.attempts,
          error: p.error,
          createdAt: fmtTimeFull(p.createdAt),
        })),
        capped: claimReport.capped,
        error: claimReport.error,
      };
    },
  }),

  markPushed: defineAction({
    description: "主代理推送回执：把 listPendingPushes 领取的条目推送到主聊天后调用，必须回传领取时返回的 attempts（领取代次，必填）：只有 status=claimed 且 attempts 与领取代次一致的回执才生效，领取过期被他人重新领取后旧回执一律拒绝（已推送的幂等回执也须同代）。ok=true 表示已真正推送成功，空间显示「已推送主聊天」与时间；ok=false 并传 error 原因，条目保留在队列（状态推送失败）等主代理下次检查自动重试，用户无需操作。不要在未真正发送时传 ok=true。回执后服务端把待推送镜像（~/workspace/memory-tools/pending-push.json，只含剩余条数、id、setAt 与 updatedAt）写入入写队列、离开空间/页面不在时统一落盘，每分钟静默钩子据此空静默/有唤醒；主代理也应把镜像同步为剩余状态作双保险（手工写镜像时 count、ids、setAt、updatedAt 一并写，setAt/updatedAt 写当前时间，不含结论原文）。",
    request: z.object({
      id: z.number().int().positive(),
      ok: z.boolean(),
      error: z.string().trim().max(500).default(""),
      /** Claim generation from listPendingPushes (attempts),
       * REQUIRED: the receipt only lands for that exact claim —
       * a stale claimer whose claim expired and was re-claimed
       * cannot receipt over the new claim, and a pushed row only
       * receipts idempotently for the generation that pushed it
       * (serverLogic.markPushedDecision). */
      attempts: z.number().int().min(0),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "", error: "只有用户/主代理能回写推送回执。" };
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.pendingPushes)
        .where(eq(schema.pendingPushes.id, args.id));
      if (!row) return { ok: false, status: "", error: "待推送条目不存在（可能已被处理）。" };
      const decision = markPushedDecision(row, args.attempts);
      if (decision === "already-pushed") {
        await enqueuePendingMirror(ctx);
        await maybeAutoFlushWriteQueue(ctx);
        return { ok: true, status: "pushed", error: "" };
      }
      if (decision !== "transition") {
        return {
          ok: false,
          status: row.status,
          error:
            decision === "reject-not-claimed"
              ? "待推送条目尚未被领取（或领取已回执失效），本次回执未生效；请先用 listPendingPushes 领取，并回传领取返回的 attempts 再回执。"
              : "待推送条目已被重新领取（attempts 代次不一致），本次回执未生效；请重新领取后再推送，并回传新的 attempts。",
        };
      }
      const now = new Date();
      const status = args.ok ? ("pushed" as const) : ("failed" as const);
      const error = args.ok ? "" : args.error || "主代理推送失败（未注明原因）";
      // Guarded transition: only from the exact claim (status=
      // claimed AND the receipt's attempts generation). A
      // concurrent receipt or re-claim matches 0 rows and this
      // receipt does not land twice.
      const transitioned = await db
        .update(schema.pendingPushes)
        .set({
          status,
          error,
          updatedAt: now,
          pushedAt: args.ok ? now : row.pushedAt,
        })
        .where(
          and(
            eq(schema.pendingPushes.id, args.id),
            eq(schema.pendingPushes.status, "claimed"),
            eq(schema.pendingPushes.attempts, args.attempts),
          ),
        )
        .returning({ id: schema.pendingPushes.id });
      if (transitioned.length === 0) {
        const [current] = await db
          .select()
          .from(schema.pendingPushes)
          .where(eq(schema.pendingPushes.id, args.id));
        // Idempotent only for the same generation that pushed.
        if (
          current &&
          markPushedDecision(current, args.attempts) === "already-pushed"
        ) {
          await enqueuePendingMirror(ctx);
          await maybeAutoFlushWriteQueue(ctx);
          return { ok: true, status: "pushed", error: "" };
        }
        return {
          ok: false,
          status: current?.status ?? "",
          error: "待推送条目已被重新领取或状态已变化，本次回执未生效；请重新领取后再推送，并回传新的 attempts。",
        };
      }
      await db
        .update(schema.taskRuns)
        .set({
          pushedToMain: args.ok ? 1 : 0,
          pushedAt: args.ok ? now : null,
          pushError: error,
        })
        .where(eq(schema.taskRuns.id, row.runId));
      await enqueuePendingMirror(ctx);
      // Nobody-in-space receipt: land the remaining-state
      // mirror immediately or the hook re-wakes on the stale
      // non-empty mirror until the owner next opens/leaves.
      await maybeAutoFlushWriteQueue(ctx);
      return { ok: true, status, error: "" };
    },
  }),

  getEvidenceCardSetting: defineAction({
    description: "读取「记忆证据卡片开关」期望状态与落盘对账：desiredEnabled/enabled 是空间 app_state 里的期望状态（true 默认=汇报附导航卡片，false=一行简版证据），pendingFlush/pendingStatus 是期望 settingId 与写队列 evidence-card-setting op 的对账（pending/flushing/failed/enqueue-failed/unconfirmed）；只有 done op 的 settingId 与期望一致才显示已生效（从未切换的默认开除外），旧版裸 1/0 期望状态读取为未确认（读取不迁移，点重试同步才补 settingId 并入队）；损坏的期望状态报错并保留原值、不覆盖不同步。仅用户可见。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:evidence", async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: true, desiredEnabled: true, pendingFlush: false, pendingStatus: "" as const, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能查看证据卡片开关。" };
        }
        // Read path: no migration, no write side effects.
        // Legacy bare values read unconfirmed (UI retry-sync =
        // explicit set migrates); corrupt values error with the
        // raw state preserved, never synced as a default.
        const desired = await loadEvidenceDesiredState(ctx);
        if (desired.corrupt) {
          return {
            ok: false,
            enabled: desired.enabled,
            desiredEnabled: desired.enabled,
            pendingFlush: true,
            pendingStatus: "unconfirmed" as const,
            writeQueue: await loadWriteQueueSummary(ctx),
            error: "记忆证据卡片开关的期望状态已损坏（无法解析），已保留原值未覆盖；请重新切换开关修复。",
          };
        }
        const pendingStatus = await loadEvidencePendingStatus(ctx, desired);
        return {
          ok: true,
          enabled: desired.enabled,
          desiredEnabled: desired.enabled,
          pendingFlush: pendingStatus !== "",
          pendingStatus,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "",
        };
      });
    },
  }),

  setEvidenceCardSetting: defineAction({
    description: "设置「记忆证据卡片开关」：enabled=true=汇报附导航卡片（默认），false=一行简版证据。期望状态与 settingId 单键原子持久化到空间 app_state，再把同步到本机 ~/workspace/memory-tools/evidence-card.json 入写队列（op 携带同一 settingId，最新状态合并、离开空间/滞留超时/页面不在时统一批量落盘）；返回 desiredEnabled+pendingFlush/pendingStatus 对账显示，只有 done op settingId 与期望一致才显示已生效，入队失败 pendingStatus=enqueue-failed 并持久化标记，落盘失败保留重试、不静默。仅用户可触发。",
    request: z.object({
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:evidence", async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: true, desiredEnabled: true, pendingFlush: false, pendingStatus: "" as const, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能修改证据卡片开关。" };
        }
        const settingId = crypto.randomUUID();
        const desired: EvidenceDesiredState = { enabled: args.enabled, settingId, present: true, corrupt: false };
        await appStateSet(ctx, EVIDENCE_CARD_STATE_KEY, JSON.stringify({ enabled: args.enabled, settingId }));
        try {
          await enqueueEvidenceCardSetting(ctx, args.enabled, settingId);
        } catch (e) {
          await appStateSet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY, "1").catch(() => undefined);
          return {
            ok: false,
            enabled: args.enabled,
            desiredEnabled: args.enabled,
            pendingFlush: true,
            pendingStatus: "enqueue-failed" as const,
            writeQueue: await loadWriteQueueSummary(ctx),
            error: `开关已在空间内保存，但同步到 ${EVIDENCE_CARD_FILE} 入队失败：${e instanceof Error ? e.message : String(e)}`,
          };
        }
        await appStateSet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY, "0").catch(() => undefined);
        await maybeAutoFlushWriteQueue(ctx);
        const pendingStatus = await loadEvidencePendingStatus(ctx, desired);
        return {
          ok: true,
          enabled: args.enabled,
          desiredEnabled: args.enabled,
          pendingFlush: pendingStatus !== "",
          pendingStatus,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "",
        };
      });
    },
  }),

  getPraiseMemorySetting: defineAction({
    description: "读取「夸奖记忆开关」期望状态与落盘对账：desiredEnabled/enabled 是空间 app_state 里的期望状态（true=明确夸奖时记录被夸内容，false 默认=不记录），pendingFlush/pendingStatus 是期望 settingId 与写队列 praise-memory-setting op 的对账（pending/flushing/failed/enqueue-failed/unconfirmed）；pendingFlush=true 时期望未证明落盘到本机 ~/workspace/memory-tools/praise-memory.json、未生效，Muse 仍按旧文件执行，界面按 pendingStatus 区分显示待落盘/落盘失败/入队失败/未确认（失败/入队失败/未确认提供重试同步，待落盘/落盘中只轮询与刷新）；旧版裸 1/0 期望状态读取为未确认（读取不迁移、无写副作用，点重试同步才补 settingId 并入队）；损坏的期望状态报错并保留原值、不覆盖不同步；只有 done op 的 settingId 与期望一致才显示已生效（从未切换的默认关除外）。仅用户可见。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:praise", async () => {
        // Behaviour (owner gate, default OFF): praiseMemorySetting
        // runner, behaviour-tested with injected effects.
        return runGetPraiseMemorySetting({
          owner: isOwner(ctx),
          emptyWriteQueue: EMPTY_WRITE_QUEUE,
          loadDesired: () => loadPraiseDesiredState(ctx),
          loadPendingStatus: (desired) => loadPraisePendingStatus(ctx, desired),
          loadWriteQueue: () => loadWriteQueueSummary(ctx),
        });
      });
    },
  }),

  setPraiseMemorySetting: defineAction({
    description: "设置「夸奖记忆开关」：enabled=true=用户明确夸奖时记录被夸内容，false=不记录（默认）。先持久化到空间 app_state（期望状态），再把同步到本机 ~/workspace/memory-tools/praise-memory.json 入写队列；本机文件是唯一生效状态源，落盘前 Muse 仍按旧文件执行（praise-memory-setting op，最新状态合并、离开空间/滞留超时/页面不在时统一批量落盘，与证据卡片开关同一确定性通道）；期望状态与 settingId 单键原子持久化、op 携带同一 settingId；返回 desiredEnabled+pendingFlush/pendingStatus 供界面对账显示（按 pendingStatus 区分待落盘/失败/未确认，只有 done op settingId 与期望一致才显示已生效；入队失败 pendingStatus=enqueue-failed），落盘失败保留在队列重试、不静默。仅用户可触发。",
    request: z.object({
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:praise", async () => {
        // Behaviour (owner gate, persist -> enqueue -> auto-flush,
        // enqueue-failure honesty): praiseMemorySetting runner,
        // behaviour-tested with injected effects.
        return runSetPraiseMemorySetting(
          {
            owner: isOwner(ctx),
            emptyWriteQueue: EMPTY_WRITE_QUEUE,
            mintSettingId: () => crypto.randomUUID(),
            persist: (enabled, settingId) =>
              appStateSet(
                ctx,
                PRAISE_MEMORY_STATE_KEY,
                serializePraiseDesiredState(enabled, settingId),
              ),
            enqueue: (enabled, settingId) =>
              enqueuePraiseMemorySetting(ctx, enabled, settingId),
            markEnqueueFailed: () =>
              appStateSet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY, "1"),
            clearEnqueueFailed: () =>
              appStateSet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY, "0"),
            maybeAutoFlush: () => maybeAutoFlushWriteQueue(ctx),
            loadPendingStatus: (desired) => loadPraisePendingStatus(ctx, desired),
            loadWriteQueue: () => loadWriteQueueSummary(ctx),
          },
          args.enabled,
        );
      });
    },
  }),

  getInventoryScope: defineAction({
    description: "读取「盘点范围」管理状态：默认范围清单（与采集器/pathPolicy 静态清单一致，含脚本/守卫只读区标记与已被删除的默认条目）、自定义条目（home 内 .md 文件/目录）、有效条目总数与写队列同步状态。范围变更经写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json，下次采集生效，只影响采集/显示、不影响审计路由与记忆文件。仅用户可见。",
    request: z.object({}),
    response: inventoryScopeOut,
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:inventory", async () => {
        if (!isOwner(ctx)) {
          return inventoryScopeResponse(ctx, EMPTY_INVENTORY_SCOPE, {
            ok: false,
            redact: true,
            error: "只有用户能查看盘点范围。",
          });
        }
        // Read path: no migration, no write side effects.
        // Legacy settingId-less state reads unconfirmed (UI
        // retry-sync = explicit set migrates); corrupt state
        // errors with the raw value preserved — the empty lists
        // in the response are NOT authoritative.
        const state = await loadInventoryScopeState(ctx);
        if (state.corrupt) {
          return inventoryScopeResponse(ctx, state, {
            ok: false,
            error: "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请重新保存盘点范围修复。",
          });
        }
        return inventoryScopeResponse(ctx, state, { ok: true });
      });
    },
  }),

  setInventoryScope: defineAction({
    description: "保存「盘点范围」全量清单：added 为自定义条目原文数组（home 内相对路径，可带 ~/；.md 文件或以 / 结尾的目录，脚本/守卫只读区、密钥、隐藏路径与已被默认范围覆盖的路径会被拒绝并说明原因），removedDefaults 为要删除的默认条目 id 数组（删除默认范围必须 confirmRemoveDefaults=true，未确认返回 needsConfirm=true 且不保存）。先持久化到空间 app_state，再把完整有效清单入写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json（inventory-scope-setting op，最新清单合并、离开空间/滞留超时/页面不在时统一批量落盘）；下次采集生效（删除的自定义条目在空间校验侧保留 7 天窗口、存量快照不失效，窗口后导入过滤其条目），只影响采集/显示、不删文件、不影响审计路由；删除默认条目后其文件不再采集、空间内也不可编辑（与 apply 脚本一致，MEMORY.md 例外）。返回 writeQueue 供界面显示待落盘/失败，失败保留重试、不静默。仅用户可触发。",
    request: z.object({
      added: z.array(z.string().max(300)).max(100),
      removedDefaults: z.array(z.string().max(300)).max(200),
      confirmRemoveDefaults: z.boolean().default(false),
    }),
    response: inventoryScopeOut,
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:inventory", async () => {
        if (!isOwner(ctx)) {
          // Never echo the stored scope back to a non-owner.
          return inventoryScopeResponse(ctx, EMPTY_INVENTORY_SCOPE, {
            ok: false,
            redact: true,
            error: "只有用户能修改盘点范围。",
          });
        }
        const prev = await loadInventoryScopeState(ctx);
        const validated = validateInventoryScopeEdit(
          args.added,
          args.removedDefaults,
          args.confirmRemoveDefaults,
        );
        if (!validated.ok) {
          return inventoryScopeResponse(ctx, prev, {
            ok: false,
            needsConfirm: validated.needsConfirm,
            error: validated.error,
          });
        }
        const nowMs = Date.now();
        const newKeys = new Set(
          validated.added.map((e) => `${e.kind}:${e.path}`),
        );
        const retiredCustom: RetiredCustomEntry[] = [
          ...prev.retiredCustom.filter(
            (r) =>
              nowMs - r.removedAtMs <= RETIRED_CUSTOM_WINDOW_MS &&
              !newKeys.has(`${r.kind}:${r.path}`),
          ),
          ...prev.added
            .filter((e) => !newKeys.has(`${e.kind}:${e.path}`))
            .map((e) => ({ path: e.path, kind: e.kind, removedAtMs: nowMs })),
        ].slice(-100);
        const state: InventoryScopeState = {
          added: validated.added,
          removedDefaults: validated.removedDefaults,
          settingId: crypto.randomUUID(),
          retiredCustom,
          updatedAt: `${fmtTimeFull(new Date())}（Asia/Shanghai）`,
          corrupt: false,
        };
        await appStateSet(
          ctx,
          INVENTORY_SCOPE_STATE_KEY,
          JSON.stringify(state),
        );
        try {
          await enqueueInventoryScopeSetting(ctx, state);
        } catch (e) {
          await appStateSet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY, "1").catch(() => undefined);
          return inventoryScopeResponse(ctx, state, {
            ok: false,
            error: `盘点范围已在空间内保存，但同步到 ${INVENTORY_SCOPE_FILE} 入队失败：${e instanceof Error ? e.message : String(e)}`,
          });
        }
        await appStateSet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY, "0").catch(() => undefined);
        await maybeAutoFlushWriteQueue(ctx);
        return inventoryScopeResponse(ctx, state, { ok: true });
      });
    },
  }),

  getAbout: defineAction({
    description: "「关于」信息（简化模型）：只比对本地与远端是否不同——有本地克隆比 HEAD、无克隆（普通默认）比版本戳 ~/workspace/memory-tools/scheme-version.json 的 commit（规范格式 {version:1,commit,deployedAt,source}，旧格式由 check_update.py 归一化）；不同即显示有更新，界面提供「复制更新提示词」引导用户粘贴到主聊天更新（空间不自动派发、不拉取）。含本地/远端版本、上次检查与状态、每日更新检查钩子状态。打开时先经特权通道读本地版本戳 scheme-version.json 自动刷新（主聊天更新后版本戳已变、旧检查状态随之覆盖并按已知远端重算，不必等下次检查；读不到版本戳保留已持久化状态），其余只读已持久化状态与快照钩子记录，不唤醒 AI、不联网。仅用户可见。",
    request: z.object({}),
    response: aboutOut,
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) return emptyAbout("只有用户能查看关于信息。");
      return loadAbout(ctx);
    },
  }),

  checkUpdate: defineAction({
    description: "检查方案更新（只比对不同）：唤醒 Muse 运行 check_update.py——有本地克隆比 HEAD 与远端 main、无克隆比版本戳 commit 与远端 main，不同即有更新（不做祖先/分叉判定）；结果经 saveUpdateCheckResult 回写（本地/远端版本、是否有更新、版本戳规范字段 version/commit/deployedAt/source）；无网络/远端不可达如实回写无法判定，缺版本戳回写 needsDeployStamp。只检查、绝不拉取/合并/部署、绝不自动派发更新到主聊天（有更新时用户在「关于」复制提示词粘贴到主聊天）。服务端去重：已有检查在跑时复用、不重复唤醒。仅用户可触发。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      runId: z.number(),
      error: z.string(),
      alreadyRunning: z.boolean(),
      status: z.string(),
      about: aboutOut,
    }),
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { ok: false, runId: 0, error: "只有用户能检查更新。", alreadyRunning: false, status: "failed", about: emptyAbout("只有用户能检查更新。") };
      }
      const started = await startUpdateCheckWake(ctx);
      return { ...started, about: await loadAbout(ctx) };
    },
  }),

  getUpdatePrompt: defineAction({
    description: "获取更新提示词（仅「有更新」时）：返回供用户复制、粘贴到主聊天发送的预填更新提示词全文——提示词要求 Muse 先展示变更清单等用户确认，确认后才备份、拉取/合并增量部署（保留本地修改、不覆盖记忆数据）、部署后验证并汇报、验证通过才更新版本戳。纯只读：不创建任务、不入待推送队列、不唤醒任何代理、不自动派发到主聊天执行；空间内不拉取、不合并、不部署。当前未显示有更新或上次检查无法判定时拒绝并说明。仅用户可触发。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      prompt: z.string(),
      error: z.string(),
    }),
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { ok: false, prompt: "", error: "只有用户能获取更新提示词。" };
      }
      return loadMainChatUpdatePrompt(ctx);
    },
  }),

  saveUpdateCheckResult: defineAction({
    description: "更新检查回写：被唤醒的 Muse 把 check_update.py 判定结果传回（runId+sessionId+token 校验，12 分钟过期；localVersion/remoteVersion/updateAvailable/cloneExists/needsDeployStamp/inconclusive/error 用脚本输出原值，schemeVersion/schemeCommit/schemeDeployedAt/schemeSource 用脚本 stamp 归一化原值、stamp 为 null 时 schemeVersion 传 0 其余传空；无网络/远端不可达 inconclusive=true、updateAvailable=null 并在 message 写明原因，不要编造版本）。只记录版本状态供「关于」卡片显示有更新/已是最新/无法判定。",
    request: z.object({
      runId: z.number().int().positive(),
      sessionId: z.string().trim().min(1).max(100),
      token: z.string().trim().min(1).max(100),
      localVersion: z.string().max(100).default(""),
      remoteVersion: z.string().max(100).default(""),
      updateAvailable: z.boolean().nullable().default(null),
      cloneExists: z.boolean().nullable().default(null),
      needsDeployStamp: z.boolean().default(false),
      schemeVersion: z.number().int().min(0).max(100).default(0),
      schemeCommit: z.string().max(100).default(""),
      schemeDeployedAt: z.string().max(100).default(""),
      schemeSource: z.string().max(20).default(""),
      inconclusive: z.boolean().default(false),
      error: z.string().max(500).default(""),
      message: z.string().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [run] = await db
        .select()
        .from(schema.taskRuns)
        .where(eq(schema.taskRuns.id, args.runId));
      if (
        !run ||
        run.kind !== "update-check" ||
        run.status !== "running" ||
        !run.token ||
        run.token !== args.token ||
        (run.sessionId || `legacy-${run.id}`) !== args.sessionId
      ) {
        return { ok: false, error: "更新检查回写校验失败（任务/token 不匹配）。" };
      }
      if (Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS) {
        await expireStaleRuns(ctx);
        return { ok: false, error: "更新检查回写已超时（12 分钟），已拒绝。" };
      }
      // The check result is authoritative as-is: never backfill
      // from the previous state with || prev. A missing deploy
      // stamp (schemeVersion 0 / empty scheme fields) must clear
      // the displayed stamp, not resurrect the old one; likewise
      // an empty local/remote from this check clears the old
      // version display instead of showing a stale SHA.
      const status = args.needsDeployStamp
        ? "needs-deploy-stamp"
        : args.inconclusive || args.updateAvailable === null
          ? "inconclusive"
          : args.updateAvailable
            ? "update-available"
            : "up-to-date";
      // ok is decided by committed alone: a null verdict (a newer
      // check already owns the state) and CAS retry exhaustion
      // both mean this result did NOT land, however many times
      // the callback ran.
      const { committed } = await mutateRepoUpdateState(ctx, (prev) => {
        if (!updateResultMayOverwrite(prev.checkRunId, args.runId)) {
          return null;
        }
        return {
          localVersion: args.localVersion,
          remoteVersion: args.remoteVersion,
          updateAvailable: args.needsDeployStamp ? null : args.updateAvailable,
          cloneExists: args.cloneExists,
          needsDeployStamp: args.needsDeployStamp,
          schemeVersion: args.schemeVersion,
          schemeCommit: args.schemeCommit,
          schemeDeployedAt: args.schemeDeployedAt,
          schemeSource: args.schemeSource,
          status,
          lastCheckedAt: `${fmtTimeFull(new Date())}（Asia/Shanghai）`,
          checkRunId: args.runId,
          message:
            args.message ||
            args.error ||
            (args.needsDeployStamp
              ? "缺版本戳（部署时漏写 scheme-version.json），无法判定是否有更新。"
              : args.inconclusive
                ? "远端检查无结论（网络/远端不可达）。"
                : ""),
        };
      });
      if (!committed) {
        return {
          ok: false,
          error:
            "本次检查回写未落盘（已有更新的检查结果，或并发写入冲突重试耗尽），未覆盖现有状态。",
        };
      }
      return { ok: true, error: "" };
    },
  }),

  refreshMemory: defineAction({
    description: "同步记忆快照（指纹判定，不看时间）：点击先比指纹——脚本持续采集的快照内容指纹与空间已存快照指纹一致时返回 upToDate「当前已是最新（指纹一致）」，不采集、不导入、不唤醒，页面提供「强制重新同步」选项（force=true 时绕过指纹 upToDate 判定：先强制重导入最新采集刷新审计状态，再唤醒 Muse 当场真重采再导入，指纹一致也不跳过）；指纹不一致时直接增量导入脚本已采集的最新快照（零 AI）；脚本快照缺失/损坏/导入失败才唤醒 Muse 当场重采。已有同步任务在跑不重复唤醒，任务记录可见，完成后原地热更新、不刷新页面，同步提示条随任务结束自动消失。mode=auto 预留外部定时调用方（默认无调用方），被调用时强制检查写队列落盘；mode=manual 只落滞留超过 2 分钟的待落盘。同步没能启动时失败原因持久化 refreshError 明示（可手动关闭），不静默。",
    request: z.object({
      mode: z.enum(["auto", "manual"]).default("auto"),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(), snapshotAt: z.string(), summary: z.string(),
      upToDate: z.boolean(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, snapshotAt: "", summary: "只有用户能刷新。", upToDate: false };
      }
      await enqueuePendingMirror(ctx);
      // Sync also purges stock readonly-script ops (terminal
      // cancel) before the stranded flush below.
      await purgeReadonlyWriteOps(ctx);
      await maybeFlushStrandedWriteQueue(ctx, args.mode === "auto");
      const snapshot = await loadSnapshot(ctx);
      // Fingerprint first (non-force): equal fingerprint = already
      // latest (no collect/import/wake, however old capturedAt is);
      // different = import the script-collected snapshot directly.
      // force bypasses the fingerprint upToDate verdict entirely: the
      // newest collect is re-imported first (refreshing the stored
      // snapshot + audit_state even when the fingerprint matches),
      // then Muse is woken to truly re-collect from disk below —
      // force never returns upToDate.
      const imported = await importCollectedSnapshot(ctx, {
        force: args.force,
      });
      const plan = planRefreshMemory(args.force, imported);
      if (plan === "up-to-date") {
        await setRefreshError(ctx, "");
        return {
          ok: true,
          snapshotAt: snapshot?.capturedAt ?? imported.capturedAt,
          summary: "当前已是最新（指纹一致），无需同步。如需重采真实数据，可强制重新同步。",
          upToDate: true,
        };
      }
      if (plan === "imported") {
        await setRefreshError(ctx, "");
        return {
          ok: true,
          snapshotAt: imported.capturedAt,
          summary: imported.summary,
          upToDate: false,
        };
      }
      // force, or missing/corrupt collected snapshot / import
      // failure / unchanged-legacy: wake-recollect from disk.
      const started = await startSnapshotRefresh(
        ctx,
        args.force
          ? "强制重新同步快照：绕过指纹判定，当场真重采真实数据再导入（指纹一致也不跳过）"
          : args.mode === "auto"
            ? "自动刷新（外部定时调用）：脚本快照缺失/导入失败，当场重采真实数据再导入"
            : "手动同步快照：脚本快照缺失/导入失败，当场重采真实数据再导入",
        args.force,
      );
      if (!started.ok) {
        await setRefreshError(ctx, "同步没能启动，快照未刷新；稍后再点「同步快照」重试，详情见任务记录。");
      } else {
        await setRefreshError(ctx, "");
      }
      return {
        ok: started.ok,
        snapshotAt:
          imported.ok && !imported.unchanged
            ? imported.capturedAt
            : (snapshot?.capturedAt ?? ""),
        summary: started.ok
          ? `${args.force && imported.ok && !imported.unchanged ? "已绕过指纹判定强制重导入最新采集（审计状态已刷新），" : ""}${started.deduped ? "正在同步最新记忆…已有同步任务在跑，不重复唤醒" : "正在同步最新记忆…已唤醒 Muse 当场真重采真实数据"}${snapshot ? `（当前快照采集于 ${fmtCapturedAt(snapshot.capturedAt)} Asia/Shanghai）` : "（当前尚无快照）"}，完成后原地热更新、不刷新页面。`
          : "同步没能启动，快照未刷新；稍后再点「同步快照」重试，详情见任务记录。",
        upToDate: false,
      };
    },
  }),
} satisfies ActionsModule;
