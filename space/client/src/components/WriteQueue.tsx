// components/WriteQueue.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { Tip } from "./Tip";
import { BTN_GHOST, BTN_PRIMARY, CHIP } from "../lib/constants";
import { patchWriteQueue } from "../lib/overviewSync";
import { type WriteQueue } from "../types";

export function WriteQueueStatus({ queue }: { queue: WriteQueue }) {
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
