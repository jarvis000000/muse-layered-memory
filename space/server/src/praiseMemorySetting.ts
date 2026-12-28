/**
 * Praise-memory toggle handler core, extracted from actions.ts so
 * the get/set behaviour (owner gate, persist-before-enqueue order,
 * enqueue-failure honesty, auto-flush) is behaviour-tested with
 * injected effects instead of pinned by source assertions
 * (actions.ts pulls in the space SDK and cannot be imported by
 * plain `bun test`). No DB, no SDK: actions.ts owns the effects
 * (app_state, write queue, flush) and passes them in as deps.
 *
 * Contract (unchanged): app_state is the space-side desired state
 * (absent = OFF, the default); every change also syncs to the real
 * home file ~/workspace/memory-tools/praise-memory.json through
 * the write queue (kind praise-memory-setting), which is the only
 * state the agent acts on — until the op lands, the old file
 * still governs.
 */

export const PRAISE_MEMORY_FILE =
  "~/workspace/memory-tools/praise-memory.json";

export interface PraiseMemorySettingOp {
  kind: "praise-memory-setting";
  dedupeKey: "praise-memory-setting";
  payload: {
    version: 1;
    enabled: boolean;
    settingId: string;
    setAt: string;
  };
  summary: string;
}

/**
 * Build the write-queue op for one toggle. settingId/setAt are
 * injected (actions.ts passes crypto.randomUUID() / now) and make
 * every payload unique: enqueueWriteOp skips a payload identical
 * to an already-done op, which for a toggle would wrongly skip
 * OFF->ON->OFF (the second OFF equals the first landed OFF while
 * the file currently holds ON).
 */
export function buildPraiseMemorySettingOp(
  enabled: boolean,
  settingId: string,
  setAt: string,
): PraiseMemorySettingOp {
  return {
    kind: "praise-memory-setting",
    dedupeKey: "praise-memory-setting",
    payload: { version: 1, enabled, settingId, setAt },
    summary: `同步夸奖记忆开关到 ${PRAISE_MEMORY_FILE}（${enabled ? "开：明确夸奖时记录被夸内容" : "关：不记录夸奖"}）`,
  };
}

/** Write-queue states in which a praise-memory-setting op has not
 * landed in the home file yet. "enqueue-failed": the desired state
 * persisted but no op queued, so it is not effective either and
 * must never display as landed; the caller persists an
 * unreconciled marker (see SetPraiseMemorySettingDeps) so later
 * get/poll reads keep reporting it instead of deriving "landed"
 * from the absence of a queue op. "" = no active op and no marker. */
export type PraisePendingStatus =
  | ""
  | "pending"
  | "flushing"
  | "failed"
  | "enqueue-failed";

/**
 * Derive the pending marker from praise-memory-setting queue rows
 * (newest first): the latest still-active op (pending / flushing /
 * failed) decides — it is the state that lands last. Done/cancelled
 * rows never count. No active op = the desired state is the landed
 * state (within this channel; the home file is the effective source
 * and only this queue writes it).
 */
export function praisePendingStatus(
  rows: ReadonlyArray<{ status: string }>,
): PraisePendingStatus {
  for (const row of rows) {
    if (
      row.status === "pending" ||
      row.status === "flushing" ||
      row.status === "failed"
    ) {
      return row.status;
    }
  }
  return "";
}

export interface PraiseMemorySettingResult<Q> {
  ok: boolean;
  /** Desired state (app_state); kept as `enabled` for compatibility.
   * It is NOT proof the home file holds it — see pendingFlush. */
  enabled: boolean;
  /** Same desired state, named honestly for the UI. */
  desiredEnabled: boolean;
  /** True while the desired state has not landed in the home file
   * (active praise op in the write queue, or enqueue failed). */
  pendingFlush: boolean;
  pendingStatus: PraisePendingStatus;
  writeQueue: Q;
  error: string;
}

function result<Q>(
  ok: boolean,
  desiredEnabled: boolean,
  pendingStatus: PraisePendingStatus,
  writeQueue: Q,
  error: string,
): PraiseMemorySettingResult<Q> {
  return {
    ok,
    enabled: desiredEnabled,
    desiredEnabled,
    pendingFlush: pendingStatus !== "",
    pendingStatus,
    writeQueue,
    error,
  };
}

export interface GetPraiseMemorySettingDeps<Q> {
  owner: boolean;
  emptyWriteQueue: Q;
  loadEnabled: () => Promise<boolean>;
  /** Pending marker from the write queue (praisePendingStatus). */
  loadPendingStatus: () => Promise<PraisePendingStatus>;
  loadWriteQueue: () => Promise<Q>;
}

/** getPraiseMemorySetting: owner-only; non-owner reads nothing. */
export async function runGetPraiseMemorySetting<Q>(
  deps: GetPraiseMemorySettingDeps<Q>,
): Promise<PraiseMemorySettingResult<Q>> {
  if (!deps.owner) {
    return result(
      false,
      false,
      "",
      deps.emptyWriteQueue,
      "只有用户能查看夸奖记忆开关。",
    );
  }
  const desiredEnabled = await deps.loadEnabled();
  return result(
    true,
    desiredEnabled,
    await deps.loadPendingStatus(),
    await deps.loadWriteQueue(),
    "",
  );
}

export interface SetPraiseMemorySettingDeps<Q> {
  owner: boolean;
  emptyWriteQueue: Q;
  /** Persist the desired state in app_state ("1"/"0" by caller). */
  persist: (enabled: boolean) => Promise<void>;
  /** Enqueue the home-file sync op for this state. */
  enqueue: (enabled: boolean) => Promise<unknown>;
  /** Persist the unreconciled marker after an enqueue failure, so
   * get/poll keeps reporting pendingFlush instead of flipping to
   * 已生效 on the next poll (no queue op exists to derive from).
   * Best-effort: a marker-write failure must not mask the original
   * enqueue error. */
  markEnqueueFailed: () => Promise<void>;
  /** Clear the unreconciled marker once an op is queued again;
   * from then on the queue status alone governs the display. */
  clearEnqueueFailed: () => Promise<void>;
  /** Land now when nobody is in the space; batch otherwise. */
  maybeAutoFlush: () => Promise<void>;
  /** Pending marker re-read after enqueue/flush attempt. */
  loadPendingStatus: () => Promise<PraisePendingStatus>;
  loadWriteQueue: () => Promise<Q>;
}

/**
 * setPraiseMemorySetting: owner-only; persist first (desired
 * state), then enqueue the home-file sync, then maybe auto-flush.
 * An enqueue failure is reported honestly (ok=false, the file
 * named) — the persisted desired state must never be claimed as
 * landed — and no flush is attempted for an op that never queued.
 */
export async function runSetPraiseMemorySetting<Q>(
  deps: SetPraiseMemorySettingDeps<Q>,
  enabled: boolean,
): Promise<PraiseMemorySettingResult<Q>> {
  if (!deps.owner) {
    return result(
      false,
      false,
      "",
      deps.emptyWriteQueue,
      "只有用户能修改夸奖记忆开关。",
    );
  }
  await deps.persist(enabled);
  try {
    await deps.enqueue(enabled);
  } catch (e) {
    // Desired state saved, nothing queued: pending, never effective.
    // Persist the marker so polling get does not flip to 已生效.
    try {
      await deps.markEnqueueFailed();
    } catch {
      // Marker write failed too; the set result below still reports
      // enqueue-failed honestly for this response.
    }
    return result(
      false,
      enabled,
      "enqueue-failed",
      await deps.loadWriteQueue(),
      `开关已在空间内保存，但同步到 ${PRAISE_MEMORY_FILE} 入队失败：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // Op queued: any earlier enqueue-failed marker is superseded by
  // the queue status. Best-effort — a stale marker only keeps the
  // display pending until the next successful toggle, never the
  // reverse (claiming landed early).
  try {
    await deps.clearEnqueueFailed();
  } catch {
    // see above
  }
  await deps.maybeAutoFlush();
  return result(
    true,
    enabled,
    await deps.loadPendingStatus(),
    await deps.loadWriteQueue(),
    "",
  );
}
