// components/SyncBanner.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useRef, useState } from "react";
import { currentSyncFailure, syncFailureFromRun } from "../lib/syncFailure";
import { type Overview, type SyncFailureInstance } from "../types";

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
