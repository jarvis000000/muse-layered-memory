// domain/snapshotImport.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, desc, eq } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import { isReadonlyScriptPath } from "../pathPolicy";
import * as schema from "../schema";
import { snapshotFileContentComplete, snapshotSideEffectsFresh, fingerprintUpToDate, isOlderCapturedAt, isValidCapturedAt, planAuditMirrorRefresh, snapshotRefusalReport } from "../serverLogic";
import { loadEffectiveScopeEntries, setRefreshError, writeAuditMirrorCas } from "./db";
import { enqueuePendingMirror } from "./push";
import { pruneStaleWhitelist } from "./restrictions";
import { expireStaleRuns, failSpawnedRun } from "./runs";
import { BACKUP_DIR } from "./schemas";
import { bumpSnapshotVersion, casWriteSnapshot, fmtCapturedAt, loadSnapshot, loadSnapshotRow, type Snapshot, snapshotPushInstruction, validateSnapshotData } from "./snapshot";
import { applyPendingWriteOpsToSnapshot } from "./writeQueueFlush";

export async function startSnapshotRefresh(ctx: Ctx, reason: string, force = false) {
  const db = ctx.db<typeof schema>();
  // One collect-fallback at a time: a still-running refresh run (from
  // an earlier auto/manual attempt) is the fallback; never wake a
  // second collector for the same import failure.
  await expireStaleRuns(ctx);
  // Running refreshes only: a newest-5 all-statuses window let
  // finished refreshes bury a still-running one and dedupe
  // spawned a second collector.
  const running = await db
    .select()
    .from(schema.taskRuns)
    .where(
      and(
        eq(schema.taskRuns.kind, "refresh"),
        eq(schema.taskRuns.status, "running"),
      ),
    )
    .orderBy(desc(schema.taskRuns.id));
  const active = force
    ? (running.find((r) => r.input.includes("强制")) ?? running[0])
    : running[0];
  // A force recollect is NOT deduped away by a running non-force
  // refresh: the owner explicitly asked to bypass fingerprint
  // verdicts, and the running collect may settle for upToDate.
  // Only an already-running FORCE refresh satisfies it. The
  // collector flock serializes the actual collects.
  if (active && (!force || active.input.includes("强制"))) {
    return { ok: true, runId: active.id, deduped: true };
  }
  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const [run] = await db
    .insert(schema.taskRuns)
    .values({ kind: "refresh", sessionId, input: reason, status: "running", token })
    .returning();
  if (!run) return { ok: false, runId: 0, deduped: false };
  const message = [
    "用户在「记忆管理」空间里要求同步记忆快照。空间运行时读不到用户 home 里的记忆文件，需要你把真实数据推送进空间。",
    snapshotPushInstruction(token, run.id, sessionId, force),
    `推送成功后通过 saveTaskResult 写回结果（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写清盘点文件总数与分类数（确认 L0 含 ~/workspace/system/system_prompt.md）、MEMORY.md 字数、主题/每日流水/人物页数量、审计结果、五个钩子的状态（旁聊清理/架构审计/快照采集（每小时）/每日更新检查上次正式扫描、待推送检查上次唤醒）），不要给用户发聊天消息。`,
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1：只同步文件清单、内容与钩子记录，不复述被清理内容。",
  ].join("\n");
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    result = await ctx.agent.spawnTask(message, {
      expectsAction: "saveTaskResult",
      dedupeKey: `memory-refresh-${run.id}`,
    });
  } catch (e) {
    // spawnTask throwing is a failed wake, not a running task.
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) await failSpawnedRun(ctx, run.id, token, result.error);
  return { ok: result.ok, runId: run.id, deduped: false };
}

/**
 * Persist a validated snapshot + derived summary, prune stale whitelist
 * records and enqueue the pending-push mirror write. Shared by
 * saveSnapshot (agent push) and the zero-AI incremental import of the
 * script-collected snapshot file. Still-queued optimistic writes are
 * re-applied on top so an AI edit's snapshot never reverts the owner's
 * not-yet-landed edits in the UI, and the external snapshot version is
 * bumped so an open page hot-merges the change in place.
 */
export async function storeSnapshot(
  ctx: Ctx,
  parsed: Snapshot,
): Promise<{
  summary: string;
  prunedWhitelist: number;
  stored: boolean;
  /** The snapshot that stands when stored=false (refused rollback):
   * callers report THESE, never the refused collect's values. */
  existingCapturedAt: string;
  existingTotalFiles: number;
}> {
  // Defence in depth: both callers validate first, but a snapshot
  // whose capturedAt cannot be ordered must never be stored.
  if (!isValidCapturedAt(parsed.capturedAt)) {
    throw new Error(
      `快照 capturedAt 不可解析或在未来（${parsed.capturedAt.slice(0, 80)}），已拒绝保存。`,
    );
  }
  // Hot-update rule ( owner feedback): storing a snapshot
  // NEVER broadcasts a global invalidation. A connected page must not
  // reload/refetch just because files changed; it notices the external
  // snapshot version via the lightweight poll and patches data in place
  // without touching route, scroll, search or edit state.
  const db = ctx.db<typeof schema>();
  // CAS write with one retry (3.9): if a concurrent optimistic edit or
  // snapshot store landed first, re-apply the queued ops on top of the
  // incoming snapshot and write against the fresh row instead of
  // clobbering it blindly.
  // Pristine incoming snapshot: the overlay mutates its target,
  // so each CAS attempt must overlay a FRESH clone. Re-overlaying
  // the same object on retry applied delete-lines twice (the
  // second pass matched the next identical line and deleted it
  // too) and compounded every other optimistic edit.
  const pristine = JSON.parse(JSON.stringify(parsed)) as Snapshot;
  let storedCandidate: Snapshot | null = null;
  for (let attempt = 0; attempt < 2 && !storedCandidate; attempt++) {
    const row = await loadSnapshotRow(ctx);
    // Rollback guard, judged against the FRESHEST row on every
    // attempt (not the caller's import-start read): a strictly
    // older collect/push — stale agent push, or a concurrent newer
    // store that landed after this import began — must never
    // overwrite the newer stored snapshot. Equal capturedAt still
    // stores (force re-import refreshes the audit slice); an
    // unparseable stored value heals. Skipping leaves snapshot,
    // mirror, version and whitelist untouched.
    if (row?.snapshot && isOlderCapturedAt(parsed.capturedAt, row.snapshot.capturedAt)) {
      const refusal = snapshotRefusalReport(row.snapshot);
      return {
        summary: `快照采集于 ${fmtCapturedAt(parsed.capturedAt)}（Asia/Shanghai），旧于已存快照 ${fmtCapturedAt(row.snapshot.capturedAt)}（Asia/Shanghai），未回退导入。`,
        prunedWhitelist: 0,
        stored: false,
        existingCapturedAt: refusal.capturedAt,
        existingTotalFiles: refusal.totalFiles,
      };
    }
    const candidate = JSON.parse(JSON.stringify(pristine)) as Snapshot;
    await applyPendingWriteOpsToSnapshot(ctx, candidate);
    if (
      await casWriteSnapshot(ctx, row ? row.stateJson : null, candidate)
    ) {
      storedCandidate = candidate;
    }
  }
  if (!storedCandidate) {
    throw new Error("快照写入冲突：并发写入后重试仍未成功，请重新同步。");
  }
  const stored = storedCandidate;
  // Freshness guard for every side effect below: a newer
  // snapshot may land while this store's side effects run, and
  // the older store must not prune the whitelist, overwrite
  // meta, bump/mirror, or clear the newer refresh error against
  // its stale view. Re-checked before each effect (and inside
  // the prune, before its deletes).
  const sideEffectsFresh = async (): Promise<boolean> => {
    const [standing] = await db
      .select({ capturedAt: schema.memorySnapshot.capturedAt })
      .from(schema.memorySnapshot)
      .where(eq(schema.memorySnapshot.id, 1));
    return snapshotSideEffectsFresh(
      standing?.capturedAt ?? null,
      stored.capturedAt,
    );
  };
  // Snapshot is CAS-stored from here: side-effect failures
  // (whitelist prune, meta, version bump, mirror enqueue) must
  // not report the store as failed — callers would retry/reject
  // a snapshot that stands. Each is best-effort; the next
  // store/open re-runs them.
  const prune = (await sideEffectsFresh().catch(() => false))
    ? await pruneStaleWhitelist(ctx, stored, {
        stillFresh: sideEffectsFresh,
      }).catch(() => ({
        pruned: 0,
        migrated: 0,
        syncOk: false,
        syncError: "",
      }))
    : { pruned: 0, migrated: 0, syncOk: false, syncError: "" };
  const summary = `MEMORY.md ${stored.memoryChars} 字 · 盘点文件 ${stored.files.length} 个 · 分类 ${stored.groupOrder.length} 类 · 主题 ${stored.topicCount} · 每日流水 ${stored.dailyCount} · 人物 ${stored.peopleCount} · 记忆备份 ${stored.backups.length} 个 · 审计${stored.auditWarnings.length > 0 ? `告警 ${stored.auditWarnings.length}${stored.auditDegradedReasons.length > 0 ? "，验证不完整（降级）" : ""}` : stored.auditOk === true && stored.auditDegradedReasons.length === 0 ? "干净告警 0" : stored.auditDegradedReasons.length > 0 ? "验证不完整（降级），告警 0" : stored.auditOk === false ? "未通过，告警 0" : "未知"} · ${stored.hooks.map((h) => `${h.name}上次正式扫描 ${h.lastFormalAt || "无"}`).join("；")}${prune.pruned > 0 ? ` · 已清理失效白名单 ${prune.pruned} 条（白名单同步已入写队列，离开空间时统一落盘）` : ""} · 快照采集于 ${fmtCapturedAt(stored.capturedAt)}（Asia/Shanghai）`;
  if (await sideEffectsFresh().catch(() => false)) {
    await db
      .insert(schema.meta)
      .values({ id: 1, snapshot: summary, refreshedAt: stored.capturedAt })
      .onConflictDoUpdate({ target: schema.meta.id, set: { snapshot: summary, refreshedAt: stored.capturedAt } })
      .catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await bumpSnapshotVersion(ctx, stored.capturedAt).catch(() => undefined);
  }
  // Mirror the audit slice into app_state so the lightweight getRuns
  // poll can patch the header badge without parsing the full snapshot:
  // a fixed warning must disappear as soon as the newest collect
  // lands, not linger as stale-snapshot residue.
  if (await sideEffectsFresh().catch(() => false)) {
    await writeAuditMirrorCas(ctx, {
      auditOk: stored.auditOk, auditWarnings: stored.auditWarnings, auditDegradedReasons: stored.auditDegradedReasons,
      capturedAt: stored.capturedAt,
    }).catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await setRefreshError(ctx, "").catch(() => undefined);
  }
  if (await sideEffectsFresh().catch(() => false)) {
    await enqueuePendingMirror(ctx).catch(() => undefined);
  }
  return {
    summary,
    prunedWhitelist: prune.pruned,
    stored: true,
    existingCapturedAt: stored.capturedAt,
    existingTotalFiles: stored.files.length,
  };
}

/**
 * Zero-AI incremental import of the snapshot file the pure-script
 * memory-snapshot-daily hook collects every hour (only its
 * backup/log maintenance runs once daily after 02:20
 * Asia/Shanghai, UTC+8)
 * (~/workspace/memory-tools/memory-snapshot.json). Only files/backups
 * whose contentHash changed cross the privileged channel with content;
 * unchanged ones keep the content already stored. Returns ok=false
 * (never throws) when the privileged channel cannot reach the file —
 * callers then fall back to the agent-collect path for manual sync.
 */
export async function importCollectedSnapshot(
  ctx: Ctx,
  opts: { force?: boolean } = {},
): Promise<{ ok: boolean; unchanged: boolean; upToDate: boolean; changedFiles: number; totalFiles: number; capturedAt: string; summary: string; error: string }> {
  const fail = (error: string) => ({ ok: false, unchanged: false, upToDate: false, changedFiles: 0, totalFiles: 0, capturedAt: "", summary: "", error });
  try {
    const stored = await loadSnapshot(ctx);
    // The privileged side validates collected paths before they cross
    // the channel and cannot read app_state, so the effective scope
    // travels with the request; the same list validates the merged
    // candidate below. Custom-added .md paths pass both layers.
    const scopeEntries = await loadEffectiveScopeEntries(ctx);
    const result = await ctx.executePrivileged(Contracts.readCollectedSnapshot, {
      scopeEntries,
      // force re-imports bypassing both verdicts: no sinceCapturedAt
      // (privileged unchanged early-return) and no fingerprint
      // upToDate below, so the newest collect's audit slice always
      // lands in the stored snapshot + audit_state mirror.
      sinceCapturedAt: opts.force ? "" : (stored?.capturedAt ?? ""),
      knownHashes: (stored?.files ?? [])
        .filter((f) => f.contentHash)
        .slice(0, 2000)
        .map((f) => ({
          path: f.path,
          hash: f.contentHash,
          // Completeness of the stored copy: hash equality alone
          // must not suppress re-transfer when the stored content
          // is budget-omitted/empty (backfill would produce an
          // empty "complete" file).
          hasContent: snapshotFileContentComplete(f),
        })),
      knownBackups: (stored?.backups ?? []).slice(0, 1000).map((b) => ({
        name: b.name,
        hash: b.contentHash ?? "",
        hasContent: Boolean(b.content),
      })),
    });
    if (!result.ok) return fail(result.error || "导入脚本采集快照失败。");
    // Response caps (2.5), enforced again on this side of the channel.
    if (result.files.length > 2000 || result.backups.length > 1000) {
      return fail(
        `脚本采集快照条目过多（文件 ${result.files.length}、备份 ${result.backups.length}），已拒绝导入。`,
      );
    }
    const responseChars =
      result.files.reduce((sum, f) => sum + f.content.length, 0) +
      result.backups.reduce((sum, b) => sum + b.content.length, 0);
    if (responseChars > 8_000_000) {
      return fail("脚本采集快照变化内容过大，已拒绝导入。");
    }
    // Fingerprint verdict (never capturedAt age): the collected
    // snapshot's content fingerprint equals the stored snapshot's
    // means memory has not changed since — already latest, import
    // nothing, however old the collect is. Legacy snapshots without
    // a fingerprint never count as equal.
    // Audit slice follows the newest collect even when the file
    // fingerprint is unchanged (drift/audit can move without any
    // inventoried file changing): refresh the mirror getRuns polls,
    // never regressing it to an older collect.
    const refreshAuditMirror = async () => {
      if (!stored) return;
      // Hook records ride along too: logs are excluded from the
      // fingerprint, so a fingerprint-equal short-circuit must still
      // refresh stored hooks or 上次正式扫描 freezes at the old value.
      // Every attempt re-reads the LATEST row and plans against its
      // parsed content, so the CAS baseline (row.stateJson), the
      // merged content, and the notOlder comparison all describe the
      // same snapshot — merging onto `stored` (read before the
      // privileged collect) under a fresh row's CAS baseline would
      // silently clobber any concurrent store/edit in between.
      for (let attempt = 0; attempt < 2; attempt++) {
        const row = await loadSnapshotRow(ctx);
        if (!row?.snapshot) return;
        const plan = planAuditMirrorRefresh(row.snapshot, result);
        // Older than the newest stored snapshot, or an untruncatable
        // over-cap capturedAt: leave mirror and snapshot at the
        // latest slice instead of regressing / persisting illegal data.
        if (plan.action !== "apply") return;
        if (plan.merged) {
          // Over-cap text/list fields were truncated by the planner;
          // anything still schema-illegal rejects the whole refresh
          // (no snapshot write, no mirror write) rather than landing
          // a snapshot the next load would refuse.
          const validated = validateSnapshotData(
            plan.merged,
            await loadEffectiveScopeEntries(ctx),
          );
          if (!validated.ok) return;
          if (!(await casWriteSnapshot(ctx, row.stateJson, validated.snapshot))) {
            continue; // lost race: re-plan against the newest row
          }
          await writeAuditMirrorCas(ctx, plan.mirror);
          await bumpSnapshotVersion(ctx, result.capturedAt);
          return;
        }
        await writeAuditMirrorCas(ctx, plan.mirror);
        return;
      }
      // CAS lost twice: the concurrent writer's snapshot + mirror
      // stand; the next open/sync re-refreshes from the newest collect.
    };
    // A changed entry (incl. re-transfer of a stored-incomplete
    // file whose hash never moved) defeats the fingerprint
    // verdict: fingerprint equality describes the collect, not
    // the completeness of what we already store.
    const hasChangedEntries =
      result.files.some((f) => f.changed) ||
      result.backups.some((b) => b.changed);
    if (
      !hasChangedEntries &&
      fingerprintUpToDate(result.fingerprint, stored?.fingerprint, !!opts.force) &&
      stored
    ) {
      await refreshAuditMirror();
      return { ok: true, unchanged: true, upToDate: true, changedFiles: 0, totalFiles: stored.files.length, capturedAt: result.capturedAt, summary: "当前已是最新（指纹一致），无需同步。", error: "" };
    }
    if (result.unchanged) {
      await refreshAuditMirror();
      return { ok: true, unchanged: true, upToDate: false, changedFiles: 0, totalFiles: stored?.files.length ?? 0, capturedAt: result.capturedAt, summary: `快照已是最新（脚本采集于 ${fmtCapturedAt(result.capturedAt)} Asia/Shanghai），无变化文件需导入。`, error: "" };
    }
    if (opts.force && stored) {
      // Forced re-import must not regress the stored snapshot to an
      // older collect (agent may have pushed newer since): skip the
      // store, the wake-recollect that always follows force refreshes
      // from disk instead.
      if (isOlderCapturedAt(result.capturedAt, stored.capturedAt)) {
        return { ok: true, unchanged: true, upToDate: false, changedFiles: 0, totalFiles: stored.files.length, capturedAt: result.capturedAt, summary: "脚本采集快照旧于已存快照，未回退导入；强制重采将从磁盘刷新。", error: "" };
      }
    }
    const oldFiles = new Map((stored?.files ?? []).map((f) => [f.path, f]));
    const oldBackups = new Map((stored?.backups ?? []).map((b) => [b.name, b]));
    let changedFiles = 0;
    const candidate = {
      files: result.files.map((f) => {
        if (f.changed) changedFiles += 1;
        return {
          path: f.path, group: f.group, scene: f.scene, sizeBytes: f.sizeBytes,
          chars: f.chars, modifiedAt: f.modifiedAt,
          readonly: f.readonly || isReadonlyScriptPath(f.path),
          truncated: f.truncated, contentHash: f.contentHash,
          // Truncated (metadata-only config/hook/cron, >cap, budget-
          // omitted) never backfills the previously stored full text:
          // the narrowing exists so that content stops riding into the
          // space, and an unchanged hash must not resurrect it.
          content: f.changed
            ? f.content
            : f.truncated
              ? ""
              : (() => {
                  const old = oldFiles.get(f.path);
                  // Backfill only a provably complete stored copy
                  // of the same bytes; an incomplete stored copy
                  // stays empty and validateSnapshotData marks
                  // the candidate truncated (never editable).
                  return old &&
                    snapshotFileContentComplete(old) &&
                    old.contentHash === f.contentHash
                    ? old.content
                    : "";
                })(),
        };
      }),
      groupOrder: result.groupOrder,
      memoryChars: result.memoryChars,
      topicCount: result.topicCount,
      dailyCount: result.dailyCount,
      peopleCount: result.peopleCount,
      auditOk: result.auditOk,
      auditOutput: result.auditOutput,
      auditWarnings: result.auditWarnings,
      auditDegradedReasons: result.auditDegradedReasons,
      hooks: result.hooks,
      backups: result.backups.map((b) => ({
        name: b.name, sizeBytes: b.sizeBytes, modifiedAt: b.modifiedAt,
        sourcePath: b.sourcePath, truncated: b.truncated,
        contentHash: b.contentHash,
        // Backfill stored content only when the hash proves it is
        // the same backup bytes; a changed same-name backup with
        // omitted content stays empty, never resurrects old text.
        content: b.changed
          ? b.content
          : b.truncated
            ? ""
            : oldBackups.get(b.name)?.contentHash &&
                oldBackups.get(b.name)?.contentHash === b.contentHash
              ? (oldBackups.get(b.name)?.content ?? "")
              : "",
      })),
      backupDir: result.backupDir || BACKUP_DIR,
      capturedAt: result.capturedAt,
      fingerprint: result.fingerprint,
    };
    const validated = validateSnapshotData(candidate, scopeEntries);
    if (!validated.ok) {
      return fail(`脚本采集快照校验失败，已拒绝导入：${validated.error}`);
    }
    const dropped = validated.dropped + (result.droppedEntries ?? 0);
    const {
      summary,
      stored: storedSnapshot,
      existingCapturedAt,
      existingTotalFiles,
    } = await storeSnapshot(ctx, validated.snapshot);
    if (!storedSnapshot) {
      // A newer snapshot landed while this import was in flight;
      // storeSnapshot refused the rollback. Report unchanged with
      // the STANDING snapshot's capturedAt/file count (from the
      // freshest row storeSnapshot judged against), never the
      // refused collect's time or the import-start read.
      return {
        ok: true, unchanged: true, upToDate: false, changedFiles: 0,
        totalFiles: existingTotalFiles,
        capturedAt: existingCapturedAt, summary, error: "",
      };
    }
    return {
      ok: true, unchanged: false, upToDate: false, changedFiles,
      totalFiles: validated.snapshot.files.length, capturedAt: result.capturedAt,
      summary: `${opts.force ? "已强制重新导入脚本采集快照（绕过指纹判定，审计状态已刷新）" : "已增量导入脚本采集快照"}（每小时采集，采集于 ${fmtCapturedAt(result.capturedAt)} Asia/Shanghai，${validated.snapshot.files.length} 个文件中 ${changedFiles} 个变化、其余未传内容，零 AI${dropped > 0 ? `；${dropped} 个已不在盘点范围的条目已过滤（不整份拒绝）` : ""}）。${summary}`,
      error: "",
    };
  } catch (e) {
    return fail(`导入脚本采集快照失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
