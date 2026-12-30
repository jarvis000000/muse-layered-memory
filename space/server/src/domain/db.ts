// domain/db.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, eq } from "drizzle-orm";
import { effectiveInventoryScope, isRemovedDefaultPath, type EffectiveScopeEntry } from "../pathPolicy";
import * as schema from "../schema";
import { createKeyedSerializer, isOwnerViewer, planAuditMirrorCasWrite } from "../serverLogic";
import { loadInventoryScopeState } from "./settings";

// Owner-only memory management. The space runtime cannot read the owner's
// home files directly (live privileged read returns empty; the privileged
// filesystem is an isolated sandbox, NOT the owner's home — privileged
// "direct writes" silently landed in the sandbox,  root cause),
// so Muse pushes a real snapshot (collector script -> saveSnapshot) and
// the page reads that. Every write that must land in the real home
// (whitelist JSON, pending-push mirror, file save/delete, restriction-line
// delete, hook toggle, backup delete) updates the snapshot/DB
// optimistically (UI hot-updates in place, never reloads) and enqueues in
// write_queue; when the owner leaves the space / the page hides, ONE
// batched wake applies the whole queue to the real home and receipts each
// op. Wake buttons spawn the user's Muse agent for judgment work, which
// writes results back through saveTaskResult and refreshes the snapshot
// through saveSnapshot; the open page hot-merges that snapshot in place.

/* Platform-auth assumption: isOwner trusts the space runtime's viewer
   (isOwner flag, or a local session whose userId is the space owner).
   Owner-only actions without a callback token (listPendingPushes /
   markPushed, inventory-scope edits, wake/stop, ...) cannot be bound
   to a run/kind beyond this check — the main agent acting as the
   owner's delegate arrives as owner by design, and nothing here can
   distinguish delegate from owner. If the platform viewer were
   spoofable, every owner-only action would be exposed; that trust is
   the platform's, not something a per-action token can add. Spawned
   tasks instead carry per-run callback tokens, bound per action
   below (saveTaskResult: runId+sessionId+token; saveUpdateCheckResult:
   kind=update-check+runId+sessionId+token; write-queue batch:
   batchId+token; saveImagePreview: path+token; saveSnapshot:
   SNAPSHOT_PUSH_KINDS+runId+sessionId+token). */
export function isOwner(ctx: Ctx): boolean {
  // Explicit isOwner=false is authoritative (delegate-on-behalf-of
  // a connection carries the owner's userId): never fall back to
  // the userId heuristic then. See serverLogic.isOwnerViewer.
  return isOwnerViewer(ctx.viewer);
}

/** Per-key serializer for multi-effect handlers whose steps must
 * not interleave with a concurrent call for the same target:
 * setting get-migrate/set (persist desired -> enqueue op ->
 * marker), hook toggles per hook, image preview claim per path.
 * Keys are namespaced ("setting:praise", "hook:<id>",
 * "image:<path>") so unrelated targets never block each other. */
export const keyedSerializer = createKeyedSerializer();

export function fmtTime(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Grace window for a just-deleted custom盘点 entry: it stays in
    the VALIDATION scope this long so the stored snapshot and any
    in-flight collector snapshot carrying its files keep importing
    and displaying, instead of the whole snapshot going invalid the
    moment the owner deletes the entry. It is NOT synced to the
    collector (collection drops the files on the next run) and
    after the window import simply filters the entries out. */
export const RETIRED_CUSTOM_WINDOW_MS = 7 * 24 * 3600_000;

/** Validation scope from app_state (inventory_scope): defaults
    minus removedDefaults plus the owner's custom additions, PLUS
    retired customs inside the grace window. Import/read validation
    only (snapshot import, incremental import, backup sourcePath,
    readFile/search/whitelist-add): retiredCustom exists solely so a
    just-deleted custom entry's files keep importing/displaying for
    the grace window — it never grants write permission. Write entry
    points (saveFile/deleteFile/deleteRestrictionLines) must use
    loadWritableScopeEntries below instead. removedDefaults never
    shrink import validation (a just-removed default file still
    imports, then disappears from the next collection) but DO shrink
    writability (removedDefaultWriteError, matching apply script). */
export async function loadEffectiveScopeEntries(
  ctx: Ctx,
): Promise<EffectiveScopeEntry[]> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    // Corrupt desired scope is not an empty scope: refusing
    // here keeps import/read validation from filtering custom
    // files against an invented empty list.
    throw new Error(
      "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请在「盘点范围」重新保存修复。",
    );
  }
  const entries = effectiveInventoryScope(state.added, state.removedDefaults);
  const now = Date.now();
  const addedKeys = new Set(state.added.map((e) => `${e.kind}:${e.path}`));
  for (const r of state.retiredCustom) {
    if (now - r.removedAtMs > RETIRED_CUSTOM_WINDOW_MS) continue;
    if (addedKeys.has(`${r.kind}:${r.path}`)) continue;
    entries.push({
      path: r.path,
      kind: r.kind,
      source: "custom",
      label: "自定义（删除保留窗口）",
      readonly: false,
    });
  }
  return entries;
}

/** Current writable scope: static defaults not removed plus
    state.added — NO retiredCustom grace entries. This (together
    with removedDefaultWriteError, which shrinks the static side)
    is the only scope save/delete/delete-lines may authorize
    against: deleting a custom盘点 entry immediately revokes
    writability for its files, even while they still import and
    display under the validation scope above. Re-adding the entry
    in 「盘点范围」 restores writability. */
export async function loadWritableScopeEntries(
  ctx: Ctx,
): Promise<EffectiveScopeEntry[]> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    throw new Error(
      "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请在「盘点范围」重新保存修复。",
    );
  }
  return effectiveInventoryScope(state.added, state.removedDefaults);
}

/** Writability gate for removed defaults: collection (collector)
    and queue-apply (apply_write_queue.py) both drop removed
    defaults, so the server refuses save/delete/delete-lines for
    them too — both sides agree instead of queueing an edit the
    apply script will reject. MEMORY.md is always excepted. */
export async function removedDefaultWriteError(
  ctx: Ctx,
  path: string,
): Promise<string> {
  const state = await loadInventoryScopeState(ctx);
  if (state.corrupt) {
    return "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请先在「盘点范围」重新保存修复再编辑。";
  }
  return isRemovedDefaultPath(path, state.removedDefaults)
    ? `该文件已从盘点范围移除（默认范围删除），不再采集也不可在空间编辑：${path}；如需编辑，先在「盘点范围」恢复该默认条目。`
    : "";
}

const PAGE_ACTIVE_MS = 90_000;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

export async function appStateGet(ctx: Ctx, key: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.appState).where(eq(schema.appState.key, key));
  return row?.value ?? "";
}

export async function appStateSet(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.appState)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.appState.key,
      set: { value, updatedAt: new Date() },
    });
}

/** Compare-and-swap app_state write: lands only if the current
 * value still equals `prev` ("" = absent). Returns false on a lost
 * race so callers re-read instead of clobbering a concurrent write. */
export async function appStateCasSet(
  ctx: Ctx,
  key: string,
  prev: string,
  value: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  if (!prev) {
    const inserted = await db
      .insert(schema.appState)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning({ key: schema.appState.key });
    if (inserted.length > 0) return true;
    // The row may exist with an empty value (cleared state):
    // prev="" means absent OR empty, and the insert conflict
    // alone would make every CAS retry fail forever. Fall
    // through to the value-guarded update below.
  }
  const updated = await db
    .update(schema.appState)
    .set({ value, updatedAt: new Date() })
    .where(and(eq(schema.appState.key, key), eq(schema.appState.value, prev)))
    .returning({ key: schema.appState.key });
  return updated.length > 0;
}

/** Write the audit_state mirror under CAS with a notOlder guard:
 * concurrent imports (open poll + manual sync) must never let an
 * older collect overwrite a newer mirror. Retries on lost races;
 * a strictly newer existing mirror wins and this write is dropped. */
export async function writeAuditMirrorCas<T extends { capturedAt: string }>(
  ctx: Ctx,
  mirror: T,
): Promise<void> {
  // NaN guard: an empty/over-cap/unparseable capturedAt can never
  // be ordered against the existing mirror, so it must never land
  // — without this, `existingMs > newMs` is false for NaN and a
  // garbage mirror silently overwrites a newer valid one.
  const value = JSON.stringify(mirror);
  for (let attempt = 0; attempt < 3; attempt++) {
    const prev = await appStateGet(ctx, "audit_state");
    // Decision in serverLogic.planAuditMirrorCasWrite (behaviour-
    // tested): drop-invalid / already-stored / drop-newer-exists
    // all stop here; only "write" reaches the CAS.
    if (planAuditMirrorCasWrite(prev, mirror) !== "write") return;
    if (await appStateCasSet(ctx, "audit_state", prev, value)) return;
  }
}

/* Zero-AI snapshot import failure state (P0-2): persisted so the
   overview can show the failure reason instead of silently serving a
   stale snapshot; cleared by the next successful import/store. */
export async function setRefreshError(ctx: Ctx, message: string): Promise<void> {
  await appStateSet(
    ctx,
    "snapshot_import_error",
    message ? `${fmtTimeFull(new Date())}（Asia/Shanghai）${message}` : "",
  );
}

export async function loadRefreshError(ctx: Ctx): Promise<string> {
  return appStateGet(ctx, "snapshot_import_error");
}

/** Page heartbeat: getOverview/getRuns from the open page refresh it. */
export async function touchPageSeen(ctx: Ctx): Promise<void> {
  await appStateSet(ctx, "last_page_seen_ms", String(Date.now()));
}

export async function pageRecentlyActive(ctx: Ctx): Promise<boolean> {
  const seen = Number(await appStateGet(ctx, "last_page_seen_ms"));
  return Number.isFinite(seen) && seen > 0 && Date.now() - seen < PAGE_ACTIVE_MS;
}

export function fmtTimeFull(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
