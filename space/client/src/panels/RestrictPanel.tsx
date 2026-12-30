// panels/RestrictPanel.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { chunkArray, DELETE_LINES_BATCH_MAX, WHITELIST_ADD_BATCH_MAX } from "../batch";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tip } from "../components/Tip";
import { BTN_GHOST, BTN_GHOST_SM, BTN_PRIMARY, CARD, CHIP, RESTRICTION_PATTERN_INFO } from "../lib/constants";
import { useScrollRestore } from "../lib/hooks";
import { patchWhitelistCount, patchWriteQueue } from "../lib/overviewSync";
import { type Overview, type ScanHit, type ScanState, type WriteQueue } from "../types";

export function RestrictPanel({
  data,
  scanState,
  setScanState,
  onOpenFile,
  onOpenWhitelist,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  scanState: ScanState;
  setScanState: (updater: (prev: ScanState) => ScanState) => void;
  onOpenFile: (path: string, highlight?: { keyword: string; line: number } | null) => void;
  onOpenWhitelist: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll, getScrollTop, restoreScrollTop } =
    useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [labelFilter, setLabelFilter] = useState<string[]>([]);
  const [textFilter, setTextFilter] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const result = scanState.result;
  const selectedSet = useMemo(() => new Set(scanState.selected), [scanState.selected]);

  const scan = useMutation({
    mutationFn: (includeScripts: boolean) => api.scanRestrictions({ includeScripts }),
    onSuccess: (r) => {
      const keepScroll = getScrollTop();
      if (r.error) {
        setScanState((prev) => ({ ...prev, error: r.error, notice: "" }));
        return;
      }
      setScanState((prev) => ({
        ...prev,
        result: r,
        selected: prev.selected.filter((h) => r.hits.some((hit) => hit.hash === h)),
        error: "",
        notice: `扫描完成：${r.scannedFiles} 个文件命中 ${r.totalHits} 条，已排除白名单 ${r.excludedWhitelist} 条（快照 ${r.snapshotAt}；索引缓存命中 ${r.cachedFiles} 个未变文件、重扫 ${r.rescannedFiles} 个）。${r.prunedWhitelist > 0 ? (r.pruneSyncOk ? `已清理失效白名单 ${r.prunedWhitelist} 条，白名单同步已入写队列。` : `已清理失效白名单 ${r.prunedWhitelist} 条，但白名单同步入队失败（${r.pruneSyncError || "稍后打开白名单页会重试同步"}）。`) : !r.pruneSyncOk ? `白名单同步入队失败（${r.pruneSyncError || "稍后打开白名单页会重试同步"}）。` : ""}`,
      }));
      patchWhitelistCount(
        queryClient,
        r.whitelistCount,
        r.writeQueue ?? undefined,
      );
      restoreScrollTop(keepScroll);
    },
    onError: (e) =>
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "扫描失败，请重试。",
        notice: "",
      })),
  });

  const addWhitelist = useMutation({
    // One whitelist entry per hash+file excludes every duplicate
    // occurrence; send each hash once (server dedupes too).
    // Chunked at the server cap (scan can select 3000, one call
    // accepts 1000); only succeeded chunks leave the list.
    mutationFn: async (items: ScanHit[]) => {
      const unique = [...new Map(items.map((h) => [h.hash, h])).values()];
      let added = 0;
      let syncOk = true;
      const syncErrors: string[] = [];
      const errors: string[] = [];
      const succeededHashes: string[] = [];
      let whitelistCount = data.whitelistCount;
      let writeQueue: WriteQueue = data.writeQueue;
      for (const chunk of chunkArray(unique, WHITELIST_ADD_BATCH_MAX)) {
        try {
          const r = await api.addToWhitelist({
            items: chunk.map((h) => ({
              hash: h.hash, path: h.path, line: h.line, text: h.text,
            })),
          });
          whitelistCount = r.whitelistCount;
          writeQueue = r.writeQueue;
          if (r.ok) {
            added += r.added;
            succeededHashes.push(...chunk.map((h) => h.hash));
            if (!r.syncOk) {
              syncOk = false;
              if (r.syncError) syncErrors.push(r.syncError);
            }
          } else if (r.error) {
            errors.push(r.error);
          }
        } catch (e) {
          errors.push(e instanceof Error ? e.message : "加入白名单失败，请重试。");
        }
      }
      return {
        ok: errors.length === 0,
        added,
        syncOk,
        syncError: syncErrors.join("；"),
        error: errors.join("；"),
        whitelistCount,
        writeQueue,
        succeededHashes,
      };
    },
    onSuccess: (r) => {
      if (r.succeededHashes.length === 0 && !r.ok) {
        setScanState((prev) => ({ ...prev, error: r.error || "加入白名单失败。", notice: "" }));
        return;
      }
      const keepScroll = getScrollTop();
      const gone = new Set(r.succeededHashes);
      setScanState((prev) => {
        // Duplicate occurrences share one hash: all of them leave the
        // list, so counts move by occurrences, not by added entries.
        const removedOccurrences = prev.result
          ? prev.result.hits.filter((h) => gone.has(h.hash)).length
          : r.added;
        return {
        ...prev,
        result: prev.result
          ? {
              ...prev.result,
              hits: prev.result.hits.filter((h) => !gone.has(h.hash)),
              totalHits: Math.max(0, prev.result.totalHits - removedOccurrences),
              excludedWhitelist: prev.result.excludedWhitelist + removedOccurrences,
            }
          : prev.result,
        selected: prev.selected.filter((h) => !gone.has(h)),
        error: r.ok ? "" : `部分加入失败：${r.error}`,
        notice: r.syncOk
          ? `已把 ${r.added} 条加入白名单，扫描立即自动排除；白名单同步旁聊钩子已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘。`
          : `已把 ${r.added} 条加入白名单（空间内已生效），但同步旁聊钩子入队失败：${r.syncError || "稍后打开白名单页会重试同步"}。`,
        };
      });
      patchWhitelistCount(queryClient, r.whitelistCount, r.writeQueue);
      restoreScrollTop(keepScroll);
    },
    onError: (e) =>
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "加入白名单失败，请重试。",
        notice: "",
      })),
  });

  const deleteLines = useMutation({
    // Chunked at the server cap (scan can select 3000, one call
    // accepts 500); failed chunks keep their selection.
    mutationFn: async (items: ScanHit[]) => {
      let deleted = 0;
      let notFound = 0;
      const files: Array<{
        path: string;
        deleted: number;
        notFound: number;
        backupPath: string;
        error: string;
      }> = [];
      const notes: string[] = [];
      const errors: string[] = [];
      const failedHashes: string[] = [];
      let writeQueue: WriteQueue | null = null;
      for (const chunk of chunkArray(items, DELETE_LINES_BATCH_MAX)) {
        try {
          const r = await api.deleteRestrictionLines({
            items: chunk.map((h) => ({
              hash: h.hash, path: h.path, line: h.line, text: h.text,
            })),
          });
          deleted += r.deleted;
          notFound += r.notFound;
          files.push(...r.files);
          if (r.note) notes.push(r.note);
          writeQueue = r.writeQueue;
          if (!r.ok) {
            if (r.error) errors.push(r.error);
            // Ambiguous which rows of a failed chunk landed;
            // keep them selected — the rescan prunes selection
            // to hits that still exist.
            failedHashes.push(...chunk.map((h) => h.hash));
          }
        } catch (e) {
          errors.push(e instanceof Error ? e.message : "删除失败，请重试。");
          failedHashes.push(...chunk.map((h) => h.hash));
        }
      }
      return {
        ok: errors.length === 0,
        deleted,
        notFound,
        files,
        note: notes.join(""),
        error: errors.join("；"),
        writeQueue,
        failedHashes,
      };
    },
    onSuccess: (r, items) => {
      setConfirmDelete(false);
      if (!r.ok && r.deleted === 0 && r.notFound === 0) {
        // 没删成：列表原样保留，如实报错。
        setScanState((prev) => ({ ...prev, error: r.error || "删除失败，未删除任何条目。", notice: "" }));
        return;
      }
      // 批量合并一次操作、一条汇总提示；空间已删行、真实删行入写
      // 队列离开时统一落盘（备份+删行+回读验证+审计），立即重扫确认。
      const fileErrors = r.files.filter((f) => f.error);
      if (r.writeQueue) patchWriteQueue(queryClient, r.writeQueue);
      setScanState((prev) => ({
        ...prev,
        selected: r.failedHashes,
        error: [
          r.ok ? "" : `部分删除失败：${r.error}`,
          ...fileErrors.map((f) => `${f.path}：${f.error}`),
        ]
          .filter(Boolean)
          .join("；"),
        notice: `已删除 ${r.deleted} 条（涉及 ${r.files.filter((f) => f.deleted > 0).length} 个文件${r.notFound > 0 ? `；${r.notFound} 条原文已不存在、未硬删` : ""}）。${r.note}正在重新扫描…（共勾选 ${items.length} 条）`,
      }));
      // Hot update: rescan updates the list in
      // place (scroll preserved in scan onSuccess), no page reload.
      scan.mutate(scanState.includeScripts);
    },
    onError: (e) => {
      setConfirmDelete(false);
      setScanState((prev) => ({
        ...prev,
        error: e instanceof Error ? e.message : "删除失败，未删除任何条目。",
        notice: "",
      }));
    },
  });

  const labelCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of result?.hits ?? [])
      for (const l of h.labels) map.set(l, (map.get(l) ?? 0) + 1);
    return map;
  }, [result]);

  const visibleHits = useMemo(() => {
    const needle = textFilter.trim().toLowerCase();
    return (result?.hits ?? []).filter(
      (h) =>
        (labelFilter.length === 0 || h.labels.some((l) => labelFilter.includes(l))) &&
        (!needle || h.text.toLowerCase().includes(needle) || h.path.toLowerCase().includes(needle)),
    );
  }, [result, labelFilter, textFilter]);

  const grouped = useMemo(() => {
    const map = new Map<string, ScanHit[]>();
    for (const h of visibleHits) {
      const list = map.get(h.path);
      if (list) list.push(h);
      else map.set(h.path, [h]);
    }
    return [...map.entries()];
  }, [visibleHits]);

  const selectedHits = useMemo(
    () => (result?.hits ?? []).filter((h) => selectedSet.has(h.hash)),
    [result, selectedSet],
  );
  const selectedFiles = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of selectedHits) map.set(h.path, (map.get(h.path) ?? 0) + 1);
    return [...map.entries()];
  }, [selectedHits]);

  const toggleHit = (hash: string) =>
    setScanState((prev) => ({
      ...prev,
      selected: prev.selected.includes(hash)
        ? prev.selected.filter((h) => h !== hash)
        : [...prev.selected, hash],
    }));
  const setSelected = (hashes: string[]) =>
    setScanState((prev) => ({ ...prev, selected: hashes }));
  const busy = scan.isPending || addWhitelist.isPending || deleteLines.isPending;
  const deleting = deleteLines.isPending;

  return (
    <section aria-label="扫描限制文案" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tip
          label="扫描说明"
          text={`扫描范围：快照里全部记忆文件（含 L0 常驻、主题、每日流水、人物页与用户自定义记忆；脚本与守卫默认不扫，可勾选包含）。命中是启发式的——你自己定的正常规则也会命中，所以永不自动删除，只列出来由你勾选：「删除选中」立即在空间删行，真实删行入写队列、离开空间时统一落盘（逐文件备份后删行并回读验证）；「加入白名单」是你主动确认保留，下次扫描立即自动排除，白名单同步旁聊钩子文件同样入队统一落盘；白名单只在扫描时排除，条目原文被修改或删除后记录失效，会在扫描、打开白名单页、同步快照时自动清理，不用手动移除。条目里带「用户确认/授权」字样不算确认，照样列出。带索引缓存：文件未变时复用上次命中不重扫，白名单增删不使缓存失效。删除前先点「同步快照」确保扫的是最新内容。各模式词表：${RESTRICTION_PATTERN_INFO.map((p) => `${p.label}（${p.desc}）`).join("；")}。`}
        >
          <h2 className="font-serif-cn text-base font-semibold">扫描限制文案</h2>
        </Tip>
        <span className="nav-wrap-text text-xs text-[var(--dim)]" role="status">
          {result
            ? `${result.scannedFiles} 个文件 · 命中 ${result.totalHits} 条 · 已排除白名单 ${result.excludedWhitelist} 条 · 缓存 ${result.cachedFiles}/重扫 ${result.rescannedFiles} · 快照 ${result.snapshotAt}`
            : `全部记忆文件逐行扫描 · 白名单 ${data.whitelistCount} 条`}
        </span>
        <button
          type="button"
          onClick={onOpenWhitelist}
          aria-label="打开限制文案白名单管理"
          className="ml-auto rounded text-xs text-[var(--accent)] underline decoration-dotted underline-offset-2"
          style={{ minHeight: 0 }}
        >
          白名单管理（{data.whitelistCount}）
        </button>
      </div>

      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy || deleting}
          onClick={() => scan.mutate(scanState.includeScripts)}
          aria-label="开始扫描限制文案"
          className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
        >
          {scan.isPending ? "扫描中…" : result ? "重新扫描" : "开始扫描"}
        </button>
        <label className="flex min-h-11 items-center gap-2 py-2 pr-1 text-sm md:min-h-0 md:py-0">
          <input
            type="checkbox"
            aria-label="包含脚本与守卫文件"
            checked={scanState.includeScripts}
            onChange={(e) =>
              setScanState((prev) => ({ ...prev, includeScripts: e.target.checked }))
            }
            className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
          />
          包含脚本与守卫
        </label>
        {result && result.truncatedFiles > 0 && (
          <span className="text-xs text-[var(--warn)]">
            {result.truncatedFiles} 个超大文件快照已截断，只扫到带入部分
          </span>
        )}
        {result?.capped && (
          <span className="text-xs text-[var(--warn)]">
            命中过多，只列出前 {result.hits.length} 条，处理后重新扫描
          </span>
        )}
      </div>

      {scanState.notice && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {scanState.notice}
        </p>
      )}
      {scanState.error && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {scanState.error}
        </p>
      )}
      {deleting && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          正在删除选中条目并入写队列…完成后自动重新扫描。
        </p>
      )}

      {!result ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          点「开始扫描」列出全部记忆文件里的拒绝/限制文案，逐条勾选删除或加入白名单。
        </p>
      ) : result.hits.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          本次扫描没有命中（已排除白名单 {result.excludedWhitelist} 条）。
        </p>
      ) : (
        <>
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5" aria-label="按模式筛选">
            {RESTRICTION_PATTERN_INFO.map((p) => {
              const count = labelCounts.get(p.label) ?? 0;
              const active = labelFilter.includes(p.label);
              return (
                <Tip
                  key={p.label}
                  label={p.label}
                  text={`模式词表：${p.desc}。点按只显示命中此模式的条目，可多选叠加，再点取消；0 条的模式不可选。命中是启发式的，正常规则也会命中，勾选后才删除或加入白名单。`}
                  mobileNote="none"
                  bare
                >
                  <button
                    type="button"
                    aria-disabled={count === 0 || undefined}
                    aria-pressed={active}
                    aria-label={`筛选模式 ${p.label}，${count} 条`}
                    onClick={() => {
                      if (count === 0) return;
                      setLabelFilter((prev) =>
                        prev.includes(p.label)
                          ? prev.filter((l) => l !== p.label)
                          : [...prev, p.label],
                      );
                    }}
                    className={`rounded-md border px-2.5 py-2 text-[13px] transition-colors md:py-1 ${
                      count === 0 ? "opacity-40" : ""
                    } ${
                      active
                        ? "border-transparent bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                        : "border-[var(--border)] bg-[var(--surface)]"
                    }`}
                  >
                    {p.label} {count}
                  </button>
                </Tip>
              );
            })}
            <input
              type="search"
              value={textFilter}
              onChange={(e) => setTextFilter(e.target.value)}
              placeholder="过滤原文或路径"
              aria-label="过滤扫描结果原文或路径"
              className="min-w-36 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm md:flex-none md:py-1.5"
            />
          </div>

          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
            <span className="text-xs text-[var(--dim)]" role="status">
              显示 {visibleHits.length} 条 · 已选 {selectedHits.length} 条
              {selectedFiles.length > 0 && `（${selectedFiles.length} 个文件）`}
            </span>
            <button
              type="button"
              disabled={busy || deleting || visibleHits.length === 0}
              onClick={() =>
                setSelected([...new Set([...scanState.selected, ...visibleHits.map((h) => h.hash)])])
              }
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              全选显示
            </button>
            <button
              type="button"
              disabled={busy || deleting || visibleHits.length === 0}
              onClick={() => {
                const visible = new Set(visibleHits.map((h) => h.hash));
                const next = new Set(scanState.selected);
                for (const h of visible) {
                  if (next.has(h)) next.delete(h);
                  else next.add(h);
                }
                setSelected([...next]);
              }}
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              反选显示
            </button>
            <button
              type="button"
              disabled={busy || deleting || scanState.selected.length === 0}
              onClick={() => setSelected([])}
              className={`${BTN_GHOST_SM} disabled:opacity-40`}
            >
              清空勾选
            </button>
            <span className="flex-1" />
            <button
              type="button"
              disabled={busy || deleting || selectedHits.length === 0}
              onClick={() => addWhitelist.mutate(selectedHits)}
              aria-label="把选中条目加入白名单"
              className={`${BTN_GHOST} disabled:opacity-40`}
            >
              {addWhitelist.isPending ? "加入中…" : `加入白名单（${selectedHits.length}）`}
            </button>
            <button
              type="button"
              disabled={busy || deleting || selectedHits.length === 0}
              onClick={() => setConfirmDelete(true)}
              aria-label="删除选中条目"
              className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
            >
              删除选中（{selectedHits.length}）
            </button>
          </div>

          {visibleHits.length === 0 ? (
            <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
              当前筛选下没有命中，换个模式或清空过滤试试。
            </p>
          ) : (
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              aria-label="限制文案扫描结果滚动区"
              className="scroll-thin mt-2 min-h-16 flex-1 space-y-2 overflow-y-auto pb-1 pr-1"
            >
              {grouped.map(([path, hits]) => {
                const fileSelected = hits.filter((h) => selectedSet.has(h.hash)).length;
                const allFileSelected = fileSelected === hits.length;
                return (
                  <section key={path} aria-label={`文件 ${path} 的命中`} className={`${CARD} px-3 py-2`}>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <label className="flex min-h-11 items-center gap-2 py-1 pr-1 text-[13px] md:min-h-0 md:py-0">
                        <input
                          type="checkbox"
                          aria-label={`全选 ${path} 的 ${hits.length} 条命中`}
                          checked={allFileSelected}
                          disabled={busy || deleting}
                          onChange={(e) => {
                            const hashes = hits.map((h) => h.hash);
                            setSelected(
                              e.target.checked
                                ? [...new Set([...scanState.selected, ...hashes])]
                                : scanState.selected.filter((h) => !hashes.includes(h)),
                            );
                          }}
                          className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
                        />
                        本文件全选
                      </label>
                      <button
                        type="button"
                        onClick={() => onOpenFile(path)}
                        aria-label={`打开文件 ${path}`}
                        className="font-path min-w-0 flex-1 break-all text-left text-[13px] font-medium text-[var(--accent)] underline decoration-dotted underline-offset-2"
                        style={{ minHeight: 0 }}
                      >
                        {path}
                      </button>
                      <span className="shrink-0 text-xs text-[var(--dim)]">
                        {hits[0]?.group} · {hits.length} 条
                        {fileSelected > 0 && ` · 已选 ${fileSelected}`}
                      </span>
                    </div>
                    <ul className="mt-1 divide-y divide-[var(--border)]">
                      {hits.map((h) => (
                        <li key={`${h.hash}-${h.line}`} className="flex items-start gap-2 py-2">
                          <label className="flex min-h-11 shrink-0 items-start py-1 md:min-h-0">
                            <input
                              type="checkbox"
                              aria-label={`选择 ${path} 第 ${h.line} 行：${h.text.slice(0, 60)}`}
                              checked={selectedSet.has(h.hash)}
                              disabled={busy || deleting}
                              onChange={() => toggleHit(h.hash)}
                              className="h-6 w-6 accent-[var(--accent)] md:h-4 md:w-4"
                            />
                          </label>
                          <div className="min-w-0 flex-1">
                            <p className="flex flex-wrap items-center gap-1 text-xs text-[var(--dim)]">
                              <span>第 {h.line} 行</span>
                              {h.labels.map((l) => (
                                <span
                                  key={l}
                                  className={CHIP}
                                  style={{ background: "var(--surface-alt)", color: "var(--warn)" }}
                                >
                                  {l}
                                </span>
                              ))}
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenFile(path, { keyword: h.matched || h.text.slice(0, 20), line: h.line })
                                }
                                aria-label={`在文件中定位 ${path} 第 ${h.line} 行`}
                                className="ml-auto rounded px-2 py-1 text-xs text-[var(--accent)] underline decoration-dotted underline-offset-2"
                                style={{ minHeight: 0 }}
                              >
                                定位
                              </button>
                            </p>
                            <p className="mt-0.5 break-words text-sm leading-relaxed [overflow-wrap:anywhere]">
                              {h.text}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`删除选中的 ${selectedHits.length} 条限制文案？`}
          body={`涉及 ${selectedFiles.length} 个文件：${selectedFiles
            .map(([path, n]) => `${path}（${n} 条）`)
            .join("、")}。空间立即删行，真实删行入写队列、离开空间时统一落盘：落盘时逐文件先备份到记忆备份目录再删对应行，删完回读验证并跑审计；备份可在「记忆备份」里恢复。`}
          confirmLabel="确认删除"
          busy={deleteLines.isPending}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => deleteLines.mutate(selectedHits)}
        />
      )}
    </section>
  );
}
