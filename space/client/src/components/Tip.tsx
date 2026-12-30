// components/Tip.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

/* ---------------- 元素悬浮说明 ----------------
   ：桌面悬停延迟 1 秒才出现（停住才看、扫过
   不触发，不太影响交互），移开延迟 0.5 秒消失，延迟内移入说明框
   保持，说明框限高可滚动；每个元素单独绑定自己的说明，不合并、
   不用 ? 图标。此前精简掉的说明（唤醒按钮、双搜索、管理卡、
   审计/钩子时间、分组根节点、模式筛选等）已补回。手机端不长按：
   原保留的六类（扫描限制文案、白名单、同步快照、盘点范围、备份
   恢复、定时任务）旁有小字「说明」点按展开，补回的说明手机端
   不新增入口（mobileNote="none"，仅桌面悬停/键盘聚焦）。
   定位沿用原 portal + fixed 方式，不做位置避让。 */
let activeTipHide: (() => void) | null = null;

const TIP_SHOW_DELAY_MS = 1000;

const TIP_HIDE_DELAY_MS = 500;

export const SCAN_TIP_TEXT =
  "逐行扫描全部记忆文件里的拒绝/限制话术，勾选删除或加入白名单；行内带「授权」字样不算确认。";

export const SYNC_TIP_TEXT =
  "点击同步先比指纹（不看时间）：脚本持续采集的快照内容指纹与空间已存快照指纹一致时提示「当前已是最新（指纹一致）」，不采集不导入，可选强制重新同步；指纹不一致直接增量导入脚本已采集的最新快照；脚本快照缺失/损坏/导入失败才唤醒 Muse 当场重采。完成后原地热更新、不刷新页面，同步提示条随任务结束自动消失；同步失败原因显示在总览、可手动关闭。所有时间均为 Asia/Shanghai。";

export const BUILTIN_TIP_TEXT =
  "记忆方案结构自带、每套部署必有的分类：路由索引、常驻身份与守则（L0）、记忆系统本身、每日流水、常驻偏好与心跳、钩子与定时定义、记忆方案与采集工具等。点根节点收起/展开。";

export const OWN_TIP_TEXT =
  "你自己的记忆内容：MEMORY.md 路由的业务/生活主题、人物页、系统文档、自我改进笔记、自定义技能、目标定义、Hermes 记忆、配置与状态等。未知的新分类默认归到这里。点根节点收起/展开。";

export const SESSION_TIP_TEXT =
  "按会话（session_id）统计与展示：同一对话框里多次发送是同一会话的多轮，只算一条；点「新建聊天」才开始新会话。详情与恢复展示该会话全部轮次，恢复后继续发送仍追加到同一会话，Muse 能对上此前指代。执行中可点「停止」（空间不再等待回写，迟到回写被拒绝）；执行超 12 分钟未回写自动标记超时失败，不会永久显示执行中。需要判断的整理/修改/检索/审计/清理才立即唤醒 AI；保存/删除文件、删限制文案行、钩子启停、白名单与待推送镜像同步、删备份等写操作先入写队列，离开空间时统一批量唤醒 Muse 一次落盘（任务记录里一条「统一落盘」），操作期间界面原地热更新不刷新。";

export function Tip({
  label,
  text,
  mobileNote = "inline",
  noteOnly = false,
  wrapClassName = "",
  bare = false,
  showOnFocus = true,
  children,
}: {
  label: string;
  text: string;
  /** "inline": a small 说明 tap target sits beside the trigger on
      touch devices. "none": the caller places its own 说明 link
      (noteOnly) elsewhere, e.g. under the toolbar grid. */
  mobileNote?: "inline" | "none";
  /** The child itself is the 说明 link; tapping toggles the tip. */
  noteOnly?: boolean;
  wrapClassName?: string;
  /** No wrapper span: the trigger keeps its exact place in the layout
      (sticky tree roots, grid cells, full-width nav rows). Only valid
      with mobileNote="none" (no 说明 link to place). */
  bare?: boolean;
  /** Search inputs pass false: focusing to type must not pop the tip
      over the list; hover still shows it. */
  showOnFocus?: boolean;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{
    left: number;
    width: number;
    maxHeight: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const noteRef = useRef<HTMLElement | null>(null);
  const showTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const tipId = useId();

  const cancelShow = useCallback(() => {
    if (showTimer.current !== null) {
      window.clearTimeout(showTimer.current);
      showTimer.current = null;
    }
  }, []);
  const cancelHide = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);
  const hideNow = useCallback(() => {
    cancelShow();
    cancelHide();
    setOpen(false);
    if (activeTipHide === hideNow) activeTipHide = null;
  }, [cancelShow, cancelHide]);
  const scheduleHide = useCallback(() => {
    cancelShow();
    cancelHide();
    hideTimer.current = window.setTimeout(hideNow, TIP_HIDE_DELAY_MS);
  }, [cancelShow, cancelHide, hideNow]);
  const place = useCallback((anchor?: HTMLElement | null) => {
    const el = anchor ?? triggerRef.current;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const width = Math.min(330, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - r.bottom - 14;
    const spaceAbove = r.top - 14;
    const above = spaceBelow < 260 && spaceAbove > spaceBelow;
    const space = above ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(
      120,
      Math.min(416, window.innerHeight * 0.6, space),
    );
    setPos(
      above
        ? { left, width, maxHeight, bottom: window.innerHeight - r.top + 6 }
        : { left, width, maxHeight, top: r.bottom + 6 },
    );
    return true;
  }, []);
  const show = useCallback(
    (anchor?: HTMLElement | null) => {
      cancelShow();
      cancelHide();
      // One tip at a time: moving to another element closes the
      // previous one instead of letting two boxes overlap.
      if (activeTipHide && activeTipHide !== hideNow) activeTipHide();
      if (place(anchor)) {
        activeTipHide = hideNow;
        setOpen(true);
      }
    },
    [cancelShow, cancelHide, hideNow, place],
  );
  const scheduleShow = useCallback(() => {
    cancelHide();
    cancelShow();
    showTimer.current = window.setTimeout(() => show(), TIP_SHOW_DELAY_MS);
  }, [cancelHide, cancelShow, show]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hideNow();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-tip-box]")) return;
      if (triggerRef.current?.contains(target)) return;
      if (noteRef.current?.contains(target)) return;
      hideNow();
    };
    const onMove = () => place();
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("resize", onMove);
    document.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("scroll", onMove, true);
    };
  }, [open, hideNow, place]);

  useEffect(
    () => () => {
      if (showTimer.current !== null) window.clearTimeout(showTimer.current);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      if (activeTipHide === hideNow) activeTipHide = null;
    },
    [hideNow],
  );

  if (!isValidElement(children)) return children;
  const child = children as ReactElement<Record<string, unknown>>;
  const childProps = child.props;
  const hoverCapable = () => window.matchMedia("(hover: hover)").matches;
  const callOriginal = (name: string, e: unknown) => {
    const orig = childProps[name];
    if (typeof orig === "function") (orig as (ev: unknown) => void)(e);
  };
  const isHeading = /^h[1-6]$/.test(String(child.type));

  const trigger = cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
    },
    className: [
      childProps.className,
      isHeading && !noteOnly ? "[@media(hover:hover)]:cursor-help" : "",
    ]
      .filter(Boolean)
      .join(" "),
    tabIndex:
      isHeading && childProps.tabIndex === undefined
        ? 0
        : (childProps.tabIndex as number | undefined),
    "aria-describedby": open
      ? tipId
      : (childProps["aria-describedby"] as string | undefined),
    "aria-description":
      (childProps["aria-description"] as string | undefined) ?? text,
    "aria-expanded": noteOnly
      ? open
      : (childProps["aria-expanded"] as boolean | undefined),
    onMouseEnter: (e: unknown) => {
      if (!noteOnly && hoverCapable()) scheduleShow();
      callOriginal("onMouseEnter", e);
    },
    onMouseLeave: (e: unknown) => {
      if (!noteOnly && hoverCapable()) scheduleHide();
      callOriginal("onMouseLeave", e);
    },
    onFocus: (e: unknown) => {
      if (!noteOnly && showOnFocus && hoverCapable()) scheduleShow();
      callOriginal("onFocus", e);
    },
    onBlur: (e: unknown) => {
      if (!noteOnly) scheduleHide();
      callOriginal("onBlur", e);
    },
    onClick: (e: unknown) => {
      if (noteOnly) {
        // The 说明 link itself toggles the explanation.
        if (open) hideNow();
        else show(triggerRef.current);
      } else {
        // The element's own action runs now; don't leave its tip
        // floating over whatever it opened.
        hideNow();
      }
      callOriginal("onClick", e);
    },
  } as Record<string, unknown>);

  const portal =
    open &&
    pos &&
    createPortal(
      <div
        data-tip-box
        id={tipId}
        role="tooltip"
        aria-label={label}
        onMouseEnter={cancelHide}
        onMouseLeave={scheduleHide}
        className="scroll-thin fixed z-[100] overflow-y-auto overscroll-contain whitespace-pre-line rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[13px] leading-relaxed text-[var(--text)] shadow-xl"
        style={{
          left: pos.left,
          width: pos.width,
          maxHeight: pos.maxHeight,
          top: pos.top,
          bottom: pos.bottom,
        }}
      >
        <span className="mb-1 block font-medium">{label}</span>
        {text}
      </div>,
      document.body,
    );

  if (bare) {
    return (
      <>
        {trigger}
        {portal}
      </>
    );
  }

  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1 ${wrapClassName}`}
    >
      {trigger}
      {!noteOnly && mobileNote === "inline" && (
        <button
          type="button"
          ref={(node: HTMLButtonElement | null) => {
            noteRef.current = node;
          }}
          aria-label={`${label}说明`}
          aria-expanded={open}
          aria-describedby={open ? tipId : undefined}
          onClick={() => {
            if (open) hideNow();
            else show(noteRef.current);
          }}
          className="inline-flex min-h-11 shrink-0 items-center px-1 text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2 [@media(hover:hover)]:hidden"
        >
          说明
        </button>
      )}
      {portal}
    </span>
  );
}
