// serverLogic/settings.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
/* ---------------- update-check claim ---------------- */

/**
 * Deterministic claim holder for concurrent update checks: the
 * smallest running run id wins, fixed for every contender. The old
 * "cancel self if any other running check exists" rule let two
 * concurrent starters each see the other and BOTH cancel, leaving no
 * check running at all. With the fixed minimum, exactly the holder
 * proceeds (or is reused); every later contender cancels only itself
 * and reuses the holder. (D1 rejects SQL transactions, so the claim
 * is this deterministic rule over the inserted row ids instead.)
 */
export function updateCheckClaimHolder(runningIds: number[]): number | null {
  const ids = runningIds.filter((id) => Number.isFinite(id) && id > 0);
  return ids.length === 0 ? null : Math.min(...ids);
}

/**
 * After inserting our own running row: proceed only if we are the
 * claim holder; otherwise reuse the holder and cancel ourselves.
 */
export function decideUpdateCheckClaim(
  runningIds: number[],
  ownId: number,
): { proceed: true } | { proceed: false; reuseId: number } {
  const holder = updateCheckClaimHolder(runningIds);
  if (holder === null || holder === ownId) return { proceed: true };
  return { proceed: false, reuseId: holder };
}

/* ---------------- boolean owner settings (evidence-card / praise) ---- */

/**
 * Receipt contract for boolean setting ops (evidence-card-setting /
 * praise-memory-setting): the ok=true note must prove the target
 * file and the exact state landed ("<file>" + "enabled=true|false"
 * matching the payload); a bare ok, a dry-run note, a corrupt
 * payload, or a non-boolean payload enabled never lands the op.
 */
export function boolSettingReceiptNoteOk(
  payloadJson: string,
  note: string,
  fileName: string,
): boolean {
  if (!note.trim() || /dry-?run/i.test(note)) return false;
  let enabled: unknown;
  try {
    enabled = (JSON.parse(payloadJson) as { enabled?: unknown }).enabled;
  } catch {
    return false;
  }
  if (typeof enabled !== "boolean") return false;
  return note.includes(fileName) && note.includes(`enabled=${enabled}`);
}

/* ---------------- owner viewer verdict ---------------- */

export interface ViewerLike {
  isOwner?: unknown;
  source?: unknown;
  userId?: unknown;
  ownerUserId?: unknown;
}

/**
 * Owner verdict from the platform viewer. An EXPLICIT boolean
 * isOwner is authoritative in both directions: isOwner=false must
 * never fall back to the local userId==ownerUserId heuristic — a
 * delegate acting on behalf of a connection arrives with the
 * owner's userId but isOwner=false, and the fallback would hand
 * that connection full owner access. The heuristic only covers a
 * legacy runtime that omits the flag entirely.
 */
export function isOwnerViewer(viewer: ViewerLike | null | undefined): boolean {
  if (!viewer) return false;
  if (typeof viewer.isOwner === "boolean") return viewer.isOwner;
  return (
    viewer.source === "local" &&
    typeof viewer.userId === "string" &&
    viewer.userId !== "" &&
    viewer.userId === viewer.ownerUserId
  );
}

/* ---------------- whitelist stale-prune guard ---------------- */

export type WhitelistPruneVerdict =
  | "keep-valid"
  | "keep-unproven"
  | "prune-stale";

/**
 * Whether one whitelist record may be auto-pruned. Pruning is
 * destructive (the hook JSON export follows), so it requires
 * PROOF the confirmed line is gone from the real file:
 * - line still present (full or legacy hash): keep-valid;
 * - an unlanded write op (pending/flushing/failed save/delete/
 *   delete-lines) touches the file: the snapshot already shows
 *   the optimistic edit, but the real file still holds the line
 *   until the op lands — if it conflicts/fails, the line is back,
 *   so pruning now would delete a live confirmation: keep;
 * - file missing from the snapshot: absence is not proof (scope
 *   removal, collector omission, dropped entry) unless a landed
 *   (done) delete-file op for the path proves the owner deleted
 *   it through the space: keep-unproven otherwise;
 * - file content incomplete (truncated flag, chars beyond the
 *   carried content, or contentHash mismatch): the line may sit
 *   in the part not carried in: keep-unproven;
 * - file present with complete content and the line is gone:
 *   prune-stale.
 */
export function whitelistPruneVerdict(input: {
  linePresent: boolean;
  filePresent: boolean;
  contentComplete: boolean;
  hasUnlandedWrite: boolean;
  hasLandedDelete: boolean;
}): WhitelistPruneVerdict {
  if (input.linePresent) return "keep-valid";
  if (input.hasUnlandedWrite) return "keep-unproven";
  if (!input.filePresent) {
    return input.hasLandedDelete ? "prune-stale" : "keep-unproven";
  }
  if (!input.contentComplete) return "keep-unproven";
  return "prune-stale";
}

/* ---------------- generic setting reconciliation ----------------- */

export type SettingPendingStatus =
  | ""
  | "pending"
  | "flushing"
  | "failed"
  | "enqueue-failed"
  | "unconfirmed";

export interface SettingQueueRow {
  status: string;
  payloadJson: string;
}

function settingRowPayload(
  row: SettingQueueRow,
): { settingId: string; enabled?: boolean } | null {
  try {
    const v: unknown = JSON.parse(row.payloadJson);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.settingId === "string" && o.settingId) {
        return {
          settingId: o.settingId,
          enabled: typeof o.enabled === "boolean" ? o.enabled : undefined,
        };
      }
    }
  } catch {
    // corrupt payload proves nothing
  }
  return null;
}

/** Error recorded on setting rows cancelled because a newer
 * desired settingId superseded them (evidence-card / inventory;
 * praise keeps its historical literal). NOT a failure. */
export const SETTING_SUPERSEDED_ERROR = "superseded by newer setting";

/**
 * Ids of pending/failed setting rows superseded by the persisted
 * desired settingId: any such row carrying a different (or
 * unparseable) settingId must be cancelled before a flush can
 * retry it and write the OLD value back over the newer desired
 * state — the same side effect praise reconciliation has always
 * had, now shared by every setting kind. Flushing rows are
 * excluded (already claimed; the newer op queued behind them
 * lands after, and apply-side setAt fencing covers a late old
 * batch). No desired settingId = nothing proven newer.
 */
export function supersededSettingRowIds(
  desiredSettingId: string | null,
  rows: ReadonlyArray<SettingQueueRow & { id: number }>,
): number[] {
  if (!desiredSettingId) return [];
  return rows
    .filter((r) => r.status === "pending" || r.status === "failed")
    .filter((r) => settingRowPayload(r)?.settingId !== desiredSettingId)
    .map((r) => r.id);
}

/**
 * Desired-state vs write-queue reconciliation shared by the
 * evidence-card and inventory-scope settings (praise has its own
 * richer variant). Landed ("") requires proof: a done op carrying
 * the desired settingId (and matching enabled when the desired
 * state is boolean), or a never-set desired state (absent =
 * default, absent file = default). An active op for the desired
 * settingId reports its state; an active op for another state, a
 * legacy desired state without settingId, or a missing done proof
 * is unconfirmed / enqueue-failed — never silently "effective".
 */
export function settingReconciliation(
  desired: {
    settingId: string | null;
    present: boolean;
    enabled?: boolean;
  },
  rows: ReadonlyArray<SettingQueueRow>,
  enqueueFailedMarker: boolean,
): SettingPendingStatus {
  const isActive = (r: SettingQueueRow) =>
    r.status === "pending" || r.status === "flushing" || r.status === "failed";
  const matchesDesired = (r: SettingQueueRow) => {
    const payload = settingRowPayload(r);
    return !!(
      desired.settingId &&
      payload &&
      payload.settingId === desired.settingId &&
      (desired.enabled === undefined || payload.enabled === desired.enabled)
    );
  };
  const activeDesired = rows.find((r) => isActive(r) && matchesDesired(r));
  if (activeDesired) return activeDesired.status as SettingPendingStatus;
  const doneProof = rows.some((r) => r.status === "done" && matchesDesired(r));
  if (doneProof) return "";
  if (!desired.present) {
    // Never set: default governs on both sides. A done op saying
    // the opposite boolean contradicts that (lost desired state).
    if (desired.enabled !== undefined) {
      const latestDone = rows.find((r) => r.status === "done");
      const payload = latestDone ? settingRowPayload(latestDone) : null;
      if (payload && payload.enabled !== undefined && payload.enabled !== desired.enabled) {
        return "unconfirmed";
      }
    }
    return enqueueFailedMarker ? "enqueue-failed" : "";
  }
  if (!desired.settingId) {
    return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
  }
  return enqueueFailedMarker ? "enqueue-failed" : "unconfirmed";
}

/* ---------------- hookDesired clear guard ------------------------ */

/**
 * A landed hook-toggle receipt may clear the recorded desired
 * state only when that desired state is still the one that just
 * landed: if the owner toggled again while the batch was flushing
 * (newer desired + a queued op behind it), clearing would erase
 * the newer 待生效 state. `activeToggleOps` counts other
 * pending/flushing/failed hook-toggle ops for the same hook.
 */
export function shouldClearHookDesired(input: {
  desiredEnabled: boolean | null;
  landedEnabled: boolean;
  activeToggleOps: number;
}): boolean {
  if (input.desiredEnabled === null) return false;
  if (input.desiredEnabled !== input.landedEnabled) return false;
  return input.activeToggleOps === 0;
}

/* ---------------- update-check state overwrite guard ------------- */

/**
 * Whether a saveUpdateCheckResult for `runId` may overwrite the
 * persisted repo-update state: never over a state a NEWER check
 * (higher runId) already claimed/resulted, so a slow stale check
 * cannot clobber the fresh verdict.
 */
export function updateResultMayOverwrite(
  stateCheckRunId: number | undefined,
  runId: number,
): boolean {
  return stateCheckRunId === undefined || stateCheckRunId <= runId;
}

/**
 * Whether startUpdateCheckWake may stamp status=checking for its
 * run: not when this run's result already landed (fast check
 * receipted before the starter persisted "checking"), and not
 * over a newer check's state.
 */
export function updateCheckingMayOverwrite(
  state: { checkRunId?: number; status: string },
  runId: number,
): boolean {
  if (state.checkRunId !== undefined && state.checkRunId > runId) return false;
  if (state.checkRunId === runId && state.status !== "checking") return false;
  return true;
}

/* ---------------- boolean desired-state parsing ------------------ */

export interface BoolDesiredState {
  enabled: boolean;
  settingId: string | null;
  present: boolean;
  /** Stored value exists but is neither valid JSON desired state
   * nor a legacy bare boolean: corrupt. Callers must surface an
   * error and preserve the raw value — never migrate it to a
   * default and sync that default to the home file. */
  corrupt: boolean;
}

/**
 * Parse a boolean setting's desired state: absent = default,
 * legacy "1"/"0"/"true"/"false" = present without settingId,
 * JSON {enabled:boolean, settingId?:string} = current shape.
 * Anything else (garbage text, JSON with non-boolean enabled,
 * non-string settingId, arrays/numbers) is corrupt, NOT a
 * default: the old parser read garbage as OFF/ON and the read
 * path then migrated + synced that invented value home.
 */
export function parseBoolDesiredState(
  raw: string,
  defaultEnabled: boolean,
): BoolDesiredState {
  if (!raw) {
    return { enabled: defaultEnabled, settingId: null, present: false, corrupt: false };
  }
  if (raw === "1" || raw === "true") {
    return { enabled: true, settingId: null, present: true, corrupt: false };
  }
  if (raw === "0" || raw === "false") {
    return { enabled: false, settingId: null, present: true, corrupt: false };
  }
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (
        typeof o.enabled === "boolean" &&
        (o.settingId === undefined ||
          o.settingId === null ||
          typeof o.settingId === "string")
      ) {
        return {
          enabled: o.enabled,
          settingId:
            typeof o.settingId === "string" && o.settingId
              ? o.settingId
              : null,
          present: true,
          corrupt: false,
        };
      }
    }
  } catch {
    // fall through to corrupt
  }
  return { enabled: defaultEnabled, settingId: null, present: true, corrupt: true };
}
