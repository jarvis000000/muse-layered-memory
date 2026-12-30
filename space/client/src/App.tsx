// App.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api } from "./api";
import { makePathResolver, type PathResolver } from "./markdown";
import { createHotMergeTracker, resolveFetchedOverview, shouldFlushOnLeave } from "./hotMerge";
import { WriteQueueStatus } from "./components/WriteQueue";
import { ABOUT, ALL, BACKUPS, BTN_GHOST, BTN_PRIMARY, HOOKS, INVENTORY, RESTRICT, RUNS, WAKE, WHITELIST } from "./lib/constants";
import { fileName } from "./lib/format";
import { backgroundRefreshOverview, setLastOverviewFetchAt, markOverviewRefreshPending, patchOverview, patchOverviewFromRunsPoll, runHotMergeSnapshot } from "./lib/overviewSync";
import { AboutPanel } from "./panels/AboutPanel";
import { FileDetail } from "./panels/FileDetail";
import { OverviewPanel } from "./panels/OverviewPanel";
import { RestrictPanel } from "./panels/RestrictPanel";
import { RunsPanel } from "./panels/RunsPanel";
import { WakeDialog } from "./panels/WakeDialog";
import { WhitelistPanel } from "./panels/WhitelistPanel";
import { BackupDetail, BackupsPanel } from "./panels/backups";
import { FilePanel, InventoryPanel } from "./panels/files";
import { HookDetail, HookPanel } from "./panels/hooks";
import { CategoryNav, MobileBottomNav, MobileCategorySheet } from "./panels/nav";
import { type GrepResult, type NavSnapshot, type Overview, type ScanState, type SortKey, type TreeOpenState, type TreeRootId, type View, type WakeKind } from "./types";

/* ---------------- app shell + navigation stack ---------------- */

export function App() {
  const queryClient = useQueryClient();
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: async () => {
      setLastOverviewFetchAt(Date.now());
      // Background-refresh path shares the hot-merge version
      // guard: a response older than the standing cache, or
      // fetched across a cache change, never overwrites it.
      const before = queryClient.getQueryData<Overview>(["overview"]);
      const fresh = await api.getOverview({});
      const current = queryClient.getQueryData<Overview>(["overview"]);
      const resolved = resolveFetchedOverview(before, current, fresh);
      if (resolved.decision === "retry-changed") {
        // Keep the standing cache; re-pend so the next
        // page-leave/foreground retries the refresh.
        markOverviewRefreshPending();
        setLastOverviewFetchAt(0);
      }
      return resolved.value;
    },
    // Hot update only: never refetch the whole overview on focus /
    // reconnect / interval. Mutations patch in place; navigation and
    // foreground return background-merge (throttled); task status
    // polls getRuns below and patches only the runs slice.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const runsNeedPoll = (overview.data?.runs ?? []).some(
    (r) =>
      r.status === "running" ||
      r.pushState === "pending" ||
      r.pushState === "waiting",
  );
  const queueFlushing = (overview.data?.writeQueue.flushing ?? 0) > 0;
  // Lightweight poll while the space is open (DB only): task status,
  // write-queue counts and the external snapshot version. Faster while
  // a task runs / the queue is landing, slower when idle. This is also
  // the page heartbeat that tells the server "owner is in the space,
  // batch writes until leave".
  const runsPoll = useQuery({
    queryKey: ["runs"],
    queryFn: () => api.getRuns({}),
    enabled: !!overview.data?.isOwner,
    refetchInterval: runsNeedPoll || queueFlushing ? 6000 : 12000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const prevRunningIds = useRef<Set<number> | null>(null);
  const hotMergeTracker = useRef(createHotMergeTracker());
  const viewRef = useRef<View>({ type: "panel" });
  // AI edited files -> agent pushed a new snapshot -> external version
  // changed: merge the fresh overview + open file/backup content in
  // place. View, route, scroll, search, category and edit state are
  // component state and are never touched; FileDetail itself decides
  // preview refresh vs editing-conflict prompt from the patched cache.
  const hotMergeSnapshot = useCallback(
    async (targetVersion: string) => {
      await runHotMergeSnapshot(
        {
          tracker: hotMergeTracker.current,
          getOverview: () => api.getOverview({}),
          readFile: (path) => api.readFile({ path }),
          readBackup: (name) => api.readBackup({ name }),
          getOverviewCache: () =>
            queryClient.getQueryData<Overview>(["overview"]),
          setOverviewCache: (overview) =>
            patchOverview(queryClient, () => overview),
          getFileCache: (path) => queryClient.getQueryData(["file", path]),
          setFileCache: (path, file) =>
            queryClient.setQueryData(["file", path], file),
          getBackupCache: (name) =>
            queryClient.getQueryData(["backup", name]),
          setBackupCache: (name, backup) =>
            queryClient.setQueryData(["backup", name], backup),
          getView: () => viewRef.current,
        },
        targetVersion,
      );
    },
    [queryClient],
  );
  useEffect(() => {
    const polled = runsPoll.data;
    if (!polled) return;
    const cached = queryClient.getQueryData<Overview>(["overview"]);
    if (!cached) return;
    const runningIds = new Set(
      polled.runs.filter((r) => r.status === "running").map((r) => r.id),
    );
    const prev = prevRunningIds.current;
    prevRunningIds.current = runningIds;
    const patched = patchOverviewFromRunsPoll(cached, polled);
    if (patched !== cached) {
      patchOverview(queryClient, (old) => patchOverviewFromRunsPoll(old, polled));
    }
    // Seed completeness: with a file/backup open, the overview
    // cache version alone does not prove that content merged —
    // an incomplete seed must not adopt a partial merge.
    hotMergeTracker.current.seed(
      cached.snapshotVersion,
      viewRef.current.type !== "file" && viewRef.current.type !== "backup",
    );
    const mergeTarget = hotMergeTracker.current.observe(
      polled.snapshotVersion,
    );
    if (mergeTarget) void hotMergeSnapshot(mergeTarget);
    if (prev && [...prev].some((id) => !runningIds.has(id))) {
      markOverviewRefreshPending();
    }
    // dataUpdatedAt is a dependency on purpose: a poll whose
    // payload is structurally identical keeps the same `data`
    // identity, and without the timestamp this effect would not
    // re-run — a failed hot-merge would then never retry (after
    // its backoff) until some unrelated field changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runsPoll.data, runsPoll.dataUpdatedAt]);
  // Leaving the space / page hidden: flush the write queue in ONE
  // batched wake (keepalive fetch so it survives page teardown; the
  // server no-ops when the queue is empty and never double-wakes a
  // flushing batch). Returning to the foreground hot-merges whatever
  // landed meanwhile — never a page reload.
  const lastFlushOnLeaveRef = useRef(0);
  useEffect(() => {
    const flushOnLeave = () => {
      // visibilitychange(hidden) and pagehide fire back-to-back
      // on leave, and repeated tab switching must not send a
      // leave flush per switch: one per throttle window (ops
      // inside the window land via next leave/manual/stranded).
      const now = Date.now();
      if (!shouldFlushOnLeave(lastFlushOnLeaveRef.current, now)) return;
      lastFlushOnLeaveRef.current = now;
      try {
        void fetch("./actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "flushWriteQueue",
            args: { reason: "leave" },
          }),
          keepalive: true,
          credentials: "same-origin",
        }).catch(() => undefined);
      } catch {
        // Queue stays pending; next open/leave/manual flush retries.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        markOverviewRefreshPending();
        flushOnLeave();
      } else {
        void queryClient.refetchQueries({ queryKey: ["runs"] });
        backgroundRefreshOverview(queryClient);
      }
    };
    const onPageHide = () => flushOnLeave();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [queryClient]);

  const [category, setCategory] = useState<string>(ALL);
  const [view, setView] = useState<View>({ type: "panel" });
  viewRef.current = view;
  const [stack, setStack] = useState<NavSnapshot[]>([]);
  // The wake dialog stays mounted (hidden) while navigating into a file,
  // so 返回上一页 reopens the same conversation instead of a fresh one.
  const [dialogKind, setDialogKind] = useState<WakeKind | null>(null);
  const [dialogVisible, setDialogVisible] = useState(false);
  // Session to restore when the dialog opens (from 任务记录「打开对话」);
  // null means a brand-new session_id is generated on open.
  const [dialogSessionId, setDialogSessionId] = useState<string | null>(null);
  const [dialogNonce, setDialogNonce] = useState(0);
  // Phone-only category picker sheet (desktop uses the left sidebar).
  const [categorySheetOpen, setCategorySheetOpen] = useState(false);
  // Tree roots （方案内置/我的记忆） default expanded; collapse state is
  // kept for the page session (category switches and sheet reopen don't
  // reset it), a refresh restores the default.
  const [treeOpen, setTreeOpen] = useState<TreeOpenState>({
    builtin: true,
    own: true,
  });
  const toggleTreeRoot = (id: TreeRootId) =>
    setTreeOpen((prev) => ({ ...prev, [id]: !prev[id] }));
  const [notice, setNotice] = useState("");
  // Dual search state lives here so back-navigation restores queries + hits:
  // nameQuery filters the file list, contentQuery greps file contents.
  const [nameQuery, setNameQuery] = useState("");
  const [contentQuery, setContentQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("default");
  const [grepResult, setGrepResult] = useState<GrepResult | null>(null);
  // Content-search hit to locate/highlight when the file detail opens.
  const [fileHighlight, setFileHighlight] = useState<{
    path: string;
    keyword: string;
    line: number;
  } | null>(null);
  const [scanState, setScanState] = useState<ScanState>({
    result: null,
    selected: [],
    includeScripts: false,
    pendingRunId: null,
    handledRunId: null,
    notice: "",
    error: "",
  });
  const detailScroll = useRef(new Map<string, number>());
  // Scroll position per panel category (the page itself never
  // scrolls): each list remembers its own place, switching category
  // never inherits another list's offset, first visit starts at top.
  const panelScroll = useRef(new Map<string, number>());

  const data = overview.data;
  const resolvePath: PathResolver = useMemo(
    () => makePathResolver((data?.files ?? []).map((f) => f.path)),
    [data?.files],
  );

  const snapshotNow = (): NavSnapshot => ({
    view,
    category,
    dialogKind,
    dialogVisible,
    scrollY: view.type === "panel" ? (panelScroll.current.get(category) ?? 0) : 0,
  });

  const openFile = (
    path: string,
    highlight?: { keyword: string; line: number } | null,
  ) => {
    if (view.type === "file" && view.path === path && !dialogVisible) {
      // Already on this file: a search hit only updates the highlight
      // in place — it never switches preview/edit mode or route.
      if (highlight) {
        setFileHighlight({ path, keyword: highlight.keyword, line: highlight.line });
      }
      return;
    }
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setFileHighlight(
      highlight ? { path, keyword: highlight.keyword, line: highlight.line } : null,
    );
    const file = data?.files.find((f) => f.path === path);
    if (file) setCategory(file.group);
    setView({ type: "file", path });
  };
  const openHook = (id: string) => {
    if (view.type === "hook" && view.id === id && !dialogVisible) return;
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setCategory(HOOKS);
    setView({ type: "hook", id });
  };
  const openBackup = (name: string) => {
    if (view.type === "backup" && view.name === name && !dialogVisible) return;
    backgroundRefreshOverview(queryClient);
    setStack((prev) => [...prev, snapshotNow()]);
    setDialogVisible(false);
    setCategory(BACKUPS);
    setView({ type: "backup", name });
  };
  const openWake = (kind: WakeKind, sessionId?: string) => {
    setCategorySheetOpen(false);
    setDialogKind(kind);
    setDialogSessionId(sessionId ?? null);
    setDialogNonce((n) => n + 1);
    setDialogVisible(true);
  };
  const closeDialog = () => {
    backgroundRefreshOverview(queryClient);
    setDialogKind(null);
    setDialogSessionId(null);
    setDialogVisible(false);
  };
  const clearSearch = () => {
    setNameQuery("");
    setContentQuery("");
    setGrepResult(null);
    setFileHighlight(null);
  };
  /** Breadcrumb / home jump: reset the chain, land on a panel category. */
  const jumpToPanel = (cat: string) => {
    backgroundRefreshOverview(queryClient);
    setStack([]);
    setCategorySheetOpen(false);
    closeDialog();
    clearSearch();
    setCategory(cat);
    setView({ type: "panel" });
  };
  const goHome = () => jumpToPanel(ALL);
  const goBack = () => {
    // Leaving this page: background-merge fresh overview data so the
    // page returned to already shows updated files/counts.
    backgroundRefreshOverview(queryClient);
    const prev = stack[stack.length - 1];
    if (!prev) {
      goHome();
      return;
    }
    setStack((s) => s.slice(0, -1));
    if (prev.view.type === "panel") panelScroll.current.set(prev.category, prev.scrollY);
    setCategory(prev.category);
    setView(prev.view);
    setDialogKind(prev.dialogKind);
    setDialogVisible(prev.dialogVisible);
  };
  const selectCategory = (c: string) => {
    backgroundRefreshOverview(queryClient);
    setCategorySheetOpen(false);
    setStack([]);
    clearSearch();
    setCategory(c);
    setView({ type: "panel" });
  };

  // Stable identity so memoized Markdown previews don't re-parse on
  // every background data merge; always calls the latest openFile.
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  const stableOpenFile = useCallback(
    (path: string, highlight?: { keyword: string; line: number } | null) =>
      openFileRef.current(path, highlight),
    [],
  );

  const backTarget = stack[stack.length - 1];
  const backLabel = !backTarget
    ? "主页"
    : backTarget.dialogVisible && backTarget.dialogKind
      ? `${WAKE[backTarget.dialogKind].label}对话`
      : backTarget.view.type === "file"
        ? fileName(backTarget.view.path)
        : backTarget.view.type === "hook"
          ? (data?.hooks.find((h) => h.id === (backTarget.view as { id: string }).id)?.name ?? "定时任务")
          : backTarget.view.type === "backup"
            ? "记忆备份"
            : "文件列表";

  if (overview.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-[var(--dim)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        正在读取记忆快照…
      </div>
    );
  }
  if (overview.error || !data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="text-[var(--text)]">读取失败，请重试。</p>
        <button
          type="button"
          onClick={() => overview.refetch()}
          className={`mt-4 ${BTN_PRIMARY} px-5`}
        >
          重新读取
        </button>
      </div>
    );
  }
  if (!data.isOwner) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-[var(--dim)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        这是用户的私人记忆空间，只有用户能查看和编辑。
      </div>
    );
  }

  const dialog = dialogKind && (
    <WakeDialog
      key={`${dialogKind}-${dialogNonce}`}
      kind={dialogKind}
      initialSessionId={dialogSessionId}
      hidden={!dialogVisible}
      runs={data.runs.filter((r) => r.kind === dialogKind)}
      resolvePath={resolvePath}
      onOpenPath={stableOpenFile}
      onClose={closeDialog}
    />
  );

  /* Detail pages: breadcrumb + actions fixed, content scrolls in its own
     container below; the page itself never scrolls. */
  if (view.type === "file" || view.type === "hook" || view.type === "backup") {
    const hookDetail =
      view.type === "hook" ? data.hooks.find((h) => h.id === view.id) : undefined;
    const scrollKey =
      view.type === "file"
        ? `file:${view.path}`
        : view.type === "hook"
          ? `hook:${view.id}`
          : `backup:${view.name}`;
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3">
          {data.writeQueue.total > 0 && (
            <div className="flex shrink-0 items-center pt-2">
              <WriteQueueStatus queue={data.writeQueue} />
            </div>
          )}
          {view.type === "file" ? (
            <FileDetail
              key={view.path}
              path={view.path}
              file={data.files.find((f) => f.path === view.path)}
              highlight={
                fileHighlight?.path === view.path
                  ? { keyword: fileHighlight.keyword, line: fileHighlight.line }
                  : null
              }
              resolvePath={resolvePath}
              onOpenPath={stableOpenFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbGroup={(g) => jumpToPanel(g)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
              onDeleted={(msg) => {
                // Back to the list in place: category, search queries
                // and panel scroll are all preserved, no reload.
                setNotice(msg);
                setStack([]);
                setDialogVisible(false);
                setFileHighlight(null);
                detailScroll.current.delete(scrollKey);
                setView({ type: "panel" });
              }}
            />
          ) : hookDetail ? (
            <HookDetail
              key={hookDetail.id}
              hook={hookDetail}
              runs={data.runs}
              resolvePath={resolvePath}
              onOpenPath={openFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbHooks={() => jumpToPanel(HOOKS)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
              onWakeCleanup={() => openWake("cleanup")}
              onWakeAudit={() => openWake("audit")}
            />
          ) : view.type === "backup" ? (
            <BackupDetail
              key={view.name}
              name={view.name}
              backup={data.backups.find((b) => b.name === view.name)}
              backupDir={data.backupDir}
              resolvePath={resolvePath}
              onOpenPath={openFile}
              onBack={goBack}
              backLabel={backLabel}
              onHome={goHome}
              onCrumbBackups={() => jumpToPanel(BACKUPS)}
              initialScroll={detailScroll.current.get(scrollKey) ?? 0}
              onScrollChange={(y) => detailScroll.current.set(scrollKey, y)}
            />
          ) : (
            <div className="py-16 text-center text-[var(--dim)]">
              <p>这个任务不在当前快照里。</p>
              <button type="button" onClick={goBack} className={`mt-4 ${BTN_GHOST}`}>
                返回上一页
              </button>
            </div>
          )}
        </main>
        {dialog}
      </div>
    );
  }

  /* Home panel: fixed-height shell. Overview, category nav and the search
     bar stay put; only the list container below the search bar scrolls. */
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3 pb-2">
        <OverviewPanel
          data={data}
          onWake={openWake}
          onScan={() => selectCategory(RESTRICT)}
          onOpenHook={openHook}
          onNotice={setNotice}
        />
        {data.error && (
          <p
            role="alert"
            className="mt-2 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]"
          >
            {data.error}
          </p>
        )}
        {notice && (
          <div
            role="status"
            className="mt-2 flex shrink-0 items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
          >
            <p className="min-w-0 flex-1">{notice}</p>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setNotice("")}
              className="-my-1 flex h-11 w-11 shrink-0 items-center justify-center rounded text-[var(--dim)] md:h-auto md:w-auto md:px-2.5 md:py-2"
            >
              ✕
            </button>
          </div>
        )}

        <div className="mt-2 flex min-h-0 flex-1 flex-col md:flex-row md:gap-4">
          <CategoryNav
            data={data}
            category={category}
            onSelect={selectCategory}
            treeOpen={treeOpen}
            onToggleTreeRoot={toggleTreeRoot}
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {category === HOOKS ? (
              <HookPanel
                key={category}
                hooks={data.hooks}
                onOpenHook={openHook}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === BACKUPS ? (
              <BackupsPanel
                key={category}
                data={data}
                onOpenBackup={openBackup}
                  initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === INVENTORY ? (
              <InventoryPanel
                key={category}
                data={data}
                onSelectCategory={selectCategory}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === RESTRICT ? (
              <RestrictPanel
                key={category}
                data={data}
                scanState={scanState}
                setScanState={setScanState}
                onOpenFile={openFile}
                onOpenWhitelist={() => selectCategory(WHITELIST)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === WHITELIST ? (
              <WhitelistPanel
                key={category}
                onOpenFile={openFile}
                onScan={() => selectCategory(RESTRICT)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === ABOUT ? (
              <AboutPanel
                key={category}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : category === RUNS ? (
              <RunsPanel
                key={category}
                  runs={data.runs}
                  runsCapped={data.runsCapped ?? false}
                onWake={openWake}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            ) : (
              <FilePanel
                key={category}
                data={data}
                category={category}
                nameQuery={nameQuery}
                onNameQueryChange={setNameQuery}
                contentQuery={contentQuery}
                onContentQueryChange={setContentQuery}
                sort={sort}
                onSortChange={setSort}
                grepResult={grepResult}
                onGrepResult={setGrepResult}
                onOpenFile={openFile}
                onOpenCategorySheet={() => setCategorySheetOpen(true)}
                initialScroll={panelScroll.current.get(category) ?? 0}
                onScrollChange={(y) => {
                  panelScroll.current.set(category, y);
                }}
              />
            )}
          </div>
        </div>
        <div aria-hidden="true" className="pb-safe hidden shrink-0 md:block" />
      </main>
      <MobileBottomNav data={data} category={category} onSelect={selectCategory} />
      {categorySheetOpen && (
        <MobileCategorySheet
          data={data}
          category={category}
          onSelect={selectCategory}
          onClose={() => setCategorySheetOpen(false)}
          treeOpen={treeOpen}
          onToggleTreeRoot={toggleTreeRoot}
        />
      )}
      {dialog}
    </div>
  );
}
export { AuditWarningsDialogContent, AuditWarningsDialog } from "./components/AuditDialog";
export { ConfirmDialog } from "./components/ConfirmDialog";
export { SyncBanner } from "./components/SyncBanner";
export { TaskDetailDialog } from "./components/TaskDetailDialog";
export { AUDIT_DIALOG_Z_INDEX, CONFIRM_DIALOG_Z_INDEX } from "./lib/constants";
export { patchOverviewFromRunsPoll, runHotMergeSnapshot } from "./lib/overviewSync";
export { sessionStatus, groupSessions } from "./lib/sessions";
export { syncFailureFromRun, syncFailureFromRefreshError, currentSyncFailure, auditDialogStaysOpen, auditStatusCopy, refreshMemoryArgs } from "./lib/syncFailure";
export { type Overview, type RunsPoll, type Run, type SessionGroup, type HotMergeDeps, type SyncFailureInstance, type RefreshMemorySource } from "./types";
