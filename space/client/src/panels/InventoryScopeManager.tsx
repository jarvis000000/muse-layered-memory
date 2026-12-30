// panels/InventoryScopeManager.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { applyScopeEdit, clearPreservedScopeDraft, effectiveScopeAdded, isScopeDraftDirty, peekPreservedScopeDraft, preserveScopeDraft, type ScopeDraftState } from "../inventoryScopeDraft";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tip } from "../components/Tip";
import { BTN_GHOST, BTN_GHOST_SM, BTN_PRIMARY, CARD, CHIP } from "../lib/constants";
import { patchWriteQueue } from "../lib/overviewSync";
import { type InventoryScope } from "../types";

/** 盘点范围管理：默认范围清单（与采集器静态清单一致）可删（需确认）、
    自定义条目可增删改；保存后经写队列同步到本机
    ~/workspace/memory-tools/inventory-scope.json，下次采集生效，
    只影响采集/显示、不删文件、不影响审计路由。 */
export function InventoryScopeManager() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["inventory-scope"],
    queryFn: () => api.getInventoryScope({}),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Poll while the saved scope is landing; failed states wait
    // for the owner's retry instead of spinning.
    refetchInterval: (q) =>
      q.state.data?.pendingStatus === "pending" ||
      q.state.data?.pendingStatus === "flushing"
        ? 6000
        : false,
  });
  const scope: InventoryScope | undefined = query.data;
  // Draft edits; null = follow server state until the owner
  // edits. Seeded from the preserved draft: switching
  // category/view unmounts this manager, and the unsaved
  // draft must survive the round trip instead of being
  // silently discarded (inventoryScopeDraft preservation).
  const [preservedDraft] = useState(() => peekPreservedScopeDraft());
  const [draftAdded, setDraftAdded] = useState<string[] | null>(
    preservedDraft?.draftAdded ?? null,
  );
  const [draftRemoved, setDraftRemoved] = useState<string[] | null>(
    preservedDraft?.draftRemoved ?? null,
  );
  const [newEntry, setNewEntry] = useState(preservedDraft?.newEntry ?? "");
  const [editIndex, setEditIndex] = useState(preservedDraft?.editIndex ?? -1);
  const [editValue, setEditValue] = useState(preservedDraft?.editValue ?? "");
  const [showDefaults, setShowDefaults] = useState(false);
  const [confirmSave, setConfirmSave] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const serverAdded =
    scope?.added.map((e) => (e.kind === "dir" ? `${e.path}/` : e.path)) ?? [];
  const serverRemoved = scope?.removedDefaults ?? [];
  const added = draftAdded ?? serverAdded;
  const removed = draftRemoved ?? serverRemoved;
  // Dirty is a content comparison (inventoryScopeDraft): a
  // draft reverted to the server state is not dirty, and
  // uncommitted input (typed entry / in-progress edit) counts
  // exactly when folding it in would change what a save
  // submits — requestSave folds it in, so what dirty promises
  // is what saving persists.
  const draftState: ScopeDraftState = {
    serverAdded,
    serverRemoved,
    draftAdded,
    draftRemoved,
    newEntry,
    editIndex,
    editValue,
  };
  const dirty = isScopeDraftDirty(draftState);
  const draftRef = useRef<{ added: string[] | null; removed: string[] | null }>({
    added: null,
    removed: null,
  });
  draftRef.current = { added: draftAdded, removed: draftRemoved };
  // Leave protection: mirror every dirty draft to the
  // preserved store (in-app navigation unmounts this manager;
  // remount re-seeds above) and prompt on page unload while
  // dirty, like the file editor. Clean/saved/discarded state
  // clears the preserved draft. Gated on the scope having
  // loaded: before that, dirty is computed against an empty
  // server state and must not clear a preserved draft.
  useEffect(() => {
    if (!scope) return;
    if (dirty) {
      preserveScopeDraft({
        draftAdded,
        draftRemoved,
        newEntry,
        editIndex,
        editValue,
      });
    } else {
      clearPreservedScopeDraft();
    }
  }, [scope, dirty, draftAdded, draftRemoved, newEntry, editIndex, editValue]);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const save = useMutation({
    mutationFn: (vars: {
      confirmRemoveDefaults: boolean;
      added: string[];
      removedDefaults: string[];
    }) => api.setInventoryScope(vars),
    onSuccess: (r, vars) => {
      setConfirmSave("");
      if (r.needsConfirm) {
        // Server-side confirmation gate (deleting default scope):
        // surface it as the same two-step dialog.
        setConfirmSave(r.error);
        return;
      }
      queryClient.setQueryData(["inventory-scope"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      if (r.ok) {
        // Clear only drafts still equal to what was submitted:
        // edits made while the save was in flight are newer
        // unsaved work and must survive the success callback.
        const same = (a: string[] | null, b: string[]) =>
          a !== null && a.length === b.length && a.every((x, i) => x === b[i]);
        if (same(draftRef.current.added, vars.added)) setDraftAdded(null);
        if (same(draftRef.current.removed, vars.removedDefaults)) {
          setDraftRemoved(null);
        }
        setError("");
        setNotice(
          r.pendingStatus === "pending" || r.pendingStatus === "flushing"
            ? `盘点范围期望已保存（有效条目 ${r.entriesCount} 条，待落盘），同步到本机 inventory-scope.json 已入写队列（待落盘 ${r.writeQueue.total} 项），离开空间时统一落盘；落盘后下次采集生效。`
            : r.pendingFlush
              ? `盘点范围期望已保存（有效条目 ${r.entriesCount} 条），但同步${r.pendingStatus === "failed" ? "落盘失败" : r.pendingStatus === "enqueue-failed" ? "入队失败" : "未确认是否生效"}，尚未生效；可点「重试同步」。`
              : `盘点范围已保存并已同步（有效条目 ${r.entriesCount} 条），下次采集生效。`,
        );
      } else {
        setNotice("");
        setError(r.error || "盘点范围保存失败。");
      }
    },
    onError: (e) => {
      setConfirmSave("");
      setError(e instanceof Error ? e.message : "盘点范围保存失败，请重试。");
    },
  });

  const requestSave = () => {
    setNotice("");
    setError("");
    // Fold uncommitted input (typed entry / in-progress edit)
    // into the draft first: saving must persist exactly what
    // dirty counted, never announce success over a typed entry
    // that was left out of the submitted list. Committing to
    // state also makes the confirm dialog submit the same
    // list, and a failed save keeps the folded draft.
    const effectiveAdded = effectiveScopeAdded(draftState);
    setDraftAdded(effectiveAdded);
    setNewEntry("");
    setEditIndex(-1);
    setEditValue("");
    if (removed.length > 0) {
      setConfirmSave(
        `将删除默认范围 ${removed.length} 条：${removed.join("、")}。下次采集起这些文件不再盘点/显示（不删文件、不影响审计路由与记忆正文）；自定义条目 ${effectiveAdded.length} 条一并保存。确认保存？`,
      );
    } else {
      save.mutate({
        confirmRemoveDefaults: false,
        added: effectiveAdded,
        removedDefaults: [...removed],
      });
    }
  };

  const defaultGroups = useMemo(() => {
    const groups = new Map<string, InventoryScope["defaults"]>();
    for (const d of scope?.defaults ?? []) {
      const list = groups.get(d.label) ?? [];
      list.push(d);
      groups.set(d.label, list);
    }
    return [...groups.entries()];
  }, [scope]);

  const queue = scope?.writeQueue;
  const scopeStatus = scope?.pendingStatus ?? "";
  const scopeRetryable =
    scope?.ok !== false &&
    (scopeStatus === "failed" ||
      scopeStatus === "enqueue-failed" ||
      scopeStatus === "unconfirmed");
  const scopeStatusText =
    scopeStatus === "pending"
      ? "期望范围待落盘（落盘后下次采集生效）"
      : scopeStatus === "flushing"
        ? "期望范围落盘中…"
        : scopeStatus === "failed"
          ? "期望范围落盘失败（未生效）"
          : scopeStatus === "enqueue-failed"
            ? "期望范围入队失败（未生效）"
            : scopeStatus === "unconfirmed"
              ? "期望范围未确认是否生效"
              : scope
                ? "已同步（下次采集生效）"
                : "";
  const retrySync = useMutation({
    mutationFn: () =>
      api.setInventoryScope({
        added:
          scope?.added.map((e) => (e.kind === "dir" ? `${e.path}/` : e.path)) ??
          [],
        removedDefaults: scope?.removedDefaults ?? [],
        confirmRemoveDefaults: (scope?.removedDefaults.length ?? 0) > 0,
      }),
    onSuccess: (r) => {
      queryClient.setQueryData(["inventory-scope"], r);
      patchWriteQueue(queryClient, r.writeQueue);
      if (r.ok) {
        setError("");
        setNotice(
          r.pendingFlush
            ? "盘点范围同步已重新入队，待落盘后下次采集生效。"
            : "盘点范围已同步，下次采集生效。",
        );
      } else {
        setError(r.error || "盘点范围重试同步失败。");
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "盘点范围重试同步失败，请重试。"),
  });
  return (
    <div className={`${CARD} px-3 py-3`}>
      <div className="flex flex-wrap items-center gap-2">
        <Tip
          label="盘点范围管理说明"
          text="默认范围与采集器静态清单一致；可删除默认条目（保存时需确认），可添加 home 内的 .md 文件或目录（以 / 结尾，收集其下 .md；脚本/守卫只读区、密钥与隐藏路径不可添加）。保存后经写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json，下次采集生效，只影响采集/显示，不删文件、不影响审计路由。"
        >
          <h3 className="font-serif-cn text-base font-semibold">盘点范围管理</h3>
        </Tip>
        <span className="text-xs text-[var(--dim)]" role="status">
          {query.isPending || !scope
            ? "正在读取范围…"
            : `有效条目 ${scope.entriesCount} 条 · 自定义 ${scope.added.length} · 已删默认 ${scope.removedDefaults.length}${scope.updatedAt ? ` · 上次保存 ${scope.updatedAt}` : ""}`}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
        变更下次采集生效；同步走写队列到本机 inventory-scope.json
        {queue
          ? queue.total > 0
            ? `（待落盘 ${queue.total} 项${queue.failed > 0 ? `，含失败 ${queue.failed} 项保留重试` : ""}${queue.expectedFlush ? `；${queue.expectedFlush}` : ""}）`
            : "（当前无待落盘项）"
          : ""}
        。{scopeStatusText ? `同步状态：${scopeStatusText}。` : ""}
      </p>
      {(scopeRetryable ||
        scopeStatus === "pending" ||
        scopeStatus === "flushing") && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {scopeRetryable && (
            <button
              type="button"
              className={`${BTN_GHOST_SM} disabled:opacity-50`}
              // Retry re-syncs the SAVED scope; with unsaved
              // draft edits it would announce 已同步 over a
              // state the page is not showing. Save first.
              disabled={retrySync.isPending || dirty}
              title={dirty ? "有未保存修改，先保存盘点范围再重试同步" : undefined}
              onClick={() => retrySync.mutate()}
            >
              {retrySync.isPending ? "重试中…" : "重试同步"}
            </button>
          )}
          {(scopeStatus === "pending" || scopeStatus === "flushing") && (
            <button
              type="button"
              className={`${BTN_GHOST_SM} disabled:opacity-50`}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              刷新状态
            </button>
          )}
        </div>
      )}

      <h4 className="mt-3 text-sm font-semibold">自定义条目</h4>
      {added.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          暂无自定义条目。添加 home 内的 .md 文件（如 ~/notes/想法.md）或目录（如
          ~/notes/，收集其下 .md）。
        </p>
      ) : (
        <ul aria-label="自定义盘点条目" className="mt-1.5 space-y-1.5">
          {added.map((entry, i) => (
            <li
              key={`${entry}-${i}`}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-[var(--border)] px-2 py-1.5"
            >
              {editIndex === i ? (
                <>
                  <input
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    aria-label="编辑自定义条目路径"
                    className="font-path min-h-11 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-[13px] md:min-h-0 md:py-1"
                  />
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    onClick={() => {
                      // Clearing the box removes the entry
                      // (applyScopeEdit), never commits an
                      // empty row the server would reject.
                      setDraftAdded(applyScopeEdit(added, i, editValue));
                      setEditIndex(-1);
                      setEditValue("");
                    }}
                  >
                    确定
                  </button>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    onClick={() => setEditIndex(-1)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <span className="font-path nav-wrap-text min-w-0 flex-1 text-[13px]">
                    ~/{entry}
                  </span>
                  <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
                    {entry.endsWith("/") ? "目录" : "文件"}
                  </span>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    aria-label={`编辑自定义条目 ${entry}`}
                    onClick={() => {
                      setEditIndex(i);
                      setEditValue(entry);
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={BTN_GHOST_SM}
                    aria-label={`删除自定义条目 ${entry}`}
                    onClick={() => {
                      setDraftAdded(added.filter((_, j) => j !== i));
                      // Keep the inline edit pointed at the same
                      // entry after rows above it shift up.
                      if (editIndex > i) setEditIndex(editIndex - 1);
                      else if (editIndex === i) setEditIndex(-1);
                    }}
                  >
                    删除
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex min-w-0 flex-wrap gap-1.5">
        <input
          value={newEntry}
          onChange={(e) => setNewEntry(e.target.value)}
          aria-label="新增自定义盘点路径"
          placeholder="~/notes/ 或 ~/notes/想法.md"
          className="font-path min-h-11 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-[13px] md:min-h-0 md:py-1.5"
        />
        <button
          type="button"
          className={`${BTN_GHOST} disabled:opacity-50`}
          disabled={!newEntry.trim()}
          onClick={() => {
            setDraftAdded([...added, newEntry.trim()]);
            setNewEntry("");
          }}
        >
          添加条目
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">
          默认范围（{scope?.defaults.length ?? 0} 条
          {removed.length > 0 ? `，待删 ${removed.length} 条` : ""}）
        </h4>
        <button
          type="button"
          className={BTN_GHOST_SM}
          aria-expanded={showDefaults}
          onClick={() => setShowDefaults(!showDefaults)}
        >
          {showDefaults ? "收起默认清单" : "展开默认清单"}
        </button>
      </div>
      {showDefaults &&
        defaultGroups.map(([label, entries]) => (
          <div key={label} className="mt-2">
            <h5 className="text-xs font-semibold text-[var(--dim)]">{label}</h5>
            <ul aria-label={`默认范围，${label}`} className="mt-1 space-y-1">
              {entries.map((d) => {
                const isRemoved = removed.includes(d.id);
                return (
                  <li
                    key={d.id}
                    className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-[var(--border)] px-2 py-1"
                  >
                    <span
                      className={`font-path nav-wrap-text min-w-0 flex-1 text-[13px] ${isRemoved ? "text-[var(--dim)] line-through" : ""}`}
                    >
                      ~/{d.path}
                    </span>
                    {d.readonly && (
                      <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
                        脚本/守卫只读
                      </span>
                    )}
                    {isRemoved && (
                      <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>
                        待删除（下次采集不盘点）
                      </span>
                    )}
                    <button
                      type="button"
                      className={BTN_GHOST_SM}
                      aria-label={`${isRemoved ? "恢复" : "删除"}默认范围 ${d.path}`}
                      onClick={() =>
                        setDraftRemoved(
                          isRemoved
                            ? removed.filter((x) => x !== d.id)
                            : [...removed, d.id],
                        )
                      }
                    >
                      {isRemoved ? "恢复" : "删除"}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}

      <div className="mt-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={
            (!dirty && scope?.ok !== false) || save.isPending || query.isPending
          }
          onClick={requestSave}
          aria-label="保存盘点范围"
          className={`${BTN_PRIMARY} flex-1 sm:flex-none disabled:opacity-50`}
        >
          {save.isPending ? "保存中…" : "保存盘点范围（下次采集生效）"}
        </button>
        {dirty && (
          <button
            type="button"
            className={`${BTN_GHOST} flex-1 sm:flex-none`}
            onClick={() => {
              setDraftAdded(null);
              setDraftRemoved(null);
              setNewEntry("");
              setEditIndex(-1);
              setEditValue("");
              setError("");
            }}
          >
            放弃未保存修改
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {notice}
        </p>
      )}
      {(error || scope?.error || query.isError) && (
        <p role="alert" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error || scope?.error || "盘点范围读取失败，请重试。"}
        </p>
      )}
      {confirmSave && (
        <ConfirmDialog
          title="确认删除默认范围并保存？"
          body={confirmSave}
          confirmLabel="确认保存（下次采集生效）"
          busy={save.isPending}
          onCancel={() => setConfirmSave("")}
          onConfirm={() =>
            save.mutate({
              confirmRemoveDefaults: true,
              added: [...added],
              removedDefaults: [...removed],
            })
          }
        />
      )}
    </div>
  );
}
