// serverLogic/writeQueue.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
import { parseCapturedAtMs } from "./misc";
import { SETTING_SUPERSEDED_ERROR } from "./settings";

/* ---------------- keyed async serializer ------------------------ */

/**
 * In-process per-key mutex chain. Setting handlers persist a
 * desired state and then enqueue its sync op as two separate
 * effects; two concurrent toggles interleaving persist/enqueue
 * (persist A, persist B, enqueue B, enqueue A) would leave the
 * desired state and the queued op pointing at different
 * settingIds. Serializing get-migrate/set per setting key (and
 * hook toggles per hook) makes each handler's effect sequence
 * atomic with respect to the others in this process. A rejected
 * run never poisons the chain for the next caller.
 */
export function createKeyedSerializer(): {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
} {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.then(fn, fn);
      // Store a settled-swallowing tail so one failure does not
      // reject every queued caller; clean up when we are last.
      const tail = next.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return next;
    },
  };
}

/* ---------------- delete-backups merge ---------------- */

export interface DeleteBackupsPayload {
  names: string[];
  all: boolean;
}

/**
 * Merge a new backup deletion into the already-queued delete-backups
 * op. Only a PENDING op's names union into the new payload (same
 * threshold as delete-lines stages): a FAILED op's names are NOT
 * merged — a name that already failed preflight (illegal / directory
 * / symlink) would poison every retry of the new deletion behind it,
 * so the new payload replaces the failed row alone and the failed
 * names stay on disk for a fresh explicit re-delete. `all` likewise
 * only carries over from a pending op. A corrupt queued payload
 * merges nothing.
 */
export function mergeDeleteBackupsPayload(
  existing: { status: string; payloadJson: string } | null,
  targets: string[],
  all: boolean,
): DeleteBackupsPayload {
  const fresh: DeleteBackupsPayload = { names: [...targets], all };
  if (!existing || existing.status !== "pending") return fresh;
  try {
    const prev = JSON.parse(existing.payloadJson) as {
      names?: unknown;
      all?: unknown;
    };
    const prevNames = Array.isArray(prev.names)
      ? prev.names.filter((n): n is string => typeof n === "string")
      : [];
    return {
      names: [...new Set([...prevNames, ...targets])],
      all: all || prev.all === true,
    };
  } catch {
    return fresh;
  }
}

/* ---------------- write-queue summary lastError ---------------- */

/**
 * The queue summary's lastError: the newest FAILED op's error wins;
 * a cancelled (readonly-refused) op's reason only shows when nothing
 * failed. A newer cancelled row must never mask an earlier failed
 * op's error — the failed op is the one retained for retry and the
 * one the owner needs to see.
 */
export function pickWriteQueueLastError(
  rows: Array<{ id: number; status: string; error: string }>,
): string {
  let failed: { id: number; error: string } | null = null;
  let cancelled: { id: number; error: string } | null = null;
  for (const r of rows) {
    if (!r.error) continue;
    // A superseded praise row is not a failure and must never
    // surface as lastError (literal mirrors
    // praiseMemorySetting.PRAISE_SUPERSEDED_ERROR). Same for a
    // flushing op cancelled because a newer payload is already
    // queued behind it (WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR).
    if (
      r.error === "superseded by newer praise setting" ||
      r.error === SETTING_SUPERSEDED_ERROR
    )
      continue;
    if (r.error.startsWith(WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR)) continue;
    if (r.status === "failed" && (!failed || r.id > failed.id)) {
      failed = { id: r.id, error: r.error };
    } else if (
      r.status === "cancelled" &&
      (!cancelled || r.id > cancelled.id)
    ) {
      cancelled = { id: r.id, error: r.error };
    }
  }
  return failed?.error ?? cancelled?.error ?? "";
}

/* ---------------- done-row retention (proof preservation) -------- */

/** Setting/sync kinds whose LATEST done row is reconciliation
 * proof (praise/evidence/inventory desired-state landing,
 * whitelist already-landed dedupe, mirror/hook state). The
 * keep-latest-100 done prune must never delete that proof just
 * because 100 unrelated ops landed after it. */
export const DONE_PROOF_KINDS = new Set([
  "praise-memory-setting",
  "evidence-card-setting",
  "inventory-scope-setting",
  "whitelist-sync",
  "pending-mirror",
  "hook-toggle",
]);

/**
 * Ids of done rows to prune: everything past the newest `keep`
 * done rows, EXCEPT the newest done row per dedupeKey for
 * DONE_PROOF_KINDS (rows newest-first, as queried).
 */
export function selectDoneRowsToPrune(
  rowsNewestFirst: ReadonlyArray<{
    id: number;
    kind: string;
    dedupeKey: string;
  }>,
  keep = 100,
): number[] {
  const protectedIds = new Set<number>();
  const seenProofKey = new Set<string>();
  for (const r of rowsNewestFirst) {
    if (!DONE_PROOF_KINDS.has(r.kind)) continue;
    if (seenProofKey.has(r.dedupeKey)) continue;
    seenProofKey.add(r.dedupeKey);
    protectedIds.add(r.id);
  }
  return rowsNewestFirst
    .slice(keep)
    .filter((r) => !protectedIds.has(r.id))
    .map((r) => r.id);
}

/* ---------------- pending-push claim ----------------------------- */

/** A claimed push whose claimer never receipts becomes claimable
 * again after this window (claimer died mid-push). */
export const PUSH_CLAIM_TTL_MS = 10 * 60_000;

export function pushClaimable(
  row: { status: string; kind: string; updatedAtMs: number },
  nowMs: number,
): boolean {
  if (row.kind === "update-main-chat") return false;
  if (row.status === "pending" || row.status === "failed") return true;
  if (row.status === "claimed") {
    return nowMs - row.updatedAtMs >= PUSH_CLAIM_TTL_MS;
  }
  return false;
}

/* ---------------- write-queue flushing failure transition -------- */

/** Error recorded on a flushing op cancelled (not failed) because
 * a newer payload for the same dedupeKey is already queued behind
 * it. NOT a failure: the queued newer payload is the state that
 * lands, so the old payload must never retry over it. */
export const WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR =
  "已有更新排队，旧载荷不再重试";

/** Full error recorded on the superseded-by-queued cancellation,
 * carrying the original failure reason for the preview. */
export function supersededByQueuedError(error: string): string {
  return `${WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR}（原失败原因：${error}）`;
}

export function sqlStringLiteral(value: string): string {
  // SQLite string literal: single quotes double; NUL cannot ride
  // in a literal (it would truncate the statement), drop it.
  return `'${value.replace(/\0/g, "").replace(/'/g, "''")}'`;
}

/**
 * Version proof for a delete-file enqueued over a still-queued
 * save of the same file. The save is cancelled, so the disk
 * holds one of its proven states: its baseHash, one of its
 * altBaseHashes (two-level chain), or its newHash when the
 * save landed but the receipt was lost. Inheriting only the
 * baseHash (the old deleteFile) wedged the delete as a
 * conflict on exactly the alt/landed states. With no queued
 * save (or an unparseable one) the snapshot fallback stands
 * alone. A recreate save (baseHash "") falls back to the
 * snapshot hash for the base and still carries its alternates.
 */
export function deleteFileBaseFromPendingSave(
  pendingSavePayloadJson: string | null,
  fallbackBaseHash: string,
): { baseHash: string; altBaseHashes: string[] } {
  const sha256Re = /^[0-9a-f]{64}$/;
  const fallback = sha256Re.test(fallbackBaseHash) ? fallbackBaseHash : "";
  if (!pendingSavePayloadJson) {
    return { baseHash: fallback, altBaseHashes: [] };
  }
  let prev: Record<string, unknown>;
  try {
    const v = JSON.parse(pendingSavePayloadJson) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      return { baseHash: fallback, altBaseHashes: [] };
    }
    prev = v as Record<string, unknown>;
  } catch {
    return { baseHash: fallback, altBaseHashes: [] };
  }
  const prevBase =
    typeof prev.baseHash === "string" && sha256Re.test(prev.baseHash)
      ? prev.baseHash
      : "";
  const baseHash = prevBase || fallback;
  const prevAlt = Array.isArray(prev.altBaseHashes)
    ? prev.altBaseHashes.filter(
        (h): h is string => typeof h === "string" && sha256Re.test(h),
      )
    : [];
  const newHash =
    typeof prev.newHash === "string" && sha256Re.test(prev.newHash)
      ? prev.newHash
      : "";
  // prevAlt is stored most-recent first; the landed result
  // outranks it, the cap then keeps the newest four.
  const altBaseHashes = [...new Set([newHash, ...prevAlt])]
    .filter((h) => sha256Re.test(h) && h !== baseHash)
    .slice(0, 4);
  return { baseHash, altBaseHashes };
}

/**
 * The delete-file write op for a file whose queued save (if
 * any) is being cancelled: payload carries the save's full
 * proven-state set (deleteFileBaseFromPendingSave), the alt
 * key is omitted entirely when there are no alternates.
 * Extracted so the enqueue conversion is behaviour-tested
 * instead of pinned by actions.ts source text.
 */
export function buildDeleteFileOp(
  path: string,
  pendingSavePayloadJson: string | null,
  fallbackBaseHash: string,
): {
  kind: "delete-file";
  dedupeKey: string;
  payload: { path: string; baseHash: string; altBaseHashes?: string[] };
  summary: string;
} {
  const { baseHash, altBaseHashes } = deleteFileBaseFromPendingSave(
    pendingSavePayloadJson,
    fallbackBaseHash,
  );
  return {
    kind: "delete-file",
    dedupeKey: `delete-file:${path}`,
    payload: {
      path,
      baseHash,
      ...(altBaseHashes.length > 0 ? { altBaseHashes } : {}),
    },
    summary: `删除文件 ${path}（落盘前先备份）`,
  };
}

/**
 * Legacy-sweep candidate predicate: summary non-blank under
 * the same whitespace definition JS String.trim uses (the
 * push composer trims with JS). SQLite trim(x) strips spaces
 * only, so a summary of "\n\t" passed the old predicate,
 * occupied one of the sweep's limit(5) slots, and then
 * composed to nothing. char(...) lists every code point JS
 * trim removes.
 */
export const NON_BLANK_SUMMARY_SQL =
  "length(trim(summary, char(9, 10, 11, 12, 13, 32, 160, 5760, " +
  "8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, " +
  "8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0";

/* ---------------- pending-mirror dedupe identity ----------------- */

/**
 * Content-addressed identity of a pending-mirror payload: count +
 * ids ONLY. The payload also carries setAt (the fencing stamp the
 * apply script compares against the mirror file's updatedAt so a
 * late old batch never rolls a newer mirror back), but setAt is
 * not part of the state — re-enqueueing the same count/ids with a
 * fresh setAt is the same state and must keep/skip like
 * whitelist-sync, never churn a new op (and a new wake) per poll.
 * Returns null for a payload that does not prove a well-formed
 * mirror state (unparseable, count/ids disagreeing): such a row
 * is never judged same-state.
 */
export function pendingMirrorStateKey(payloadJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (
    typeof p.count !== "number" ||
    !Number.isInteger(p.count) ||
    p.count < 0 ||
    !Array.isArray(p.ids) ||
    !p.ids.every(
      (id) => typeof id === "number" && Number.isInteger(id) && id > 0,
    ) ||
    p.count !== p.ids.length
  ) {
    return null;
  }
  return JSON.stringify([p.count, p.ids]);
}

/** Same pending-mirror state (count+ids), ignoring setAt. */
export function samePendingMirrorState(
  aPayloadJson: string,
  bPayloadJson: string,
): boolean {
  const a = pendingMirrorStateKey(aPayloadJson);
  return a !== null && a === pendingMirrorStateKey(bPayloadJson);
}

/* ---------------- pending-push claim fencing (markPushed) -------- */

export type MarkPushedDecision =
  | "transition"
  | "already-pushed"
  | "reject-stale-claim"
  | "reject-not-claimed";

/**
 * Fencing verdict for a markPushed receipt. `attempts` is the
 * claim generation listPendingPushes handed out and is REQUIRED
 * on the receipt: only the exact claim (status=claimed, same
 * generation) may transition the row. A pushed row receipts
 * idempotently ONLY for the same generation that pushed it — a
 * stale claimer whose claim expired and was re-claimed (and
 * pushed) by someone else must not get a success receipt for a
 * push it did not make. Pending/failed rows were never claimed
 * (or the claim already receipted failed), so no receipt lands
 * without a fresh claim first.
 */
export function markPushedDecision(
  row: { status: string; attempts: number },
  receiptAttempts: number,
): MarkPushedDecision {
  if (row.status === "pushed") {
    return row.attempts === receiptAttempts
      ? "already-pushed"
      : "reject-stale-claim";
  }
  if (row.status !== "claimed") return "reject-not-claimed";
  return row.attempts === receiptAttempts
    ? "transition"
    : "reject-stale-claim";
}

/* ---------------- CAS read-modify-write (injected effects) ------- */

export interface CasMutateDeps<T> {
  /** Raw persisted value ("" = absent). */
  readRaw: () => Promise<string>;
  /** Parse/normalize a raw value into state. */
  parse: (raw: string) => T;
  /** Land `next` only if the persisted raw still equals prevRaw. */
  cas: (prevRaw: string, next: T) => Promise<boolean>;
}

/**
 * CAS read-modify-write loop with injected effects (the
 * repo_update_state writers in actions.ts are the production
 * caller; tests inject an in-memory store). The mutate callback
 * recomputes from the FRESHEST persisted state on every attempt
 * and may return null to leave state as-is. `committed` is true
 * only when the desired state actually stands because of this
 * call — the CAS landed, or the persisted state already equalled
 * the desired one. A null verdict (a newer writer owns the
 * state) and retry exhaustion are committed=false: callers must
 * not report success from a side-effect flag set inside the
 * callback, which fires even on attempts whose CAS then loses.
 */
export async function casMutate<T>(
  deps: CasMutateDeps<T>,
  mutate: (prev: T) => T | null,
  maxAttempts = 3,
): Promise<{ state: T; committed: boolean }> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const raw = await deps.readRaw();
    const prev = deps.parse(raw);
    const next = mutate(prev);
    if (!next) return { state: prev, committed: false };
    if (JSON.stringify(next) === JSON.stringify(prev)) {
      return { state: prev, committed: true };
    }
    if (await deps.cas(raw, next)) return { state: next, committed: true };
  }
  return { state: deps.parse(await deps.readRaw()), committed: false };
}

/* ---------------- write-queue preview items ---------------------- */

export const WRITE_OP_KIND_LABELS: Record<string, string> = {
  "whitelist-sync": "白名单同步",
  "pending-mirror": "待推送镜像同步",
  "evidence-card-setting": "证据卡片开关同步",
  "praise-memory-setting": "夸奖记忆开关同步",
  "inventory-scope-setting": "盘点范围同步",
  "save-file": "保存文件",
  "delete-file": "删除文件",
  "delete-lines": "删除限制文案行",
  "hook-toggle": "钩子启停",
  "delete-backups": "删除备份",
};

export const WRITE_OP_STATUS_LABELS: Record<string, string> = {
  pending: "待落盘",
  flushing: "落盘中",
  failed: "落盘失败（保留重试）",
  cancelled: "已取消（只读不可落盘）",
};

function previewTargetList(paths: string[]): string {
  const uniq = [...new Set(paths.filter(Boolean))];
  if (uniq.length === 0) return "";
  if (uniq.length <= 3) return uniq.join("、");
  return `${uniq.slice(0, 3).join("、")} 等 ${uniq.length} 个文件`;
}

export interface WriteQueuePreviewRow {
  id: number;
  kind: string;
  payloadJson: string;
  summary: string;
  status: string;
  error: string;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Target file an op will land on, derived from the payload's
 * path-like fields only (never the payload content itself). */
export function writeQueuePreviewTarget(
  row: Pick<WriteQueuePreviewRow, "kind" | "payloadJson">,
): string {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payloadJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // Unparseable payload: preview still lists the op by summary.
  }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (row.kind) {
    case "save-file":
    case "delete-file":
      return str(payload.path);
    case "delete-lines": {
      const stages = Array.isArray(payload.stages) ? payload.stages : [];
      const items = Array.isArray(payload.items) ? payload.items : [];
      const paths = [
        ...stages.map((st) =>
          st && typeof st === "object"
            ? str((st as Record<string, unknown>).path)
            : "",
        ),
        ...items.map((it) =>
          it && typeof it === "object"
            ? str((it as Record<string, unknown>).path)
            : "",
        ),
      ];
      return previewTargetList(paths);
    }
    case "delete-backups": {
      const names = Array.isArray(payload.names)
        ? payload.names.filter((n): n is string => typeof n === "string")
        : [];
      const shown = names.slice(0, 3).join("、");
      const suffix = names.length > 3 ? ` 等 ${names.length} 个备份` : "";
      return `~/workspace/memory-tools/backups/${shown ? `（${shown}${suffix}）` : ""}`;
    }
    case "hook-toggle":
      return str(payload.hookId)
        ? `~/hooks/definitions/${str(payload.hookId)}.json`
        : "~/hooks/definitions/";
    case "whitelist-sync":
      return "~/workspace/memory-tools/restriction-whitelist.json";
    case "pending-mirror":
      return "~/workspace/memory-tools/pending-push.json";
    case "evidence-card-setting":
      return "~/workspace/memory-tools/evidence-card.json";
    case "praise-memory-setting":
      return "~/workspace/memory-tools/praise-memory.json";
    case "inventory-scope-setting":
      return "~/workspace/memory-tools/inventory-scope.json";
    default:
      return "";
  }
}

/**
 * Why a cancelled op was cancelled, as an explicit field so the
 * client never has to guess from the error text: "readonly" (a
 * readonly script/tool target, refused), "superseded" (a praise
 * setting replaced by a newer desired settingId) or
 * "superseded-by-queued" (a flushing payload replaced by a newer
 * queued payload for the same target). "" when not cancelled.
 * The praise literal mirrors praiseMemorySetting
 * .PRAISE_SUPERSEDED_ERROR.
 */
export type WriteOpCancelledKind =
  | ""
  | "readonly"
  | "superseded"
  | "superseded-by-queued";

export function writeOpCancelledKind(row: {
  status: string;
  error: string;
}): WriteOpCancelledKind {
  if (row.status !== "cancelled") return "";
  if (
    row.error === "superseded by newer praise setting" ||
    row.error === SETTING_SUPERSEDED_ERROR
  )
    return "superseded";
  if (row.error.startsWith(WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR)) {
    return "superseded-by-queued";
  }
  return "readonly";
}

export interface WriteQueuePreviewItem {
  id: number;
  kind: string;
  kindLabel: string;
  target: string;
  summary: string;
  status: string;
  statusLabel: string;
  /** True when cancelled because a newer state superseded it
   * (praise setting or queued payload) — not a failure, never
   * retried, excluded from the dialog's 待落盘 count. */
  superseded: boolean;
  cancelledKind: WriteOpCancelledKind;
  enqueuedAt: string;
  updatedAt: string;
  attempts: number;
  error: string;
}

/** Build one preview item. `fmtTime` formats enqueue/update
 * instants for display (actions.ts passes its Asia/Shanghai
 * formatter); the item NEVER carries payloadJson/batchId/token. */
export function buildWriteQueuePreviewItem(
  row: WriteQueuePreviewRow,
  fmtTime: (d: Date) => string,
): WriteQueuePreviewItem {
  const cancelledKind = writeOpCancelledKind(row);
  const superseded =
    cancelledKind === "superseded" ||
    cancelledKind === "superseded-by-queued";
  return {
    id: row.id,
    kind: row.kind,
    kindLabel: WRITE_OP_KIND_LABELS[row.kind] ?? row.kind,
    target: writeQueuePreviewTarget(row).slice(0, 500),
    summary: row.summary.slice(0, 500),
    status: row.status,
    // Superseded rows reuse terminal "cancelled" but are not
    // readonly refusals — label them honestly.
    statusLabel:
      cancelledKind === "superseded"
        ? row.kind === "praise-memory-setting"
          ? "已取消（被更新的夸奖开关取代）"
          : "已取消（被更新设置取代）"
        : cancelledKind === "superseded-by-queued"
          ? "已取消（已有更新排队，旧载荷不再重试）"
          : (WRITE_OP_STATUS_LABELS[row.status] ?? row.status),
    superseded,
    cancelledKind,
    enqueuedAt: fmtTime(row.createdAt),
    updatedAt: fmtTime(row.updatedAt),
    attempts: row.attempts,
    error:
      cancelledKind === "superseded"
        ? row.kind === "praise-memory-setting"
          ? "已被更新的夸奖记忆开关设置取代，不会落盘"
          : "已被更新的设置取代，不会落盘"
        : row.error.slice(0, 500),
  };
}

/* ---------------- enqueue summary / done-dedupe / overlay -------- */

/**
 * An enqueue that already landed in the queue must not throw
 * because the summary read afterwards failed: callers treat a
 * throw as "never queued" and roll back the optimistic snapshot
 * (and restore ops the enqueue cancelled), which would revert
 * UI state for an op that IS queued and resurrect cancelled
 * predecessors. Summary failure degrades to the fallback; the
 * next poll re-reads the real counts.
 */
export async function settleEnqueuedSummary<T>(
  load: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await load();
  } catch {
    return fallback;
  }
}

/**
 * Kinds that must never recentDone-dedupe: explicit owner file
 * actions whose identical payload may legitimately need to land
 * again (file reverted/recreated since the identical payload
 * landed — delete-backups names can be recreated by a later
 * edit's backup). The apply script's own checks arbitrate.
 */
export const DONE_DEDUPE_EXEMPT_KINDS = new Set([
  "save-file",
  "delete-file",
  "delete-lines",
  "delete-backups",
]);

export interface OverlayOpRow {
  id: number;
  kind: string;
  status: string;
  createdAt: Date;
  appliedAt: Date | null;
}

/**
 * Snapshot overlay order + inclusion. DONE file ops whose
 * landing (appliedAt) is AFTER the incoming snapshot's
 * capturedAt also overlay: that collect predates the landing,
 * so without the overlay an old collect resurrects a deleted
 * file / reverts a landed save. Done ops landed before the
 * collect are already reflected in it and never overlay.
 * ORDER is authored order (createdAt, bumped on payload
 * replace) for done and active alike — never appliedAt for
 * done vs createdAt for active: a save created first but
 * landing late (appliedAt after a delete authored against its
 * content) sorted AFTER that delete, so the overlay replayed
 * delete-then-save and resurrected the deleted file on the old
 * snapshot; symmetrically a late-landing delete overwrote a
 * recreate save authored after it. appliedAt decides
 * inclusion only; createdAt decides sequence.
 */
export function sortOverlayOps<T extends OverlayOpRow>(
  rows: ReadonlyArray<T>,
  capturedAt: string,
): T[] {
  const capturedMs = parseCapturedAtMs(capturedAt);
  const effectiveMs = (r: T): number => r.createdAt.getTime();
  return rows
    .filter((r) => {
      if (r.status === "pending" || r.status === "flushing" || r.status === "failed") {
        return true;
      }
      if (r.status !== "done" || !r.appliedAt) return false;
      if (!DONE_DEDUPE_EXEMPT_KINDS.has(r.kind) && r.kind !== "hook-toggle") {
        return false;
      }
      return Number.isFinite(capturedMs) && r.appliedAt.getTime() > capturedMs;
    })
    .sort((a, b) => effectiveMs(a) - effectiveMs(b) || a.id - b.id);
}

/* ---------------- pending-push claim reporting ------------------- */

/**
 * Honest claim report: `capped` means claimable candidates
 * exceeded the per-call cap (more remain for the next claim),
 * regardless of how many this call won; a mirror-enqueue failure
 * after claiming is reported in `error` WITHOUT discarding the
 * claimed pushes (the claim already landed — swallowing it left
 * entries claimed-but-undelivered until TTL expiry).
 */
export function pendingClaimReport(input: {
  candidateCount: number;
  cap: number;
  mirrorError: string;
}): { capped: boolean; error: string } {
  return {
    capped: input.candidateCount > input.cap,
    error: input.mirrorError
      ? `已领取待推送条目，但同步待推送镜像入队失败：${input.mirrorError}（领取结果有效，请照常推送并回执）`
      : "",
  };
}
