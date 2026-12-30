// panels/RunsPanel.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { TaskDetailDialog } from "../components/TaskDetailDialog";
import { SESSION_TIP_TEXT, Tip } from "../components/Tip";
import { PushReceipt, RunStatusChip } from "../components/chips";
import { CARD, CHIP } from "../lib/constants";
import { elapsedText, plainSummary } from "../lib/format";
import { useNowTick, useScrollRestore } from "../lib/hooks";
import { patchStoppedRuns } from "../lib/overviewSync";
import { groupSessions } from "../lib/sessions";
import { type Run, type WakeKind } from "../types";

export function RunsPanel({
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
