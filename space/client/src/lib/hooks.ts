// lib/hooks.ts — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { backupRestoreProblem } from "../restoreGuard";
import { codePointLength } from "./format";
import { patchOverview } from "./overviewSync";
import { type Backup } from "../types";

/** 1s tick while anything is running (elapsed display); idle otherwise. */
export function useNowTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Restore a scroll container's position on mount; report changes upward. */
export function useScrollRestore(
  initialScroll: number,
  onScrollChange: (y: number) => void,
) {
  const elRef = useRef<HTMLElement | null>(null);
  const start = useRef(initialScroll);
  // Programmatic restore must not report back: before content lays out
  // the browser clamps scrollTop, and reporting that clamped value
  // would overwrite the saved position (cross-file/list crosstalk).
  const restoring = useRef(true);
  useEffect(() => {
    const apply = () => {
      if (elRef.current) elRef.current.scrollTop = start.current;
    };
    apply();
    const raf = requestAnimationFrame(() => {
      apply();
      restoring.current = false;
    });
    return () => cancelAnimationFrame(raf);
  }, []);
  return {
    scrollRef: (el: HTMLElement | null) => {
      elRef.current = el;
    },
    handleScroll: (e: { currentTarget: HTMLElement }) => {
      if (!restoring.current) onScrollChange(e.currentTarget.scrollTop);
    },
    // In-place list updates (whitelist add/remove, rescan) capture and
    // restore the scroll position so the page never jumps/reloads.
    getScrollTop: () => elRef.current?.scrollTop ?? 0,
    restoreScrollTop: (y: number) =>
      requestAnimationFrame(() => {
        if (elRef.current) elRef.current.scrollTop = y;
      }),
  };
}

/** Restore = read the backup, then saveFile back to its source path
    (queued save backs the current file up at flush, so restore is
    undoable; UI hot-updates in place, queue count patches too). */
export function useRestoreBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (backup: Backup) => {
      const read = await api.readBackup({ name: backup.name });
      const problem = backupRestoreProblem(backup, read);
      if (problem) throw new Error(problem);
      const saved = await api.saveFile({ path: backup.sourcePath || read.sourcePath, content: read.content, createIfMissing: true });
      if (!saved.ok) throw new Error(saved.error || "恢复失败。");
      return { backup, saved, content: read.content };
    },
    onSuccess: ({ backup, saved, content }) => {
      // Hot patch: restored content into the file cache (if that file
      // page is open it updates in place; if not, returning to it
      // shows the restored text), meta + fresh backup into overview.
      queryClient.setQueryData<ApiResponse<typeof api, "readFile">>(
        ["file", backup.sourcePath],
        (old) =>
          old
            ? {
                ...old,
                content,
                sizeBytes: saved.sizeBytes,
                modifiedAt: saved.modifiedAt || old.modifiedAt,
                totalChars: content.length,
                hasMore: false,
                error: "",
              }
            : old,
      );
      patchOverview(queryClient, (old) => {
        const backups =
          saved.backupName && !old.backups.some((b) => b.name === saved.backupName)
            ? [
                {
                  name: saved.backupName,
                  sizeBytes: saved.backupSizeBytes,
                  modifiedAt: saved.backupModifiedAt,
                  sourcePath: backup.sourcePath,
                  truncated: false,
                  contentHash: "",
                },
                ...old.backups,
              ]
            : old.backups;
        return {
          ...old,
          files: old.files.map((f) =>
            f.path === backup.sourcePath
              ? {
                  ...f,
                  sizeBytes: saved.sizeBytes,
                  chars: codePointLength(content),
                  modifiedAt: saved.modifiedAt || f.modifiedAt,
                  contentHash: "",
                }
              : f,
          ),
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: saved.writeQueue,
        };
      });
    },
  });
}

export function restoreDoneMsg(backup: Backup, note: string, backupPath: string): string {
  return note
    ? `恢复 ${backup.sourcePath}：${note}`
    : `已把备份 ${backup.name} 恢复到 ${backup.sourcePath}${backupPath ? `，恢复前的当前文件备份在 ${backupPath}` : ""}。`;
}
