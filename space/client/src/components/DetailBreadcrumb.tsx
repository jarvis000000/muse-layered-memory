// components/DetailBreadcrumb.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { IconBack, IconHome } from "./icons";
import { BTN_ICON } from "../lib/constants";

/* ---------------- breadcrumb with back / home ---------------- */

export function DetailBreadcrumb({
  crumbs,
  onBack,
  backLabel,
  onHome,
}: {
  /** Clickable ancestors; the last entry is the current page. */
  crumbs: Array<{ label: string; onClick?: () => void }>;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
}) {
  return (
    <nav aria-label="面包屑" className="flex min-w-0 flex-nowrap items-center gap-1.5 text-sm md:flex-wrap">
      <button
        type="button"
        onClick={onBack}
        aria-label={`返回上一页：${backLabel}`}
        title={`返回上一页：${backLabel}`}
        className={BTN_ICON}
      >
        <IconBack />
        <span className="ml-1 hidden sm:inline">上一页</span>
      </button>
      <button
        type="button"
        onClick={onHome}
        aria-label="返回主页"
        title="返回主页"
        className={BTN_ICON}
      >
        <IconHome />
      </button>
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-[var(--border)]" />
      {crumbs.map((c, i) => (
        <span key={`${c.label}-${i}`} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && (
            <span aria-hidden="true" className="text-[var(--dim)]">
              /
            </span>
          )}
          {c.onClick ? (
            <button
              type="button"
              onClick={c.onClick}
              aria-label={`前往${c.label}`}
              title={c.label}
              className="min-h-11 max-w-[6.5rem] truncate rounded px-1.5 py-2.5 text-left text-[var(--dim)] underline decoration-dotted underline-offset-2 transition-colors hover:text-[var(--text)] sm:max-w-[10rem] md:min-h-0 md:max-w-none md:py-0.5"
            >
              {c.label}
            </button>
          ) : (
            <span aria-current="page" title={c.label} className="truncate px-1 py-0.5 font-medium md:break-all">
              {c.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}
