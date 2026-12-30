// components/chips.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { CHIP } from "../lib/constants";
import { type Hook, type Run } from "../types";

/* ---------------- 定时任务面板与详情 ---------------- */

export function HookStatusChips({ hook }: { hook: Hook }) {
  return (
    <>
      <span
        className={CHIP}
        style={{
          background: "var(--surface-alt)",
          color: hook.enabled ? "var(--ok)" : "var(--accent)",
        }}
      >
        {hook.enabled === null ? "状态未知" : hook.enabled ? "启用中" : "已停用"}
      </span>
      {hook.desiredEnabled !== null && (
        <span className={CHIP} style={{ background: "var(--surface-alt)", color: "var(--warn)" }}>
          待生效：{hook.desiredEnabled ? "启用" : "停用"}
        </span>
      )}
    </>
  );
}

export function RunStatusChip({ status }: { status: string }) {
  return (
    <span
      className={`ml-2 ${CHIP}`}
      style={{
        background: "var(--surface-alt)",
        color:
          status === "done"
            ? "var(--ok)"
            : status === "failed"
              ? "var(--accent)"
              : "var(--warn)",
      }}
    >
      {status === "done" ? "已完成" : status === "failed" ? "失败" : status === "cancelled" ? "已停止" : "执行中…"}
    </span>
  );
}

/* 推送状态：勾选了「结论推送到主聊天」的轮次才显示。任务环境没有
   发送工具、任务自己推不了：结论完成回写时进待推送队列，由主代理
   领取推送到主聊天并回写回执。界面如实显示三态——待推送（已排队）/
   已推送（带时间）/推送失败（带原因，队列保留、主代理下次检查自动
   重试）；用户全程无需操作，没有手动重试按钮。未勾选不显示。 */
export function PushReceipt({ run }: { run: Run }) {
  if (!run.pushToMain || run.pushState === "none") return null;
  if (run.pushState === "pushed") {
    return (
      <p className="mt-1.5 text-xs font-medium text-[var(--ok)]" role="status">
        已推送主聊天{run.pushedAt && ` · ${run.pushedAt}`}
      </p>
    );
  }
  if (run.pushState === "waiting") {
    return (
      <p className="mt-1.5 text-xs text-[var(--dim)]" role="status">
        完成后结论自动排队推送到主聊天
      </p>
    );
  }
  if (run.pushState === "pending") {
    return (
      <p className="mt-1.5 text-xs font-medium text-[var(--warn)]" role="status">
        待推送到主聊天 · 已排队，主代理将自动推送，无需你操作
        {run.pushAttempts > 0 && `（已尝试 ${run.pushAttempts} 次）`}
      </p>
    );
  }
  return (
    <div
      role="alert"
      className="mt-2 rounded-md border border-[var(--accent)] bg-[var(--surface-alt)] px-3 py-2"
    >
      <p className="text-sm font-semibold text-[var(--accent)]">推送主聊天失败</p>
      <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)]">
        {run.pushError ? `${run.pushError}。` : ""}
        结论仍在待推送队列里，主代理下次检查时会自动重试推送，无需你操作。
      </p>
    </div>
  );
}
