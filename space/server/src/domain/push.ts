// domain/push.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, ne, notExists, sql } from "drizzle-orm";
import * as schema from "../schema";
import { isSweepableRunStatus, NON_BLANK_SUMMARY_SQL } from "../serverLogic";
import { keyedSerializer } from "./db";
import { type TaskRunRow } from "./runs";
import { KIND_LABELS, type WriteQueueSummary } from "./schemas";
import { enqueueWriteOp } from "./writeQueueEnqueue";
import { maybeAutoFlushWriteQueue } from "./writeQueueFlush";

/* ---------------- 推送主聊天：待推送队列 + 主代理通道 ----------------
   根因（ 实测）：唤醒任务环境没有 chat.send_message，chat
   命名空间只有 chat.list / chat.read_messages。让任务自己推送必然
   失败，自动补推唤醒的还是同一环境、同理失败（已实测补推 2 次仍未
   推送）。换通道：任务只回写结论；勾选推送的轮次完成回写时，服务端
   把待推送结论（摘要 + 待决编号询问 + sessionId）存入 pending_pushes
   队列；推送由有发送能力的主代理执行——主代理用 listPendingPushes
   领取、推送到主聊天、再用 markPushed 回写回执。入队时、每次
   saveSnapshot 后、打开空间/手动同步（refreshMemory）时都会唤醒一次
   「待推送提醒」把队列内容呈给主代理检查；界面按队列如实显示
   待推送/已推送/推送失败，用户全程无需操作、没有手动重试。 */

export type PendingPushRow = typeof schema.pendingPushes.$inferSelect;

/** Compose the ready-to-send push text from a structured summary.
    口径（修正）：推送到主聊天的不能只是摘要——结论摘要
    只作开头，其后必须包含全部待决项原文（编号、冲突/过时内容、文件
    行号、每个选项），使用户在主聊天看完即可回复编号决策，无需回空间
    查看。所以 pushText 带完整结构化回复原文，不截断待决清单；主代理
    推送时同样不得只推摘要或删减待决项。 */
function composePushText(
  run: { kind: string; sessionId: string; id?: number },
  summary: string,
): string {
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const sessionId = run.sessionId || `legacy-${run.id ?? 0}`;
  return [
    `记忆管理 · ${kindLabel}结论`,
    "",
    summary.trim(),
    "",
    `以上为全部待决项原文。直接回复编号（如 1A 2B）即可决策，无需回空间查看；主代理收到编号后按 memory-management skill 执行，并把结果同步回记忆管理空间会话（${sessionId}）。`,
  ].join("\n");
}

/**
 * Queue a finished checked run's conclusion for the main agent.
 * Idempotent per run (run_id unique): an already-queued/pushed entry is
 * left untouched, so duplicate write-backs never double-push.
 */
export async function enqueuePendingPush(
  ctx: Ctx,
  run: TaskRunRow,
  summary: string,
): Promise<PendingPushRow | null> {
  // update-main-chat was the old auto-dispatch handoff; updates now
  // go through the copy-prompt flow in About and must never be
  // queued for automatic execution in the main chat again.
  if (run.kind === "update-main-chat") return null;
  if (run.pushToMain !== 1 || run.pushedToMain === 1 || !summary.trim()) return null;
  const db = ctx.db<typeof schema>();
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const now = new Date();
  const inserted = await db
    .insert(schema.pendingPushes)
    .values({
      runId: run.id,
      sessionId: run.sessionId || `legacy-${run.id}`,
      kind: run.kind,
      title: `记忆管理 · ${kindLabel}结论`,
      pushText: composePushText(run, summary),
      summary: summary.slice(0, 24000),
      status: "pending",
      // Preserve why the old in-task channel failed, for honesty in UI/API.
      error: run.pushError || "",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: schema.pendingPushes.runId })
    .returning();
  const row = inserted[0] ?? null;
  // Queue changed (or was already queued): enqueue the 1-minute hook's
  // mirror write. If nobody is in the space it lands immediately (one
  // batched wake) so the hook wakes the main agent within a minute;
  // if the owner is in the space it batches until they leave.
  await enqueuePendingMirror(ctx);
  await maybeAutoFlushWriteQueue(ctx);
  if (row && run.pushError) {
    // Queued now: the run itself is no longer "failed", it is pending.
    await db
      .update(schema.taskRuns)
      .set({ pushError: "" })
      .where(
        and(
          eq(schema.taskRuns.id, run.id),
          eq(schema.taskRuns.pushError, run.pushError),
        ),
      );
  }
  return row;
}

/**
 * Enqueue the pending-push mirror write (count + ids only, never
 * conclusion text) for ~/workspace/memory-tools/pending-push.json, so
 * the memory-pending-push-watch hook can check every minute with a
 * pure script — empty mirror = silent, zero AI; non-empty wakes the
 * main agent. The mirror file itself is written by the write-queue
 * flush (owner leaves the space, or immediately when nobody is in
 * the space — see maybeAutoFlushWriteQueue), because the privileged
 * channel cannot reach the real home. The payload carries setAt
 * (enqueue instant) as a fencing stamp: the apply script refuses
 * to let a late old batch roll the mirror file back over a newer
 * updatedAt. Dedupe identity is count+ids only (content-addressed
 * like whitelist-sync; setAt does not participate), so identical
 * mirror state already queued/landed keeps/skips and this never
 * wakes AI in a loop, while a changed count/ids replaces/inserts
 * carrying the fresh setAt. `forceResync` (listPendingPushes
 * only) bypasses the landed dedupe: that action is where the
 * hook's missing/corrupt/stale-mirror self-heal lands, and a
 * same-state skip there would leave a broken mirror file broken.
 * There is no periodic AI cron fallback: the per-minute script hook
 * is the only scheduled pending-push check.
 */
export async function enqueuePendingMirror(
  ctx: Ctx,
  opts: { forceResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Same old-read overwrite guard as whitelist-sync.
  return keyedSerializer.run("sync:pending-mirror", () =>
    enqueuePendingMirrorInner(ctx, opts),
  );
}

async function enqueuePendingMirrorInner(
  ctx: Ctx,
  opts: { forceResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  const pending = await claimablePushes(ctx);
  return enqueueWriteOp(
    ctx,
    {
      kind: "pending-mirror",
      dedupeKey: "pending-mirror",
      payload: {
        count: pending.length,
        ids: pending.map((p) => p.id),
        setAt: new Date().toISOString(),
      },
      summary: `同步待推送镜像（待推送 ${pending.length} 条）`,
    },
    { forceMirrorResync: opts.forceResync },
  );
}

/** Outstanding pushes (pending/failed/claimed, never pushed or
 * legacy update-main-chat): the mirror set. listPendingPushes
 * claims from this set; a claimed row stays in the mirror until
 * its receipt lands so a dead claimer is re-woken after expiry. */
export async function claimablePushes(ctx: Ctx): Promise<PendingPushRow[]> {
  const db = ctx.db<typeof schema>();
  // Outstanding only, oldest first, NO row cap: the old
  // all-statuses limit(500) window meant 500 pushed history rows
  // permanently hid every newer pending push — mirror count 0,
  // hook silent, listPendingPushes empty. Legacy
  // update-main-chat rows (removed auto-dispatch handoff) are
  // never claimable: the mirror excludes them, the hook stays
  // silent for them, and the owner updates by copying the
  // prompt from About instead.
  return db
    .select()
    .from(schema.pendingPushes)
    .where(
      and(
        ne(schema.pendingPushes.status, "pushed"),
        ne(schema.pendingPushes.kind, "update-main-chat"),
      ),
    )
    .orderBy(asc(schema.pendingPushes.id));
}

/* Mirror channel: queue changes enqueue a pending-mirror write op;
   the write-queue flush (owner leaves / page inactive) lands it in
   the real home, then the per-minute pure-script hook wakes the main
   agent only when the mirror is non-empty (empty = silent, zero AI),
   with daily self-heal for a stale mirror. */

/**
 * Legacy sweep on page open: checked runs finished before the queue
 * existed (their in-task push necessarily failed, auto-repush included)
 * are queued for the main agent — only recent ones (7 days, at most 5),
 * so stale conclusions are never suddenly pushed to the main chat.
 * Already-queued entries are left to the per-minute mirror hook.
 */
export async function sweepPendingPushes(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const weekAgo = Date.now() - 7 * 24 * 3600_000;
    // Candidates queried by their defining conditions (checked,
    // unpushed, finished, not yet queued, recent): a newest-500
    // all-runs window buried eligible runs behind newer history.
    const rows = await db
      .select()
      .from(schema.taskRuns)
      .where(
        and(
          eq(schema.taskRuns.pushToMain, 1),
          ne(schema.taskRuns.pushedToMain, 1),
          // Only finished conclusions sweep (isSweepableRunStatus):
          // a cancelled run's summary is the stop notice — pushing
          // it resurrects a task the owner abandoned.
          inArray(schema.taskRuns.status, ["done", "failed"]),
          ne(schema.taskRuns.kind, "repush"),
          ne(schema.taskRuns.kind, "update-main-chat"),
          sql`coalesce(${schema.taskRuns.finishedAt}, ${schema.taskRuns.createdAt}) >= ${weekAgo}`,
          // Non-blank under JS-trim whitespace: SQLite trim()
          // alone strips spaces only, letting "\n\t" summaries
          // occupy sweep slots (NON_BLANK_SUMMARY_SQL).
          sql.raw(NON_BLANK_SUMMARY_SQL),
          notExists(
            db
              .select({ one: sql`1` })
              .from(schema.pendingPushes)
              .where(eq(schema.pendingPushes.runId, schema.taskRuns.id)),
          ),
        ),
      )
      .orderBy(desc(schema.taskRuns.id))
      .limit(5);
    const candidates = rows.filter((r) => isSweepableRunStatus(r.status));
    for (const run of candidates) {
      await enqueuePendingPush(ctx, run, run.summary);
    }
    // Entries queued under the old summary-only口径 get their pushText
    // recomposed to carry the full pending list verbatim.
    for (const p of await claimablePushes(ctx)) {
      if (p.summary.trim() && !p.pushText.includes(p.summary.trim())) {
        await db
          .update(schema.pendingPushes)
          .set({
            pushText: composePushText(
              { kind: p.kind, sessionId: p.sessionId, id: p.runId },
              p.summary,
            ),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.pendingPushes.id, p.id),
              inArray(schema.pendingPushes.status, ["pending", "failed"]),
            ),
          );
      }
    }
    // Mirror enqueue only when the queue actually changed this sweep.
    if (candidates.length > 0) await enqueuePendingMirror(ctx);
  } catch {
    // Overview must never fail because of the sweep.
  }
}
