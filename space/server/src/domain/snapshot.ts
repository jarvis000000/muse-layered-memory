// domain/snapshot.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { z, type Ctx } from "@hatch/space-sdk";
import { and, eq, sql } from "drizzle-orm";
import { isReadonlyScriptPath, partitionSnapshotEntries, type EffectiveScopeEntry } from "../pathPolicy";
import * as schema from "../schema";
import { AUDIT_SLICE_CAPS, duplicateSnapshotKey, snapshotFileContentComplete, codePointLength, isValidCapturedAt, parseCapturedAtMs, shouldPublishSnapshotVersion } from "../serverLogic";
import { appStateCasSet, appStateGet, loadEffectiveScopeEntries } from "./db";
import { BACKUP_DIR, backupOut, fileOut, hookOut } from "./schemas";

/** Snapshot schema (structural). Path inventory is NOT enforced
    here: validateSnapshotData filters out-of-inventory entries
    instead of rejecting the whole snapshot, so deleting a custom
    盘点 entry (or a stale collector file) can never invalidate
    everything else. Structural damage still rejects. */
function makeSnapshotSchema() {
  return z.object({
  files: z
    .array(
      fileOut.extend({
        path: z.string().min(1).max(300),
        content: z.string().max(1_000_000),
      }),
    )
    .min(1)
    .max(2000),
  groupOrder: z.array(z.string()).max(80),
  memoryChars: z.number().int().min(1),
  topicCount: z.number().int().min(0),
  dailyCount: z.number().int().min(0),
  peopleCount: z.number().int().min(0),
  auditOk: z.boolean().nullable(),
  // Audit-slice caps shared with planAuditMirrorRefresh truncation
  // (serverLogic AUDIT_SLICE_CAPS) so a mirror refresh can never
  // merge a slice this schema would reject on the next load.
  auditOutput: z.string().max(AUDIT_SLICE_CAPS.auditOutputChars),
  auditWarnings: z
    .array(z.string().max(AUDIT_SLICE_CAPS.auditWarningChars))
    .max(AUDIT_SLICE_CAPS.auditWarnings),
  auditDegradedReasons: z
    .array(z.string().max(AUDIT_SLICE_CAPS.auditDegradedReasonChars))
    .max(AUDIT_SLICE_CAPS.auditDegradedReasons)
    .default([]),
  hooks: z
    .array(hookOut.omit({ desiredEnabled: true }))
    .max(AUDIT_SLICE_CAPS.hooks),
  // Older snapshots predate backup management; default keeps them valid
  // until the next sync pushes the real backup list.
  backups: z
    .array(backupOut.extend({ content: z.string().max(400_000) }))
    .max(1000)
    .default([]),
  backupDir: z.string().max(200).default(BACKUP_DIR),
  capturedAt: z.string().min(1).max(AUDIT_SLICE_CAPS.capturedAtChars),
  // Collector content fingerprint (path+contentHash+size set);
  // legacy snapshots predate it and default to "" (unknown, never
  // treated as fingerprint-equal).
  fingerprint: z.string().max(80).default(""),
  });
}

export type Snapshot = z.infer<ReturnType<typeof makeSnapshotSchema>>;

/** Parse + inventory-filter a snapshot candidate. Out-of-scope
    files/backups are dropped and counted (reported by callers,
    never silent); the snapshot is rejected only when it is
    structurally invalid or nothing inventoried remains. */
export function validateSnapshotData(
  data: unknown,
  scopeEntries: EffectiveScopeEntry[],
): { ok: true; snapshot: Snapshot; dropped: number } | { ok: false; error: string } {
  const parsed = makeSnapshotSchema().safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "格式错误",
    };
  }
  // The schema only bounds capturedAt length; an unparseable value
  // (agent push, merged candidate, or a stored row re-validated on
  // load) must not be treated as a snapshot instant — stored, it
  // poisons every later notOlder/rollback comparison. A legacy row
  // carrying one loads as no snapshot and heals on the next import
  // (same as an over-cap capturedAt already did).
  if (!isValidCapturedAt(parsed.data.capturedAt)) {
    return {
      ok: false,
      error: `快照 capturedAt 不可解析或在未来（${parsed.data.capturedAt.slice(0, 80)}）`,
    };
  }
  // Duplicate paths/names are rejected, never first/last-wins:
  // import maps and read-path scans disagreed on which copy
  // stood, so the same snapshot could display one file and
  // edit another.
  const dupFile = duplicateSnapshotKey(parsed.data.files.map((f) => f.path));
  if (dupFile) {
    return { ok: false, error: `快照含重复文件路径：${dupFile}` };
  }
  const dupBackup = duplicateSnapshotKey(
    parsed.data.backups.map((b) => b.name),
  );
  if (dupBackup) {
    return { ok: false, error: `快照含重复备份名：${dupBackup}` };
  }
  const part = partitionSnapshotEntries(
    parsed.data.files,
    parsed.data.backups,
    scopeEntries,
  );
  if (part.files.length === 0) {
    return { ok: false, error: "快照文件全部不在记忆管理范围内" };
  }
  parsed.data.files = part.files;
  parsed.data.backups = part.backups;
  for (const f of parsed.data.files) {
    if (isReadonlyScriptPath(f.path)) f.readonly = true;
    // Completeness invariant: a non-truncated file whose carried
    // content length disagrees with its declared chars is
    // incomplete (budget-omitted empty content with full
    // chars/hash was offered as an editable empty file). Mark
    // truncated — never editable — and the next incremental
    // import re-transfers it (known hasContent=false).
    if (!snapshotFileContentComplete(f)) f.truncated = true;
  }
  for (const b of parsed.data.backups) {
    // Same invariant for backups: non-empty backup with no
    // carried content is incomplete, never restorable-as-empty.
    if (!b.truncated && b.sizeBytes > 0 && b.content.length === 0) {
      b.truncated = true;
    }
  }
  return {
    ok: true,
    snapshot: parsed.data,
    dropped: part.droppedFiles.length + part.droppedBackups.length,
  };
}

export async function loadSnapshotRow(
  ctx: Ctx,
): Promise<{ snapshot: Snapshot | null; stateJson: string } | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.memorySnapshot)
    .where(eq(schema.memorySnapshot.id, 1));
  if (!row) return null;
  if (!row.stateJson) return { snapshot: null, stateJson: row.stateJson };
  try {
    // Re-validate against the CURRENT effective scope: a stored
    // snapshot carrying custom-added files must stay loadable, and
    // removedDefaults must not make it unloadable either.
    const scopeEntries = await loadEffectiveScopeEntries(ctx);
    const validated = validateSnapshotData(
      JSON.parse(row.stateJson),
      scopeEntries,
    );
    if (!validated.ok) return { snapshot: null, stateJson: row.stateJson };
    return { snapshot: validated.snapshot, stateJson: row.stateJson };
  } catch {
    return { snapshot: null, stateJson: row.stateJson };
  }
}

export async function loadSnapshot(ctx: Ctx): Promise<Snapshot | null> {
  return (await loadSnapshotRow(ctx))?.snapshot ?? null;
}

/**
 * Compare-and-swap write of the single snapshot row (3.9): the update
 * only lands if state_json still equals what the caller based its
 * read-modify-write on; on a lost race the caller retries once with a
 * fresh read instead of silently clobbering the concurrent write.
 * Returns false when the row changed underneath (or appeared).
 */
export async function casWriteSnapshot(
  ctx: Ctx,
  prevStateJson: string | null,
  snapshot: Snapshot,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const stateJson = JSON.stringify(snapshot);
  if (prevStateJson === null) {
    const inserted = await db
      .insert(schema.memorySnapshot)
      .values({
        id: 1,
        stateJson,
        capturedAt: snapshot.capturedAt,
        updatedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: schema.memorySnapshot.id });
    return inserted.length > 0;
  }
  const updated = await db
    .update(schema.memorySnapshot)
    .set({ stateJson, capturedAt: snapshot.capturedAt, updatedAt: new Date() })
    .where(
      and(
        eq(schema.memorySnapshot.id, 1),
        eq(schema.memorySnapshot.stateJson, prevStateJson),
      ),
    )
    .returning({ id: schema.memorySnapshot.id });
  return updated.length > 0;
}

/**
 * Optimistic read-modify-write of the stored snapshot with one retry
 * (3.9). `mutate` runs against a fresh snapshot on each attempt and
 * returns false to abort without writing (validation failure); its
 * captured result variables must be reset per attempt by the caller.
 * Returns "ok" | "aborted" | "conflict" | "missing".
 */
export async function updateSnapshotOptimistic(
  ctx: Ctx,
  mutate: (snapshot: Snapshot) => boolean,
): Promise<"ok" | "aborted" | "conflict" | "missing"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await loadSnapshotRow(ctx);
    if (!row?.snapshot) return "missing";
    if (!mutate(row.snapshot)) return "aborted";
    if (await casWriteSnapshot(ctx, row.stateJson, row.snapshot)) return "ok";
  }
  return "conflict";
}

export type SnapshotFile = Snapshot["files"][number];

/**
 * Enqueue-failure rollback for optimistic snapshot edits: restore
 * the pre-edit file entry, but only while the snapshot still
 * shows OUR optimistic state (content === optimisticContent, or
 * file absent when optimisticContent is null = delete). A
 * concurrent newer edit/store wins and is never clobbered.
 * prevFile null = the optimistic edit created the entry.
 */
export async function rollbackSnapshotFile(
  ctx: Ctx,
  path: string,
  prevFile: SnapshotFile | null,
  optimisticContent: string | null,
): Promise<void> {
  try {
    await updateSnapshotOptimistic(ctx, (snapshot) => {
      const idx = snapshot.files.findIndex((f) => f.path === path);
      const current = idx >= 0 ? snapshot.files[idx] : undefined;
      const stillOurs =
        optimisticContent === null
          ? !current
          : !!current && current.content === optimisticContent;
      if (!stillOurs) return false;
      if (prevFile === null) {
        snapshot.files = snapshot.files.filter((f) => f.path !== path);
        if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
      } else if (idx >= 0) {
        snapshot.files[idx] = prevFile;
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(prevFile.content);
      } else {
        snapshot.files.push(prevFile);
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(prevFile.content);
      }
      return true;
    });
  } catch {
    // Best-effort: the error response still reports the failure.
  }
}

export function snapshotAgeMs(capturedAt: string): number {
  const epoch = parseCapturedAtMs(capturedAt);
  return Number.isFinite(epoch) ? Date.now() - epoch : Number.POSITIVE_INFINITY;
}

/** Display form of a stored capturedAt: Asia/Shanghai (UTC+8). Storage
    and transport stay UTC ISO8601 with Z; only the page-facing string
    is converted. Unparseable values pass through unchanged. */
export function fmtCapturedAt(capturedAt: string): string {
  const epoch = parseCapturedAtMs(capturedAt);
  if (!Number.isFinite(epoch)) return capturedAt;
  return new Date(epoch).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// Primary deployed collector (slug-independent): the ts-spaces
// copy lives under the deployment's actual slug (e.g.
// ji-yi-guan-li), so never hard-code the canonical slug here.
const COLLECTOR =
  "~/workspace/memory-tools/collect_memory_snapshot.py";

const COLLECTED_SNAPSHOT = "~/workspace/memory-tools/memory-snapshot.json";

/* Token purpose binding for saveSnapshot: only runs whose dispatch
   actually asks for a snapshot push may use their callback token
   there — the wake kinds (organize/modify/search/audit/cleanup, via
   wakeMessage) and the collect-fallback refresh. Other running runs'
   tokens are for their own write-backs only and must not push a
   snapshot: writeback (its token doubles as the write-queue batch
   token), update-check (saveUpdateCheckResult only) and any legacy
   kind. The token itself is per-run unguessable; the kind allowlist
   plus the runId/sessionId the dispatch now passes bind it to that
   one run and purpose. */
export const SNAPSHOT_PUSH_KINDS = new Set([
  "organize",
  "modify",
  "search",
  "audit",
  "cleanup",
  "refresh",
]);

/** Fixed deploy direction for executable scripts, repeated in every
    dispatch prompt that could touch files (wake organize/audit/
    modify/cleanup, snapshot sync, main-chat update): deployed
    scripts only ever flow repo -> deployed; snapshot content,
    ts-spaces space copies and backups are display-only and must
    never be written back over ~/hooks/scripts or
    ~/workspace/memory-tools (that write-back of stale snapshot
    script content is the recurring drift root cause). */
const READONLY_DEPLOY_RULE =
  "【只读脚本部署方向】执行类脚本/工具文件（~/hooks/scripts/*.sh 含 -2 副本、~/workspace/memory-tools/*.py、ts-spaces 空间副本 tools、守卫、证据流水）只能从仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools 并 chmod 444 只读（repo→deployed，文件系统硬封堵；部署脚本 444、文件工具写必然失败，遇到只读/permission 报错不要 chmod 放宽、不要换路径绕写，保持失败回执）；禁止从空间快照内容、ts-spaces 空间副本或备份恢复/回写脚本，旧快照里的脚本内容仅供展示；审计报 deployed 与 repo 不一致（drift）时修复方向固定 repo→deployed，不要把部署版或快照版反向覆盖仓库，也不要用文件工具把快照里的旧脚本写回磁盘。【shell 红线】禁止用 shell 对部署脚本做任何写操作：不许 chmod/chown 放宽权限、不许 cp/mv/rm 覆盖或删除、不许重定向（>、>>、tee、sed -i）改写 ~/hooks/scripts/*.sh（含 -2）与 ~/workspace/memory-tools/*.py——444 不是让你绕的障碍，绕过它批量回写旧版正是 drift 反复的根源。drift 不需要你修：pending-push 钩子每分钟纯脚本自愈（repo→deployed 同步+chmod 444），你只需在回执/汇报里如实说明看到 drift、自愈钩子会处理，绝不亲自动手改脚本。";

export function snapshotPushInstruction(
  token: string,
  runId?: number,
  sessionId?: string,
  force = false,
): string {
  const binding =
    runId !== undefined && sessionId
      ? `、runId 传 ${runId}、sessionId 传 ${sessionId}（token 与本任务绑定，服务端校验三者一致）`
      : "";
  return [
    force
      ? `最后刷新空间快照（强制重新同步，绕过指纹判定）：用户已明确选择强制重采，禁止以指纹一致（upToDate）或 capturedAt 较新为由跳过——当场运行采集器真重采真实数据（与钩子共用采集锁防并发，锁文件 ~/workspace/memory-tools/.collect.lock）：flock -w 300 ~/workspace/memory-tools/.collect.lock python3 ${COLLECTOR} > ${COLLECTED_SNAPSHOT}.tmp 后原子 mv 覆盖 ${COLLECTED_SNAPSHOT}（chmod 600），再用新文件调用 saveSnapshot 推送（即使新指纹与已存快照一致也必须推送，刷新审计状态与采集时间；脚本读不到 ~/MEMORY.md 时会报错退出，不要推送空数据）。`
      : `最后刷新空间快照（指纹判定，不看时间）：脚本持续采集 ${COLLECTED_SNAPSHOT} 并内嵌内容指纹 fingerprint（采集器 --fingerprint 可算当前指纹）。本次唤醒只因脚本快照缺失/损坏/导入失败或任务本身要求刷新：当场运行采集器重采真实数据（与钩子共用采集锁防并发，锁文件 ~/workspace/memory-tools/.collect.lock）：flock -w 300 ~/workspace/memory-tools/.collect.lock python3 ${COLLECTOR} > ${COLLECTED_SNAPSHOT}.tmp 后原子 mv 覆盖 ${COLLECTED_SNAPSHOT}（chmod 600），再用新文件导入（脚本读不到 ~/MEMORY.md 时会报错退出，不要推送空数据）。不要按 capturedAt 年龄决定是否重采。`,
    `然后调用 saveSnapshot 动作，参数 stateBase64 传 {"$file": "<快照文件路径>"}、token 传 ${token}${binding}。服务端按 contentHash 增量合并：未变化文件保留已存内容；尚未落盘的写队列操作会叠加在快照上显示（不要重复执行队列里的写入），打开着的页面会原地热合并新快照、不刷新。`,
    "saveSnapshot 返回 ok=false 时不要声称刷新成功，在结果摘要里写明失败原因。",
    READONLY_DEPLOY_RULE,
  ].join("");
}

/** External snapshot version: bumped ONLY by storeSnapshot (agent push /
    script import), never by the owner's optimistic queued edits, so the
    open page can tell "AI edited files" apart from its own edits.
    The composed version lives in app_state (snapshot_version) so the
    getRuns hot path never loads/parses the full snapshot just to read
    capturedAt (2.6); the first call after upgrade backfills it once
    from the stored snapshot + counter. */
export async function snapshotVersionOf(ctx: Ctx): Promise<string> {
  // Backfill under CAS: a concurrent bumpSnapshotVersion landing
  // between the read and an unconditional set would be overwritten
  // by this older composed version. Lost race = re-read the winner.
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await appStateGet(ctx, "snapshot_version");
    if (stored) return stored;
    const [counter, snapshot] = await Promise.all([
      appStateGet(ctx, "snapshot_external_version"),
      loadSnapshot(ctx),
    ]);
    const version = `${snapshot?.capturedAt ?? ""}|${counter || "0"}`;
    if (await appStateCasSet(ctx, "snapshot_version", "", version)) {
      return version;
    }
  }
  return appStateGet(ctx, "snapshot_version");
}

export async function bumpSnapshotVersion(
  ctx: Ctx,
  capturedAt: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Atomic counter increment (no read-modify-write race), then publish
  // the composed version the poll path reads. Publishing is CAS-guarded
  // by counter: concurrent bumps assign counters atomically but publish
  // afterwards, so an older bump finishing last must not regress the
  // composed version. The published capturedAt is the STANDING
  // snapshot's (a bump for an older store finishing after a newer store
  // must not move the version's capturedAt backwards either).
  const [row] = await db
    .insert(schema.appState)
    .values({
      key: "snapshot_external_version",
      value: "1",
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.appState.key,
      set: {
        value: sql`CAST(${schema.appState.value} AS INTEGER) + 1`,
        updatedAt: new Date(),
      },
    })
    .returning({ value: schema.appState.value });
  const counter = Number(row?.value ?? "1") || 1;
  const [standing] = await db
    .select({ capturedAt: schema.memorySnapshot.capturedAt })
    .from(schema.memorySnapshot)
    .where(eq(schema.memorySnapshot.id, 1));
  const standingMs = standing ? parseCapturedAtMs(standing.capturedAt) : Number.NaN;
  const ownMs = parseCapturedAtMs(capturedAt);
  const publishCapturedAt =
    Number.isFinite(standingMs) && (!Number.isFinite(ownMs) || standingMs > ownMs)
      ? standing!.capturedAt
      : capturedAt;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await appStateGet(ctx, "snapshot_version");
    if (!shouldPublishSnapshotVersion(existing, counter)) return;
    if (
      await appStateCasSet(
        ctx,
        "snapshot_version",
        existing,
        `${publishCapturedAt}|${counter}`,
      )
    ) {
      return;
    }
  }
}
