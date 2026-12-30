// domain/writeQueueFlush.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, lt, ne, notExists, or, sql } from "drizzle-orm";
import { isReadonlyScriptPath } from "../pathPolicy";
import * as schema from "../schema";
import { leaveFlushIncludesFailed, strandedFlushEligible, codePointLength, parseCapturedAtMs, sortOverlayOps } from "../serverLogic";
import { pageRecentlyActive } from "./db";
import { type WriteQueueSummary } from "./schemas";
import { type Snapshot } from "./snapshot";
import { cancelReadonlyWriteOps, cancelSupersededSettingOps, deleteLinesContextHashAt, SUBORDINATE_LINE_RE, WRITE_BATCH_MAX, WRITE_QUEUE_STRANDED_MS, writeFlushMessage, type WriteOpRow } from "./writeQueueEnqueue";
import { expireStaleWriteOps, failFlushingWriteOps, loadWriteQueueSummary } from "./writeQueueState";

/**
 * Flush the queue: mark pending (+failed when retrying) ops as one
 * batch and wake Muse ONCE to apply them to the real home. Already
 * flushing batches are never double-woken. Spawn failure marks the
 * batch failed (retained for retry), never silently dropped.
 */
export async function flushWriteQueue(
  ctx: Ctx,
  reason: "leave" | "manual" | "auto" | "auto-retry",
  opts: { forceStranded?: boolean } = {},
): Promise<{
  ok: boolean;
  flushed: number;
  alreadyFlushing: boolean;
  runId: number;
  writeQueue: WriteQueueSummary;
  error: string;
}> {
  await expireStaleWriteOps(ctx);
  const db = ctx.db<typeof schema>();
  // Active rows only, oldest first, NO row cap: the old
  // all-statuses limit(500) window meant 500 done/cancelled
  // history rows permanently hid every pending op behind them
  // and the queue could never flush again.
  const loadActiveRows = () =>
    db
      .select()
      .from(schema.writeQueue)
      .where(
        inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
      )
      .orderBy(asc(schema.writeQueue.id));
  const beforeCancel = await loadActiveRows();
  // Pre-dispatch readonly filter: legacy queued save/delete/
  // delete-lines ops naming readonly script/tool targets are
  // cancelled here (terminal, reason recorded) and NEVER dispatched
  // to Muse — dispatching them would invite a file-tool fallback
  // write-back of stale snapshot content over deployed scripts.
  await cancelReadonlyWriteOps(ctx, beforeCancel);
  // Superseded setting rows (old settingId, every setting kind)
  // are cancelled here too, before targets are chosen: a
  // leave/manual flush must never retry a failed old-settingId
  // row and write the old value back, even if the About panel
  // was never opened to reconcile.
  await cancelSupersededSettingOps(ctx, beforeCancel);
  // Re-select after the two cancels before choosing targets: the
  // cancels are payloadHash-guarded, so a row replaced with a
  // newer payload mid-cancel survives with its NEW state — the
  // pre-cancel snapshot would either dispatch the stale payload
  // or wrongly exclude the surviving row by id. Targets, the
  // flushing check and claim guards all read this fresh state.
  const rows = await loadActiveRows();
  const flushing = rows.filter((r) => r.status === "flushing");
  if (flushing.length > 0) {
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: true,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  // Target selection by reason (serverLogic planners):
  // - auto (nobody in space): fresh pending only;
  // - auto-retry (stranded recovery): only individually eligible
  //   rows — stranded pending, or failed past its failure
  //   backoff under the attempts cap. A just-failed op never
  //   re-wakes on the next poll, an attempts-exhausted failed
  //   row never triggers, and fresh pending keeps batching
  //   instead of riding an exhausted row's trigger;
  // - leave: pending plus failed past backoff (repeated tab
  //   switching must not retry failed ops per switch);
  // - manual: everything, explicit owner retry.
  const nowMs = Date.now();
  const candidate = (r: WriteOpRow) => ({
    status: r.status,
    attempts: r.attempts,
    createdAtMs: r.createdAt.getTime(),
    updatedAtMs: r.updatedAt.getTime(),
  });
  const targets = rows
    .filter((r) => {
      if (reason === "manual") {
        return r.status === "pending" || r.status === "failed";
      }
      if (reason === "leave") {
        return (
          r.status === "pending" ||
          leaveFlushIncludesFailed(candidate(r), nowMs)
        );
      }
      if (reason === "auto-retry") {
        return strandedFlushEligible(
          [candidate(r)],
          nowMs,
          WRITE_QUEUE_STRANDED_MS,
          !!opts.forceStranded,
        );
      }
      return r.status === "pending";
    })
    // One batch never exceeds the apply/receipt cap; the rest
    // stay queued oldest-first for the next flush instead of
    // wedging the whole queue on an oversized batch.
    .slice(0, WRITE_BATCH_MAX);
  if (targets.length === 0) {
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: false,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  const batchId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const now = new Date();
  // Claim per row, guarded by the exact payload read above
  // (payloadHash): a row replaced with a newer payload between
  // target selection and claim must not be dispatched carrying
  // the stale payload the batch message was built from — it
  // stays queued for the next flush instead. The notExists
  // probe excludes OUR batchId so rows this loop already claimed
  // do not block the rest, while another batch's flushing rows
  // block every claim: whichever flush claims a row first wins,
  // the loser claims nothing and never double-wakes.
  const claimed: WriteOpRow[] = [];
  for (const target of targets) {
    const won = await db
      .update(schema.writeQueue)
      .set({
        status: "flushing",
        batchId,
        token,
        attempts: sql`${schema.writeQueue.attempts} + 1`,
        error: "",
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, target.id),
          eq(schema.writeQueue.payloadHash, target.payloadHash),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
          notExists(
            db
              .select({ one: sql`1` })
              .from(schema.writeQueue)
              .where(
                and(
                  eq(schema.writeQueue.status, "flushing"),
                  ne(schema.writeQueue.batchId, batchId),
                ),
              ),
          ),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (won.length > 0) claimed.push(target);
  }
  if (claimed.length === 0) {
    // Lost the claim race (another flush is in flight) or every target
    // changed state underneath us: never double-wake.
    const nowFlushing = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "flushing"))
      .limit(1);
    return {
      ok: true,
      flushed: 0,
      alreadyFlushing: nowFlushing.length > 0,
      runId: 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error: "",
    };
  }
  const input = claimed.map((o) => o.summary).join("；").slice(0, 500);
  let run: typeof schema.taskRuns.$inferSelect | undefined;
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    [run] = await db
      .insert(schema.taskRuns)
      .values({ kind: "writeback", sessionId, input, status: "running", token })
      .returning();
    result = await ctx.agent.spawnTask(
      writeFlushMessage(batchId, token, run?.id ?? 0, sessionId, claimed),
      { expectsAction: "saveWriteQueueResult", dedupeKey: `memory-writeback-${batchId}` },
    );
  } catch (e) {
    // Never leave a claimed batch stranded in flushing on an
    // unexpected throw: fall through to the failure rollback below.
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) {
    // Roll the claimed batch back through the shared transition:
    // rows a newer payload queued behind during the spawn attempt
    // cancel as superseded-by-queued instead of colliding with
    // the unique index on becoming failed. Per-row isolation: one
    // row's rollback failure must not strand the rest of the
    // claimed batch in flushing (it stays flushing for the
    // stale-expire sweep instead).
    const rollback = await failFlushingWriteOps(
      ctx,
      claimed.map((row) => ({
        row,
        error: `唤醒 Muse 落盘失败：${result.error}（已保留在队列，下次离开空间或点「立即落盘」重试）`,
        batchId,
        token,
      })),
      { continueOnError: true },
    );
    if (run) {
      await db
        .update(schema.taskRuns)
        .set({
          status: "failed",
          summary: `唤醒 Muse 落盘失败：${result.error}。${claimed.length} 项写操作已保留在队列重试。`,
          finishedAt: new Date(),
        })
        .where(
            and(
              eq(schema.taskRuns.id, run.id),
              eq(schema.taskRuns.status, "running"),
            ),
          );
    }
    return {
      ok: false,
      flushed: 0,
      alreadyFlushing: false,
      runId: run?.id ?? 0,
      writeQueue: await loadWriteQueueSummary(ctx),
      error:
        `唤醒 Muse 落盘失败：${result.error}` +
        (rollback.errors.size > 0
          ? `（另有 ${rollback.errors.size} 项回滚转换失败，保持落盘中待超时重试）`
          : ""),
    };
  }
  return {
    ok: true,
    flushed: claimed.length,
    alreadyFlushing: false,
    runId: run?.id ?? 0,
    writeQueue: await loadWriteQueueSummary(ctx),
    error: "",
  };
}

/** Enqueue-side auto-flush: only when nobody is in the space (no page
    heartbeat recently), so background writes (pending-push mirror from
    a finished AI task) never strand, while in-space operations always
    batch until the owner leaves. */
export async function maybeAutoFlushWriteQueue(ctx: Ctx): Promise<void> {
  try {
    if (await pageRecentlyActive(ctx)) return;
    await flushWriteQueue(ctx, "auto");
  } catch {
    // Queue stays pending; next leave/open/manual flush retries.
  }
}

/**
 * Stranded-queue recovery (P0-3): pending/failed ops whose earliest
 * enqueue is over 2 minutes old are flushed in the background from
 * the getRuns/getOverview poll — even while the page is open, since
 * the leave-flush evidently never landed them (page killed, keepalive
 * lost, earlier flush failed). Fresh ops keep batching until leave.
 * Failed ops keep the auto-retry attempt cap (<3) so a permanently
 * conflicting op cannot wake AI every poll. `force` (daily refresh)
 * checks regardless of age/page activity. Never throws: polling and
 * overview must not fail because of queue self-heal.
 */
export async function maybeFlushStrandedWriteQueue(
  ctx: Ctx,
  force = false,
): Promise<void> {
  try {
    await expireStaleWriteOps(ctx);
    const db = ctx.db<typeof schema>();
    // Candidate waiting rows only (SQL pre-filter mirroring the
    // planner's eligibility shape; the planner below decides
    // exactly, incl. per-attempt backoff): an all-statuses
    // window hid stranded ops behind done history, and an
    // unfiltered waiting scan grows with the queue.
    const strandedCutoff = new Date(Date.now() - WRITE_QUEUE_STRANDED_MS);
    const waiting = await db
      .select({
        status: schema.writeQueue.status,
        attempts: schema.writeQueue.attempts,
        createdAt: schema.writeQueue.createdAt,
        updatedAt: schema.writeQueue.updatedAt,
      })
      .from(schema.writeQueue)
      .where(
        force
          ? or(
              eq(schema.writeQueue.status, "pending"),
              and(
                eq(schema.writeQueue.status, "failed"),
                lt(schema.writeQueue.attempts, 3),
              ),
            )
          : or(
              and(
                eq(schema.writeQueue.status, "pending"),
                lt(schema.writeQueue.createdAt, strandedCutoff),
              ),
              and(
                eq(schema.writeQueue.status, "failed"),
                lt(schema.writeQueue.attempts, 3),
                lt(schema.writeQueue.createdAt, strandedCutoff),
                lt(schema.writeQueue.updatedAt, strandedCutoff),
              ),
            ),
      )
      .orderBy(asc(schema.writeQueue.createdAt))
      .limit(2000);
    if (waiting.length === 0) return;
    const [flushing] = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "flushing"))
      .limit(1);
    if (flushing) return;
    // Eligibility, not merely oldest age: a just-failed row
    // (backoff) or an attempts-exhausted failed row must not
    // trigger a wake — the latter used to permanently flush
    // every fresh pending op immediately, defeating batching.
    const eligible = strandedFlushEligible(
      waiting.map((r) => ({
        status: r.status,
        attempts: r.attempts,
        createdAtMs: r.createdAt.getTime(),
        updatedAtMs: r.updatedAt.getTime(),
      })),
      Date.now(),
      WRITE_QUEUE_STRANDED_MS,
      force,
    );
    if (!eligible) return;
    await flushWriteQueue(ctx, "auto-retry", { forceStranded: force });
  } catch {
    // Queue stays pending; next poll/leave/manual flush retries.
  }
}

/**
 * Re-apply still-queued optimistic writes on top of an incoming
 * snapshot (agent push / script import). Without this, an AI edit's
 * snapshot — collected from real files that do not yet include the
 * owner's queued edits — would silently revert those edits in the UI.
 * Readonly script/tool targets are NEVER overlaid (save, delete and
 * delete-lines alike): an old snapshot's script content is display
 * only, and a queued readonly op must not hide or alter the script
 * entry an incoming snapshot carries — let alone write it back.
 */
export async function applyPendingWriteOpsToSnapshot(
  ctx: Ctx,
  snapshot: Snapshot,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Active only, no cap: done/cancelled history must not push
  // still-queued optimistic writes out of the overlay window
  // (the incoming snapshot would silently revert them in UI).
  const capturedMs = parseCapturedAtMs(snapshot.capturedAt);
  const rows = sortOverlayOps(
    await db
      .select()
      .from(schema.writeQueue)
      .where(
        sql`${schema.writeQueue.status} in ('pending', 'flushing', 'failed') or (${schema.writeQueue.status} = 'done' and ${schema.writeQueue.appliedAt} is not null and ${Number.isFinite(capturedMs) ? sql`${schema.writeQueue.appliedAt} > ${capturedMs}` : sql`1 = 0`})`,
      ),
    snapshot.capturedAt,
  );
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.kind === "save-file") {
      const path = String(payload.path ?? "");
      if (isReadonlyScriptPath(path)) continue;
      const content = String(payload.content ?? "");
      let file = snapshot.files.find((f) => f.path === path);
      if (!file) {
        // Restore-after-delete queued save: keep the recreated file
        // visible on top of incoming snapshots until it lands.
        file = {
          path,
          group: "恢复文件",
          scene: "由备份恢复，落盘后下次快照自动归类",
          sizeBytes: 0,
          chars: 0,
          modifiedAt: "",
          readonly: false,
          truncated: false,
          contentHash: "",
          content: "",
        };
        snapshot.files.push(file);
      }
      if (!file.truncated) {
        file.content = content;
        file.chars = codePointLength(content);
        file.sizeBytes = new TextEncoder().encode(content).length;
        file.contentHash = "";
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(content);
      }
    } else if (row.kind === "delete-file") {
      const path = String(payload.path ?? "");
      if (isReadonlyScriptPath(path)) continue;
      snapshot.files = snapshot.files.filter((f) => f.path !== path);
      if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
    } else if (row.kind === "delete-lines") {
      // Guarded payloads apply stage by stage (each stage's items
      // were selected against the content after the previous
      // stage), matching occurrences by text + contextHash so a
      // duplicate identical line in a fresh snapshot is not the
      // one hidden. Legacy flat payloads keep the old nearest-line
      // behaviour for display only; apply refuses them on disk.
      const rawStages = Array.isArray(payload.stages) ? payload.stages : null;
      const stages: Array<{
        path: string;
        items: Array<{ line: number; text: string; contextHash: string }>;
      }> = [];
      if (rawStages) {
        for (const stage of rawStages as Array<Record<string, unknown>>) {
          stages.push({
            path: String(stage.path ?? ""),
            items: (Array.isArray(stage.items) ? stage.items : []).map(
              (it) => {
                const item = it as Record<string, unknown>;
                return {
                  line: Number(item.line ?? 0),
                  text: String(item.text ?? ""),
                  contextHash: String(item.contextHash ?? ""),
                };
              },
            ),
          });
        }
      } else {
        const byPath = new Map<
          string,
          Array<{ line: number; text: string; contextHash: string }>
        >();
        const items = Array.isArray(payload.items) ? payload.items : [];
        for (const it of items as Array<Record<string, unknown>>) {
          const path = String(it.path ?? "");
          const entry = {
            line: Number(it.line ?? 0),
            text: String(it.text ?? ""),
            contextHash: "",
          };
          const list = byPath.get(path);
          if (list) list.push(entry);
          else byPath.set(path, [entry]);
        }
        for (const [path, fileItems] of byPath)
          stages.push({ path, items: fileItems });
      }
      for (const stage of stages) {
        if (isReadonlyScriptPath(stage.path)) continue;
        const file = snapshot.files.find((f) => f.path === stage.path);
        if (!file || file.truncated) continue;
        const lines = file.content.split("\n");
        const removeIdx = new Set<number>();
        for (const it of stage.items) {
          let best = -1;
          let bestDist = Number.POSITIVE_INFINITY;
          for (let i = 0; i < lines.length; i++) {
            if (removeIdx.has(i)) continue;
            if ((lines[i] ?? "").trim() !== it.text.trim()) continue;
            if (
              it.contextHash &&
              (await deleteLinesContextHashAt(lines, i, it.text)) !==
                it.contextHash
            )
              continue;
            const dist = Math.abs(i + 1 - it.line);
            if (dist < bestDist) {
              bestDist = dist;
              best = i;
            }
          }
          if (best < 0) continue;
          removeIdx.add(best);
          for (let j = best + 1; j < lines.length; j++) {
            if (SUBORDINATE_LINE_RE.test(lines[j] ?? "")) removeIdx.add(j);
            else break;
          }
        }
        if (removeIdx.size === 0) continue;
        file.content = lines.filter((_, i) => !removeIdx.has(i)).join("\n");
        file.chars = codePointLength(file.content);
        file.sizeBytes = new TextEncoder().encode(file.content).length;
        file.contentHash = "";
        if (stage.path === "~/MEMORY.md")
          snapshot.memoryChars = codePointLength(file.content);
      }
    } else if (row.kind === "hook-toggle") {
      const hook = snapshot.hooks.find((h) => h.id === String(payload.hookId ?? ""));
      if (hook) hook.enabled = payload.enabled === true;
    } else if (row.kind === "delete-backups") {
      // Only the enqueue-time expanded names list is deleted —
      // all=true never sweeps backups that appeared after enqueue,
      // so pending display filters by names exactly like apply.
      const names = new Set(
        (Array.isArray(payload.names) ? payload.names : []).map(String),
      );
      snapshot.backups = snapshot.backups.filter((b) => !names.has(b.name));
    }
  }
}
