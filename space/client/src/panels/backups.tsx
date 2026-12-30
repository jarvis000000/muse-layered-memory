// panels/backups.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { Markdown, type PathResolver } from "../markdown";
import { chunkArray, DELETE_BACKUPS_BATCH_MAX } from "../batch";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DetailBreadcrumb } from "../components/DetailBreadcrumb";
import { Tip } from "../components/Tip";
import { BTN_GHOST_SM, BTN_PRIMARY, CARD } from "../lib/constants";
import { fmtShanghaiTime, fmtSize } from "../lib/format";
import { restoreDoneMsg, useRestoreBackup, useScrollRestore } from "../lib/hooks";
import { patchOverview } from "../lib/overviewSync";
import { type Backup, type Overview, type WriteQueue } from "../types";

export function BackupsPanel({
  data,
  onOpenBackup,
  initialScroll,
  onScrollChange,
}: {
  data: Overview;
  onOpenBackup: (name: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<
    | { type: "delete"; names: string[] }
    | { type: "clear" }
    | { type: "restore"; backup: Backup }
    | null
  >(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");

  const backups = data.backups;
  // Selection only ever holds names that still exist.
  const selectedExisting = selected.filter((n) => backups.some((b) => b.name === n));
  const allSelected = backups.length > 0 && selectedExisting.length === backups.length;

  const remove = useMutation({
    // Names chunk at the server schema cap (backups list can
    // hold 1000, one call accepts 500): sequential chunks,
    // partial success aggregated honestly. all=true is one call
    // (server expands the snapshot list itself).
    mutationFn: async (args: { names: string[]; all: boolean }) => {
      const chunks = args.all
        ? [args]
        : chunkArray(args.names, DELETE_BACKUPS_BATCH_MAX).map((names) => ({
            names,
            all: false,
          }));
      const deleted: string[] = [];
      const failed: string[] = [];
      const notes: string[] = [];
      const errors: string[] = [];
      let writeQueue: WriteQueue | null = null;
      for (const chunk of chunks) {
        try {
          const r = await api.deleteBackups(chunk);
          deleted.push(...r.deleted);
          failed.push(...r.failed);
          if (r.note) notes.push(r.note);
          if (!r.ok && r.error) errors.push(r.error);
          writeQueue = r.writeQueue;
        } catch (e) {
          failed.push(...chunk.names);
          errors.push(e instanceof Error ? e.message : "删除失败，请重试。");
        }
      }
      return {
        ok: errors.length === 0,
        deleted,
        failed,
        note: notes.join(""),
        error: errors.join("；"),
        writeQueue,
      };
    },
    onSuccess: (r) => {
      if (r.deleted.length === 0 && !r.ok) {
        setError(r.error || "删除失败。");
        return;
      }
      setError(r.ok ? "" : `部分删除失败：${r.error}`);
      const gone = new Set(r.deleted);
      setSelected((prev) => prev.filter((n) => !gone.has(n)));
      setConfirm(null);
      setMsg(
        `已删除 ${r.deleted.length} 个备份${r.failed.length > 0 ? `，${r.failed.length} 个未找到（可能已被删）` : ""}。${r.note}`,
      );
      patchOverview(queryClient, (old) => {
        const backups = old.backups.filter((b) => !gone.has(b.name));
        return {
          ...old,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          ...(r.writeQueue ? { writeQueue: r.writeQueue } : {}),
        };
      });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败，请重试。"),
  });
  const restore = useRestoreBackup();

  const toggle = (name: string) =>
    setSelected((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name],
    );

  return (
    <section aria-label="记忆备份" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2">
        <Tip
          label="备份说明"
          text={`每次在空间里编辑保存、或 Muse 整理/修改记忆前，原文件会自动备份到 ${data.backupDir}。备份保留清理是 opt-in、默认关闭（只报告不删；用户在 retention-config.json 显式启用后才清理：每源留最近 5 份、超 30 天清理、最新一份永不删），不启用时不会自动删备份；在这里手动删除或清空（删除不可恢复）。恢复把备份写回原文件，写回前当前文件会再备份一份，所以恢复本身可撤销。来源未识别的备份不能一键恢复。`}
        >
          <h2 className="font-serif-cn text-base font-semibold">记忆备份</h2>
        </Tip>
        <span className="min-w-0 md:truncate text-xs text-[var(--dim)]" role="status">
          {backups.length} 个备份 · 共 {fmtSize(data.backupTotalBytes)}
          {backups[0] && ` · 最近备份 ${fmtShanghaiTime(backups[0].modifiedAt)}`}
        </span>
      </div>
      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
        <label className="flex min-h-11 items-center gap-2 py-2 pr-1 text-sm md:min-h-0 md:py-0">
          <input
            type="checkbox"
            aria-label="全选备份"
            checked={allSelected}
            disabled={backups.length === 0}
            onChange={(e) => setSelected(e.target.checked ? backups.map((b) => b.name) : [])}
            className="h-5 w-5 accent-[var(--accent)] md:h-4 md:w-4"
          />
          全选
        </label>
        <span className="text-xs text-[var(--dim)]">已选 {selectedExisting.length} 个</span>
        <button
          type="button"
          disabled={selectedExisting.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "delete", names: selectedExisting })}
          className={`${BTN_GHOST_SM} flex-1 disabled:opacity-40 sm:flex-none`}
        >
          删除所选
        </button>
        <button
          type="button"
          disabled={backups.length === 0 || remove.isPending}
          onClick={() => setConfirm({ type: "clear" })}
          className="flex-1 rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40 sm:flex-none md:px-2.5 md:py-1"
        >
          清空全部备份
        </button>
      </div>

      {msg && (
        <p role="status" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
          {msg}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 shrink-0 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
          {error}
        </p>
      )}

      {backups.length === 0 ? (
        <p className={`mt-2 flex min-h-0 flex-1 items-center justify-center ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          还没有备份。编辑任意记忆文件并保存后，原文件会出现在这里。
        </p>
      ) : (
        <ul
          ref={scrollRef}
          onScroll={handleScroll}
          aria-label="备份列表滚动区"
          className="scroll-thin mt-2 min-h-16 flex-1 space-y-1.5 overflow-y-auto pb-1 pr-1"
        >
          {backups.map((b) => (
            <li key={b.name} className={`${CARD} px-3 py-3 md:py-2`}>
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  aria-label={`选择备份 ${b.name}`}
                  checked={selectedExisting.includes(b.name)}
                  onChange={() => toggle(b.name)}
                  className="mt-0.5 h-6 w-6 shrink-0 accent-[var(--accent)] md:mt-1 md:h-4 md:w-4"
                />
                <button
                  type="button"
                  onClick={() => onOpenBackup(b.name)}
                  aria-label={`查看备份 ${b.name}`}
                  className="min-w-0 flex-1 rounded-md text-left"
                  style={{ minHeight: 0 }}
                >
                  <span className="font-path block break-all text-[13px] font-medium">
                    {b.name}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--dim)]">
                    {b.sourcePath ? (
                      <>
                        来源 <span className="font-path">{b.sourcePath}</span>
                      </>
                    ) : (
                      "来源未识别（不能一键恢复）"
                    )}
                    {` · ${fmtSize(b.sizeBytes)} · ${fmtShanghaiTime(b.modifiedAt)}`}
                    {b.truncated && " · 内容较大未随快照推送"}
                  </span>
                </button>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap md:mt-1.5 md:pl-6">
                <button
                  type="button"
                  onClick={() => onOpenBackup(b.name)}
                  aria-label={`查看 ${b.name}`}
                  className={`${BTN_GHOST_SM} sm:flex-none`}
                >
                  查看
                </button>
                {b.sourcePath && !b.truncated && (
                  <button
                    type="button"
                    disabled={restore.isPending}
                    onClick={() => setConfirm({ type: "restore", backup: b })}
                    aria-label={`恢复 ${b.name} 到 ${b.sourcePath}`}
                    className={`${BTN_GHOST_SM} sm:flex-none`}
                  >
                    恢复
                  </button>
                )}
                <button
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => setConfirm({ type: "delete", names: [b.name] })}
                  aria-label={`删除备份 ${b.name}`}
                  className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-2.5 md:py-1"
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {confirm?.type === "delete" && (
        <ConfirmDialog
          title={`删除 ${confirm.names.length} 个备份？`}
          body={`${confirm.names.join("、")}。删除后不可恢复，原记忆文件不受影响。`}
          confirmLabel="确认删除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ names: confirm.names, all: false })}
        />
      )}
      {confirm?.type === "clear" && (
        <ConfirmDialog
          title="清空全部记忆备份？"
          body={`${data.backupDir} 下共 ${backups.length} 个备份（${fmtSize(data.backupTotalBytes)}）会被全部删除，不可恢复。原记忆文件不受影响，之后编辑仍会产生新备份。`}
          confirmLabel="确认清空"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate({ names: [], all: true })}
        />
      )}
      {confirm?.type === "restore" && (
        <ConfirmDialog
          title="恢复这个备份？"
          body={`把 ${confirm.backup.name} 写回 ${confirm.backup.sourcePath}。写回前当前文件会先自动备份一份，所以恢复后还能再恢复回来。`}
          confirmLabel="确认恢复"
          busy={restore.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            restore.mutate(confirm.backup, {
              onSuccess: ({ backup, saved }) => {
                setConfirm(null);
                setError("");
                setMsg(restoreDoneMsg(backup, saved.note, saved.backupPath));
              },
              onError: (e) => {
                setConfirm(null);
                setError(e instanceof Error ? e.message : "恢复失败，请重试。");
              },
            })
          }
        />
      )}
    </section>
  );
}

export function BackupDetail({
  name,
  backup,
  backupDir,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbBackups,
  initialScroll,
  onScrollChange,
}: {
  name: string;
  backup: Backup | undefined;
  backupDir: string;
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbBackups: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["backup", name],
    queryFn: () => api.readBackup({ name }),
    // Fetch fresh when returning to this page; never under the user.
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [confirm, setConfirm] = useState<"delete" | "restore" | null>(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const restore = useRestoreBackup();
  const remove = useMutation({
    mutationFn: () => api.deleteBackups({ names: [name], all: false }),
    onSuccess: (r) => {
      if (!r.ok) {
        setConfirm(null);
        setError(r.error || "删除失败。");
        return;
      }
      patchOverview(queryClient, (old) => {
        const backups = old.backups.filter((b) => b.name !== name);
        return {
          ...old,
          backups,
          backupTotalBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
          writeQueue: r.writeQueue,
        };
      });
      onBack();
    },
    onError: (e) => {
      setConfirm(null);
      setError(e instanceof Error ? e.message : "删除失败，请重试。");
    },
  });

  const sourcePath = query.data?.sourcePath || backup?.sourcePath || "";
  const truncated = query.data?.truncated ?? backup?.truncated ?? false;
  const isMarkdown = name.includes(".md");
  const crumbs = [
    { label: "记忆文件", onClick: onHome },
    { label: "记忆备份", onClick: onCrumbBackups },
    { label: name },
  ];

  return (
    <section aria-label={`备份详情 ${name}`} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <DetailBreadcrumb crumbs={crumbs} onBack={onBack} backLabel={backLabel} onHome={onHome} />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {sourcePath && !truncated && backup && (
              <button
                type="button"
                disabled={restore.isPending || !query.data || !!query.data.error}
                onClick={() => setConfirm("restore")}
                className={BTN_PRIMARY}
              >
                恢复
              </button>
            )}
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => setConfirm("delete")}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-50 md:px-3 md:py-1.5"
            >
              删除备份
            </button>
          </div>
        </div>
        <h2 className="font-path mt-2 break-all text-sm font-semibold md:text-base">{name}</h2>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {fmtSize(query.data?.sizeBytes ?? backup?.sizeBytes ?? 0)}
          {(query.data?.modifiedAt || backup?.modifiedAt) &&
            ` · 备份于 ${fmtShanghaiTime(query.data?.modifiedAt || backup?.modifiedAt || "")}`}
          {sourcePath ? (
            <>
              {" · 来源 "}
              <button
                type="button"
                onClick={() => onOpenPath(sourcePath)}
                className="font-path inline-flex min-h-11 items-center break-all py-1 text-left text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
              >
                {sourcePath}
              </button>
            </>
          ) : (
            " · 来源未识别（不能一键恢复）"
          )}
        </p>
        {truncated && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] text-[var(--warn)]">
            这个备份内容较大、未随快照推送完整内容，不能一键恢复；需要恢复时请让 Muse 在本机从备份目录处理。
          </p>
        )}
        <p className="font-path mt-0.5 truncate text-xs text-[var(--dim)]" title={`${backupDir}${name}`}>
          {backupDir}
          {name}
        </p>
        {msg && (
          <p role="status" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm">
            {msg}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-1.5 rounded-md bg-[var(--surface-alt)] px-3 py-1.5 text-sm text-[var(--accent)]">
            {error}
          </p>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scroll-thin min-h-0 flex-1 overflow-y-auto py-3"
      >
        {query.isPending && <p className="text-[var(--dim)]">正在打开备份…</p>}
        {query.data?.error && (
          <p role="alert" className="text-[var(--accent)]">
            {query.data.error}
          </p>
        )}
        {query.data && !query.data.error && (
          <div className={`${CARD} px-3 py-3`}>
            {isMarkdown ? (
              <Markdown text={query.data.content} resolvePath={resolvePath} onOpenPath={onOpenPath} />
            ) : (
              <pre className="font-path overflow-x-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed [overflow-wrap:anywhere]">
                {query.data.content}
              </pre>
            )}
          </div>
        )}
      </div>
      <div aria-hidden="true" className="pb-safe shrink-0" />

      {confirm === "delete" && (
        <ConfirmDialog
          title="删除这个备份？"
          body={`${name} 会被删除，不可恢复。原记忆文件不受影响。`}
          confirmLabel="确认删除"
          busy={remove.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => remove.mutate()}
        />
      )}
      {confirm === "restore" && backup && (
        <ConfirmDialog
          title="恢复这个备份？"
          body={`把 ${name} 写回 ${sourcePath}。写回前当前文件会先自动备份一份，所以恢复后还能再恢复回来。`}
          confirmLabel="确认恢复"
          busy={restore.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            restore.mutate({ ...backup, sourcePath }, {
              onSuccess: ({ backup: b, saved }) => {
                setConfirm(null);
                setError("");
                setMsg(restoreDoneMsg(b, saved.note, saved.backupPath));
              },
              onError: (e) => {
                setConfirm(null);
                setError(e instanceof Error ? e.message : "恢复失败，请重试。");
              },
            })
          }
        />
      )}
    </section>
  );
}
