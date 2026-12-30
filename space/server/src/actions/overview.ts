// actions/overview.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { planRefreshMemory } from "../serverLogic";
import { isOwner, loadEffectiveScopeEntries, setRefreshError } from "../domain/db";
import { loadOverview } from "../domain/overview";
import { enqueuePendingMirror } from "../domain/push";
import { overviewResponse } from "../domain/schemas";
import { fmtCapturedAt, loadSnapshot } from "../domain/snapshot";
import { importCollectedSnapshot, startSnapshotRefresh } from "../domain/snapshotImport";
import { purgeReadonlyWriteOps } from "../domain/writeQueueEnqueue";
import { maybeFlushStrandedWriteQueue } from "../domain/writeQueueFlush";

export const overviewActions = {
  getOverview: defineAction({
    description: "返回记忆空间总览：VM 上全部可读的记忆相关文件盘点（L0 常驻含 system_prompt.md、路由主题、人物页、每日流水，以及系统文档/对齐综合/自我改进/技能/目标/钩子状态/配置/Hermes 等各自成类，普通文本可编辑、执行类脚本只读，密钥不纳入）、审计结果、五个记忆钩子（旁聊清理/架构审计/每分钟待推送检查/每小时纯脚本快照采集与每日维护/每日仓库更新检查）的触发记录、最近唤醒任务、写队列状态（待落盘/落盘中/落盘失败项数）与外部快照版本（仅用户可见）。数据以空间快照为准，快照上叠加尚未落盘的写队列操作；待落盘操作滞留超过 2 分钟会在打开/轮询时后台批量落盘，并显示最早入队时间与预计落盘方式；同步失败原因在 refreshError 显示（可手动关闭）、不静默；同步进行中由 snapshotSyncing 显示提示条，任务结束自动消失。",
    request: z.object({}),
    response: overviewResponse,
    privileged: [Contracts.readMemoryState, Contracts.readCollectedSnapshot],
    async handler(ctx) {
      return loadOverview(ctx);
    },
  }),
  searchFiles: defineAction({
    description: "在全部管理范围内的记忆文件里即时检索关键词（以空间快照为准，含尚未落盘的写队列编辑与 AI 最近推送的状态），返回命中文件、行号与片段。",
    request: z.object({ keyword: z.string().trim().min(1).max(100) }),
    response: z.object({
      hits: z.array(z.object({ path: z.string(), line: z.number(), snippet: z.string() })),
      total: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.searchMemoryFiles],
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { hits: [], total: 0, error: "只有用户能检索记忆。" };
      // Snapshot first (carries queued edits + AI-pushed state).
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        try {
          const live = await ctx.executePrivileged(Contracts.searchMemoryFiles, {
            keyword: args.keyword,
            scopeEntries: await loadEffectiveScopeEntries(ctx),
          });
          if (!live.error) return live;
        } catch {
          // fall through to the honest error below
        }
        return { hits: [], total: 0, error: "尚无快照且实时检索不可用，请先同步快照。" };
      }
      const needle = args.keyword.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      let total = 0;
      for (const f of snapshot.files) {
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (line.toLowerCase().includes(needle)) {
            total += 1;
            if (hits.length < 80) {
              hits.push({ path: f.path, line: i + 1, snippet: line.trim().slice(0, 180) });
            }
          }
        }
      }
      return { hits, total, error: "" };
    },
  }),
  refreshMemory: defineAction({
    description: "同步记忆快照（指纹判定，不看时间）：点击先比指纹——脚本持续采集的快照内容指纹与空间已存快照指纹一致时返回 upToDate「当前已是最新（指纹一致）」，不采集、不导入、不唤醒，页面提供「强制重新同步」选项（force=true 时绕过指纹 upToDate 判定：先强制重导入最新采集刷新审计状态，再唤醒 Muse 当场真重采再导入，指纹一致也不跳过）；指纹不一致时直接增量导入脚本已采集的最新快照（零 AI）；脚本快照缺失/损坏/导入失败才唤醒 Muse 当场重采。已有同步任务在跑不重复唤醒，任务记录可见，完成后原地热更新、不刷新页面，同步提示条随任务结束自动消失。mode=auto 预留外部定时调用方（默认无调用方），被调用时强制检查写队列落盘；mode=manual 只落滞留超过 2 分钟的待落盘。同步没能启动时失败原因持久化 refreshError 明示（可手动关闭），不静默。",
    request: z.object({
      mode: z.enum(["auto", "manual"]).default("auto"),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(), snapshotAt: z.string(), summary: z.string(),
      upToDate: z.boolean(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, snapshotAt: "", summary: "只有用户能刷新。", upToDate: false };
      }
      await enqueuePendingMirror(ctx);
      // Sync also purges stock readonly-script ops (terminal
      // cancel) before the stranded flush below.
      await purgeReadonlyWriteOps(ctx);
      await maybeFlushStrandedWriteQueue(ctx, args.mode === "auto");
      const snapshot = await loadSnapshot(ctx);
      // Fingerprint first (non-force): equal fingerprint = already
      // latest (no collect/import/wake, however old capturedAt is);
      // different = import the script-collected snapshot directly.
      // force bypasses the fingerprint upToDate verdict entirely: the
      // newest collect is re-imported first (refreshing the stored
      // snapshot + audit_state even when the fingerprint matches),
      // then Muse is woken to truly re-collect from disk below —
      // force never returns upToDate.
      const imported = await importCollectedSnapshot(ctx, {
        force: args.force,
      });
      const plan = planRefreshMemory(args.force, imported);
      if (plan === "up-to-date") {
        await setRefreshError(ctx, "");
        return {
          ok: true,
          snapshotAt: snapshot?.capturedAt ?? imported.capturedAt,
          summary: "当前已是最新（指纹一致），无需同步。如需重采真实数据，可强制重新同步。",
          upToDate: true,
        };
      }
      if (plan === "imported") {
        await setRefreshError(ctx, "");
        return {
          ok: true,
          snapshotAt: imported.capturedAt,
          summary: imported.summary,
          upToDate: false,
        };
      }
      // force, or missing/corrupt collected snapshot / import
      // failure / unchanged-legacy: wake-recollect from disk.
      const started = await startSnapshotRefresh(
        ctx,
        args.force
          ? "强制重新同步快照：绕过指纹判定，当场真重采真实数据再导入（指纹一致也不跳过）"
          : args.mode === "auto"
            ? "自动刷新（外部定时调用）：脚本快照缺失/导入失败，当场重采真实数据再导入"
            : "手动同步快照：脚本快照缺失/导入失败，当场重采真实数据再导入",
        args.force,
      );
      if (!started.ok) {
        await setRefreshError(ctx, "同步没能启动，快照未刷新；稍后再点「同步快照」重试，详情见任务记录。");
      } else {
        await setRefreshError(ctx, "");
      }
      return {
        ok: started.ok,
        snapshotAt:
          imported.ok && !imported.unchanged
            ? imported.capturedAt
            : (snapshot?.capturedAt ?? ""),
        summary: started.ok
          ? `${args.force && imported.ok && !imported.unchanged ? "已绕过指纹判定强制重导入最新采集（审计状态已刷新），" : ""}${started.deduped ? "正在同步最新记忆…已有同步任务在跑，不重复唤醒" : "正在同步最新记忆…已唤醒 Muse 当场真重采真实数据"}${snapshot ? `（当前快照采集于 ${fmtCapturedAt(snapshot.capturedAt)} Asia/Shanghai）` : "（当前尚无快照）"}，完成后原地热更新、不刷新页面。`
          : "同步没能启动，快照未刷新；稍后再点「同步快照」重试，详情见任务记录。",
        upToDate: false,
      };
    },
  }),
};
