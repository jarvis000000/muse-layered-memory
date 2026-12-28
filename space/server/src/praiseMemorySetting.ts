/**
 * Praise-memory toggle handler core, extracted from actions.ts so
 * the get/set behaviour (owner gate, persist-before-enqueue order,
 * enqueue-failure honesty, auto-flush) is behaviour-tested with
 * injected effects instead of pinned by source assertions
 * (actions.ts pulls in the space SDK and cannot be imported by
 * plain `bun test`). No DB, no SDK: actions.ts owns the effects
 * (app_state, write queue, flush) and passes them in as deps.
 *
 * Contract: app_state holds the space-side desired state as ONE
 * JSON value {enabled, settingId} (absent = OFF default, never
 * toggled; legacy bare "1"/"0" has no settingId and is therefore
 * unconfirmed until re-synced); every change also syncs to the real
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

/** Reconciliation states for the praise toggle display.
 * "" = landed, PROVEN: a done praise op carries the persisted
 * desired settingId (and matching enabled), or the desired state
 * was never toggled (absent = OFF default, absent file = OFF).
 * "pending"/"flushing"/"failed" = the desired settingId's op is
 * in that queue state. "enqueue-failed" = desired persisted but
 * enqueue threw (marker persisted). "unconfirmed" = anything
 * else: persist/enqueue crash window or legacy desired state
 * with no settingId. (An active op for a DIFFERENT settingId
 * does not mask a matching done proof — see praiseReconciliation;
 * such superseded rows are cancelled by the caller.)
 * NOTE: landed proves the file was written at done time; the
 * space cannot read the home file, so a manual edit AFTER that
 * receipt is not detected here (audit checks shape only). */
export type PraisePendingStatus =
  | ""
  | "pending"
  | "flushing"
  | "failed"
  | "enqueue-failed"
  | "unconfirmed";

export interface PraiseDesiredState {
  enabled: boolean;
  /** settingId minted for this desired state; null = legacy
   * bare "1"/"0" value (pre-reconciliation) or never toggled. */
  settingId: string | null;
  /** False only when app_state has no value at all (default OFF,
   * never toggled — nothing to land). */
  present: boolean;
}

/** Parse the app_state desired value: JSON {enabled, settingId},
 * legacy "1"/"0"/"true"/"false", absent/garbage = default OFF. */
export function parsePraiseDesiredState(raw: string): PraiseDesiredState {
  if (!raw) return { enabled: false, settingId: null, present: false };
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.enabled === "boolean") {
        return {
          enabled: o.enabled,
          settingId:
            typeof o.settingId === "string" && o.settingId
              ? o.settingId
              : null,
          present: true,
        };
      }
    }
  } catch {
    // legacy bare value below
  }
  return {
    enabled: raw === "1" || raw === "true",
    settingId: null,
    present: true,
  };
}

export function serializePraiseDesiredState(
  enabled: boolean,
  settingId: string,
): string {
  return JSON.stringify({ enabled, settingId });
}

export interface PraiseQueueRow {
  status: string;
  payloadJson: string;
}

function rowPayload(row: PraiseQueueRow): { enabled: boolean; settingId: string } | null {
  try {
    const v: unknown = JSON.parse(row.payloadJson);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.enabled === "boolean" && typeof o.settingId === "string") {
        return { enabled: o.enabled, settingId: o.settingId };
      }
    }
  } catch {
    // corrupt payload proves nothing
  }
  return null;
}

/**
 * Reconcile desired state against praise queue rows (newest
 * first) + the enqueue-failed marker. Landed ("") requires
 * proof: a done row whose settingId AND enabled match the
 * persisted desired state — that receipt means the home file
 * was written with exactly this state. A stale marker left by
 * an earlier enqueue failure does not override that proof
 * (the caller clears it; see loadPraisePendingStatus).
 */
export function praiseReconciliation(
  desired: PraiseDesiredState,
  rows: ReadonlyArray<PraiseQueueRow>,
  enqueueFailedMarker: boolean,
): PraisePendingStatus {
  const isActive = (r: PraiseQueueRow) =>
    r.status === "pending" || r.status === "flushing" || r.status === "failed";
  const matchesDesired = (r: PraiseQueueRow) => {
    const payload = rowPayload(r);
    return !!(
      desired.settingId &&
      payload &&
      payload.settingId === desired.settingId &&
      payload.enabled === desired.enabled
    );
  };
  // Active op FOR the desired settingId governs first.
  const activeDesired = rows.find((r) => isActive(r) && matchesDesired(r));
  if (activeDesired) return activeDesired.status as PraisePendingStatus;
  // Done proof next: a stale active row for an OLD settingId must
  // not mask it (caller cancels such superseded rows so a retry
  // cannot write the old value back).
  const done = rows.find((r) => r.status === "done" && matchesDesired(r))
    ?? rows.find((r) => r.status === "done");
  const activeOther = rows.find(isActive);
  if (activeOther && !(done && matchesDesired(done))) {
    // An op for some other state is in flight and desired has no
    // done proof — never pending (won't land by itself), never landed.
    return "unconfirmed";
  }
  if (desired.settingId) {
    const payload = done ? rowPayload(done) : null;
    if (
      payload &&
      payload.settingId === desired.settingId &&
      payload.enabled === desired.enabled
    ) {
      return "";
    }
    return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
  }
  if (!desired.present) {
    // Never toggled: OFF default, absent file = OFF. A done op
    // saying ON would contradict that (manual edit / lost
    // desired state) — unconfirmed, not landed.
    const payload = done ? rowPayload(done) : null;
    if (payload && payload.enabled) return "unconfirmed";
    return enqueueFailedMarker ? "enqueue-failed" : "";
  }
  // Legacy desired state without a settingId: nothing proves
  // the home file holds it.
  return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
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

/** Error recorded on praise rows cancelled because a newer
 * desired settingId superseded them. NOT a failure: display and
 * lastError must not present it as one (see serverLogic
 * pickWriteQueueLastError / writeQueuePreviewItem). */
export const PRAISE_SUPERSEDED_ERROR =
  "superseded by newer praise setting";

export function isSupersededPraiseError(error: string): boolean {
  return error === PRAISE_SUPERSEDED_ERROR;
}

export interface PraiseQueueRowWithId extends PraiseQueueRow {
  id: number;
}

/**
 * Ids of pending/failed praise rows superseded by the persisted
 * desired settingId: any such row carrying a different (or
 * unparseable) settingId must be cancelled before a flush can
 * retry it and write the OLD enabled value back over the newer
 * desired state. Flushing rows are excluded (already claimed;
 * the newer op queued behind them lands after). No desired
 * settingId = nothing proven newer, cancel nothing.
 */
export function supersededPraiseRowIds(
  desired: PraiseDesiredState,
  rows: ReadonlyArray<PraiseQueueRowWithId>,
): number[] {
  if (!desired.settingId) return [];
  return rows
    .filter((r) => r.status === "pending" || r.status === "failed")
    .filter((r) => rowPayload(r)?.settingId !== desired.settingId)
    .map((r) => r.id);
}

export interface MigrateLegacyPraiseDeps {
  mintSettingId: () => string;
  persist: (enabled: boolean, settingId: string) => Promise<void>;
  enqueue: (enabled: boolean, settingId: string) => Promise<unknown>;
  markEnqueueFailed: () => Promise<void>;
  clearEnqueueFailed: () => Promise<void>;
  maybeAutoFlush: () => Promise<void>;
}

/**
 * Legacy bare "1"/"0" auto-migration: persist JSON desired state
 * with a fresh settingId, then enqueue the same-state sync. If
 * enqueue throws AFTER persist succeeded, the enqueue-failed
 * marker is written before rethrowing — otherwise the next read
 * sees a settingId-bearing desired state, skips migration, and
 * reports unconfirmed instead of enqueue-failed. A persist
 * failure writes no marker (desired is still legacy).
 */
export async function runMigrateLegacyPraise(
  deps: MigrateLegacyPraiseDeps,
  legacy: PraiseDesiredState,
): Promise<PraiseDesiredState> {
  const settingId = deps.mintSettingId();
  await deps.persist(legacy.enabled, settingId);
  try {
    await deps.enqueue(legacy.enabled, settingId);
  } catch (e) {
    try {
      await deps.markEnqueueFailed();
    } catch {
      // best-effort; original error still propagates
    }
    throw e;
  }
  try {
    await deps.clearEnqueueFailed();
  } catch {
    // queue status governs display from here
  }
  await deps.maybeAutoFlush();
  return { enabled: legacy.enabled, settingId, present: true };
}

export interface GetPraiseMemorySettingDeps<Q> {
  owner: boolean;
  emptyWriteQueue: Q;
  loadDesired: () => Promise<PraiseDesiredState>;
  /** Reconciliation vs queue rows + marker (praiseReconciliation);
   * receives the desired state it must prove landed. */
  loadPendingStatus: (
    desired: PraiseDesiredState,
  ) => Promise<PraisePendingStatus>;
  loadWriteQueue: () => Promise<Q>;
  /** Auto-migrate legacy bare "1"/"0" desired state: persist JSON
   * {enabled, settingId} + enqueue same-state sync, return new
   * desired. Without it legacy users sit at unconfirmed forever. */
  migrateLegacy?: (
    desired: PraiseDesiredState,
  ) => Promise<PraiseDesiredState>;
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
  let desired = await deps.loadDesired();
  if (desired.present && !desired.settingId && deps.migrateLegacy) {
    try {
      desired = await deps.migrateLegacy(desired);
    } catch {
      // Migration failed: keep legacy desired (unconfirmed + retry
      // button in UI), never claim landed.
    }
  }
  return result(
    true,
    desired.enabled,
    await deps.loadPendingStatus(desired),
    await deps.loadWriteQueue(),
    "",
  );
}

export interface SetPraiseMemorySettingDeps<Q> {
  owner: boolean;
  emptyWriteQueue: Q;
  /** Mint the settingId binding desired state to its queue op. */
  mintSettingId: () => string;
  /** Persist desired state + settingId as ONE app_state value
   * (serializePraiseDesiredState), so a crash cannot leave a
   * desired state whose op identity is unknown. */
  persist: (enabled: boolean, settingId: string) => Promise<void>;
  /** Enqueue the home-file sync op carrying the same settingId. */
  enqueue: (enabled: boolean, settingId: string) => Promise<unknown>;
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
  /** Reconciliation re-read after enqueue/flush attempt. */
  loadPendingStatus: (
    desired: PraiseDesiredState,
  ) => Promise<PraisePendingStatus>;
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
  const settingId = deps.mintSettingId();
  const desired: PraiseDesiredState = { enabled, settingId, present: true };
  await deps.persist(enabled, settingId);
  try {
    await deps.enqueue(enabled, settingId);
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
    await deps.loadPendingStatus(desired),
    await deps.loadWriteQueue(),
    "",
  );
}
