// domain/settings.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, inArray } from "drizzle-orm";
import { DEFAULT_INVENTORY_SCOPE, effectiveInventoryScope, parseInventoryScopeState, type CustomScopeEntry } from "../pathPolicy";
import * as schema from "../schema";
import { parseBoolDesiredState, settingReconciliation, type SettingPendingStatus } from "../serverLogic";
import { buildPraiseMemorySettingOp, parsePraiseDesiredState, praiseReconciliation, type PraiseDesiredState, type PraisePendingStatus } from "../praiseMemorySetting";
import { appStateGet } from "./db";
import { EMPTY_WRITE_QUEUE, type InventoryScopeOut, type WriteQueueSummary } from "./schemas";
import { enqueueWriteOp, type WriteOpKind } from "./writeQueueEnqueue";
import { loadWriteQueueSummary } from "./writeQueueState";

/* ---------------- 记忆证据卡片开关 ----------------
   Owner setting: memory evidence reports attach a native navigation
   card to the per-chat evidence log (default
   ON) or one-line brief evidence. The space-side source of truth
   is app_state
   (evidence_card_enabled, "1"/"0", absent = ON); every change is
   ALSO synced to the real home file
   ~/workspace/memory-tools/evidence-card.json through the write
   queue (same deterministic channel as pending-mirror: dedupeKey
   merge = latest state wins, batched flush on leave / stranded /
   page-inactive auto-flush, failure stays queued and visible in
   the queue status — never a silent direct write, the privileged
   FS is a sandbox). Op contract with apply_write_queue.py:
     kind: "evidence-card-setting"
     payload: {version:1, enabled:boolean, settingId, setAt}
     apply: atomically write evidence-card.json as
       {"version":1,"enabled":<bool>,"updatedAt":<UTC ISO8601>}
       then read back and verify enabled matches;
     receipt note must contain "evidence-card.json" and
       "enabled=true" / "enabled=false" matching the payload
       (validated in saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique: enqueueWriteOp skips a
   payload identical to an already-done op, which for a toggle would
   wrongly skip ON->OFF->ON (the second ON equals the first done ON
   while the file currently holds OFF). */

export const EVIDENCE_CARD_STATE_KEY = "evidence_card_enabled";

export const EVIDENCE_CARD_ENQUEUE_FAILED_KEY = "evidence_card_enqueue_failed";

export const EVIDENCE_CARD_FILE = "~/workspace/memory-tools/evidence-card.json";

export interface EvidenceDesiredState {
  enabled: boolean;
  settingId: string | null;
  present: boolean;
  corrupt: boolean;
}

/** Desired state persisted as ONE JSON value {enabled,settingId}
 * (absent = ON default, never toggled; legacy bare "1"/"0" has no
 * settingId and reads unconfirmed — reads never migrate).
 * Garbage is corrupt, never an invented OFF/ON to sync home. */
function parseEvidenceDesiredState(raw: string): EvidenceDesiredState {
  return parseBoolDesiredState(raw, true);
}

export async function loadEvidenceDesiredState(
  ctx: Ctx,
): Promise<EvidenceDesiredState> {
  return parseEvidenceDesiredState(
    await appStateGet(ctx, EVIDENCE_CARD_STATE_KEY),
  );
}

/**
 * Queue rows reconciliation needs: every ACTIVE row of the kind
 * plus the LATEST done row, fetched separately so a pile of
 * cancelled/done history can never bury the landed proof past a
 * limit() (the done-prune also protects that row — see
 * selectDoneRowsToPrune).
 */
async function loadSettingQueueRows(
  ctx: Ctx,
  kind: WriteOpKind,
): Promise<Array<{ id: number; status: string; payloadJson: string }>> {
  const db = ctx.db<typeof schema>();
  const cols = {
    id: schema.writeQueue.id,
    status: schema.writeQueue.status,
    payloadJson: schema.writeQueue.payloadJson,
  };
  const [active, done] = await Promise.all([
    db
      .select(cols)
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.kind, kind),
          inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
        ),
      )
      .orderBy(desc(schema.writeQueue.id)),
    db
      .select(cols)
      .from(schema.writeQueue)
      .where(
        and(
          eq(schema.writeQueue.kind, kind),
          eq(schema.writeQueue.status, "done"),
        ),
      )
      .orderBy(desc(schema.writeQueue.id))
      .limit(1),
  ]);
  return [...active, ...done];
}

export async function loadEvidencePendingStatus(
  ctx: Ctx,
  desired: EvidenceDesiredState,
): Promise<SettingPendingStatus> {
  // Read path: NO write side effects. Superseded-row cancel
  // happens pre-dispatch in flushWriteQueue; a stale
  // enqueue-failed marker is already overridden by done proof
  // in reconciliation, so reads never clear it.
  const rows = await loadSettingQueueRows(ctx, "evidence-card-setting");
  const marker =
    (await appStateGet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY)) === "1";
  return settingReconciliation(desired, rows, marker);
}

export async function enqueueEvidenceCardSetting(
  ctx: Ctx,
  enabled: boolean,
  settingId: string,
): Promise<WriteQueueSummary> {
  return enqueueWriteOp(ctx, {
    kind: "evidence-card-setting",
    dedupeKey: "evidence-card-setting",
    payload: {
      version: 1,
      enabled,
      settingId,
      setAt: new Date().toISOString(),
    },
    summary: `同步记忆证据卡片开关到 ${EVIDENCE_CARD_FILE}（${enabled ? "开：附导航卡片" : "关：一行简版证据"}）`,
  });
}

/* ---------------- 夸奖记忆开关 ----------------
   Owner setting: when ON, an explicit compliment from the owner is
   recorded (what was praised) into memory; when OFF (the default)
   compliments are not recorded. The space-side source of truth is
   app_state (praise_memory_enabled, JSON {enabled,settingId}, absent = OFF; legacy bare "1"/"0" auto-migrated on read); every
   change is ALSO synced to the real home file
   ~/workspace/memory-tools/praise-memory.json through the write
   queue (same deterministic channel as evidence-card-setting:
   dedupeKey merge = latest state wins, batched flush on leave /
   stranded / page-inactive auto-flush, failure stays queued and
   visible in the queue status — never a silent direct write, the
   privileged FS is a sandbox). The agent reads praise-memory.json
   (absent file = OFF, matching the default) to decide whether an
   explicit compliment gets recorded. Op contract with
   apply_write_queue.py:
     kind: "praise-memory-setting"
     payload: {version:1, enabled:boolean, settingId, setAt}
     apply: atomically write praise-memory.json as
       {"version":1,"enabled":<bool>,"updatedAt":<UTC ISO8601>}
       then read back and verify enabled matches;
     receipt note must contain "praise-memory.json" and
       "enabled=true" / "enabled=false" matching the payload
       (validated in saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique (same toggle-skip
   reason as evidence-card-setting: OFF->ON->OFF must not dedupe
   against the first landed OFF). */

export const PRAISE_MEMORY_STATE_KEY = "praise_memory_enabled";

/** Unreconciled marker: "1" while a desired-state change failed to
 * enqueue, so no queue op exists and get/poll must keep reporting
 * 入队失败 instead of deriving 已生效 from an empty queue. Cleared
 * on the next successful enqueue, and by loadPraisePendingStatus
 * once a done op proves the desired settingId landed. */
export const PRAISE_MEMORY_ENQUEUE_FAILED_KEY = "praise_memory_enqueue_failed";

export async function loadPraiseDesiredState(
  ctx: Ctx,
): Promise<PraiseDesiredState> {
  const raw = await appStateGet(ctx, PRAISE_MEMORY_STATE_KEY);
  return parsePraiseDesiredState(raw); // absent = OFF default
}

/**
 * Reconciliation for the praise toggle display: desired state
 * (enabled + persisted settingId) vs praise queue rows + the
 * enqueue-failed marker. 已生效 ("") requires proof — a done
 * op carrying the desired settingId — never inferred from an
 * empty queue (persist/enqueue crash window, legacy desired
 * state read 未确认/unconfirmed).
 * When that proof exists, a stale enqueue-failed marker is
 * cleared here (op done supersedes it), so it cannot stick
 * the display at 待落盘 forever. Landed proves the write at
 * done time only: the space cannot read the home file, so a
 * manual edit after that receipt is NOT detected here.
 */
export async function loadPraisePendingStatus(
  ctx: Ctx,
  desired: PraiseDesiredState,
): Promise<PraisePendingStatus> {
  // Read path: NO write side effects (see evidence twin).
  const rows = await loadSettingQueueRows(ctx, "praise-memory-setting");
  const marker =
    (await appStateGet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY)) === "1";
  return praiseReconciliation(desired, rows, marker);
}

export async function enqueuePraiseMemorySetting(
  ctx: Ctx,
  enabled: boolean,
  settingId: string,
): Promise<WriteQueueSummary> {
  // Op shape/summary: praiseMemorySetting.buildPraiseMemorySettingOp
  // (behaviour-tested); settingId is minted by the set runner and
  // persisted with the desired state, binding the two together.
  return enqueueWriteOp(
    ctx,
    buildPraiseMemorySettingOp(
      enabled,
      settingId,
      new Date().toISOString(),
    ),
  );
}

/* ---------------- 盘点范围管理 ----------------
   Owner-editable inventory scope: custom additions (home-relative
   .md file / directory) and default-scope removals (confirmation
   required), persisted in app_state (inventory_scope) and synced to
   ~/workspace/memory-tools/inventory-scope.json through the write
   queue (same deterministic channel as evidence-card-setting:
   dedupeKey merge = latest full list wins, batched flush, failure
   stays queued and visible). The collector reads that file on the
   NEXT collection — scope edits affect collection/display only,
   never audit routing or memory files. Op contract with
   apply_write_queue.py:
     kind: "inventory-scope-setting"
     payload: {version:1, entries:[{path,kind,source,label,readonly}],
       added:[{path,kind}], removedDefaults:[defaultId...],
       settingId, setAt}
       entries = effective scope (defaults - removedDefaults + added),
       paths home-relative without "~/"; dir entries collect their
       .md files; pattern entries are the default globs.
     apply: atomically write inventory-scope.json as
       {"version":1,"entries":[...],"added":[...],
        "removedDefaults":[...],"updatedAt":<UTC ISO8601>}
       then read back and verify the entry count;
     receipt note must contain "inventory-scope.json" and
       "entries=<N>" with N = payload entries length (validated in
       saveWriteQueueResult; dry-run notes rejected).
   settingId/setAt make every payload unique (same toggle-skip
   reason as evidence-card-setting). */

export const INVENTORY_SCOPE_STATE_KEY = "inventory_scope";

export const INVENTORY_SCOPE_FILE = "~/workspace/memory-tools/inventory-scope.json";

export interface RetiredCustomEntry {
  path: string;
  kind: "file" | "dir";
  removedAtMs: number;
}

export interface InventoryScopeState {
  added: CustomScopeEntry[];
  removedDefaults: string[];
  /** settingId binding this desired state to its sync op (""
   * = legacy/absent, unconfirmed until migrated on read). */
  settingId: string;
  /** Just-deleted custom entries kept in the validation scope for
      RETIRED_CUSTOM_WINDOW_MS (not synced to the collector). */
  retiredCustom: RetiredCustomEntry[];
  updatedAt: string;
  /** Raw desired state malformed: lists are NOT authoritative. */
  corrupt: boolean;
}

export const EMPTY_INVENTORY_SCOPE: InventoryScopeState = {
  added: [],
  removedDefaults: [],
  settingId: "",
  retiredCustom: [],
  updatedAt: "",
  corrupt: false,
};

export const INVENTORY_SCOPE_ENQUEUE_FAILED_KEY = "inventory_scope_enqueue_failed";

export async function loadInventoryScopeState(
  ctx: Ctx,
): Promise<InventoryScopeState> {
  const raw = await appStateGet(ctx, INVENTORY_SCOPE_STATE_KEY);
  // Strict parse (pathPolicy.parseInventoryScopeState): corrupt
  // JSON/shape reads as corrupt, never as an authoritative
  // empty scope that a retry-sync would overwrite home with.
  return parseInventoryScopeState(raw);
}

async function loadInventoryPendingStatus(
  ctx: Ctx,
  state: InventoryScopeState,
): Promise<SettingPendingStatus> {
  // Read path: NO write side effects (see evidence twin).
  const rows = await loadSettingQueueRows(ctx, "inventory-scope-setting");
  const marker =
    (await appStateGet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY)) === "1";
  const present =
    !!state.updatedAt ||
    state.added.length > 0 ||
    state.removedDefaults.length > 0;
  return settingReconciliation(
    { settingId: state.settingId || null, present },
    rows,
    marker,
  );
}

export async function inventoryScopeResponse(
  ctx: Ctx,
  state: InventoryScopeState,
  extra: {
    ok: boolean;
    needsConfirm?: boolean;
    error?: string;
    /** Non-owner: no defaults, no state, no queue counts. */
    redact?: boolean;
  },
): Promise<InventoryScopeOut> {
  if (extra.redact) {
    return {
      ok: false,
      defaults: [],
      added: [],
      removedDefaults: [],
      entriesCount: 0,
      updatedAt: "",
      needsConfirm: false,
      pendingFlush: false,
      pendingStatus: "",
      writeQueue: EMPTY_WRITE_QUEUE,
      error: extra.error ?? "",
    };
  }
  const removed = new Set(state.removedDefaults);
  const pendingStatus = state.corrupt
    ? ("unconfirmed" as const)
    : await loadInventoryPendingStatus(ctx, state);
  return {
    ok: extra.ok,
    defaults: DEFAULT_INVENTORY_SCOPE.map((e) => ({
      id: e.id,
      path: e.path,
      kind: e.kind,
      label: e.label,
      readonly: e.readonly,
      removed: removed.has(e.id),
    })),
    added: state.added,
    removedDefaults: state.removedDefaults,
    entriesCount: effectiveInventoryScope(state.added, state.removedDefaults)
      .length,
    updatedAt: state.updatedAt,
    needsConfirm: extra.needsConfirm ?? false,
    pendingFlush: pendingStatus !== "",
    pendingStatus,
    writeQueue: await loadWriteQueueSummary(ctx),
    error: extra.error ?? "",
  };
}

export async function enqueueInventoryScopeSetting(
  ctx: Ctx,
  state: InventoryScopeState,
): Promise<WriteQueueSummary> {
  const entries = effectiveInventoryScope(state.added, state.removedDefaults);
  return enqueueWriteOp(ctx, {
    kind: "inventory-scope-setting",
    dedupeKey: "inventory-scope-setting",
    payload: {
      version: 1,
      entries,
      added: state.added,
      removedDefaults: state.removedDefaults,
      settingId: state.settingId || crypto.randomUUID(),
      setAt: new Date().toISOString(),
    },
    summary: `同步盘点范围到 ${INVENTORY_SCOPE_FILE}（有效条目 ${entries.length} 条：自定义 ${state.added.length}、删除默认 ${state.removedDefaults.length}；下次采集生效）`,
  });
}
