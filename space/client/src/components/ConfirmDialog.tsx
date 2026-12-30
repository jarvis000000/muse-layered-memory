// components/ConfirmDialog.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { BTN_GHOST, BTN_PRIMARY, CONFIRM_DIALOG_Z_INDEX } from "../lib/constants";

/* ---------------- 任务记录面板 ---------------- */

/* ---------------- 记忆备份面板与详情 ----------------
   编辑保存 / 整理 / 修改记忆前，原文件自动备份到
   ~/workspace/memory-tools/backups/。备份保留清理是 opt-in、
   默认关闭（只报告不删，用户在 retention-config.json 显式启用后
   才清理：每源留最近 5 份、超 30 天清理、最新一份永不删），
   不启用时只靠手动删除/清空；
   在这里查看、恢复、删除或清空。恢复走 saveFile，当前文件会先再
   备份一份，所以恢复本身也可撤销。 */

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="fixed inset-0 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      style={{ zIndex: CONFIRM_DIALOG_Z_INDEX }}
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[85dvh] w-full max-w-sm flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-4 shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="shrink-0 text-base font-medium md:text-sm">{title}</p>
        <p className="scroll-thin mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain break-words text-[13px] text-[var(--dim)]">{body}</p>
        <div className="mt-4 flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className={`${BTN_GHOST} flex-1 sm:flex-none`}
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`${BTN_PRIMARY} flex-1 sm:flex-none`}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
        <div aria-hidden="true" className="pb-safe" />
      </div>
    </div>
  );
}
