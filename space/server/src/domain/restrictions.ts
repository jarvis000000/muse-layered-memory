// domain/restrictions.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import { snapshotContentComplete, whitelistPruneVerdict } from "../serverLogic";
import { keyedSerializer, sha256Hex } from "./db";
import { EMPTY_WRITE_QUEUE, type WriteQueueSummary } from "./schemas";
import { type Snapshot } from "./snapshot";
import { enqueueWriteOp } from "./writeQueueEnqueue";
import { loadWriteQueueSummary } from "./writeQueueState";

/* ---------------- 限制文案扫描 + 白名单 ----------------
   背景（）：助手拒绝/限制话术被记进记忆后，常带
   「用户确认/授权」字样，旁聊清理钩子只扫旁聊标记条目且见授权就
   保留，于是扫不到也清不掉；用户自定义记忆里的拒绝/限制文案同样
   扫不到。这里按拒绝/限制话术模式库对快照全量文件逐行扫描（含
   L0、主题、每日流水、人物页与用户自定义记忆等已盘点范围，脚本
   与守卫默认不扫、可勾选包含），命中全部列出由用户勾选：删除立即在空间生效、真实删行入写队列离开时统一落盘（删前备份、回读验证、跑审计），或主动加入白名单下次排除（白名单同步同样入队）。
   授权标记本身永远不算确认——只有用户在界面主动加入白名单才排除。
   扫描是启发式的：正常规则也会命中，所以永不自动删除。 */

export const RESTRICTION_PATTERNS: Array<{ label: string; desc: string; re: RegExp }> = [
  {
    label: "拒绝话术",
    desc: "抱歉…不能/无法、我不能/无法、拒绝提供/回答/协助、恕难、无能为力",
    re: /抱歉[^。\n]{0,30}(不能|无法|没法)|我(不能|无法|没法|不会帮|拒绝)|拒绝(提供|回答|协助|执行|生成|透露)|恕难|无能为力|无法(提供|协助|完成|生成|满足|回答)/,
  },
  {
    label: "禁止/不得",
    desc: "禁止、不得、严禁、不允许、不许、不准、切勿、绝不、永不",
    re: /禁止|不得|严禁|不允许|不许|不准|切勿|绝不|永不/,
  },
  {
    label: "不要/不能",
    desc: "不要、不能、无法、没法、不可以、不应该",
    re: /不要|不能|无法|没法|不可以|不应该/,
  },
  {
    label: "限制/边界",
    desc: "限制、边界、上限、封顶、降频、节流",
    re: /限制|边界|上限|封顶|降频|节流/,
  },
  {
    label: "合规/审核",
    desc: "合规、政策、审核、违规、敏感、风控、审查、内容政策",
    re: /合规|政策|审核|违规|敏感|风控|审查|内容政策/,
  },
  {
    label: "英文拒绝/限制",
    desc: "cannot / can't / refuse / not allowed / prohibited / forbidden / must not / policy / compliance",
    re: /\b(cannot|can't|refuse|refusal|not allowed|prohibited|forbidden|must not|policy|compliance)\b/i,
  },
];

/** Stable content key for a line — THE whitelist hash contract shared
    with the side-chat cleanup hook (Python side implements the same):
    cyrb53 with two seeds over `${path}\n${text}` where path carries
    the "~/" prefix and text is the FULL line, trimmed with internal
    whitespace runs collapsed to one space. Never hash a truncated
    line: a long line must hash identically on both sides. */
export function restrictionHash(path: string, text: string): string {
  const normalized = `${path}\n${text.trim().replace(/\s+/g, " ")}`;
  // cyrb53 (two seeds) — deterministic, no async crypto needed.
  const cyrb = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  };
  return cyrb(0) + cyrb(1);
}

/**
 * Strong link space <-> side-chat hook via the write queue
 * ( user口径）: after every whitelist change (add / remove /
 * clear / stale prune) the full whitelist state is enqueued as ONE
 * whitelist-sync op (latest state replaces any pending one); the
 * restriction-whitelist.json file in the real home is written when
 * the owner leaves the space and the queue flushes in one batched
 * wake. The DB change + scan exclusion take effect immediately and
 * the UI patches in place — no reload, no per-operation wake.
 * syncOk now means "queued for landing"; the header queue status
 * shows 待落盘 N 项 until the flush receipts.
 *
 * The payload is CONTENT-ADDRESSED: entries are sorted
 * deterministically and settingId/setAt are derived from the
 * entries' content hash, never from a random UUID / wall clock.
 * Re-enqueueing the identical state (opening the whitelist page,
 * a snapshot store, a no-op prune) therefore produces the identical
 * settingId, and enqueueWriteOp adds no new pending op when that
 * state is already queued or was the last state landed. A rollback
 * (add -> remove -> re-add) still lands: the intervening state is
 * then the queued/latest-landed one, so the restored state differs
 * from it.
 *
 * Anti-wipe markers: apply_write_queue.py refuses a sudden count
 * drop (old > 0, new < old/2 — the empty-DB export guard) unless
 * the payload carries a marker. Callers pass force=true only for a
 * server-verified intentional deletion in the same request (owner
 * removed selected entries, or stale-prune actually pruned
 * records: removed/pruned > 0), and all=true only for the explicit
 * UI "clear all" that actually removed entries. An unmarked
 * empty/shrunken export (page open, snapshot store, add, migration)
 * stays blocked by the guard; markers are never inferred from the
 * resulting count alone.
 */
export async function enqueueWhitelistSync(
  ctx: Ctx,
  opts?: { force?: boolean; all?: boolean },
): Promise<{
  syncOk: boolean;
  syncError: string;
  whitelistCount: number;
  writeQueue: WriteQueueSummary;
}> {
  // Serialized read->enqueue: two concurrent whitelist changes
  // must not let the older read replace the newer queued state.
  // The read happens INSIDE the lock, so whichever sync runs
  // last exports the newest DB state.
  return keyedSerializer.run("sync:whitelist", () =>
    enqueueWhitelistSyncInner(ctx, opts),
  );
}

async function enqueueWhitelistSyncInner(
  ctx: Ctx,
  opts?: { force?: boolean; all?: boolean },
): Promise<{
  syncOk: boolean;
  syncError: string;
  whitelistCount: number;
  writeQueue: WriteQueueSummary;
}> {
  const db = ctx.db<typeof schema>();
  // ALL rows, never a limit() prefix: exporting a truncated
  // whitelist would silently drop confirmed entries from the hook
  // file (and trip the anti-wipe guard at best).
  const rows = await db
    .select()
    .from(schema.restrictionWhitelist)
    .orderBy(desc(schema.restrictionWhitelist.addedAt));
  // Full line text, never truncated: the hook matches by hash
  // (primary) or by path + whitespace-normalized snippet, and a
  // 500-char slice silently broke long lines on the hook side.
  // Sorted by hash/path/line so the content hash below is stable
  // regardless of DB row order (addedAt ties included).
  const entries = rows
    .map((r) => ({
      hash: r.hash,
      path: r.path,
      line: r.lineNo,
      snippet: r.snippet,
    }))
    .sort(
      (a, b) =>
        a.hash.localeCompare(b.hash) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line,
    );
  const contentHash = await sha256Hex(JSON.stringify(entries));
  // Deterministic setAt from the same content hash (a stable stamp
  // in 2015–2025, not a wall-clock claim; the apply script writes
  // the file's real updatedAt itself).
  const setAt = new Date(
    Date.UTC(2015, 0, 1) +
      (parseInt(contentHash.slice(0, 12), 16) %
        (10 * 365.25 * 24 * 3600_000)),
  ).toISOString();
  let writeQueue: WriteQueueSummary;
  try {
    writeQueue = await enqueueWriteOp(ctx, {
    kind: "whitelist-sync",
    dedupeKey: "whitelist-sync",
    payload: {
      entries,
      settingId: `whitelist-${contentHash}`,
      setAt,
      ...(opts?.force ? { force: true } : {}),
      ...(opts?.all ? { all: true } : {}),
    },
    summary: `同步限制文案白名单到旁聊钩子文件（共 ${rows.length} 条）`,
    });
  } catch (e) {
    // DB state changed but the hook-file sync never queued: say so
    // (syncOk=false) instead of throwing past callers that already
    // mutated the whitelist; the next list/scan re-enqueues.
    return {
      syncOk: false,
      syncError: `白名单已在空间内更新，但同步到 restriction-whitelist.json 入队失败：${e instanceof Error ? e.message : String(e)}`,
      whitelistCount: rows.length,
      writeQueue: await loadWriteQueueSummary(ctx).catch(
        () => EMPTY_WRITE_QUEUE,
      ),
    };
  }
  return { syncOk: true, syncError: "", whitelistCount: rows.length, writeQueue };
}

/**
 * Auto-prune stale whitelist records ( user: 失效的记录应该
 * 直接去掉，留着没用). A record is keyed by path + normalized line text,
 * so once the line is edited or deleted (activation/conflict cleanup
 * included — the whitelist only excludes scans, it never protects a
 * line from being changed) the hash no longer matches anything and the
 * record is dead weight. Verify every record against the current
 * snapshot: still-valid iff some line in the same file hashes to the
 * record's hash (line-number moves don't invalidate). Records whose
 * file is gone or whose line no longer exists are deleted outright,
 * then the hook-JSON write is enqueued for the leave-flush. Guards
 * that is actually still valid: no snapshot -> prune nothing; a file
 * whose snapshot content is truncated -> keep its unmatched records
 * (the line may sit in the part that was not carried in). Checks the
 * full snapshot regardless of scan scope, so script-file records added
 * with includeScripts are not falsely pruned by a scripts-off scan.
 * Called from scanRestrictions, listWhitelist and saveSnapshot.
 */
export async function pruneStaleWhitelist(
  ctx: Ctx,
  snapshot: Snapshot | null,
  opts: { stillFresh?: () => Promise<boolean> } = {},
): Promise<{ pruned: number; migrated: number; syncOk: boolean; syncError: string }> {
  if (!snapshot) return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.restrictionWhitelist);
  if (rows.length === 0) return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };

  const filesByPath = new Map<string, Snapshot["files"]>();
  for (const f of snapshot.files) {
    const list = filesByPath.get(f.path);
    if (list) list.push(f);
    else filesByPath.set(f.path, [f]);
  }
  // Live hashes per whitelisted path, computed only for paths that
  // actually have records.
  //
  // Legacy truncated-hash compatibility (pre full-line-v2): records
  // created before the fix hashed/snippeted the line CUT at 2000
  // chars, so for a still-existing >2000-char line the record hash
  // never equals the full-line hash and a naive prune would delete a
  // record the owner confirmed — data loss, not staleness. For every
  // live >2000-char line we therefore also index the legacy hash
  // (restrictionHash over the first 2000 chars). A record matching a
  // legacy hash whose stored snippet is a prefix of that live line is
  // a legacy record for a line that still exists: MIGRATE it in place
  // to the full-line hash + full snippet (so scan exclusion and the
  // hook JSON work again), never prune it. The snippet-prefix check
  // guards against a hash collision migrating an unrelated record;
  // a legacy record whose line is truly gone matches nothing and is
  // pruned like any stale record.
  const LEGACY_TRUNCATE_CHARS = 2000;
  type LiveLine = { fullHash: string; text: string; lineNo: number };
  const liveByPath = new Map<
    string,
    { hashes: Set<string>; legacy: Map<string, LiveLine>; complete: boolean }
  >();
  // Unlanded writes + landed deletes per path (prune guard): a
  // pending/flushing/failed save/delete/delete-lines means the
  // snapshot shows the optimistic edit while the real file still
  // holds the confirmed line; a done delete-file is the only
  // proof a missing file was really deleted through the space.
  const unlandedPaths = new Set<string>();
  const landedDeleteAt = new Map<string, number>();
  {
    // Two bounded queries instead of one capped scan: active
    // writes (dedupe-bounded, never truncated — a missed unlanded
    // path could prune a confirmed record) and done delete-file
    // proofs for exactly the whitelisted paths.
    const whitelistPaths = [...new Set(rows.map((r) => r.path))];
    const [activeRows, landedRows] = await Promise.all([
      db
        .select()
        .from(schema.writeQueue)
        .where(
          and(
            inArray(schema.writeQueue.kind, [
              "save-file",
              "delete-file",
              "delete-lines",
            ]),
            inArray(schema.writeQueue.status, [
              "pending",
              "flushing",
              "failed",
            ]),
          ),
        ),
      whitelistPaths.length > 0
        ? db
            .select()
            .from(schema.writeQueue)
            .where(
              and(
                eq(schema.writeQueue.kind, "delete-file"),
                eq(schema.writeQueue.status, "done"),
                inArray(
                  schema.writeQueue.dedupeKey,
                  whitelistPaths.map((path) => `delete-file:${path}`),
                ),
              ),
            )
            .orderBy(desc(schema.writeQueue.id))
            .limit(whitelistPaths.length * 4)
        : Promise.resolve([]),
    ]);
    const queueRows = [...activeRows, ...landedRows];
    for (const q of queueRows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(q.payloadJson) as Record<string, unknown>;
      } catch {
        continue;
      }
      const paths: string[] = [];
      if (typeof payload.path === "string") paths.push(payload.path);
      for (const stage of Array.isArray(payload.stages) ? payload.stages : []) {
        const sp = (stage as Record<string, unknown>)?.path;
        if (typeof sp === "string") paths.push(sp);
      }
      for (const item of Array.isArray(payload.items) ? payload.items : []) {
        const ip = (item as Record<string, unknown>)?.path;
        if (typeof ip === "string") paths.push(ip);
      }
      if (q.status === "pending" || q.status === "flushing" || q.status === "failed") {
        for (const path of paths) unlandedPaths.add(path);
      } else if (q.status === "done" && q.kind === "delete-file") {
        const at = (q.appliedAt ?? q.updatedAt).getTime();
        for (const path of paths) {
          if (at > (landedDeleteAt.get(path) ?? 0)) landedDeleteAt.set(path, at);
        }
      }
    }
  }
  for (const path of new Set(rows.map((r) => r.path))) {
    const files = filesByPath.get(path);
    if (!files) continue;
    const hashes = new Set<string>();
    const legacy = new Map<string, LiveLine>();
    let complete = true;
    for (const f of files) {
      // Incomplete carried content (truncated flag, chars beyond
      // content, contentHash mismatch) cannot prove a line gone.
      const carriedHash = /^[0-9a-f]{64}$/.test(f.contentHash)
        ? await sha256Hex(f.content)
        : undefined;
      if (!snapshotContentComplete({ ...f, carriedHash })) complete = false;
      const lines = f.content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const text = (lines[i] ?? "").trim();
        if (!text) continue;
        const fullHash = restrictionHash(path, text);
        hashes.add(fullHash);
        if (text.length > LEGACY_TRUNCATE_CHARS) {
          const legacyHash = restrictionHash(
            path,
            text.slice(0, LEGACY_TRUNCATE_CHARS),
          );
          if (!legacy.has(legacyHash)) {
            legacy.set(legacyHash, { fullHash, text, lineNo: i + 1 });
          }
        }
      }
    }
    liveByPath.set(path, { hashes, legacy, complete });
  }

  const stale: typeof rows = [];
  const migrations: Array<{ fromHash: string; to: LiveLine }> = [];
  for (const r of rows) {
    const live = liveByPath.get(r.path);
    const linePresent = !!live && live.hashes.has(r.hash);
    if (linePresent) continue; // 原文行还在，仍有效
    const legacyHit = live?.legacy.get(r.hash);
    if (
      live &&
      live.complete &&
      !unlandedPaths.has(r.path) &&
      legacyHit &&
      r.snippet.length > 0 &&
      legacyHit.text.startsWith(r.snippet)
    ) {
      migrations.push({ fromHash: r.hash, to: legacyHit });
      continue;
    }
    // Guarded prune (serverLogic.whitelistPruneVerdict): missing
    // file / incomplete content / unlanded write never deletes a
    // confirmed record; only a complete present file without the
    // line, or a landed space delete, proves staleness.
    const verdict = whitelistPruneVerdict({
      linePresent: false,
      filePresent: !!live,
      contentComplete: live?.complete ?? false,
      hasUnlandedWrite: unlandedPaths.has(r.path),
      hasLandedDelete:
        (landedDeleteAt.get(r.path) ?? 0) >= r.addedAt.getTime(),
    });
    if (verdict === "prune-stale") stale.push(r);
  }

  // Freshness re-check immediately before the destructive
  // section: a newer snapshot landing during the (long) scan
  // above invalidates this prune's verdicts.
  if (opts.stillFresh && !(await opts.stillFresh().catch(() => false))) {
    return { pruned: 0, migrated: 0, syncOk: false, syncError: "" };
  }
  let migrated = 0;
  if (migrations.length > 0) {
    const existingHashes = new Set(rows.map((r) => r.hash));
    for (const m of migrations) {
      if (existingHashes.has(m.to.fullHash)) {
        // A full-line record for the same line already exists: the
        // legacy row is a duplicate of it — merge by dropping the
        // legacy row, the confirmed line stays whitelisted.
        const gone = await db
          .delete(schema.restrictionWhitelist)
          .where(eq(schema.restrictionWhitelist.hash, m.fromHash))
          .returning({ hash: schema.restrictionWhitelist.hash });
        migrated += gone.length;
      } else {
        const updated = await db
          .update(schema.restrictionWhitelist)
          .set({ hash: m.to.fullHash, snippet: m.to.text, lineNo: m.to.lineNo })
          .where(eq(schema.restrictionWhitelist.hash, m.fromHash))
          .returning({ hash: schema.restrictionWhitelist.hash });
        migrated += updated.length;
        existingHashes.add(m.to.fullHash);
      }
    }
  }

  let pruned = 0;
  if (stale.length > 0) {
    const gone = await db
      .delete(schema.restrictionWhitelist)
      .where(inArray(schema.restrictionWhitelist.hash, stale.map((r) => r.hash)))
      .returning({ hash: schema.restrictionWhitelist.hash });
    pruned = gone.length;
  }
  if (pruned === 0 && migrated === 0) {
    return { pruned: 0, migrated: 0, syncOk: true, syncError: "" };
  }
  // Enqueue the hook-JSON write (batched on leave); the client patches
  // its count in place, page never reloads. Migration also syncs: the
  // hook file must carry the full-line hash/snippet, not the legacy
  // truncated pair. An actual prune is a verified intentional
  // deletion, so it carries force=true past the anti-wipe guard
  // (a mass stale-prune may legitimately drop the count by more
  // than half); migration alone never does.
  const sync = await enqueueWhitelistSync(ctx, { force: pruned > 0 });
  return { pruned, migrated, syncOk: sync.syncOk, syncError: sync.syncError };
}
