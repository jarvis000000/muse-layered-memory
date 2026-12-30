// lib/overviewSync.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useQueryClient } from "@tanstack/react-query";
import { compareSnapshotVersions, resolveFetchedOverview } from "../hotMerge";
import { WAKE } from "./constants";
import { fmtRunTime } from "./format";
import { type HotMergeDeps, type Overview, type QueryClientT, type RunsPoll, type WakeKind, type WriteQueue } from "../types";

export let lastOverviewFetchAt = 0;
// Setter for the App shell (ESM imports are read-only bindings; the
// assignment sites in App.tsx call this instead — same behavior).
export function setLastOverviewFetchAt(v: number) {
  lastOverviewFetchAt = v;
}

export function patchOverview(qc: QueryClientT, fn: (old: Overview) => Overview) {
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

export function markOverviewRefreshPending() {
  overviewRefreshPending = true;
}

export function backgroundRefreshOverview(qc: QueryClientT, force = false) {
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

export function patchWriteQueue(qc: QueryClientT, queue: WriteQueue) {
  patchOverview(qc, (old) => ({ ...old, writeQueue: queue }));
}

export function patchStoppedRuns(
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

/** Insert the just-sent wake turn locally so the dialog shows it
    immediately; the getRuns poll then patches its real status. */
export function insertWakeRun(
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

/** Patch the sidebar whitelist count (+ write-queue status) in place
    from a mutation/scan/list response — whitelist add/remove/prune
    never refetch the overview query, so the page does not
    refresh/reload for them; the hook-file sync lands via the queue. */
export function patchWhitelistCount(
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
