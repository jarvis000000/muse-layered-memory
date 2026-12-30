// panels/WhitelistPanel.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tip } from "../components/Tip";
import { BTN_GHOST_SM, BTN_PRIMARY, CARD } from "../lib/constants";
import { useScrollRestore } from "../lib/hooks";
import { patchWhitelistCount } from "../lib/overviewSync";

export function WhitelistPanel({
  onOpenFile,
  onScan,
  initialScroll,
  onScrollChange,
}: {
  onOpenFile: (path: string, highlight?: { keyword: string; line: number } | null) => void;
  onScan: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll, getScrollTop, restoreScrollTop } =
    useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["whitelist"],
    queryFn: () => api.listWhitelist({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [confirm, setConfirm] = useState<
    | { type: "remove"; hash: string; snippet: string }
    | { type: "clear" }
    | null
  >(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pruneNotice, setPruneNotice] = useState("");
  const items = query.data?.items ?? [];

  // 打开本页时服务端已自动清理失效记录，白名单同步入写队列离开时
  // 统一落盘：短暂提示清理条数、左侧计数与待落盘项数原地更新，绝不
  // 刷新/重载页面；无失效时不打扰。提示存本地状态，数据变化不冲掉。
  const prunedWhitelist = query.data?.prunedWhitelist ?? 0;
  const whitelistCount = query.data?.whitelistCount;
  const listWriteQueue = query.data?.writeQueue;
  useEffect(() => {
    if (whitelistCount !== undefined)
      patchWhitelistCount(queryClient, whitelistCount, listWriteQueue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whitelistCount, listWriteQueue]);
  useEffect(() => {
    if (prunedWhitelist > 0) {
      setPruneNotice(
        query.data?.pruneSyncOk === false
          ? `已清理失效白名单 ${prunedWhitelist} 条（原文已修改或删除），但白名单同步入队失败：${query.data?.pruneSyncError || "重新打开本页会重试同步"}。`
          : `已清理失效白名单 ${prunedWhitelist} 条（原文已修改或删除），白名单同步已入写队列、离开空间时统一落盘。`,
      );
    } else if (query.data?.pruneSyncOk === false) {
      setPruneNotice(
        `白名单同步入队失败：${query.data?.pruneSyncError || "重新打开本页会重试同步"}。`,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prunedWhitelist]);
  useEffect(() => {
    if (!pruneNotice) return;
    const timer = setTimeout(() => setPruneNotice(""), 10_000);
    return () => clearTimeout(timer);
  }, [pruneNotice]);

  const remove = useMutation({
    mutationFn: (args: { hashes: string[]; all: boolean }) => api.removeFromWhitelist(args),
    onSuccess: (r, args) => {
      setConfirm(null);
      if (!r.ok) {
        setError(r.error || "移除失败。");
        return;
      }
      setError("");
      setMsg(
        r.syncOk
          ? `已移除 ${r.removed} 条，下次扫描会重新出现；白名单同步已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘。`
          : `已移除 ${r.removed} 条（空间内已生效），但白名单同步入队失败：${r.syncError || "重新打开本页会重试同步"}。`,
      );
      // In-place update only: drop the removed rows from the cached list
      // and patch the sidebar count — no refetch, no page refresh/reload.
      const gone = new Set(args.hashes);
      queryClient.setQueryData(["whitelist"], (old: typeof query.data) =>
        old
          ? {
              ...old,
              items: args.all ? [] : old.items.filter((it) => !gone.has(it.hash)),
              whitelistCount: r.whitelistCount,
              prunedWhitelist: 0,
            }
          : old,
      );
      patchWhitelistCount(queryClient, r.whitelistCount, r.writeQueue);
      restoreScrollTop(getScrollTop());
    },
    onError: (e) => {
      setConfirm(null);
      setError(e instanceof Error ? e.message : "移除失败，请重试。");
    },
  });

  return (
    <section aria-label="限制文案白名单" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="白名单规则"
          text={"这里是你主动确认保留的拒绝/限制文案：「扫描限制文案」与旁聊清理钩子共用同一白名单，两边都自动排除并显示排除条数。只有你主动加入的才算确认，条目里带「授权」字样不算。白名单只在扫描时排除，不保护条目本身：原文被修改或删除（包括冲突清理时改删）后记录失效，会在扫描、打开本页、同步快照时自动清理，不用手动移除。增删与失效清理在空间立即生效，同步到 ~/workspace/memory-tools/restriction-whitelist.json 供钩子读取的写入入写队列、离开空间时统一批量落盘，界面原地更新不刷新，顶部显示待落盘项数。手动移除后下次扫描会重新出现，可再决定删除或保留。"}
        >
          <h2 className="font-serif-cn text-base font-semibold">限制文案白名单</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {query.data?.capped
            ? `共 ${query.data.whitelistCount} 条，仅列出最新 2000 条（列表已截断）`
            : `${items.length} 条`}
        </span>
      </div>
      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <button type="button" onClick={onScan} aria-label="去扫描限制文案" className={`${BTN_PRIMARY} flex-1 sm:flex-none`}>
          扫描限制文案
        </button>
        <button
          type="button"
          disabled={items.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "clear" })}
          aria-label="清空全部白名单"
          className="flex-1 rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 sm:flex-none md:px-3 md:py-1.5"
        >
          清空全部白名单
        </button>
      </div>
      {pruneNotice && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {pruneNotice}
        </p>
      )}
      {msg && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {msg}
        </p>
      )}
      {(error || query.data?.error) && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error || query.data?.error}
        </p>
      )}
      {query.isPending ? (
        <p className="mt-4 shrink-0 text-sm text-[var(--dim)]">正在读取白名单…</p>
      ) : items.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          白名单还是空的。扫描限制文案后，勾选要保留的条目点「加入白名单」，下次扫描就不会再列出。
        </p>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="白名单列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {items.map((item) => (
            <li key={item.hash} className={`${CARD} px-3 py-3 md:py-2`}>
              <button
                type="button"
                onClick={() => onOpenFile(item.path)}
                aria-label={`打开文件 ${item.path}`}
                className="font-path block w-full break-all text-left text-[13px] font-medium text-[var(--accent)] underline decoration-dotted underline-offset-2"
                style={{ minHeight: 0 }}
              >
                {item.path}
              </button>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                第 {item.line} 行 · 加入于 {item.addedAt}
              </p>
              <p className="mt-1 break-words text-sm leading-relaxed [overflow-wrap:anywhere]">
                {item.snippet}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5 md:mt-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onOpenFile(item.path, { keyword: item.snippet.slice(0, 20), line: item.line })
                  }
                  aria-label={`在文件中定位 ${item.path} 第 ${item.line} 行`}
                  className={BTN_GHOST_SM}
                >
                  打开定位
                </button>
                <button
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => setConfirm({ type: "remove", hash: item.hash, snippet: item.snippet })}
                  aria-label={`从白名单移除 ${item.path} 第 ${item.line} 行`}
                  className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1"
                >
                  移除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {confirm?.type === "remove" && (
        <ConfirmDialog
          title="从白名单移除这条？"
          body={`「${confirm.snippet.slice(0, 120)}」移除后下次扫描限制文案会重新出现；原文件内容不受影响。`}
          confirmLabel="确认移除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ hashes: [confirm.hash], all: false })}
        />
      )}
      {confirm?.type === "clear" && (
        <ConfirmDialog
          title="清空全部白名单？"
          body={`共 ${items.length} 条会被移除，下次扫描限制文案时全部重新出现；原文件内容不受影响。`}
          confirmLabel="确认清空"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ hashes: [], all: true })}
        />
      )}
    </section>
  );
}
