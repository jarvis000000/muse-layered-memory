// components/TaskDetailDialog.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { PushReceipt, RunStatusChip } from "./chips";
import { CARD } from "../lib/constants";
import { type SessionGroup } from "../types";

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
