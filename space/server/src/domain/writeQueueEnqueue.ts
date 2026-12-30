// domain/writeQueueEnqueue.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { readonlyWriteError, readonlyWriteTargets } from "../pathPolicy";
import * as schema from "../schema";
import { DONE_DEDUPE_EXEMPT_KINDS, samePendingMirrorState, selectDoneRowsToPrune, settleEnqueuedSummary, SETTING_SUPERSEDED_ERROR, supersededSettingRowIds } from "../serverLogic";
import { PRAISE_SUPERSEDED_ERROR, supersededPraiseRowIds } from "../praiseMemorySetting";
import { sha256Hex } from "./db";
import { EMPTY_WRITE_QUEUE, RUN_TIMEOUT_MS, type WriteQueueSummary } from "./schemas";
import { loadEvidenceDesiredState, loadInventoryScopeState, loadPraiseDesiredState } from "./settings";
import { ensureWriteQueueDedupeIndex, loadWriteQueueSummary } from "./writeQueueState";

/* ---------------- 写队列：离开空间时统一批量落盘 ----------------
   口径：所有写真实 home 的操作（白名单、删行、删文件、
   钩子启停、文件保存、待推送镜像、删备份）先入写队列，操作期间界面
   原地热更新不刷新；用户离开空间/页面隐藏时统一批量唤醒 Muse 一次
   落盘真实 home 并回执。队列状态在页面可见（待落盘 N 项），落盘失败
   保留在队列里重试（下次离开/手动「立即落盘」/页面不在时自动）。
   同 dedupeKey 的待落盘操作合并：白名单/镜像/钩子只保留最新状态，
   同一文件只保留最新保存，删行/删备份累积合并。页面不在空间时入队
   （如 AI 任务完成产生待推送镜像）直接批量落盘，不让队列无人处理；
   页面在时绝不中途唤醒，攒到离开时一次处理。 */

export type WriteOpKind =
  | "whitelist-sync"
  | "pending-mirror"
  // 记忆证据卡片开关同步：payload {version:1, enabled:boolean,
  // settingId, setAt} -> ~/workspace/memory-tools/evidence-card.json
  // (apply_write_queue.py handler: op_evidence_card_setting; receipt
  // note must contain evidence-card.json + enabled=true|false).
  | "evidence-card-setting"
  // 夸奖记忆开关同步：payload {version:1, enabled:boolean,
  // settingId, setAt} -> ~/workspace/memory-tools/praise-memory.json
  // (apply_write_queue.py handler: op_praise_memory_setting; receipt
  // note must contain praise-memory.json + enabled=true|false).
  | "praise-memory-setting"
  // 盘点范围同步：payload {version:1, entries:[effective scope],
  // added, removedDefaults, settingId, setAt} ->
  // ~/workspace/memory-tools/inventory-scope.json (receipt note must
  // contain inventory-scope.json + entries=<N> matching payload).
  | "inventory-scope-setting"
  | "save-file"
  | "delete-file"
  | "delete-lines"
  | "hook-toggle"
  | "delete-backups";

export type WriteOpRow = typeof schema.writeQueue.$inferSelect;

/* ---------------- 只读脚本/工具文件：写队列全路径封堵 ----------------
   Root cause of the recurring deployed-vs-repo drift: a stale space
   snapshot still carries OLD hook/tool script contents, and any
   write path that lets that content (or a delete) reach the real
   home overwrites the deployed scripts with the old version. The
   entry points (saveFile/deleteFile/deleteRestrictionLines) already
   refuse readonly targets, but that is not enough — a queued op can
   also arrive via merged legacy stages, an old queue row written
   before the entry guards, or a forged/mistaken receipt. So EVERY
   stage re-checks with the same predicate (isReadonlyScriptPath:
   hooks/scripts/*.sh incl. "-2" copies, workspace/memory-tools/*.py,
   ts-spaces tools copies, guard dir, evidence logs):
   enqueueWriteOp refuses to enqueue, flushWriteQueue cancels queued
   rows instead of dispatching them, getWriteQueueBatch never hands
   them to the agent, saveWriteQueueResult rejects ok=true receipts
   for them, and applyPendingWriteOpsToSnapshot never overlays them
   onto an imported snapshot. Deployed scripts are only ever synced
   repo -> deployed (~/hooks/scripts, ~/workspace/memory-tools);
   snapshot content, ts-spaces space copies and backups are display
   only and must never be written back over them. */
/** Readonly targets of a queued row (payloadJson parsed defensively). */
export function readonlyRowTargets(row: WriteOpRow): string[] {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payloadJson) as unknown;
  } catch {
    // Unparseable payload: the dedupeKey fallback still applies.
  }
  return readonlyWriteTargets(row.kind, payload, row.dedupeKey);
}

/**
 * Terminally cancel queued readonly-script ops: status "cancelled"
 * with the reason in error, batch/token cleared. Cancelled is a
 * terminal state — never dispatched, never retried, excluded from
 * queue counts and from the snapshot overlay; the preview still
 * lists the latest few so the owner can see what was refused and
 * why. Returns the rows that were cancelled.
 */
export async function cancelReadonlyWriteOps(
  ctx: Ctx,
  rows: WriteOpRow[],
): Promise<WriteOpRow[]> {
  const targets = rows.filter(
    (r) =>
      (r.status === "pending" ||
        r.status === "failed" ||
        r.status === "flushing") &&
      readonlyRowTargets(r).length > 0,
  );
  if (targets.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const cancelledRows: WriteOpRow[] = [];
  for (const row of targets) {
    // Guarded by the exact row state read above (kind +
    // payloadHash): a row concurrently replaced with a different
    // (legitimate) payload must not be cancelled on the strength
    // of the stale read. Only rows the UPDATE actually transitioned
    // (returning non-empty) count as cancelled.
    const gone = await db
      .update(schema.writeQueue)
      .set({
        status: "cancelled",
        error: readonlyWriteError(readonlyRowTargets(row)),
        batchId: "",
        token: "",
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, row.id),
          eq(schema.writeQueue.kind, row.kind),
          eq(schema.writeQueue.payloadHash, row.payloadHash),
          inArray(schema.writeQueue.status, [
            "pending",
            "failed",
            "flushing",
          ]),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (gone.length > 0) cancelledRows.push(row);
  }
  // Prune old cancelled rows (keep latest 20 for the preview).
  const cancelled = await db
    .select({ id: schema.writeQueue.id })
    .from(schema.writeQueue)
    .where(eq(schema.writeQueue.status, "cancelled"))
    .orderBy(desc(schema.writeQueue.id))
    .limit(200);
  for (const r of cancelled.slice(20)) {
    await db
      .delete(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.id, r.id),
          eq(schema.writeQueue.status, "cancelled"),
        ),
      );
  }
  return cancelledRows;
}

/**
 * Purge stock readonly ops on space open / sync, not only at flush
 * time: legacy rows naming readonly script/tool targets are
 * terminally cancelled as soon as the owner opens the space or
 * clicks sync, so they never sit in the queue (visible as pending,
 * retried by stranded-flush) waiting for a dispatch that must
 * refuse them. Idempotent; a clean queue is one indexed select.
 */
export async function purgeReadonlyWriteOps(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  // Page through ALL active rows by id cursor: a single 500-row
  // window left readonly ops behind 500 legitimate active ops
  // unpurged on every open.
  let cancelled = 0;
  let afterId = 0;
  for (;;) {
    const rows = await db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          inArray(schema.writeQueue.status, ["pending", "failed", "flushing"]),
          gt(schema.writeQueue.id, afterId),
        ),
      )
      .orderBy(asc(schema.writeQueue.id))
      .limit(500);
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]?.id ?? afterId;
    cancelled += (await cancelReadonlyWriteOps(ctx, rows)).length;
    if (rows.length < 500) break;
  }
  return cancelled;
}

/** Flush receipt window: deliberately the SAME 12 minutes as the
    task-run timeout (RUN_TIMEOUT_MS) so a flush agent is never timed
    out as a run before its receipt window closes, or vice versa. */
export const WRITE_FLUSH_TIMEOUT_MS = RUN_TIMEOUT_MS;

/** Max ops claimed into one flush batch: apply_write_queue.py
 * rejects ops arrays over 500 and saveWriteQueueResult accepts
 * at most 500 results, so a larger claim could never receipt.
 * Excess active ops stay pending for the next flush (stranded
 * poll / leave / manual), oldest first. */
export const WRITE_BATCH_MAX = 500;

/** Pending/failed ops stranded longer than this are flushed in the
    background by the getRuns/getOverview poll (P0-3), instead of
    waiting for a leave event that may never come (page killed). */
export const WRITE_QUEUE_STRANDED_MS = 2 * 60_000;

/* delete-lines guards (delete-data P0): every queued stage carries
   baseHash (sha256 of the file content the selection was made
   against) + afterHash (content after this stage's deletions), and
   every item a contextHash over [prev raw line, trimmed target,
   next non-subordinate raw line]. apply_write_queue.py verifies
   all three before deleting, so a changed file is a conflict and
   a retry after a successful delete recognizes the already-deleted
   state (prev/next now adjacent) instead of deleting a second
   identical line. Framing must stay byte-identical with
   delete_lines_context_hash in apply_write_queue.py: null -> "-1:",
   else "<utf8 byte length>:" + utf8 bytes, parts concatenated. */
export type DeleteLinesStageItem = {
  hash: string;
  path: string;
  line: number;
  text: string;
  contextHash: string;
};

export type DeleteLinesStage = {
  path: string;
  baseHash: string;
  afterHash: string;
  items: DeleteLinesStageItem[];
};

export const SUBORDINATE_LINE_RE = /^\s+(quote|claim|sources?|原文|来源)\s*[:：]/i;

async function deleteLinesContextHash(
  prevLine: string | null,
  targetText: string,
  nextLine: string | null,
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of [prevLine, targetText, nextLine]) {
    if (part === null) {
      chunks.push(encoder.encode("-1:"));
    } else {
      const raw = encoder.encode(part);
      chunks.push(encoder.encode(`${raw.length}:`), raw);
    }
  }
  const framed = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    framed.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", framed);
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

/** Context hash of the occurrence at lines[idx]: prev raw line,
    trimmed target text, next line that is not a subordinate
    quote/claim/sources line of this entry. */
export async function deleteLinesContextHashAt(
  lines: string[],
  idx: number,
  targetText: string,
): Promise<string> {
  const prevLine = idx > 0 ? (lines[idx - 1] ?? "") : null;
  let j = idx + 1;
  while (j < lines.length && SUBORDINATE_LINE_RE.test(lines[j] ?? "")) j += 1;
  const nextLine = j < lines.length ? (lines[j] ?? "") : null;
  return deleteLinesContextHash(prevLine, targetText.trim(), nextLine);
}

/**
 * Enqueue one real-home write. Same dedupeKey pending/failed op is
 * replaced in place (latest state wins; callers pre-merge accumulative
 * payloads like delete-lines); an identical pending payload is left
 * untouched (no new op, no updatedAt churn). An identical payload
 * applied within the last 30 minutes is skipped, so snapshot stores
 * that re-enqueue the same mirror/setting state never wake AI in a
 * loop — EXCEPT save-file/delete-file/delete-lines, which are
 * explicit owner actions on a file whose on-disk state may have
 * changed since the identical payload landed (re-save after an
 * external revert, re-delete after a recreate, re-delete lines
 * restored since): those always enqueue and let the apply script's
 * baseHash/context check arbitrate (a genuinely already-deleted
 * delete-lines receipts as an explicit no-op there). The done
 * dedupe only ever consults the LATEST done op: in an A -> B -> A
 * rollback the older A row must not swallow the re-enqueued A even
 * inside the 30-minute window, because B is what is on disk.
 * whitelist-sync goes further: its payload is content-addressed
 * (deterministic settingId/setAt), so when the LATEST done op
 * already carries the identical state no new pending op is added,
 * however long ago it landed. pending-mirror is content-addressed
 * the same way by count+ids: its payload carries a setAt fencing
 * stamp, but setAt never participates in same-state identity —
 * same count/ids keeps/skips, different count/ids replaces or
 * inserts carrying the fresh setAt. Flushing combinations follow the
 * same latest-state-wins rule: re-enqueueing the flushing state is
 * a no-op only when nothing different is queued behind it (A
 * flushing + B pending + A again replaces B, so the rollback is
 * the final state), and enqueueing a state equal to the latest
 * done one while a DIFFERENT state is flushing queues behind the
 * flushing op instead of deduping against the done row (A done +
 * B flushing + A again must land after B).
 */
export async function enqueueWriteOp(
  ctx: Ctx,
  op: { kind: WriteOpKind; dedupeKey: string; payload: unknown; summary: string },
  opts: { forceMirrorResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Central readonly guard FIRST, before any DB work (including
  // dedupe-index creation): a readonly-target op is refused
  // without touching the queue at all. enqueueWriteOpOnce repeats
  // the check as defense in depth.
  const readonlyTargets = readonlyWriteTargets(
    op.kind,
    op.payload,
    op.dedupeKey,
  );
  if (readonlyTargets.length > 0) {
    throw new Error(readonlyWriteError(readonlyTargets));
  }
  await ensureWriteQueueDedupeIndex(ctx);
  // Race resolution: a concurrent enqueue for the same dedupeKey
  // either inserted first (unique-index conflict here) or replaced
  // the active row first (guarded update matches 0 rows, signalled
  // as ENQUEUE_RACE). Either way re-read and re-decide against the
  // winner instead of leaving duplicate active rows or clobbering
  // the newer payload with a stale-read decision.
  for (let attempt = 0; ; attempt++) {
    try {
      return await enqueueWriteOpOnce(ctx, op, opts);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const race =
        message === "ENQUEUE_RACE" ||
        /unique|constraint/i.test(message);
      if (!race || attempt >= 2) throw e;
    }
  }
}

async function enqueueWriteOpOnce(
  ctx: Ctx,
  op: { kind: WriteOpKind; dedupeKey: string; payload: unknown; summary: string },
  opts: { forceMirrorResync?: boolean } = {},
): Promise<WriteQueueSummary> {
  // Central readonly guard (defense in depth behind the entry-point
  // checks): a save/delete/delete-lines op naming a readonly
  // script/tool target is NEVER enqueued, however it was constructed
  // (merged legacy stages, restore-from-backup, future callers).
  // Throwing makes the failure visible to the caller instead of
  // silently queueing a write that would overwrite a deployed
  // script with stale snapshot content.
  const readonlyTargets = readonlyWriteTargets(
    op.kind,
    op.payload,
    op.dedupeKey,
  );
  if (readonlyTargets.length > 0) {
    throw new Error(readonlyWriteError(readonlyTargets));
  }
  const db = ctx.db<typeof schema>();
  const payloadJson = JSON.stringify(op.payload);
  const payloadHash = await sha256Hex(payloadJson);
  // Decision rows fetched by role, never as a newest-N window:
  // cancelled/done history for the key could otherwise bury the
  // active pending/flushing row (or the latest done proof) past
  // the limit and the enqueue would insert a duplicate active
  // row into the unique index / dedupe against the wrong state.
  const [activeRows, latestDoneRows] = await Promise.all([
    db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.dedupeKey, op.dedupeKey),
          inArray(schema.writeQueue.status, [
            "pending",
            "failed",
            "flushing",
          ]),
        ),
      )
      .orderBy(desc(schema.writeQueue.id)),
    db
      .select()
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.dedupeKey, op.dedupeKey),
          eq(schema.writeQueue.status, "done"),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(1),
  ]);
  const rows = [...activeRows, ...latestDoneRows];
  const now = new Date();
  const kind = op.kind;
  // whitelist-sync identity is its content-addressed settingId, not
  // the full payload hash: the force/all anti-wipe markers are
  // authorization for one intentional deletion, not part of the
  // state, so the same entries with and without a marker are the
  // same state for dedupe (and a queued marker must never be lost
  // by a later unmarked re-enqueue of the identical entries).
  const whitelistField = (json: string, field: string): unknown => {
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      return parsed?.[field];
    } catch {
      return undefined;
    }
  };
  const newSettingId =
    kind === "whitelist-sync"
      ? whitelistField(payloadJson, "settingId")
      : undefined;
  const sameWhitelistState = (r: WriteOpRow): boolean =>
    kind === "whitelist-sync" &&
    typeof newSettingId === "string" &&
    newSettingId !== "" &&
    whitelistField(r.payloadJson, "settingId") === newSettingId;
  const newHasMarker =
    whitelistField(payloadJson, "force") === true ||
    whitelistField(payloadJson, "all") === true;
  // pending-mirror identity is likewise content-addressed: count
  // + ids only (serverLogic.samePendingMirrorState). The payload
  // carries setAt as the apply script's fencing stamp, but setAt
  // is not state — the same count/ids re-enqueued with a fresh
  // setAt keeps/skips exactly like whitelist-sync, while a
  // different count/ids replaces/inserts carrying the new setAt.
  const sameMirrorState = (r: WriteOpRow): boolean =>
    kind === "pending-mirror" &&
    samePendingMirrorState(r.payloadJson, payloadJson);
  const flushing = rows.find((r) => r.status === "flushing");
  const flushingSame =
    flushing &&
    (flushing.payloadHash === payloadHash ||
      sameMirrorState(flushing) ||
      (sameWhitelistState(flushing) &&
        // A marker upgrade while flushing still queues behind it.
        (!newHasMarker ||
          whitelistField(flushing.payloadJson, "force") === true ||
          whitelistField(flushing.payloadJson, "all") === true)))
      ? flushing
      : undefined;
  // The pending/failed slot is decided FIRST, before any flushing
  // or done dedupe: whatever is queued behind a flushing op is
  // the state that lands last, so a re-enqueue must win over a
  // different queued state even when it equals the flushing (or
  // latest done) state — A flushing + B pending + A again replaces
  // B instead of being swallowed as "already flushing".
  const existing = rows.find((r) => r.status === "pending" || r.status === "failed");
  if (
    existing &&
    ((existing.status === "pending" &&
      existing.payloadHash === payloadHash) ||
      sameMirrorState(existing) ||
      (sameWhitelistState(existing) &&
        // Same entries already queued/failed: keep that op (and
        // its marker) unless this enqueue upgrades it with a
        // force/all marker the queued op lacks.
        !(newHasMarker &&
          whitelistField(existing.payloadJson, "force") !== true &&
          whitelistField(existing.payloadJson, "all") !== true)))
  ) {
    // Identical state already queued: keep the original op (and
    // its enqueue time) instead of replacing it in place.
  } else if (existing) {
    // Guarded replace: only over the exact row state we decided
    // against. A concurrent replace/flush-claim changes
    // payloadHash/status and this matches 0 rows -> re-decide.
    const replaced = await db
      .update(schema.writeQueue)
      .set({
        kind,
        payloadJson,
        payloadHash,
        summary: op.summary,
        status: "pending",
        error: "",
        batchId: "",
        token: "",
        // A replaced payload is a NEW op for retry/overlay
        // purposes: inheriting the old payload's attempts would
        // exhaust the auto-retry cap before this payload ever
        // flushed, and keeping the row's birth createdAt would
        // overlay it before intermediate ops it was authored
        // after. Both clocks restart at the replace.
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.writeQueue.id, existing.id),
          inArray(schema.writeQueue.status, ["pending", "failed"]),
          eq(schema.writeQueue.payloadHash, existing.payloadHash),
        ),
      )
      .returning({ id: schema.writeQueue.id });
    if (replaced.length === 0) throw new Error("ENQUEUE_RACE");
  } else if (!flushingSame) {
    // Nothing queued and the flushing op (if any) is a different
    // state. A different flushing state means the disk is about to
    // become that state, so this enqueue must queue behind it —
    // deduping against the latest done row here would swallow an
    // A done + B flushing + A rollback. Only with nothing flushing
    // may the done dedupe apply, and then only against the LATEST
    // done op: identical state landed within the last 30 minutes =
    // real file already holds it; skip (otherwise every snapshot
    // store / page open would wake AI on leave for a no-op
    // rewrite). An older identical done row must NOT dedupe: an
    // A -> B -> A rollback reproduces the old A payload exactly
    // while B is on disk, and swallowing it leaves UI and disk
    // split. Setting-type payloads (evidence-card / praise-memory /
    // inventory-scope / hook-toggle) additionally carry a unique
    // settingId/setAt, so their rollbacks never hash-collide at
    // all. Exceptions: save-file/delete-file/delete-lines never
    // recentDone-dedupe (explicit owner action; on-disk state may
    // differ from when the identical payload landed — the apply
    // script's baseHash/context check arbitrates and receipts a
    // genuine already-done as an explicit no-op), and
    // whitelist-sync and pending-mirror dedupe against the latest
    // done op regardless of age (content-addressed identity —
    // whitelist settingId, mirror count+ids ignoring setAt;
    // identical to the last landed state = already on disk).
    const DEDUPE_WINDOW_MS = 30 * 60 * 1000;
    const latestDone = rows.find((r) => r.status === "done");
    const recentDone =
      flushing ||
      DONE_DEDUPE_EXEMPT_KINDS.has(kind) ||
      !latestDone ||
      latestDone.payloadHash !== payloadHash
        ? undefined
        : now.getTime() -
              ((latestDone.appliedAt ?? latestDone.updatedAt)?.getTime() ?? 0) <
            DEDUPE_WINDOW_MS
          ? latestDone
          : undefined;
    const whitelistAlreadyLanded =
      !flushing &&
      !!latestDone &&
      sameWhitelistState(latestDone) &&
      // A force/all marker upgrade is new authorization (the hook
      // file may have been wiped/shrunk since the unmarked state
      // landed): never swallow it into the landed dedupe.
      !(newHasMarker &&
        whitelistField(latestDone.payloadJson, "force") !== true &&
        whitelistField(latestDone.payloadJson, "all") !== true);
    // forceMirrorResync (listPendingPushes, the hook's self-heal
    // entry): the mirror FILE may be corrupt/missing on disk even
    // though the same count/ids landed before — the server cannot
    // see the file, so the claim path forces a fresh op instead
    // of deduping against the landed row and leaving the broken
    // mirror broken forever. A same-state pending/flushing op
    // above still keeps/skips: it will land and heal the file.
    const mirrorAlreadyLanded =
      !opts.forceMirrorResync &&
      !flushing &&
      !!latestDone &&
      sameMirrorState(latestDone);
    if (!recentDone && !whitelistAlreadyLanded && !mirrorAlreadyLanded) {
      await db.insert(schema.writeQueue).values({
        kind,
        dedupeKey: op.dedupeKey,
        payloadJson,
        payloadHash,
        summary: op.summary,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  // Prune old done rows so the queue table stays small (keep
  // latest 100) — but never the latest done row per setting/sync
  // dedupeKey: that row is the landed proof praise/evidence/
  // inventory reconciliation and whitelist dedupe read, and 100
  // unrelated landings must not erase it. Best-effort: a prune
  // failure must not fail an enqueue that already landed in the
  // queue (callers would roll back a queued op).
  try {
    const doneRows = await db
      .select({
        id: schema.writeQueue.id,
        kind: schema.writeQueue.kind,
        dedupeKey: schema.writeQueue.dedupeKey,
      })
      .from(schema.writeQueue)
      .where(eq(schema.writeQueue.status, "done"))
      .orderBy(desc(schema.writeQueue.id))
      .limit(1000);
    for (const id of selectDoneRowsToPrune(doneRows, 100)) {
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, id),
            eq(schema.writeQueue.status, "done"),
          ),
        );
    }
  } catch {
    // Next enqueue prunes again.
  }
  // The op is queued (or correctly deduped) at this point: a
  // summary-read failure must never throw past here, or callers
  // roll back the optimistic snapshot and restore cancelled
  // predecessors for an op that IS in the queue.
  return settleEnqueuedSummary(
    () => loadWriteQueueSummary(ctx),
    {
      ...EMPTY_WRITE_QUEUE,
      pending: 1,
      total: 1,
      lastError: "队列状态读取失败，稍后轮询刷新",
    },
  );
}

export function writeFlushMessage(
  batchId: string,
  token: string,
  runId: number,
  sessionId: string,
  ops: WriteOpRow[],
): string {
  // Mechanical dispatch (1.1) + protected-file fallback: the agent
  // fetches the ops, feeds them to the apply script and relays its
  // JSON receipt. The script does NOT fetch ops itself (it has no
  // space access); batch/token ownership is validated server-side by
  // getWriteQueueBatch / saveWriteQueueResult — the script's
  // --batch argument and MEMORY_WRITE_QUEUE_TOKEN environment
  // variable (never argv: the process list is world-readable) are
  // only receipt identifiers. Per-op judgment (backup, conflict checks,
  // atomic writes, audit) lives in the script. Sole exception: ops
  // the script fails with errorCode="permission" (EPERM/EACCES on
  // root-owned L0 standing files such as ~/TOOLS.md, which only the
  // Muse file tools may write) are landed by the agent directly with
  // those file tools — same backup + readback + receipt-note contract,
  // and ONLY for the L0 whitelist (L0_REL_PATHS). Readonly
  // script/tool targets are never file-tool fallback material and
  // never written back from snapshot content (they are refused at
  // enqueue and cancelled pre-dispatch; the prompt repeats the ban
  // as the last line of defense). Conflicts (errorCode="conflict",
  // baseHash mismatch) are never force-written by the fallback.
  return [
    `「记忆管理」空间有 ${ops.length} 项写操作需要落盘到用户真实 home。不要给用户发聊天消息，不要询问用户。严格按三步机械执行，不要逐条判断内容：`,
    `第一步（取数）：调用 getWriteQueueBatch 动作，参数 batchId=${batchId}、token=${token}，取回本批 ops 数组（opId/kind/summary/payloadJson）。归属校验在服务端：batchId+token 必须与本批 flushing 操作匹配且未超 12 分钟，否则服务端拒绝取数。`,
    `第二步（喂脚本落盘）：先用 mktemp 建临时文件并 chmod 600（ops 可能含文件全文，绝不写进可预测路径或宽权限文件）：OPS_FILE=$(mktemp /tmp/memory-write-queue-XXXXXX.json) && chmod 600 "$OPS_FILE"，把第一步返回的 ops JSON 原样写入 "$OPS_FILE"（内容为 {"ops": [...]} 或 ops 数组本身），再运行：MEMORY_WRITE_QUEUE_TOKEN=${token} python3 ~/workspace/memory-tools/apply_write_queue.py --batch ${batchId} --ops "$OPS_FILE"（token 只走环境变量、绝不进 argv，进程列表任何人可读；脚本不自己取数，只读 --ops 文件；--batch 与 token 只是回执标识，不做归属校验）。不要自行解析/增删 ops，不要逐条手动执行。其中 praise-memory-setting（夸奖记忆开关）由脚本原子写 ~/workspace/memory-tools/praise-memory.json（{version:1,enabled,updatedAt}），回执 note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致，不要用文件工具手动改写该文件。临时文件用完必须删除：脚本运行结束（无论成功、失败还是走第二步半兜底）后立即 rm -f "$OPS_FILE"，不要把 ops 内容留在 /tmp；删除失败要在回执 summary 里如实说明。`,
    "第二步半（受保护文件兜底，仅限 L0 白名单文件的权限失败项）：【只读红线】执行类脚本/工具文件（~/hooks/scripts/*.sh 含 -2 副本、~/workspace/memory-tools/*.py、ts-spaces 空间副本 tools、~/workspace/side-chat-memory-guard/ 守卫、~/memory/evidence-*.md 证据流水）永不用文件工具兜底、永不从空间快照内容回写磁盘、永不从快照/ts-spaces 空间副本/备份恢复脚本——这类 op 本不该出现在本批（服务端入队/派发前已拒绝取消），万一出现或脚本以只读为由拒绝，保持 ok=false 失败回执并在 summary 说明只读不可落盘，绝不改 ok=true；部署脚本只能从仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools 并 chmod 444 只读，审计 drift 修复方向固定 repo→deployed；只读脚本文件工具也禁止写，444 报错不要 chmod 放宽绕写；shell 同样禁止（chmod/chown/cp/mv/rm/重定向/sed -i 改部署脚本一律不许），drift 交 pending-push 钩子每分钟自愈，你不要亲自动手。【兜底范围】permission 兜底仅限 L0 白名单文件（~/MEMORY.md、~/IDENTITY.md、~/USER.md、~/SOUL.md、~/AGENTS.md、~/HEARTBEAT.md、~/TOOLS.md、~/PROACTIVE_PREFERENCES.md、~/workspace/system/system_prompt.md）：脚本回执中 ok=false 且 errorCode=\"permission\"（或 error 含 Operation not permitted / EPERM / EACCES）且目标在该白名单内的 save-file/delete-lines/delete-file 项，是 L0 常驻等受保护文件（root 所有、脚本写不进去）——这类直接用你的文件工具（muse.write/muse.edit/muse.read 等）落盘，不要绕；白名单外的 permission 失败一律不兜底、保持失败回执：①先核对当前文件 hash 与该 op 的 baseHash 一致（或当前内容已是目标内容则按 no-op 回执），不一致即冲突、不得强写、保持失败回执；②把原文件备份到 ~/workspace/memory-tools/backups/，备份名用「<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-ffffff>.pre-edit.bak」（delete-file 用 .pre-delete.bak；cp 可读即可，备份失败就不要写）；③用文件工具写目标内容（save-file 写 payload 的 content；delete-lines 按 payload.stages 逐阶段核对：当前文件 hash 须等于该 stage 的 baseHash 才删其 items 指定处数（含从属 quote/claim/来源子行）且删后 hash 须等于 afterHash，当前 hash 已等于 afterHash 或目标行已不存在且上下文（prev/next 相邻）匹配已删状态时按已删除过 no-op 回执、绝不删第二处相同行，hash 既非 baseHash 也非已删状态即冲突、保持失败回执不得强删；delete-file 删除文件）；④回读验证内容/hash 与目标一致；⑤该项回执改 ok=true，note 必须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-ffffff>.pre-edit.bak（delete-file 用 .pre-delete.bak；服务端对 L0 文件强制校验该时间戳备份名格式与源文件对应，写 backups/随便一个名字.bak 会被标失败保留重试；新建文件无原文件可备份时 note 含「新建」并说明原文件已不存在，no-op 时明说已是目标内容/文件已不存在/无匹配行）。errorCode=\"conflict\" 或其他失败一律不兜底、保持失败。兜底改动了记忆文件时补跑 python3 ~/workspace/memory-tools/memory_audit.py 并把结果并入回执 audit。",
    "第三步（回执）：把脚本输出的 JSON 传给 saveWriteQueueResult 动作（batchId、token 用上面的值，results/summary/audit 用脚本输出值；第二步半兜底成功的项在 results 里改为 ok=true 并填含 backups/<备份名>.bak 的 note，其余原样）逐项回执；服务端再次校验 batchId+token 归属与 12 分钟时效。脚本整体失败（非零退出且无 JSON 输出）时如实回传：把失败原因原样写进 saveWriteQueueResult 的 summary、results 传空数组，不要声称成功。",
    `最后确认临时文件 "$OPS_FILE" 已删除（rm -f），再通过 saveTaskResult 写回任务记录（runId=${runId}，sessionId=${sessionId}，token=${token}，summary 一句话写清脚本回执的成功/失败项数与审计结果；临时文件删除失败也要写进 summary）。`,
  ].join("\n");
}

/**
 * Cancel pending/failed setting rows (praise / evidence-card /
 * inventory-scope) superseded by the persisted desired
 * settingId, BEFORE any flush can retry them and write the old
 * value back. Runs on every flush (leave/manual/auto) and on
 * setting reconciliation reads — the same side effect for every
 * setting kind, not only praise. The UPDATE carries status +
 * kind + payloadHash guards so a row concurrently claimed to
 * flushing, or replaced with the new desired payload, is never
 * overwritten. Superseded cancelled rows are pruned to the
 * latest few per error literal (preview history), like readonly
 * cancellations. Returns cancelled ids. `onlyKind` scopes the
 * sweep to one setting (reconciliation reads); flush sweeps all.
 */
export async function cancelSupersededSettingOps(
  ctx: Ctx,
  rows?: WriteOpRow[],
  onlyKind?: WriteOpKind,
): Promise<number[]> {
  const loadDesired = async (
    kind: WriteOpKind,
  ): Promise<{ settingId: string | null; error: string }> => {
    if (kind === "praise-memory-setting") {
      return {
        settingId: (await loadPraiseDesiredState(ctx)).settingId,
        error: PRAISE_SUPERSEDED_ERROR,
      };
    }
    if (kind === "evidence-card-setting") {
      return {
        settingId: (await loadEvidenceDesiredState(ctx)).settingId,
        error: SETTING_SUPERSEDED_ERROR,
      };
    }
    return {
      settingId: (await loadInventoryScopeState(ctx)).settingId || null,
      error: SETTING_SUPERSEDED_ERROR,
    };
  };
  const kinds: WriteOpKind[] = onlyKind
    ? [onlyKind]
    : [
        "praise-memory-setting",
        "evidence-card-setting",
        "inventory-scope-setting",
      ];
  const desiredByKind = await Promise.all(
    kinds.map(async (kind) => ({ kind, ...(await loadDesired(kind)) })),
  );
  const db = ctx.db<typeof schema>();
  const cancelledIds: number[] = [];
  for (const desired of desiredByKind) {
    if (!desired.settingId) continue;
    const kindRows =
      rows?.filter((r) => r.kind === desired.kind) ??
      (await db
        .select()
        .from(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.kind, desired.kind),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        )
        .orderBy(desc(schema.writeQueue.id)));
    const ids =
      desired.kind === "praise-memory-setting"
        ? supersededPraiseRowIds(
            { enabled: false, settingId: desired.settingId, present: true },
            kindRows,
          )
        : supersededSettingRowIds(desired.settingId, kindRows);
    const byId = new Map(kindRows.map((r) => [r.id, r]));
    const now = new Date();
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) continue;
      // Recheck the desired state at cancel time: a toggle that
      // landed after our first read may have made THIS row the
      // desired one again (or superseded it with yet another
      // settingId whose op replaces it) — cancelling on the stale
      // read would kill the live op (superseded误杀).
      const fresh = await loadDesired(desired.kind);
      if (!fresh.settingId) continue;
      const stillSuperseded =
        desired.kind === "praise-memory-setting"
          ? supersededPraiseRowIds(
              { enabled: false, settingId: fresh.settingId, present: true },
              [row],
            ).length > 0
          : supersededSettingRowIds(fresh.settingId, [row]).length > 0;
      if (!stillSuperseded) continue;
      // Guarded by the exact row state read above (kind +
      // payloadHash): a row concurrently replaced with the NEW
      // desired payload (same id, new hash) must not be cancelled
      // on the strength of the stale read. Only rows the UPDATE
      // actually transitioned (returning non-empty) count.
      const gone = await db
        .update(schema.writeQueue)
        .set({
          status: "cancelled",
          error: desired.error,
          batchId: "",
          token: "",
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.writeQueue.id, id),
            eq(schema.writeQueue.kind, desired.kind),
            eq(schema.writeQueue.payloadHash, row.payloadHash),
            inArray(schema.writeQueue.status, ["pending", "failed"]),
          ),
        )
        .returning({ id: schema.writeQueue.id });
      if (gone.length > 0) cancelledIds.push(id);
    }
  }
  if (cancelledIds.length === 0) return cancelledIds;
  // Prune old superseded rows (keep latest 5 per literal).
  for (const error of [PRAISE_SUPERSEDED_ERROR, SETTING_SUPERSEDED_ERROR]) {
    const superseded = await db
      .select({ id: schema.writeQueue.id })
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.status, "cancelled"),
          eq(schema.writeQueue.error, error),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(200);
    for (const r of superseded.slice(5)) {
      await db
        .delete(schema.writeQueue)
        .where(
          and(
            eq(schema.writeQueue.id, r.id),
            eq(schema.writeQueue.status, "cancelled"),
            eq(schema.writeQueue.error, error),
          ),
        );
    }
  }
  return cancelledIds;
}
