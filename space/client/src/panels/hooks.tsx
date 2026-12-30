// panels/hooks.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { Markdown, type PathResolver } from "../markdown";
import { DetailBreadcrumb } from "../components/DetailBreadcrumb";
import { Tip } from "../components/Tip";
import { HookStatusChips, RunStatusChip } from "../components/chips";
import { BTN_GHOST_SM, CARD } from "../lib/constants";
import { fmtShanghaiTime, parseTimeMs } from "../lib/format";
import { useScrollRestore } from "../lib/hooks";
import { patchOverview } from "../lib/overviewSync";
import { type Hook, type Run } from "../types";

export function HookPanel({
  hooks,
  onOpenHook,
  initialScroll,
  onScrollChange,
}: {
  hooks: Hook[];
  onOpenHook: (id: string) => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
}) {
  const { scrollRef, handleScroll } = useScrollRestore(initialScroll, onScrollChange);
  const enabledCount = hooks.filter((h) => h.enabled).length;
  const latestFormal = hooks.reduce(
    (max, h) => (parseTimeMs(h.lastFormalAt) > parseTimeMs(max) ? h.lastFormalAt : max),
    "",
  );
  return (
    <section aria-label="定时任务" className="mt-2 flex min-h-0 flex-1 flex-col md:mt-0">
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2">
        <Tip label="定时任务说明" text={"旁聊清理、架构审计每小时轮询一次（上次自动触发），到正式窗口才真正执行：00:30 / 01:10（Asia/Shanghai），下次预计是下一个正式窗口；快照采集每小时轮询即正式采集一次（下次预计为下一轮轮询，备份维护才在 02:20 后每日一次）；每日仓库更新检查每天首次轮询正式检查一次，只比对本地与远端是否不同（不同即有更新），有更新才唤醒提示、到「关于」复制更新提示词粘贴到主聊天更新，空间不自动派发、空间内不拉取、永不自动拉取。快照采集（每小时）是纯脚本零 AI：采集快照文件、执行备份保留检查（opt-in、默认关闭只报告不删；用户在 retention-config.json 显式启用后才清理：每源留最近 5 份、超 30 天清理、最新永不删；不启用时备份只靠手动删除/清空）与钩子日志轮转（保留最近 500 行），成功静默、失败才唤醒；打开空间或手动同步时增量导入，只传变化文件，不需要 AI 定时任务（refreshMemory 的 auto 模式预留外部定时调用，默认无调用方）。\n待推送检查每分钟纯脚本只读待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳、不含结论原文）：空静默零 AI、不耗性能，有待推送才唤醒主代理领取推送到主聊天，同一批 10 分钟内不重复唤醒；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底；镜像带时间戳，缺失/损坏/超过 24 小时未更新时钩子每天至多唤醒一次主代理自愈同步。\n启停在界面立即原地更新，钩子定义改动入写队列、离开空间时统一批量落盘并回读验证；顶部显示待落盘项数，落盘失败保留队列重试。\n旁聊清理与限制文案扫描共用同一白名单：白名单条目两边都排除，行内「授权」字样不算确认。"}>
          <h2 className="font-serif-cn text-base font-semibold">定时任务</h2>
        </Tip>
        <span className="min-w-0 md:truncate text-xs text-[var(--dim)]" role="status">
          {hooks.length} 个任务 · 启用中 {enabledCount}
          {latestFormal && ` · 最近正式扫描 ${fmtShanghaiTime(latestFormal)}`}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scroll-thin mt-2 grid min-h-0 flex-1 content-start gap-2 overflow-y-auto pr-1 sm:grid-cols-2"
      >
        {hooks.map((h) => (
          <button
            key={h.id}
            type="button"
            onClick={() => onOpenHook(h.id)}
            aria-label={`打开任务详情 ${h.name}`}
            className={`${CARD} px-3 py-3.5 text-left transition-colors hover:bg-[var(--surface-alt)] md:py-2.5`}
          >
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-serif-cn text-base font-semibold">{h.name}</span>
              <HookStatusChips hook={h} />
            </span>
            <span className="mt-1 block text-sm text-[var(--dim)]">{h.triggerDesc}</span>
            <span className="mt-1 block text-sm">
              {h.kind === "push" ? "上次唤醒主代理" : "上次正式扫描"}：{fmtShanghaiTime(h.lastFormalAt) || (h.kind === "push" ? "暂无（无待推送时静默）" : "暂无记录")}
              {h.lastFormalResult && <span className="text-[var(--dim)]"> · {h.lastFormalResult}</span>}
            </span>
            <span className="mt-0.5 block text-sm text-[var(--dim)]">
              {h.kind === "push" ? "下次检查约" : "下次预计"}：{fmtShanghaiTime(h.nextFormalAt) || "—（已停用）"}
              {h.kind === "push" && h.lastPollAt && ` · 上次检查 ${fmtShanghaiTime(h.lastPollAt)}（静默零 AI）`}
            </span>
          </button>
        ))}
      </div>
      {hooks.length === 0 && (
        <p className={`mt-2 shrink-0 ${CARD} px-4 py-6 text-center text-sm text-[var(--dim)]`}>
          暂无任务数据，请先同步快照。
        </p>
      )}
    </section>
  );
}

export function HookDetail({
  hook,
  runs,
  resolvePath,
  onOpenPath,
  onBack,
  backLabel,
  onHome,
  onCrumbHooks,
  initialScroll,
  onScrollChange,
  onWakeCleanup,
  onWakeAudit,
}: {
  hook: Hook;
  runs: Run[];
  resolvePath: PathResolver;
  onOpenPath: (path: string) => void;
  onBack: () => void;
  backLabel: string;
  onHome: () => void;
  onCrumbHooks: () => void;
  initialScroll: number;
  onScrollChange: (y: number) => void;
  onWakeCleanup: () => void;
  onWakeAudit: () => void;
}) {
  const [notice, setNotice] = useState("");
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const startScroll = useRef(initialScroll);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = startScroll.current;
  }, []);

  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api.setHookDesired({
        hookId: hook.id as
          | "side-chat-memory-daily-cleanup"
          | "memory-architecture-audit"
          | "memory-pending-push-watch"
          | "memory-snapshot-daily"
          | "memory-repo-update-check",
        enabled,
      }),
    onSuccess: (r, enabled) => {
      setNotice(
        r.ok
          ? `「${hook.name}」${r.note}`
          : `启停失败：${r.error || "入队失败，请重试。"}`, 
      );
      // Patch the hook card + queue count in place; no refetch/reload.
      patchOverview(queryClient, (old) => ({
        ...old,
        writeQueue: r.writeQueue,
        hooks: old.hooks.map((h) =>
          h.id === hook.id
            ? r.ok
              ? // Queued, not yet landed: desiredEnabled stays
                // set (待生效 chip) until the flush receipt
                // clears it server-side. Clearing it here
                // presented a pending toggle as effective.
                { ...h, enabled, desiredEnabled: enabled }
              : // Server rolled desired back to its previous
                // value; keep showing that, never the attempted
                // value as a phantom 待生效.
                { ...h, enabled: r.enabled ?? h.enabled }
            : h,
        ),
      }));
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : "操作失败，请重试。"),
  });

  const relatedRuns = runs.filter((r) => r.kind === "toggle" && r.input.startsWith(hook.id));
  const pathButton = (p: string) =>
    resolvePath(p) ? (
      <button
        type="button"
        onClick={() => onOpenPath(resolvePath(p) ?? p)}
        aria-label={`打开 ${p}`}
        className="font-path inline-flex min-h-11 items-center break-all rounded py-1.5 text-left text-[13px] text-[var(--accent)] underline decoration-dotted underline-offset-2 md:min-h-0 md:py-0"
      >
        {p}
      </button>
    ) : (
      <span className="font-path break-all text-[13px]">{p}</span>
    );

  return (
    <section aria-label={`任务详情 ${hook.name}`} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-[var(--border)] pb-2 pt-2">
        <DetailBreadcrumb
          crumbs={[{ label: "定时任务", onClick: onCrumbHooks }, { label: hook.name }]}
          onBack={onBack}
          backLabel={backLabel}
          onHome={onHome}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
            <Tip
              label={hook.name}
              text={hook.kind === "push" ? `${hook.triggerDesc}。上次自动触发是最近一次每分钟检查（空静默零 AI），上次唤醒是有待推送时唤醒主代理的那次；启停在界面立即原地更新，定义改动入写队列、离开空间时统一落盘；顶部显示待落盘项数。待推送检查仅靠这个脚本钩子，无 AI 定时检查兜底。` : `${hook.triggerDesc}。上次自动触发是每小时轮询的时间，上次正式扫描是真正执行并产出结果的那次；启停在界面立即原地更新，定义改动入写队列、离开空间时统一落盘；顶部显示待落盘项数。`}
              mobileNote="none"
              bare
            >
              <h2 className="font-serif-cn text-lg font-semibold">{hook.name}</h2>
            </Tip>
          <HookStatusChips hook={hook} />
          <div className="flex w-full gap-2 md:ml-auto md:w-auto">
            {(hook.id === "side-chat-memory-daily-cleanup" || hook.id === "memory-architecture-audit") && (
              <button
                type="button"
                onClick={hook.id === "side-chat-memory-daily-cleanup" ? onWakeCleanup : onWakeAudit}
                className={`${BTN_GHOST_SM} flex-1 md:flex-none`}
              >
                {hook.id === "side-chat-memory-daily-cleanup" ? "立即清理扫描" : "立即运行审计"}
              </button>
            )}
            <button
              type="button"
              disabled={toggle.isPending || hook.enabled === null}
              onClick={() => toggle.mutate(!(hook.desiredEnabled ?? hook.enabled))}
              aria-label={`${(hook.desiredEnabled ?? hook.enabled) ? "停用" : "启用"}${hook.name}`}
              className={`${BTN_GHOST_SM} flex-1 md:flex-none`}
            >
              {toggle.isPending
                ? "处理中…"
                : (hook.desiredEnabled ?? hook.enabled)
                  ? "停用"
                  : "启用"}
            </button>
          </div>
        </div>
        {notice && (
          <p role="status" className="mt-2 rounded-md bg-[var(--surface-alt)] px-3 py-2 text-sm">
            {notice}
          </p>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => onScrollChange(e.currentTarget.scrollTop)}
        className="scroll-thin min-h-0 flex-1 overflow-y-auto py-3"
      >
        <div className={`${CARD} px-3 py-3`}>
          <dl className="space-y-1.5 text-sm">
            <div>
              <dt className="inline text-[var(--dim)]">触发方式：</dt>
              <dd className="inline">{hook.triggerDesc}</dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">脚本：</dt>
              <dd className="inline">{pathButton(hook.scriptPath)}</dd>
            </div>
            {hook.extraPaths.map((p) => (
              <div key={p}>
                <dt className="inline text-[var(--dim)]">相关：</dt>
                <dd className="inline">{pathButton(p)}</dd>
              </div>
            ))}
            <div>
              <dt className="inline text-[var(--dim)]">上次自动触发：</dt>
              <dd className="inline">{fmtShanghaiTime(hook.lastPollAt) || "暂无记录"}</dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">{hook.kind === "push" ? "上次唤醒主代理：" : "上次正式扫描："}</dt>
              <dd className="inline">
                {fmtShanghaiTime(hook.lastFormalAt) || (hook.kind === "push" ? "暂无（无待推送时静默）" : "暂无记录")}
                {hook.lastFormalResult && ` · ${hook.lastFormalResult}`}
              </dd>
            </div>
            <div>
              <dt className="inline text-[var(--dim)]">{hook.kind === "push" ? "下次检查约：" : "下次预计正式扫描："}</dt>
              <dd className="inline">{fmtShanghaiTime(hook.nextFormalAt) || "—（已停用）"}</dd>
            </div>
          </dl>
        </div>

        {relatedRuns.length > 0 && (
          <div className={`mt-2 ${CARD} px-3 py-3`}>
            <h3 className="text-sm font-semibold text-[var(--dim)]">历史启停记录（旧版记录；现在启停入写队列、离开时统一落盘，见任务记录「统一落盘」）</h3>
            <ul className="mt-2 space-y-2 text-sm">
              {relatedRuns.map((r) => (
                <li key={r.id}>
                  <span className="text-[var(--dim)]">{r.createdAt}</span> {r.input}
                  <RunStatusChip status={r.status} />
                  {r.summary && (
                    <div className="mt-1">
                      <Markdown text={r.summary} resolvePath={resolvePath} onOpenPath={onOpenPath} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className={`mt-2 ${CARD} px-3 py-3`}>
          <h3 className="font-serif-cn text-base font-semibold">
            最近触发记录（{hook.records.length} 条）
          </h3>
          {hook.records.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">日志里暂无记录。</p>
          ) : (
            <ul className="mt-2 space-y-1.5 text-sm md:scroll-thin md:max-h-[45vh] md:overflow-y-auto md:pr-1">
              {hook.records.map((r, i) => (
                <li key={`${r.at}-${i}`} className="flex flex-wrap gap-x-2 gap-y-0.5 py-0.5">
                  <span className="font-path text-[13px] text-[var(--dim)]">{fmtShanghaiTime(r.at)}</span>
                  <span className={r.dryRun ? "text-[var(--warn)]" : "font-medium"}>{r.label}</span>
                  <span className="min-w-0 break-words text-[var(--dim)]">{r.result}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
