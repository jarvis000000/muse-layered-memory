// components/AuditDialog.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { createPortal } from "react-dom";
import { AUDIT_DIALOG_Z_INDEX, BTN_GHOST, BTN_PRIMARY } from "../lib/constants";
import { auditStatusCopy } from "../lib/syncFailure";

/* 审计告警/验证不完整弹窗：告警与降级原因不在页面内联展示，点头部
   徽标打开，逐条列出详情，关闭按钮/点遮罩关闭。内容组件不带
   portal，便于行为测试直接渲染；AuditWarningsDialog 只负责 portal。 */
export function AuditWarningsDialogContent({
  warnings,
  degradedReasons = [],
  snapshotAt,
  refreshing,
  onRefresh,
  onClose,
}: {
  warnings: string[];
  degradedReasons?: string[];
  snapshotAt: string;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  // Warnings and degraded reasons both cleared while open: render
  // nothing (the parent also resets its open state), never a 0条
  // empty dialog.
  if (warnings.length === 0 && degradedReasons.length === 0) return null;
  const copy = auditStatusCopy(null, warnings.length, degradedReasons.length);
  return (
    <div
      className="fixed inset-0 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      style={{ zIndex: AUDIT_DIALOG_Z_INDEX }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.dialogAriaLabel}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-lg border border-[var(--border)] bg-[var(--bg)] shadow-xl sm:rounded-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 pt-4">
          <p className="text-base font-medium md:text-sm">{copy.dialogTitle}</p>
          <button type="button" onClick={onClose} aria-label={copy.dialogCloseLabel} className="rounded px-2 py-1 text-sm text-[var(--dim)]" style={{ minHeight: 0 }}>关闭</button>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <ul className="flex flex-col gap-2">
            {warnings.length === 0 && (
              <li className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                告警 0 条，但验证不完整（例如无仓库克隆，未做部署哈希比对），不算审计通过。部署克隆或按指南处理后重新审计。
              </li>
            )}
            {warnings.length > 0 && degradedReasons.length > 0 && (
              <li className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                除告警外，验证也不完整（降级）：标注「验证不完整（降级）」的条目是没做完的检查原因，不算审计通过。部署克隆或按指南处理后重新审计。
              </li>
            )}
            {degradedReasons.map((w, i) => (
              <li key={`d-${i}-${w}`} className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words">
                <span className="font-medium">验证不完整（降级）：</span>
                {w}
              </li>
            ))}
            {warnings.map((w, i) => (
              <li key={`${i}-${w}`} className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm break-words text-[var(--accent)]">{w}</li>
            ))}
          </ul>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pb-4">
          <span className="text-xs text-[var(--dim)]">
            审计结果来自{snapshotAt ? `快照 ${snapshotAt}` : "当前快照"}；问题已修复时重新审计即可清空残留。
          </span>
          <span className="ml-auto flex gap-2">
            <button type="button" onClick={onRefresh} disabled={refreshing} className={BTN_PRIMARY}>
              {refreshing ? "重新审计中…" : "重新审计/刷新"}
            </button>
            <button type="button" onClick={onClose} className={BTN_GHOST}>关闭</button>
          </span>
        </div>
      </div>
    </div>
  );
}

export function AuditWarningsDialog(props: {
  warnings: string[];
  degradedReasons?: string[];
  snapshotAt: string;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  if (props.warnings.length === 0 && (props.degradedReasons?.length ?? 0) === 0) {
    return null;
  }
  return createPortal(<AuditWarningsDialogContent {...props} />, document.body);
}
