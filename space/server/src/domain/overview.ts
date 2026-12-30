// domain/overview.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { z, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import * as schema from "../schema";
import { appStateGet, appStateSet, isOwner, loadEffectiveScopeEntries, loadRefreshError, setRefreshError, touchPageSeen } from "./db";
import { sweepPendingPushes } from "./push";
import { expireStaleRuns, loadRunsCapped } from "./runs";
import { BACKUP_DIR, EMPTY_OVERVIEW, overviewResponse } from "./schemas";
import { fmtCapturedAt, loadSnapshot, type Snapshot, snapshotAgeMs, snapshotVersionOf } from "./snapshot";
import { importCollectedSnapshot, startSnapshotRefresh } from "./snapshotImport";
import { purgeReadonlyWriteOps } from "./writeQueueEnqueue";
import { maybeFlushStrandedWriteQueue } from "./writeQueueFlush";
import { loadWriteQueueSummary } from "./writeQueueState";

export async function loadOverview(ctx: Ctx): Promise<z.infer<typeof overviewResponse>> {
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
