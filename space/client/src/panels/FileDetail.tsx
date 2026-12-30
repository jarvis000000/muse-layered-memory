// panels/FileDetail.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { Markdown, type PathResolver } from "../markdown";
import { isOwnSaveEcho } from "../hotMerge";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DetailBreadcrumb } from "../components/DetailBreadcrumb";
import { Tip } from "../components/Tip";
import { BTN_GHOST, BTN_GHOST_SM, BTN_PRIMARY, CARD, CHIP, HERMES_GROUP, HERMES_NOTE, OVERWRITE_NOTE } from "../lib/constants";
import { codePointLength, fileName, fmtShanghaiTime, fmtSize } from "../lib/format";
import { findOccurrences, markOccurrences } from "../lib/search";
import { FIELDS, type MemFile, type Overview } from "../types";

export function FileDetail({
  path,
  file,
  highlight,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbGroup,
  initialScroll,
  onScrollChange,
  onDeleted,
}: {
  path: string;
  file: MemFile | undefined;
  highlight: { keyword: string; line: number } | null;
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbGroup: (group: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
  onDeleted: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["file", path],
    queryFn: () => api.readFile({ path }),
    // Hot update: while this page is open its content is never
    // refetched under the user (no interval/focus/broadcast); leaving
    // and returning remounts and fetches fresh in the background,
    // cached text shown meanwhile.
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // File detail ALWAYS opens in preview — including arriving from a
  // search hit. Edit is entered only by pressing 编辑.
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  draftRef.current = draft;
  const [confirmingExit, setConfirmingExit] = useState(false);
  // Navigation requested while dirty (breadcrumb/home/group/
  // in-file link): held until the discard confirmation, instead
  // of unmounting the editor and silently losing the draft.
  const pendingExitRef = useRef<(() => void) | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [savedMsg, setSavedMsg] = useState("");
  // AI edited this file while it is open: hot-merged content arrives via
  // the file cache. Preview just re-renders in place; editing with
  // unsaved changes keeps the draft and shows a conflict prompt instead
  // of overwriting (conflict = the AI's latest content).
  const [conflict, setConflict] = useState<string | null>(null);
  const baseContentRef = useRef<string | null>(null);
  const ownSaveRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Preview and editor keep separate positions; neither overwrites
  // the other (the edit container is overflow-hidden, its scrollTop
  // collapses to 0 and must never be reported as the preview place).
  const previewScroll = useRef(initialScroll);
  const editScroll = useRef(0);
  const restoringScroll = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const backdropInnerRef = useRef<HTMLDivElement>(null);
  const hitRefs = useRef<Array<HTMLElement | null>>([]);
  // Search hits highlight in BOTH states without changing state:
  // preview marks occurrences inside the rendered Markdown, edit
  // marks them on a backdrop layer behind the textarea. The 命中高亮
  // toggle only shows/hides marks; it never switches preview/edit.
  // 上一处/下一处 cycle through every occurrence (wrapping at both
  // ends) in either state, and switching state keeps currentHit.
  const [showHighlight, setShowHighlight] = useState(!!highlight);
  // Large-file lazy preview: render the first chunk, expand on demand
  // (full text is already loaded for editing/search; this keeps the
  // phone DOM light). Highlight view always shows the full text.
  const PREVIEW_CHUNK = 60_000;
  const [previewChars, setPreviewChars] = useState(PREVIEW_CHUNK);
  useEffect(() => {
    setPreviewChars(PREVIEW_CHUNK);
  }, [path]);
  const [currentHit, setCurrentHit] = useState(0);
  const hitInitKey = useRef("");
  useEffect(() => {
    // A (new) search hit arriving on this file turns marks on in
    // place; mode (preview/edit) is deliberately not touched.
    if (highlight) setShowHighlight(true);
    hitRefs.current = [];
  }, [path, highlight?.keyword, highlight?.line]);

  // Restore only once content has rendered (restoring into the
  // still-empty container clamps to 0 and the scroll event would
  // overwrite this file's saved place). Hot updates afterwards do
  // not re-restore, so the reading position never jumps.
  const previewRestored = useRef(false);
  useEffect(() => {
    if (previewRestored.current || !query.data || query.data.error) return;
    previewRestored.current = true;
    restoringScroll.current = true;
    requestAnimationFrame(() => {
      if (scrollRef.current && mode === "preview")
        scrollRef.current.scrollTop = previewScroll.current;
      restoringScroll.current = false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data]);

  const save = useMutation({
    mutationFn: (content: string) => api.saveFile({ path, content }),
    onSuccess: (result, content) => {
      if (!result.ok) {
        setSaveError(result.error || "保存失败。");
        return;
      }
      ownSaveRef.current = content;
      const msg = result.note
        ? `${path} ${result.note}`
        : `已保存 ${path}（${fmtSize(result.sizeBytes)}）${result.backupPath ? `，原文件备份在 ${result.backupPath}` : ""}。`;
      // In-place update only — never refetch (that reloaded
      // the whole page): patch the file cache with the saved content
      // and the overview cache with new meta + the fresh backup, and
      // keep the detail scroll position where the user was reading.
      const keepScroll = scrollRef.current?.scrollTop ?? 0;
      queryClient.setQueryData<ApiResponse<typeof api, "readFile">>(
        ["file", path],
        (old) =>
          old
            ? {
                ...old,
                content,
                sizeBytes: result.sizeBytes,
                modifiedAt: result.modifiedAt || old.modifiedAt,
                totalChars: content.length,
                hasMore: false,
                error: "",
              }
            : old,
      );
      queryClient.setQueryData<Overview>(["overview"], (old) => {
        if (!old) return old;
        const backups =
          result.backupName && !old.backups.some((b) => b.name === result.backupName)
            ? [
                {
                  name: result.backupName,
                  sizeBytes: result.backupSizeBytes,
                  modifiedAt: result.backupModifiedAt,
                  sourcePath: path,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.map((f) =>
            f.path === path
              ? {
                  ...f,
                  sizeBytes: result.sizeBytes,
                  chars: codePointLength(content),
                  modifiedAt: result.modifiedAt || f.modifiedAt,
                  contentHash: "",
                }
              : f,
          ),
          memoryChars: path === "~/MEMORY.md" ? codePointLength(content) : old.memoryChars,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: result.writeQueue,
        };
      });
      setConflict(null);
      setSaveError("");
      setConfirmingExit(false);
      pendingExitRef.current = null;
      if (draftRef.current !== null && draftRef.current !== content) {
        // Edited again while this save was in flight: the newer
        // draft is unsaved work — stay in edit mode with it,
        // only the saved baseline moved underneath.
        setSavedMsg(`${msg}保存期间又有新的修改，仍未保存。`);
        return;
      }
      setSavedMsg(msg);
      setDraft(null);
      setMode("preview");
      requestAnimationFrame(() => {
        if (highlight && showHighlight) {
          hitRefs.current[clampedHit]?.scrollIntoView({ block: "center" });
        } else if (scrollRef.current) {
          scrollRef.current.scrollTop = keepScroll;
        }
      });
    },
    onError: (e) => {
      setSaveError(e instanceof Error ? e.message : "保存失败，请重试。");
    },
  });

  const deleteFile = useMutation({
    mutationFn: () => api.deleteFile({ path }),
    onSuccess: (result) => {
      setConfirmingDelete(false);
      if (!result.ok) {
        setDeleteError(result.error || "删除失败，原文件未动。");
        return;
      }
      // Patch the overview in place (file gone, backup registered,
      // counts adjusted), drop the file cache, return to the list —
      // category/search/scroll preserved by the parent, no reload.
      queryClient.setQueryData<Overview>(["overview"], (old) => {
        if (!old) return old;
        const backups =
          result.backupName && !old.backups.some((b) => b.name === result.backupName)
            ? [
                {
                  name: result.backupName,
                  sizeBytes: result.backupSizeBytes,
                  modifiedAt: result.backupModifiedAt,
                  sourcePath: path,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.filter((f) => f.path !== path),
          memoryChars: path === "~/MEMORY.md" ? 0 : old.memoryChars,
          topicCount: /^~\/memory\/topics\//.test(path)
            ? Math.max(0, old.topicCount - 1)
            : old.topicCount,
          dailyCount: /^~\/memory\/\d{4}-\d{2}-\d{2}\.md$/.test(path)
            ? Math.max(0, old.dailyCount - 1)
            : old.dailyCount,
          peopleCount:
            /^~\/memory\/people\//.test(path) && !path.endsWith("/INDEX.md")
              ? Math.max(0, old.peopleCount - 1)
              : old.peopleCount,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          whitelistCount: Math.max(0, old.whitelistCount - result.prunedWhitelist),
          writeQueue: result.writeQueue,
        };
      });
      queryClient.removeQueries({ queryKey: ["file", path] });
      onDeleted(
        `${path} ${result.note || "已删除。"}${result.prunedWhitelist > 0 ? `该文件的失效白名单记录已清理 ${result.prunedWhitelist} 条。` : ""}`,
      );
    },
    onError: (e) => {
      setConfirmingDelete(false);
      setDeleteError(e instanceof Error ? e.message : "删除失败，原文件未动。");
    },
  });

  const content = draft ?? query.data?.content ?? "";
  const dirty = draft !== null && draft !== (query.data?.content ?? "");

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // Hot merge of AI edits: when the cached content changes under this
  // open page (snapshot version poll patched it), preview re-renders in
  // place; editing without local changes follows the latest content;
  // editing WITH unsaved changes keeps the draft untouched and prompts
  // a conflict instead of overwriting either side.
  useEffect(() => {
    const next = query.data?.content;
    if (next === undefined) return;
    const prev = baseContentRef.current;
    baseContentRef.current = next;
    if (prev === null || prev === next) return;
    if (isOwnSaveEcho(next, ownSaveRef.current)) {
      ownSaveRef.current = null;
      return;
    }
    // Not our echo: an external change arriving in the same
    // batch as our save patch must still prompt, not be
    // swallowed by the own-save flag.
    ownSaveRef.current = null;
    if (mode === "edit" && draft !== null && draft !== prev && draft !== next) {
      setConflict(next);
    } else if (mode === "edit" && draft !== null && draft === prev) {
      setDraft(null);
      setSavedMsg("内容已热更新：AI 修改了这个文件，已原地合并（未刷新页面）。");
    } else if (mode === "preview") {
      setSavedMsg("内容已热更新：AI 修改了这个文件，已原地合并（未刷新页面）。");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data?.content]);
  const readonly = query.data?.readonly ?? file?.readonly ?? false;
  const isMarkdown = path.endsWith(".md");

  // Every occurrence of the search keyword in the current text (the draft
  // while editing, so counts stay truthful as the user types).
  const hits = useMemo(
    () => (highlight ? findOccurrences(content, highlight.keyword) : []),
    [content, highlight],
  );
  const clampedHit =
    hits.length === 0 ? 0 : Math.min(currentHit, hits.length - 1);
  const currentOccurrence = hits[clampedHit];

  const registerHitRef = useCallback(
    (index: number, el: HTMLElement | null) => {
      hitRefs.current[index] = el;
    },
    [],
  );
  const mdHighlight = useMemo(
    () =>
      highlight && showHighlight
        ? { keyword: highlight.keyword, currentHit: clampedHit, registerHitRef }
        : null,
    [highlight, showHighlight, clampedHit, registerHitRef],
  );
  // Editor backdrop marks (recomputed as the draft changes).
  const editorMarks = useMemo(
    () =>
      highlight && showHighlight && mode === "edit"
        ? markOccurrences(content, highlight.keyword, clampedHit, "editor")
        : null,
    [highlight, showHighlight, mode, content, clampedHit],
  );
  const syncBackdrop = () => {
    const ta = textareaRef.current;
    const inner = backdropInnerRef.current;
    if (ta && inner) {
      inner.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    }
  };
  // Land on the occurrence the search pointed at (first hit on/after
  // its line), once per file+keyword+line, when content arrives.
  useEffect(() => {
    if (!highlight || !query.data || query.data.error) return;
    const key = `${path}|${highlight.keyword}|${highlight.line}`;
    if (hitInitKey.current === key) return;
    hitInitKey.current = key;
    const occs = findOccurrences(query.data.content, highlight.keyword);
    const at = occs.findIndex((o) => o.line >= highlight.line);
    setCurrentHit(at === -1 ? 0 : at);
  }, [path, highlight, query.data]);
  const scrollToHit = (index: number) => {
    hitRefs.current[index]?.scrollIntoView({ block: "center" });
  };
  // Preview: keep the current occurrence centred whenever it changes,
  // marks toggle on, state switches back to preview, or content loads.
  const contentLoaded = !!query.data && !query.data.error;
  useEffect(() => {
    if (mode !== "preview" || !showHighlight || !highlight || !contentLoaded)
      return;
    const t = setTimeout(() => scrollToHit(clampedHit), 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, showHighlight, highlight, contentLoaded, clampedHit]);

  /** Editor jump: focus the textarea, select the occurrence text and
      scroll it to the middle of the editor. The offset is measured with
      a mirror element that copies the textarea's exact font, padding,
      border and width, so soft-wrapped long lines and padding are
      accounted for — (line-1)*lineHeight alone drifts badly once lines
      wrap, which was the reported 上一处/下一处偏差. */
  const jumpInEditor = (index: number) => {
    const occ = hits[index];
    const ta = textareaRef.current;
    if (!occ || !highlight || !ta) return;
    const cs = getComputedStyle(ta);
    const lineHeight = parseFloat(cs.lineHeight) || 20;
    const mirror = document.createElement("div");
    mirror.setAttribute("aria-hidden", "true");
    mirror.style.cssText = [
      "position:absolute",
      "visibility:hidden",
      "top:0",
      "left:-99999px",
      "box-sizing:border-box",
      `width:${ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`,
      `padding:${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
      `border:${cs.borderTopWidth} solid transparent`,
      `font:${cs.fontStyle} ${cs.fontVariant} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`,
      `letter-spacing:${cs.letterSpacing}`,
      "white-space:pre-wrap",
      "overflow-wrap:break-word",
      "word-break:normal",
    ].join(";");
    mirror.textContent = content.slice(0, occ.offset);
    const marker = document.createElement("span");
    marker.textContent = content.slice(
      occ.offset,
      occ.offset + highlight.keyword.length,
    );
    mirror.appendChild(marker);
    document.body.appendChild(mirror);
    const markerTop = marker.offsetTop;
    document.body.removeChild(mirror);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(occ.offset, occ.offset + highlight.keyword.length);
    // Selection makes some browsers auto-scroll to the caret; set the
    // measured position after it, and once more next frame.
    const target = Math.max(0, markerTop - ta.clientHeight / 2 + lineHeight / 2);
    ta.scrollTop = target;
    syncBackdrop();
    requestAnimationFrame(() => {
      ta.scrollTop = target;
      syncBackdrop();
    });
  };

  /** 上一处/下一处 with wrap-around, in whichever state the user is
      in: preview scrolls the mark into centre, edit selects the
      occurrence. It never switches preview/edit. */
  const goToHit = (delta: 1 | -1) => {
    if (!highlight || hits.length === 0) return;
    const next =
      (clampedHit + delta + hits.length) % hits.length;
    setCurrentHit(next);
    setShowHighlight(true);
    if (mode === "edit") {
      setTimeout(() => jumpInEditor(next), 30);
    } else {
      // The effect above scrolls on index change; scroll directly too
      // in case the index wrapped to the same value (single hit).
      setTimeout(() => scrollToHit(next), 80);
    }
  };

  // Enter = 下一处, Shift+Enter = 上一处. Never intercept while editing
  // or typing in any field, and not while a confirm dialog is open.
  useEffect(() => {
    if (!highlight || hits.length === 0 || mode !== "preview") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable='true']")
      )
        return;
      if (confirmingExit) return;
      e.preventDefault();
      goToHit(e.shiftKey ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  /** 进入编辑：保留命中高亮与当前命中位置（定位到同一处）。 */
  const enterEdit = () => {
    if (scrollRef.current) previewScroll.current = scrollRef.current.scrollTop;
    setMode("edit");
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.scrollTop = editScroll.current;
        syncBackdrop();
      }
    });
    setSavedMsg("");
    if (highlight && hits.length > 0) {
      setShowHighlight(true);
      setTimeout(() => jumpInEditor(clampedHit), 60);
    }
  };
  /** 退出编辑回到预览；有未保存修改时先弹确认，确认后丢弃修改。
      回到预览后仍停在当前命中处。 */
  const backToPreview = () => {
    setDraft(null);
    setConflict(null);
    setSaveError("");
    if (textareaRef.current) editScroll.current = textareaRef.current.scrollTop;
    setMode("preview");
    restoringScroll.current = true;
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = previewScroll.current;
      restoringScroll.current = false;
    });
    if (highlight && showHighlight && hits.length > 0) {
      setTimeout(() => scrollToHit(clampedHit), 80);
    }
  };
  const exitEdit = () => {
    if (dirty) {
      pendingExitRef.current = null;
      setConfirmingExit(true);
      return;
    }
    backToPreview();
  };
  /** Every leave-this-file navigation goes through here: dirty
   * drafts get the same discard confirmation as 退出编辑. */
  const guardNavigate = (action: () => void) => {
    if (dirty) {
      pendingExitRef.current = action;
      setConfirmingExit(true);
      return;
    }
    action();
  };
  const confirmExit = () => {
    setConfirmingExit(false);
    const pending = pendingExitRef.current;
    pendingExitRef.current = null;
    if (pending) {
      setDraft(null);
      pending();
      return;
    }
    backToPreview();
  };
  const cancelExit = () => {
    pendingExitRef.current = null;
    setConfirmingExit(false);
  };

  // Lazy preview chunk, expanded far enough to include the current
  // hit so prev/next always has a rendered mark to land on.
  const previewContent = query.data?.content ?? "";
  const effectivePreviewChars =
    highlight && currentOccurrence
      ? Math.min(
          previewContent.length,
          Math.max(
            previewChars,
            currentOccurrence.offset + highlight.keyword.length + 4000,
          ),
        )
      : previewChars;

  const crumbs = [
    { label: "记忆文件", onClick: () => guardNavigate(onHome) },
    ...(file
      ? [{ label: file.group, onClick: () => guardNavigate(() => onCrumbGroup(file.group)) }]
      : []),
    { label: fileName(path) },
  ];

  return (
    <section aria-label={`文件详情 ${path}`} className="flex min-h-0 flex-1 flex-col">
      {/* Fixed header: breadcrumb + meta + tabs never scroll away. */}
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <DetailBreadcrumb crumbs={crumbs} onBack={() => guardNavigate(onBack)} backLabel={backLabel} onHome={() => guardNavigate(onHome)} />
          </div>
          {/* 面包屑行最右侧：命中高亮开关预览/编辑两态都在（只显隐
              标记、不切状态）；预览显示「编辑」，编辑显示「保存」+
              「退出」。只读文件不显示编辑按钮。 */}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {highlight && (
              <button
                type="button"
                aria-pressed={showHighlight}
                onClick={() => setShowHighlight((v) => !v)}
                className={showHighlight ? BTN_PRIMARY : BTN_GHOST}
              >
                命中高亮
              </button>
            )}
            {mode === "preview" ? (
              <>
                {!readonly && !file?.truncated && (
                  <button
                    type="button"
                    disabled={!query.data || !!query.data.error}
                    onClick={enterEdit}
                    className={BTN_PRIMARY}
                  >
                    编辑
                  </button>
                )}
                <button
                  type="button"
                  disabled={deleteFile.isPending}
                  onClick={() => {
                    setDeleteError("");
                    setConfirmingDelete(true);
                  }}
                  aria-label={`删除文件 ${path}`}
                  className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
                >
                  删除
                </button>
              </>
            ) : (
              <>
                {dirty && (
                  <span className="text-xs text-[var(--warn)]">未保存</span>
                )}
                <button
                  type="button"
                  disabled={!dirty || save.isPending}
                  onClick={() => save.mutate(content)}
                  className={`${BTN_PRIMARY} disabled:opacity-40`}
                >
                  {save.isPending ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  disabled={save.isPending}
                  onClick={exitEdit}
                  className={BTN_GHOST}
                >
                  退出
                </button>
                <button
                  type="button"
                  disabled={save.isPending || deleteFile.isPending}
                  onClick={() => {
                    setDeleteError("");
                    setConfirmingDelete(true);
                  }}
                  aria-label={`删除文件 ${path}`}
                  className="rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 md:px-3 md:py-1.5"
                >
                  删除
                </button>
              </>
            )}
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <Tip
              label={fileName(path)}
              text={
                path.endsWith("MEMORY.md") && !path.includes(".hermes")
                  ? "MEMORY.md 只应放路由索引（什么场景引用什么记忆文件），正文写进对应主题文件，避免索引膨胀、自相矛盾。编辑保存前自动备份到记忆备份目录。"
                  : path.includes("system_prompt.md")
                    ? `system_prompt.md 是系统基础提示词快照、不是用户记忆正文，也不在 MEMORY.md 路由里。${OVERWRITE_NOTE}编辑保存前自动备份。`
                    : file?.group === HERMES_GROUP
                      ? HERMES_NOTE
                      : `预览与编辑这个文件：保存前原文件自动备份到记忆备份目录，可在「记忆备份」里恢复。系统/派生/后台生成类文件${OVERWRITE_NOTE}`
              }
              mobileNote="none"
              bare
            >
              <h2 className="font-serif-cn break-all text-base font-semibold md:text-lg">{fileName(path)}</h2>
            </Tip>
          {readonly && (
            <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
              只读
            </span>
          )}
          <span className="text-xs text-[var(--dim)]">
            {fmtSize(query.data?.sizeBytes ?? file?.sizeBytes ?? 0)}
            {file && file.chars > 0 && ` · ${file.chars} 字`}
            {(query.data?.modifiedAt || file?.modifiedAt) &&
              ` · 修改于 ${fmtShanghaiTime(query.data?.modifiedAt || file?.modifiedAt || "")}`}
            {` · ${readonly ? "只读" : "可编辑"}`}
          </span>
        </div>
        {highlight && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              role="status"
              aria-live="polite"
              className="nav-wrap-text min-w-0 text-[13px] text-[var(--dim)]"
            >
              正文命中「{highlight.keyword}」
              {hits.length > 0 && currentOccurrence
                ? ` · 第 ${clampedHit + 1} / 共 ${hits.length} 处 · 第 ${currentOccurrence.line} 行`
                : " · 共 0 处"}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={hits.length === 0}
                onClick={() => goToHit(-1)}
                aria-label={`上一处命中「${highlight.keyword}」`}
                className={`${BTN_GHOST_SM} min-h-11 disabled:opacity-40 md:min-h-0`}
              >
                上一处
              </button>
              <button
                type="button"
                disabled={hits.length === 0}
                onClick={() => goToHit(1)}
                aria-label={`下一处命中「${highlight.keyword}」`}
                className={`${BTN_GHOST_SM} min-h-11 disabled:opacity-40 md:min-h-0`}
              >
                下一处
              </button>
            </span>
            {mode === "preview" && hits.length > 0 && (
              <span className="hidden text-[11px] text-[var(--dim)] md:inline">
                Enter 下一处 · Shift+Enter 上一处
              </span>
            )}
          </div>
        )}
        <p
          className={`mt-0.5 truncate text-[13px] text-[var(--dim)] ${mode === "edit" ? "hidden md:block" : ""}`}
          title={file?.scene ? `${path} · ${file.scene}` : path}
        >
          <span className="font-path">{path}</span>
          {file?.scene && <span> · {file.scene}</span>}
        </p>
        {file?.truncated && (
          <p className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] text-[var(--warn)]">
            这个文件太大，空间快照只带入了部分内容，为免保存时丢失其余部分，这里不能编辑；请让 Muse 在本机直接修改。
          </p>
        )}
        {conflict !== null && (
          <div
            role="alert"
            className="mt-1.5 rounded-md border border-[var(--warn)] bg-[var(--surface-alt)] px-3 py-2 text-sm"
          >
            <p>
              AI 刚修改了这个文件并已热合并到空间，但你正在编辑且有未保存修改——你的草稿未被覆盖。
              「保留我的编辑」保存后将以你的版本落盘；「载入最新内容」丢弃草稿、改用 AI 的最新版本继续编辑。
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setConflict(null)}
                className={BTN_PRIMARY}
              >
                保留我的编辑
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                  setConflict(null);
                  setSavedMsg("已载入 AI 的最新内容，可继续编辑。");
                }}
                className={BTN_GHOST}
              >
                载入最新内容
              </button>
            </div>
            <details className="mt-2">
              <summary className="cursor-pointer text-[13px] text-[var(--dim)]">
                查看 AI 最新内容
              </summary>
              <pre className="scroll-thin mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--surface)] px-2 py-1.5 text-[13px]">
                {conflict.slice(0, 4000)}
                {conflict.length > 4000 ? "\n…（已截断显示）" : ""}
              </pre>
            </details>
          </div>
        )}
        {savedMsg && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {savedMsg}
          </p>
        )}
        {deleteError && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {deleteError}
          </p>
        )}
        {saveError && mode === "edit" && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {saveError}
          </p>
        )}
      </div>

      {/* Scroll container below the breadcrumb header. */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          if (mode !== "preview" || restoringScroll.current) return;
          previewScroll.current = e.currentTarget.scrollTop;
          onScrollChange(e.currentTarget.scrollTop);
        }}
        className={`scroll-thin min-h-0 flex-1 ${
          mode === "edit" ? "flex flex-col overflow-hidden py-2" : "overflow-y-auto py-3"
        }`}
      >
        {query.isPending && <p className="text-[var(--dim)]">正在打开…</p>}
        {query.data?.error && (
          <p role="alert" className="text-[var(--accent)]">
            {query.data.error}
          </p>
        )}
        {query.data && !query.data.error && mode === "preview" ? (
          <div className={`${CARD} px-3 py-3`}>
            {isMarkdown ? (
              <Markdown
                text={previewContent.slice(0, effectivePreviewChars)}
                resolvePath={resolvePath}
                onOpenPath={(p) => guardNavigate(() => onOpenPath(p))}
                highlight={mdHighlight}
              />
            ) : (
              <pre className="font-path overflow-x-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed [overflow-wrap:anywhere]">
                {highlight && showHighlight
                  ? markOccurrences(
                      previewContent.slice(0, effectivePreviewChars),
                      highlight.keyword,
                      clampedHit,
                      "preview",
                      registerHitRef,
                    )
                  : previewContent.slice(0, effectivePreviewChars)}
              </pre>
            )}
            {previewContent.length > effectivePreviewChars && (
              <button
                type="button"
                aria-label="加载更多文件内容"
                onClick={() => setPreviewChars((n) => n + PREVIEW_CHUNK)}
                className={`${BTN_GHOST} mt-2 w-full`}
              >
                加载更多（已显示 {effectivePreviewChars.toLocaleString()} / {previewContent.length.toLocaleString()} 字）
              </button>
            )}
          </div>
        ) : null}
        {query.data && !query.data.error && mode === "edit" && !readonly && (
          <div className="relative min-h-0 flex-1 rounded-md bg-[var(--surface)]">
            {editorMarks && (
              <div
                aria-hidden="true"
                className="font-path pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words rounded-md border border-transparent px-3 py-3 text-base leading-relaxed text-transparent [overflow-wrap:break-word] md:text-[13px]"
              >
                <div ref={backdropInnerRef} className="will-change-transform">
                  {editorMarks}
                  {"\n "}
                </div>
              </div>
            )}
            <textarea
              ref={textareaRef}
              aria-label={`编辑 ${path}`}
              {...FIELDS.saveFile.content}
              value={content}
              onChange={(e) => {
                setDraft(e.target.value);
                setSavedMsg("");
              }}
              onScroll={() => {
                if (textareaRef.current)
                  editScroll.current = textareaRef.current.scrollTop;
                syncBackdrop();
              }}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="font-path scroll-thin absolute inset-0 h-full w-full resize-none overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--border)] bg-transparent px-3 py-3 text-base leading-relaxed caret-[var(--accent)] selection:bg-[color-mix(in_srgb,var(--accent)_35%,transparent)] [overflow-wrap:break-word] md:text-[13px]"
            />
          </div>
        )}
      </div>

      <div aria-hidden="true" className="pb-safe shrink-0" />

      {/* 退出编辑且有未保存修改时的确认弹窗 */}
      {confirmingExit && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
          onClick={cancelExit}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="确认退出编辑"
            className="flex max-h-[85dvh] w-full max-w-sm flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-4 shadow-xl sm:rounded-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="shrink-0 text-base md:text-sm">有未保存修改，确认退出？</p>
            <p className="scroll-thin mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain text-[13px] text-[var(--dim)]">
              退出后本次修改会被丢弃，文件保持原样。
            </p>
            <div className="mt-4 flex shrink-0 items-center justify-end gap-2">
              <button
                type="button"
                onClick={cancelExit}
                className={`${BTN_GHOST} flex-1 sm:flex-none`}
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmExit}
                className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
              >
                确认退出
              </button>
            </div>
            <div aria-hidden="true" className="pb-safe" />
          </div>
        </div>
      )}

      {/* 删除文件二次确认：入写队列统一落盘，先备份可恢复 */}
      {confirmingDelete && (
        <ConfirmDialog
          title={`删除文件 ${fileName(path)}？`}
          body={`将删除 ${path}。文件立即从空间移除，真实删除入写队列、离开空间时统一落盘：落盘时先把原文件备份到 ~/workspace/memory-tools/backups/ 再删除并回读验证；备份可在「记忆备份」里恢复到原路径。${mode === "edit" && dirty ? "当前有未保存修改，删除后修改一并丢弃。" : ""}${path === "~/MEMORY.md" ? "注意：这是 MEMORY.md 路由索引，删除后记忆路由会失效，审计会告警。" : "若 MEMORY.md 路由或其他文件引用了它，引用会失效、审计可能告警。"}`}
          confirmLabel="确认删除"
          busy={deleteFile.isPending}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => deleteFile.mutate()}
        />
      )}
    </section>
  );
}
