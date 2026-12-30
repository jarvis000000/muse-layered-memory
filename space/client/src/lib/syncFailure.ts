// lib/syncFailure.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { type RefreshMemorySource, type Run, type SyncFailureInstance } from "../types";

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
