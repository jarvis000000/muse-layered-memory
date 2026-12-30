// domain/writeQueueState.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { readonlyWriteError } from "../pathPolicy";
import * as schema from "../schema";
import { WRITE_OP_FLUSH_TIMEOUT_ERROR, flushingFailureCaseSql, crossSiblingAlreadyRepaired, flushingFailureCrossVerdict, mergeFlushingFailureSiblingPayload, pickWriteQueueLastError, queuedSiblingGuardSql } from "../serverLogic";
import { fmtTime, fmtTimeFull, sha256Hex } from "./db";
import { EMPTY_WRITE_QUEUE, type WriteQueueSummary } from "./schemas";
import { readonlyRowTargets, WRITE_FLUSH_TIMEOUT_MS, WRITE_QUEUE_STRANDED_MS, type WriteOpRow } from "./writeQueueEnqueue";

/**
 * Transition flushing ops whose batch failed (stale-expire, spawn
 * failure rollback, whole-batch failure receipt, per-op failure
 * receipt — all four paths go through here). One UPDATE per row,
 * with the verdict computed IN the statement
 * (serverLogic.flushingFailureCaseSql, built from
 * flushingFailureTransition so decision and SQL cannot drift):
 * - readonly-target op: cancelled terminally, never retained for
 *   a retry that must not happen;
 * - a newer payload for the same dedupeKey is already queued
 *   (pending/failed sibling EXISTS): cancelled as
 *   superseded-by-queued. Becoming "failed" here would violate
 *   the partial unique index (one pending/failed row per
 *   dedupeKey) and throw out of the summary/flush/receipt path —
 *   and the newer queued payload is the state that must land
 *   anyway, so the old payload must never retry over it. The
 *   chained kinds first repair the sibling so it can actually
 *   land without this op (mergeFlushingFailureSiblingPayload:
 *   save-file sibling baseHash rewritten to this op's base +
 *   payloadHash recomputed; delete-lines flushing stages
 *   prepended to the sibling's stages) — cancelling alone left
 *   the sibling wedged on a baseHash the disk never reached;
 * - otherwise: failed, retained for retry.
 * The EXISTS probe and the write are one statement, so a sibling
 * queued between a separate check and the update can neither
 * slip past nor cause a unique-index conflict. Returns the
 * per-row outcome; counts only rows that truly became failed /
 * cancelled (returning), never guard-missed rows.
 * `continueOnError` isolates per-row failures (all four callers
 * pass it) so one bad row cannot block the rest of the batch /
 * sweep / receipt; isolated failures are reported in `errors`
 * and the row stays flushing for the stale-expire sweep.
 */
export async function failFlushingWriteOps(
  ctx: Ctx,
  entries: Array<{
    row: WriteOpRow;
    error: string;
    /** Error recorded instead when the row is a readonly target
     * (defaults to the plain readonly refusal reason). */
    readonlyError?: string;
    batchId?: string;
    token?: string;
  }>,
  opts: { continueOnError?: boolean } = {},
): Promise<{
  failed: number;
  cancelled: number;
  outcomes: Map<number, "failed" | "cancelled">;
  /** Per-row transition failures isolated by continueOnError. */
  errors: Map<number, string>;
}> {
  const db = ctx.db<typeof schema>();
  const outcomes = new Map<number, "failed" | "cancelled">();
  const errors = new Map<number, string>();
  let failed = 0;
  let cancelled = 0;
  for (const entry of entries) {
    const { row } = entry;
    try {
      const readonlyTargets = readonlyRowTargets(row);
      const readonly = readonlyTargets.length > 0;
      // Chained kinds: repair the queued sibling BEFORE cancelling
      // this op as superseded-by-queued, so the sibling can land
      // on the disk state this failed op left behind (save-file
      // baseHash rewrite + altBaseHashes, delete-lines stage
      // prepend — see mergeFlushingFailureSiblingPayload).
      // Repair and cancellation are separate statements, so the
      // whole sequence is a guarded retry loop, not a straight
      // line:
      // - ownership is re-read first: a row a concurrent receipt
      //   already transitioned (done/failed/cancelled, or a new
      //   batch/token) is never repaired-over or re-transitioned;
      // - the sibling repair CASes on the exact state read
      //   (kind + payloadHash + pending/failed);
      // - the cancellation UPDATE carries queuedSiblingGuardSql:
      //   the exact sibling state repaired (or the absence of a
      //   sibling) must still hold in the same statement that
      //   cancels, so a sibling replaced/newly queued between
      //   repair and cancellation is re-read and re-repaired on
      //   the next attempt instead of being cancelled-over
      //   unrepaired. A guard miss with ownership lost just ends
      //   the entry (the concurrent path owns the outcome); the
      //   repair already landed is benign either way (alt bases /
      //   chain idempotency cover the flushing op having landed).
      const chained =
        !readonly &&
        (row.kind === "save-file" ||
          row.kind === "delete-file" ||
          row.kind === "delete-lines");
      // Target paths of the flushing op, for cross-kind sibling
      // discovery (save<->delete-file share a path under different
      // dedupeKeys; delete-lines is one global key whose stages
      // name their files).
      const flushingPaths = ((): string[] => {
        try {
          const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
          const paths: string[] = [];
          if (typeof payload.path === "string") paths.push(payload.path);
          for (const stage of Array.isArray(payload.stages) ? payload.stages : []) {
            const sp = (stage as Record<string, unknown>)?.path;
            if (typeof sp === "string") paths.push(sp);
          }
          return [...new Set(paths)];
        } catch {
          return [];
        }
      })();
      const relatedKeys = [
        ...new Set([
          row.dedupeKey,
          "delete-lines",
          ...flushingPaths.flatMap((path) => [
            `save-file:${path}`,
            `delete-file:${path}`,
          ]),
        ]),
      ];
      let landed: { status: string } | undefined;
      for (let attempt = 0; ; attempt++) {
        const owned = await db
          .select({ id: schema.writeQueue.id })
          .from(schema.writeQueue)
          .where(
            and(
              eq(schema.writeQueue.id, row.id),
              eq(schema.writeQueue.status, "flushing"),
              ...(entry.batchId !== undefined
                ? [eq(schema.writeQueue.batchId, entry.batchId)]
                : []),
              ...(entry.token !== undefined
                ? [eq(schema.writeQueue.token, entry.token)]
                : []),
            ),
          )
          .limit(1);
        if (owned.length === 0) break;
        const guardFragments: string[] = [];
        let crossCancel = false;
        // Files whose final state a cross-kind sibling carries.
        // A multi-file flushing delete-lines op is only wholly
        // superseded when every stage file is covered; a subset
        // leaves a residual op (below) instead of cancelling
        // the other files' stages away.
        const crossCoveredPaths: string[] = [];
        let hasSameKeySibling = false;
        if (chained) {
          const siblings = await db
            .select()
            .from(schema.writeQueue)
            .where(
              and(
                inArray(schema.writeQueue.dedupeKey, relatedKeys),
                ne(schema.writeQueue.id, row.id),
                inArray(schema.writeQueue.status, ["pending", "failed"]),
              ),
            )
            .orderBy(desc(schema.writeQueue.id));
          const sameKey = siblings.find((x) => x.dedupeKey === row.dedupeKey);
          hasSameKeySibling = !!sameKey;
          // Absence guard for EVERY related key with no sibling
          // seen — same-key AND cross-kind. Previously only the
          // same key was guarded: a cross-kind sibling queued
          // between repair and cancellation was cancelled-over
          // unrepaired (its base never landed). A guard miss
          // re-reads and re-repairs the new sibling.
          const seenKeys = new Set(siblings.map((x) => x.dedupeKey));
          for (const key of relatedKeys) {
            if (!seenKeys.has(key)) {
              guardFragments.push(
                queuedSiblingGuardSql(
                  null,
                  key === row.dedupeKey ? undefined : key,
                ),
              );
            }
          }
          let casMissed = false;
          for (const sibling of siblings) {
            const merged = mergeFlushingFailureSiblingPayload({
              kind: row.kind,
              flushingKind: row.kind,
              siblingKind: sibling.kind,
              flushingPayloadJson: row.payloadJson,
              siblingPayloadJson: sibling.payloadJson,
            });
            const isCross = sibling.dedupeKey !== row.dedupeKey;
            // A cross-kind sibling carrying a final file state
            // (save/delete) supersedes the flushing op once
            // repaired (or already repaired): cancelling the
            // flushing op prevents its later retry from
            // overwriting/resurrecting over that final state.
            // delete-lines siblings do not cancel a flushing save
            // (their items were selected against its content).
            const alreadyRepairedBase = crossSiblingAlreadyRepaired({
              flushingKind: row.kind,
              flushingPayloadJson: row.payloadJson,
              siblingPayloadJson: sibling.payloadJson,
            });
            if (
              isCross &&
              (sibling.kind === "save-file" || sibling.kind === "delete-file") &&
              (merged !== null || alreadyRepairedBase)
            ) {
              crossCancel = true;
              try {
                const sp = JSON.parse(sibling.payloadJson) as Record<
                  string,
                  unknown
                >;
                if (typeof sp.path === "string") {
                  crossCoveredPaths.push(sp.path);
                }
              } catch {
                // Unparseable sibling path: no file proven
                // covered; whole-op verdict stands.
              }
            }
            if (!merged) {
              guardFragments.push(
                queuedSiblingGuardSql(
                  { id: sibling.id, payloadHash: sibling.payloadHash },
                  isCross ? sibling.dedupeKey : undefined,
                ),
              );
              continue;
            }
            const repairedHash = await sha256Hex(merged.payloadJson);
            const repaired = await db
              .update(schema.writeQueue)
              .set({
                payloadJson: merged.payloadJson,
                payloadHash: repairedHash,
                ...(merged.summary !== undefined
                  ? { summary: merged.summary }
                  : {}),
                // Fresh repaired payload: pending again with a
                // fresh attempt budget (its old failures were
                // against the unrepaired chain).
                status: "pending",
                error: "",
                attempts: 0,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.writeQueue.id, sibling.id),
                  eq(schema.writeQueue.kind, sibling.kind),
                  eq(schema.writeQueue.payloadHash, sibling.payloadHash),
                  inArray(schema.writeQueue.status, ["pending", "failed"]),
                ),
              )
              .returning({ id: schema.writeQueue.id });
            if (repaired.length === 0) {
              casMissed = true;
              break;
            }
            guardFragments.push(
              queuedSiblingGuardSql(
                { id: sibling.id, payloadHash: repairedHash },
                isCross ? sibling.dedupeKey : undefined,
              ),
            );
          }
          if (casMissed) {
            if (attempt >= 2) {
              throw new Error(
                "排队中的更新操作并发变更，兄弟载荷修复未落定，本项保持落盘中待超时重试。",
              );
            }
            continue;
          }
        }
        const caseSql = flushingFailureCaseSql({
          readonly,
          readonlyError:
            entry.readonlyError ?? readonlyWriteError(readonlyTargets),
          error: entry.error,
        });
        // Cross-kind coverage verdict (flushingFailureCrossVerdict):
        // multi-file delete-lines superseded for only SOME files
        // keeps a residual op failed/retained with the rest, in
        // the same guarded statement; full coverage cancels.
        const verdict = flushingFailureCrossVerdict({
          crossCancel,
          hasSameKeySibling,
          flushingKind: row.kind,
          flushingPayloadJson: row.payloadJson,
          crossCoveredPaths,
          error: entry.error,
        });
        const residualHash =
          verdict.mode === "residual"
            ? await sha256Hex(verdict.payloadJson)
            : "";
        const transitioned = await db
          .update(schema.writeQueue)
          .set({
            status:
              verdict.mode === "residual"
                ? sql.raw(`'failed'`)
                : verdict.mode === "cancelled"
                  ? sql.raw(`'cancelled'`)
                  : sql.raw(caseSql.statusSql),
            error:
              verdict.mode === "case"
                ? sql.raw(caseSql.errorSql)
                : verdict.error,
            ...(verdict.mode === "residual"
              ? {
                  payloadJson: verdict.payloadJson,
                  payloadHash: residualHash,
                  summary: verdict.summary,
                }
              : {}),
            batchId: "",
            token: "",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.writeQueue.id, row.id),
              eq(schema.writeQueue.status, "flushing"),
              ...(entry.batchId !== undefined
                ? [eq(schema.writeQueue.batchId, entry.batchId)]
                : []),
              ...(entry.token !== undefined
                ? [eq(schema.writeQueue.token, entry.token)]
                : []),
              ...guardFragments.map(
                (fragment) => sql`${sql.raw(fragment)}`,
              ),
            ),
          )
          .returning({
            id: schema.writeQueue.id,
            status: schema.writeQueue.status,
          });
        landed = transitioned[0];
        if (landed) break;
        if (attempt >= 2) {
          throw new Error(
            "排队中的更新操作并发变更，兄弟载荷修复未落定，本项保持落盘中待超时重试。",
          );
        }
        // Guard miss: either ownership was lost (next attempt's
        // re-read ends the entry) or the sibling changed under
        // the repair (next attempt re-repairs the current one).
      }
      if (!landed) continue;
      if (landed.status === "failed") {
        failed += 1;
        outcomes.set(row.id, "failed");
      } else if (landed.status === "cancelled") {
        cancelled += 1;
        outcomes.set(row.id, "cancelled");
      }
    } catch (e) {
      if (!opts.continueOnError) throw e;
      // One row's failure must not block the rest of the batch;
      // it stays flushing and the stale-expire sweep retries it.
      errors.set(row.id, e instanceof Error ? e.message : String(e));
    }
  }
  return { failed, cancelled, outcomes, errors };
}

/** Flushing ops whose agent never receipted become failed (retained for
    retry) instead of 落盘中 forever — or cancelled when a newer
    payload is already queued behind them / they target readonly
    scripts (failFlushingWriteOps). Per-row failures are isolated:
    the sweep is called from read paths and must not throw. */
export async function expireStaleWriteOps(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - WRITE_FLUSH_TIMEOUT_MS;
  const stale = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.status, "flushing"),
        lt(schema.writeQueue.updatedAt, new Date(cutoff)),
      ),
    )
    .orderBy(asc(schema.writeQueue.updatedAt))
    .limit(200);
  if (stale.length === 0) return;
  await failFlushingWriteOps(
    ctx,
    stale.map((r) => ({
      row: r,
      error: WRITE_OP_FLUSH_TIMEOUT_ERROR,
      batchId: r.batchId,
    })),
    { continueOnError: true },
  );
}

export async function loadWriteQueueSummary(ctx: Ctx): Promise<WriteQueueSummary> {
  // The stale sweep is best-effort on this read path: a sweep
  // failure (e.g. a transient DB error) must never take the
  // queue summary — and every action returning it — down with it.
  // The next poll/flush sweeps again.
  await expireStaleWriteOps(ctx).catch(() => undefined);
  const db = ctx.db<typeof schema>();
  // Aggregate counts (no row cap): a 500-row window silently
  // under-reported pending/failed once done history grew.
  const countRows = await db
    .select({
      status: schema.writeQueue.status,
      n: sql<number>`count(*)`,
      exhausted: sql<number>`sum(case when ${schema.writeQueue.attempts} >= 3 then 1 else 0 end)`,
    })
    .from(schema.writeQueue)
    .groupBy(schema.writeQueue.status);
  const summary: WriteQueueSummary = { ...EMPTY_WRITE_QUEUE };
  let retryExhausted = false;
  for (const r of countRows) {
    const n = Number(r.n);
    if (r.status === "pending") summary.pending = n;
    else if (r.status === "flushing") summary.flushing = n;
    else if (r.status === "failed") {
      summary.failed = n;
      if (Number(r.exhausted ?? 0) > 0) retryExhausted = true;
    }
  }
  // cancelled (terminal readonly refusal) is not counted as
  // waiting/failed and never retried; its reason only surfaces via
  // lastError when nothing failed (pickWriteQueueLastError below —
  // a newer cancelled row must not mask an earlier failed error).
  const [oldest] = await db
    .select()
    .from(schema.writeQueue)
    .where(inArray(schema.writeQueue.status, ["pending", "failed"]))
    .orderBy(schema.writeQueue.createdAt)
    .limit(1);
  const [latestActive] = await db
    .select()
    .from(schema.writeQueue)
    .where(
      inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
    )
    .orderBy(desc(schema.writeQueue.updatedAt))
    .limit(1);
  const [failedRows, cancelledRows] = await Promise.all([
    db
      .select()
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "failed"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(50),
    db
      .select()
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "cancelled"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(50),
  ]);
  summary.lastError = pickWriteQueueLastError([...failedRows, ...cancelledRows]);
  summary.total = summary.pending + summary.flushing + summary.failed;
  summary.updatedAt = latestActive ? fmtTime(latestActive.updatedAt) : "";
  summary.oldestPendingAt = oldest ? fmtTimeFull(oldest.createdAt) : "";
  const waiting = summary.pending + summary.failed;
  summary.expectedFlush =
    summary.flushing > 0
      ? "落盘中：等待 Muse 回执，12 分钟未回执将保留在队列重试"
      : waiting === 0
        ? ""
        : retryExhausted && summary.pending === 0
          ? "自动重试已达上限；离开空间或点「立即落盘」重试"
          : oldest && Date.now() - oldest.createdAt.getTime() > WRITE_QUEUE_STRANDED_MS
            ? "已滞留超过 2 分钟，轮询将后台落盘（也可点「立即落盘」）"
            : "离开空间时统一落盘；滞留超过 2 分钟将由轮询后台落盘";
  return summary;
}

export async function loadPendingWriteOp(
  ctx: Ctx,
  dedupeKey: string,
): Promise<WriteOpRow | null> {
  const db = ctx.db<typeof schema>();
  // Active only: done/cancelled history for the key must never
  // bury the still-queued op past a newest-N window (merge
  // callers would then replace it instead of merging into it).
  const rows = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.dedupeKey, dedupeKey),
        inArray(schema.writeQueue.status, ["pending", "failed"]),
      ),
    )
    .orderBy(desc(schema.writeQueue.id))
    .limit(1);
  return rows[0] ?? null;
}

/** Remove still-pending ops matching a dedupeKey (e.g. deleting a file
    cancels its queued save). Flushing ops are never cancelled: the
    DELETE carries the status guard, so a row claimed to flushing
    between the select and the delete survives. Returns the rows
    actually removed (save/delete rollback restores them when the
    follow-up enqueue fails). */
export async function cancelPendingWriteOps(
  ctx: Ctx,
  dedupeKey: string,
): Promise<WriteOpRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.writeQueue)
    .where(
      and(
        eq(schema.writeQueue.dedupeKey, dedupeKey),
        inArray(schema.writeQueue.status, ["pending", "failed"]),
      ),
    )
    .limit(50);
  const removed: WriteOpRow[] = [];
  for (const r of rows) {
    const gone = await db
      .delete(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.id, r.id),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (gone.length > 0) removed.push(r);
  }
  return removed;
}

/** Restore ops removed by cancelPendingWriteOps (enqueue-failure
 * rollback). A row whose dedupeKey meanwhile gained a new active
 * op is not resurrected over it (unique index would refuse). */
export async function restoreCancelledWriteOps(
  ctx: Ctx,
  rows: WriteOpRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const r of rows) {
    try {
      await db.insert(schema.writeQueue).values({
        kind: r.kind,
        dedupeKey: r.dedupeKey,
        payloadJson: r.payloadJson,
        payloadHash: r.payloadHash,
        summary: r.summary,
        status: r.status === "failed" ? "failed" : "pending",
        attempts: r.attempts,
        error: r.error,
        createdAt: r.createdAt,
        updatedAt: new Date(),
      });
    } catch {
      // A newer active op for the key stands; it wins.
    }
  }
}

const dedupeIndexEnsuredFor = new Set<string>();

/**
 * DB-level dedupe constraint: one active (pending/failed) op per
 * dedupeKey (partial unique index, declared in schema.ts). Created
 * at runtime too, so existing deployments get it without waiting
 * for a migration. Pre-existing duplicate active rows (the race
 * this prevents) are collapsed first — newest per key wins, the
 * same latest-state rule enqueue applies — then the index lands.
 * Best-effort: if creation still fails, enqueue's conflict-retry
 * below keeps behaviour correct and the next enqueue retries.
 */
export async function ensureWriteQueueDedupeIndex(ctx: Ctx): Promise<void> {
  const key = ctx.slug || "default";
  if (dedupeIndexEnsuredFor.has(key)) return;
  const db = ctx.db<typeof schema>();
  const create = () =>
    db.run(
      sql`CREATE UNIQUE INDEX IF NOT EXISTS write_queue_active_dedupe_key ON write_queue (dedupe_key) WHERE status IN ('pending', 'failed')`,
    );
  try {
    await create();
    dedupeIndexEnsuredFor.add(key);
    return;
  } catch {
    // Likely duplicate active rows from the pre-index race.
  }
  try {
    const active = await db
      .select({ id: schema.writeQueue.id, dedupeKey: schema.writeQueue.dedupeKey })
      .from(schema.writeQueue)
      .where(inArray(schema.writeQueue.status, ["pending", "failed"]))
      .orderBy(desc(schema.writeQueue.id))
      .limit(2000);
    const seen = new Set<string>();
    for (const r of active) {
      if (!seen.has(r.dedupeKey)) {
        seen.add(r.dedupeKey);
        continue;
      }
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, r.id),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        );
    }
    await create();
    dedupeIndexEnsuredFor.add(key);
  } catch {
    // Leave unensured; next enqueue retries. The conflict-retry in
    // enqueueWriteOp still resolves races without the index.
  }
}
