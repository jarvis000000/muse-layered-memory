// panels/OverviewPanel.tsx — moved verbatim from App.tsx (move-only refactor, stage 4).
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { AuditWarningsDialog } from "../components/AuditDialog";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { SyncBanner } from "../components/SyncBanner";
import { SCAN_TIP_TEXT, SYNC_TIP_TEXT, Tip } from "../components/Tip";
import { WriteQueueStatus } from "../components/WriteQueue";
import { IconSync } from "../components/icons";
import { BTN_GHOST, BTN_PRIMARY, CHIP, WAKE } from "../lib/constants";
import { fmtShanghaiTime } from "../lib/format";
import { backgroundRefreshOverview } from "../lib/overviewSync";
import { auditDialogStaysOpen, auditStatusCopy, refreshMemoryArgs } from "../lib/syncFailure";
import { type Overview, type RefreshMemorySource, type WakeKind } from "../types";

export function OverviewPanel({
  data,
  onWake,
  onScan,
  onOpenHook,
  onNotice,
}: {
  data: Overview;
  onWake: (kind: WakeKind) => void;
  onScan: () => void;
  onOpenHook: (id: string) => void;
  onNotice: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const [forceSyncOpen, setForceSyncOpen] = useState(false);
  const sync = useMutation({
    mutationFn: (source: RefreshMemorySource) =>
      api.refreshMemory(refreshMemoryArgs(source)),
    onSuccess: (r) => {
      if (r.upToDate) {
        // Fingerprint-equal: already latest, offer force re-sync
        // instead of silently doing nothing.
        setForceSyncOpen(true);
        return;
      }
      setForceSyncOpen(false);
      onNotice(r.summary);
      // Explicit user sync: background-merge fresh overview in place
      // (category/search/scroll untouched, no page reload).
      backgroundRefreshOverview(queryClient, true);
    },
    onError: (e) => onNotice(e instanceof Error ? e.message : "同步失败，请重试。"),
  });

  const [auditOpen, setAuditOpen] = useState(false);
  // Warnings and degraded reasons both cleared (re-audit/poll) while
  // the dialog is open: close it and reset the open state, so no 0条
  // empty dialog lingers and a later new warning does not
  // spontaneously reopen it. One side clearing while the other
  // remains (e.g. warnings fixed, still degraded) keeps it open.
  useEffect(() => {
    if (!auditDialogStaysOpen(auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length ?? 0)) {
      setAuditOpen(false);
    }
  }, [auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length]);
  const auditCopy = auditStatusCopy(
    data.auditOk,
    data.auditWarnings.length,
    data.auditDegradedReasons?.length ?? 0,
  );
  const auditText = auditCopy.badgeText;
  const wakeBtns: Array<{ kind: WakeKind; short: string; full: string }> = [
    { kind: "organize", short: "整理记忆", full: "整理记忆" },
    { kind: "modify", short: "修改记忆", full: "修改记忆" },
    { kind: "search", short: "检索记忆", full: "检索记忆" },
    { kind: "audit", short: "运行审计", full: "运行记忆审计" },
    { kind: "cleanup", short: "清理扫描", full: "立即旁聊清理扫描" },
  ];
  const snapshotText = sync.isPending
    ? "正在同步快照…"
    : data.source === "live" && data.readAt
      ? `实时读取 ${data.readAt}`
      : data.snapshotAt
        ? `快照 ${data.snapshotAt}`
        : "尚无快照";

  return (
    <section aria-label="记忆总览" className="shrink-0 pt-2">
      {/* Row 1: title + audit + hook scans + snapshot time, one line. */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <h1 className="font-serif-cn text-lg font-semibold leading-tight">记忆案卷</h1>
        <Tip label="记忆架构审计" text={auditCopy.tipText} mobileNote="none" bare>
          {data.auditWarnings.length > 0 || (data.auditDegradedReasons?.length ?? 0) > 0 ? (
            <button
              type="button"
              onClick={() => setAuditOpen(true)}
              aria-label={auditCopy.badgeAriaLabel}
              className={`${CHIP} underline decoration-dotted underline-offset-2`}
              style={{ color: "var(--accent)", background: "var(--surface-alt)", minHeight: 0 }}
            >
              {auditText}
            </button>
          ) : (
            <span
              className={CHIP}
              style={{
                color: data.auditOk ? "var(--ok)" : "var(--accent)",
                background: "var(--surface-alt)",
              }}
            >
              {auditText}
            </span>
          )}
        </Tip>
        <Tip
          label="数据时间"
          text="页面当前数据的来源时间：「实时读取」是刚从本机读到的，「快照」是上次同步推送到空间的时间。内容可能已变化时点「同步快照」更新。"
          mobileNote="none"
          bare
        >
          <span className="ml-auto max-w-[42%] truncate text-right text-[11px] text-[var(--dim)] md:hidden">
            {snapshotText}
          </span>
        </Tip>
        {data.hooks.map((h) => (
          <Tip
            key={h.id}
            label={`${h.name}${h.kind === "push" ? "上次唤醒" : "上次正式扫描"}`}
            text={h.kind === "push" ? "待推送检查每分钟纯脚本只读镜像文件（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）：空静默零 AI，有待推送才唤醒主代理推送到主聊天。这里是上次唤醒主代理的时间；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底。点开看脚本、触发记录与启停。" : "每日记忆钩子每小时轮询一次，到正式窗口才真正执行（旁聊清理 00:30、架构审计 01:10、快照每小时采集、维护 02:20 后每日一次，均为 Asia/Shanghai；每日仓库更新检查每天首次轮询正式检查，全部纯脚本零 AI）。这里是上次真正执行的时间，不是每小时的轮询。点开看脚本、触发记录与启停。"}
            mobileNote="none"
            bare
          >
            <button
              type="button"
              onClick={() => onOpenHook(h.id)}
              className="hidden rounded text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2 lg:inline"
              style={{ minHeight: 0 }}
            >
              {h.name}{h.kind === "push" ? "上次唤醒" : "上次正式扫描"}：
              <span className="text-[var(--text)]">{fmtShanghaiTime(h.lastFormalAt) || "暂无记录"}</span>
            </button>
          </Tip>
        ))}
      </div>

      {/* Row 2: wake buttons + sync + snapshot time. Per-category stats
          live in the list title bar below, not up here. */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 md:mt-1.5">
        <div
          className="grid w-full grid-cols-4 gap-1.5 md:flex md:w-auto md:flex-wrap md:items-center"
          aria-label="唤醒 Muse"
        >
          {wakeBtns.map((b, i) => (
            <Tip
              key={b.kind}
              label={b.full}
              text={WAKE[b.kind].desc}
              mobileNote="none"
              wrapClassName="w-full md:w-auto"
            >
              <button
                type="button"
                aria-label={b.full}
                className={`${i === 0 ? BTN_PRIMARY : BTN_GHOST} w-full md:w-auto`}
                onClick={() => onWake(b.kind)}
              >
                <span className="sm:hidden">{b.short}</span>
                <span className="hidden sm:inline">{b.full}</span>
              </button>
            </Tip>
          ))}
          <Tip
            label="扫描限制文案"
            text={SCAN_TIP_TEXT}
            mobileNote="none"
            wrapClassName="w-full md:w-auto"
          >
            <button
              type="button"
              aria-label="扫描限制文案"
              className={`${BTN_GHOST} w-full md:w-auto`}
              onClick={onScan}
            >
              <span className="sm:hidden">扫描限制</span>
              <span className="hidden sm:inline">扫描限制文案</span>
            </button>
          </Tip>
          <Tip
            label="同步快照"
            text={SYNC_TIP_TEXT}
            mobileNote="none"
            wrapClassName="w-full md:w-auto"
          >
            <button
              type="button"
              disabled={sync.isPending}
              onClick={() => sync.mutate("sync-button")}
              aria-label="同步快照"
              className={`flex w-full items-center justify-center gap-1.5 md:w-auto ${BTN_GHOST}`}
            >
              <IconSync spinning={sync.isPending} />
              <span className="sm:hidden">{sync.isPending ? "同步中" : "同步快照"}</span>
              <span className="hidden sm:inline">
                {sync.isPending ? "同步中…" : "同步快照"}
              </span>
            </button>
          </Tip>
        </div>
        <WriteQueueStatus queue={data.writeQueue} />
        <Tip
          label="数据时间"
          text="页面当前数据的来源时间：「实时读取」是刚从本机读到的，「快照」是上次同步推送到空间的时间。内容可能已变化时点「同步快照」更新。AI 编辑文件后新快照会原地热合并进来，不刷新页面。"
          mobileNote="none"
          bare
        >
          <span className="ml-auto hidden text-xs text-[var(--dim)] md:inline" role="status">
            {snapshotText}
          </span>
        </Tip>
      </div>

      {/* Touch devices have no hover and no long-press tips: the two
          kept toolbar explanations get explicit 说明 links instead. */}
      <div className="flex items-center gap-4 [@media(hover:hover)]:hidden">
        <Tip label="扫描限制文案" text={SCAN_TIP_TEXT} noteOnly>
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2"
          >
            扫描限制文案说明
          </button>
        </Tip>
        <Tip label="同步快照" text={SYNC_TIP_TEXT} noteOnly>
          <button
            type="button"
            className="inline-flex min-h-11 items-center text-xs text-[var(--dim)] underline decoration-dotted underline-offset-2"
          >
            同步快照说明
          </button>
        </Tip>
      </div>

      <SyncBanner data={data} />
      {forceSyncOpen && (
        <ConfirmDialog
          title="当前已是最新（指纹一致）"
          body="脚本采集的快照指纹与空间已存快照指纹一致，记忆没有变化，无需同步。是否强制重新同步（当场重采真实数据再导入）？"
          confirmLabel="强制重新同步"
          busy={sync.isPending}
          onCancel={() => setForceSyncOpen(false)}
          onConfirm={() => sync.mutate("force-confirm")}
        />
      )}
      {auditDialogStaysOpen(auditOpen, data.auditWarnings.length, data.auditDegradedReasons?.length ?? 0) && (
        <AuditWarningsDialog
          warnings={data.auditWarnings}
          degradedReasons={data.auditDegradedReasons ?? []}
          snapshotAt={data.snapshotAt}
          refreshing={sync.isPending}
          onRefresh={() => sync.mutate("audit-dialog")}
          onClose={() => setAuditOpen(false)}
        />
      )}
    </section>
  );
}
