import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { count, desc, eq, inArray } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import * as schema from "./schema";

// Owner-only memory management. The space runtime cannot read the owner's
// home files directly (live privileged read returns empty), so Muse
// pushes a real snapshot (collector script -> saveSnapshot) and the page
// reads that; a successful live read still wins when available. Wake
// buttons spawn the user's Muse agent, which writes results back through
// saveTaskResult and refreshes the snapshot through saveSnapshot.

function isOwner(ctx: Ctx): boolean {
  const v = ctx.viewer;
  if (!v) return false;
  if (v.isOwner === true) return true;
  // Local owner session: userId matches the space owner even if the flag lags.
  return v.source === "local" && v.userId === v.ownerUserId;
}

const fileOut = z.object({
  path: z.string(),
  group: z.string(),
  scene: z.string(),
  sizeBytes: z.number(),
  chars: z.number(),
  modifiedAt: z.string(),
  readonly: z.boolean(),
  // Content was truncated in the snapshot (>950k chars): listed for
  // inventory, but editing it in the space is blocked so a save cannot
  // destroy the part that was not carried in. Older snapshots default false.
  truncated: z.boolean().default(false),
  // sha256 of full content (collector/privileged). Incremental import
  // transfers only files whose hash changed; scan cache keys on it.
  // Older snapshots default "" (treated as changed once, then hashed).
  contentHash: z.string().default(""),
});

const hookOut = z.object({
  id: z.string(),
  // daily = hourly poll + daily formal scan; push = 1-minute silent
  // pending-push mirror check. Older snapshots default to daily.
  kind: z.enum(["daily", "push"]).default("daily"),
  name: z.string(),
  enabled: z.boolean().nullable(),
  desiredEnabled: z.boolean().nullable(),
  pollIntervalSecs: z.number(),
  triggerDesc: z.string(),
  scriptPath: z.string(),
  extraPaths: z.array(z.string()),
  lastPollAt: z.string(),
  lastFormalAt: z.string(),
  lastFormalResult: z.string(),
  nextFormalAt: z.string(),
  records: z.array(
    z.object({
      at: z.string(),
      label: z.string(),
      result: z.string(),
      dryRun: z.boolean(),
    }),
  ),
});

const runOut = z.object({
  id: z.number(),
  sessionId: z.string(),
  kind: z.string(),
  kindLabel: z.string(),
  input: z.string(),
  status: z.string(),
  summary: z.string(),
  pushToMain: z.boolean(),
  /** Receipt: true only after the main agent pushed the queued
      conclusion to the main chat and confirmed via markPushed. */
  pushedToMain: z.boolean(),
  pushedAt: z.string(),
  pushError: z.string(),
  /** Push queue state for checked turns: waiting (still running) /
      pending (queued for the main agent) / pushed / failed (last
      main-agent attempt failed, still queued for retry). "none" when
      the push box was never checked. */
  pushState: z.enum(["none", "waiting", "pending", "pushed", "failed"]),
  /** Main-agent push attempts recorded for this turn. */
  pushAttempts: z.number(),
  createdAt: z.string(),
  finishedAt: z.string(),
  /** Epoch ms for live elapsed-time display on running turns. */
  createdAtMs: z.number(),
  finishedAtMs: z.number(),
});

const KIND_LABELS: Record<string, string> = {
  organize: "整理记忆",
  modify: "修改记忆",
  search: "检索记忆",
  audit: "运行记忆审计",
  cleanup: "立即旁聊清理扫描",
  toggle: "钩子启停",
  refresh: "同步记忆快照",
  apply: "写回记忆文件",
  backup: "备份管理",
  restrict: "删除限制文案",
  "whitelist-sync": "白名单同步（旁聊钩子）",
  repush: "补推主聊天",
};

function fmtTime(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "UTC",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function loadRuns(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const [rows, pushes] = await Promise.all([
    db.select().from(schema.taskRuns).orderBy(desc(schema.taskRuns.id)).limit(500),
    db.select().from(schema.pendingPushes).orderBy(desc(schema.pendingPushes.id)).limit(500),
  ]);
  const pushByRun = new Map(pushes.map((p) => [p.runId, p]));
  return rows.map((r) => {
    const queued = pushByRun.get(r.repushOfRunId ?? r.id);
    const pushState =
      r.pushToMain !== 1
        ? ("none" as const)
        : r.pushedToMain === 1 || queued?.status === "pushed"
          ? ("pushed" as const)
          : queued
            ? queued.status
            : r.status === "running"
              ? ("waiting" as const)
              : ("failed" as const);
    return {
      id: r.id,
      sessionId: r.sessionId || `legacy-${r.id}`,
      kind: r.kind,
      kindLabel: KIND_LABELS[r.kind] ?? r.kind,
      input: r.input,
      status: r.status,
      summary: r.summary,
      pushToMain: r.pushToMain === 1,
      pushedToMain: r.pushedToMain === 1 || queued?.status === "pushed",
      pushedAt: fmtTime(r.pushedAt ?? queued?.pushedAt ?? null),
      pushError: queued?.status === "failed" ? queued.error || r.pushError : r.pushError,
      pushState,
      pushAttempts: queued?.attempts ?? 0,
      createdAt: fmtTime(r.createdAt),
      finishedAt: fmtTime(r.finishedAt),
      createdAtMs: r.createdAt.getTime(),
      finishedAtMs: r.finishedAt?.getTime() ?? 0,
    };
  });
}

/* ---------------- 卡住任务：超时自动标记 + 手动停止 ----------------
   ：任务记录里一直有「执行中」的 Muse（白名单同步
   等旧唤醒任务回写丢失后永久 running）。口径：running 超过 10 分钟未
   回写，打开空间/轮询时自动标记超时失败，不再永久执行中；界面另有
   「停止」按钮手动取消。停止/超时后 token 清空，迟到的 saveTaskResult
   回写会被拒绝（只接受 running），不会覆盖已取消/超时状态。后台任务
   本身无法从空间强杀，停止的含义是空间不再等待它。 */
const RUN_TIMEOUT_MS = 10 * 60_000;

async function expireStaleRuns(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - RUN_TIMEOUT_MS;
  const rows = await db
    .select()
    .from(schema.taskRuns)
    .where(eq(schema.taskRuns.status, "running"))
    .limit(200);
  const stale = rows.filter((r) => r.createdAt.getTime() < cutoff);
  for (const r of stale) {
    await db
      .update(schema.taskRuns)
      .set({
        status: "failed",
        summary:
          r.summary.trim() ||
          "已超时：执行超过 10 分钟未回写结果，空间已自动标记超时失败，不再等待。后台任务若仍在运行，其迟到回写会被拒绝；需要的话重新发送一次。",
        token: "",
        finishedAt: new Date(),
      })
      .where(eq(schema.taskRuns.id, r.id));
  }
  return stale.length;
}

/** One file in ~/workspace/memory-tools/backups/. Backups are made before
    every edit/organize/modify; retention (owner-approved ):
    per source keep newest 5, delete >30 days, never the newest copy,
    run daily by the pure-script hook. sourcePath is the
    guessed original memory file ("" when unrecognized), used for restore. */
const backupOut = z.object({
  name: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
  sourcePath: z.string(),
  truncated: z.boolean(),
});

const BACKUP_DIR = "~/workspace/memory-tools/backups/";

const overviewResponse = z.object({
  isOwner: z.boolean(),
  files: z.array(fileOut),
  groupOrder: z.array(z.string()),
  memoryChars: z.number(),
  topicCount: z.number(),
  dailyCount: z.number(),
  peopleCount: z.number(),
  auditOk: z.boolean().nullable(),
  auditOutput: z.string(),
  auditWarnings: z.array(z.string()),
  hooks: z.array(hookOut),
  backups: z.array(backupOut),
  backupDir: z.string(),
  backupTotalBytes: z.number(),
  whitelistCount: z.number(),
  runs: z.array(runOut),
  readAt: z.string(),
  snapshotAt: z.string(),
  source: z.string(),
  error: z.string(),
});

const EMPTY_OVERVIEW: z.infer<typeof overviewResponse> = {
  isOwner: false,
  files: [],
  groupOrder: [],
  memoryChars: 0,
  topicCount: 0,
  dailyCount: 0,
  peopleCount: 0,
  auditOk: null,
  auditOutput: "",
  auditWarnings: [],
  hooks: [],
  backups: [],
  backupDir: BACKUP_DIR,
  backupTotalBytes: 0,
  whitelistCount: 0,
  runs: [],
  readAt: "",
  snapshotAt: "",
  source: "",
  error: "",
};

const snapshotSchema = z.object({
  files: z
    .array(fileOut.extend({ content: z.string().max(1_000_000) }))
    .min(1)
    .max(500),
  groupOrder: z.array(z.string()).max(80),
  memoryChars: z.number().int().min(1),
  topicCount: z.number().int().min(0),
  dailyCount: z.number().int().min(0),
  peopleCount: z.number().int().min(0),
  auditOk: z.boolean().nullable(),
  auditOutput: z.string().max(20_000),
  auditWarnings: z.array(z.string().max(500)).max(100),
  hooks: z.array(hookOut.omit({ desiredEnabled: true })).max(10),
  // Older snapshots predate backup management; default keeps them valid
  // until the next sync pushes the real backup list.
  backups: z
    .array(backupOut.extend({ content: z.string().max(400_000) }))
    .max(500)
    .default([]),
  backupDir: z.string().max(200).default(BACKUP_DIR),
  capturedAt: z.string().min(1).max(40),
});
type Snapshot = z.infer<typeof snapshotSchema>;

async function loadSnapshot(ctx: Ctx): Promise<Snapshot | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.memorySnapshot)
    .where(eq(schema.memorySnapshot.id, 1));
  if (!row?.stateJson) return null;
  try {
    const parsed = snapshotSchema.safeParse(JSON.parse(row.stateJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Age of a "2026/12/25 09:52:51" UTC timestamp, in ms. */
function snapshotAgeMs(capturedAt: string): number {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(capturedAt);
  if (!m) return Number.POSITIVE_INFINITY;
  const epoch =
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) -
    8 * 3600_000;
  return Date.now() - epoch;
}

const COLLECTOR =
  "~/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py";

const COLLECTED_SNAPSHOT = "~/workspace/memory-tools/memory-snapshot.json";

function snapshotPushInstruction(token: string): string {
  return [
    `最后刷新空间快照：优先用纯脚本钩子每日采集的 ${COLLECTED_SNAPSHOT}（检查其 capturedAt 在 26 小时内且 files 非空即可直接用，不要重复采集）；该文件不存在/过期/为空时才运行 python3 ${COLLECTOR} > /tmp/memory-snapshot.json 重新采集（脚本读不到 ~/MEMORY.md 时会报错退出，不要推送空数据）。`,
    `然后调用 saveSnapshot 动作，参数 stateBase64 传 {"$file": "<快照文件路径>"}、token 传 ${token}。服务端按 contentHash 增量合并：未变化文件保留已存内容。`,
    "saveSnapshot 返回 ok=false 时不要声称刷新成功，在结果摘要里写明失败原因。",
  ].join("");
}

async function startSnapshotRefresh(ctx: Ctx, reason: string) {
  const db = ctx.db<typeof schema>();
  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const [run] = await db
    .insert(schema.taskRuns)
    .values({ kind: "refresh", sessionId, input: reason, status: "running", token })
    .returning();
  if (!run) return { ok: false, runId: 0 };
  const message = [
    "用户在「记忆管理」空间里要求同步记忆快照。空间运行时读不到用户 home 里的记忆文件，需要你把真实数据推送进空间。",
    snapshotPushInstruction(token),
    `推送成功后通过 saveTaskResult 写回结果（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写清盘点文件总数与分类数（确认 L0 含 ~/workspace/system/system_prompt.md）、MEMORY.md 字数、主题/每日流水/人物页数量、审计结果、四个钩子的状态（旁聊清理/架构审计/每日快照采集上次正式扫描、待推送检查上次唤醒）），不要给用户发聊天消息。`,
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1：只同步文件清单、内容与钩子记录，不复述被清理内容。",
  ].join("\n");
  const result = await ctx.agent.spawnTask(message, {
    expectsAction: "saveTaskResult",
    dedupeKey: `memory-refresh-${run.id}`,
  });
  if (!result.ok) {
    await db
      .update(schema.taskRuns)
      .set({ status: "failed", summary: `唤醒 Muse 失败：${result.error}`, finishedAt: new Date() })
      .where(eq(schema.taskRuns.id, run.id));
  }
  return { ok: result.ok, runId: run.id };
}

/** Opening the page never wakes AI ( audit): the daily
    pure-script hook collects the snapshot and loadOverview imports it
    incrementally (zero AI). If that import cannot fix a missing/stale
    snapshot, the stored snapshot (or the honest empty state) serves
    until the owner presses 同步快照 — only that manual action may fall
    back to waking Muse to collect. */
async function maybeAutoRefresh(_ctx: Ctx, _snapshot: Snapshot | null) {
  return;
}

/**
 * Persist a validated snapshot + derived summary, prune stale whitelist
 * records, sync the pending-push mirror and wake the push relay if
 * conclusions are queued. Shared by saveSnapshot (agent push) and the
 * zero-AI incremental import of the script-collected snapshot file.
 */
async function storeSnapshot(
  ctx: Ctx,
  parsed: Snapshot,
): Promise<{ summary: string; prunedWhitelist: number }> {
  // Hot-update rule ( owner feedback): storing a snapshot
  // NEVER broadcasts a global invalidation. A connected page must not
  // reload/refetch just because files changed; it patches data in
  // place (runs poll / navigation background refresh / explicit sync)
  // without touching route, scroll, search or edit state.
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.memorySnapshot)
    .values({ id: 1, stateJson: JSON.stringify(parsed), capturedAt: parsed.capturedAt, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.memorySnapshot.id,
      set: { stateJson: JSON.stringify(parsed), capturedAt: parsed.capturedAt, updatedAt: new Date() },
    });
  const prune = await pruneStaleWhitelist(ctx, parsed);
  const summary = `MEMORY.md ${parsed.memoryChars} 字 · 盘点文件 ${parsed.files.length} 个 · 分类 ${parsed.groupOrder.length} 类 · 主题 ${parsed.topicCount} · 每日流水 ${parsed.dailyCount} · 人物 ${parsed.peopleCount} · 记忆备份 ${parsed.backups.length} 个 · 审计${parsed.auditOk === true ? "干净告警 0" : parsed.auditOk === false ? `告警 ${parsed.auditWarnings.length}` : "未知"} · ${parsed.hooks.map((h) => `${h.name}上次正式扫描 ${h.lastFormalAt || "无"}`).join("；")}${prune.pruned > 0 ? ` · 已清理失效白名单 ${prune.pruned} 条${prune.syncOk ? "" : `（同步钩子失败：${prune.syncError}）`}` : ""} · 快照采集于 ${parsed.capturedAt}`;
  await db
    .insert(schema.meta)
    .values({ id: 1, snapshot: summary, refreshedAt: parsed.capturedAt })
    .onConflictDoUpdate({ target: schema.meta.id, set: { snapshot: summary, refreshedAt: parsed.capturedAt } });
  await syncPendingMirror(ctx);
  return { summary, prunedWhitelist: prune.pruned };
}

/**
 * Zero-AI incremental import of the snapshot file the pure-script
 * memory-snapshot-daily hook collects every day at 02:20
 * (~/workspace/memory-tools/memory-snapshot.json). Only files/backups
 * whose contentHash changed cross the privileged channel with content;
 * unchanged ones keep the content already stored. Returns ok=false
 * (never throws) when the privileged channel cannot reach the file —
 * callers then fall back to the agent-collect path for manual sync.
 */
async function importCollectedSnapshot(
  ctx: Ctx,
): Promise<{ ok: boolean; unchanged: boolean; changedFiles: number; totalFiles: number; capturedAt: string; summary: string; error: string }> {
  const fail = (error: string) => ({ ok: false, unchanged: false, changedFiles: 0, totalFiles: 0, capturedAt: "", summary: "", error });
  try {
    const stored = await loadSnapshot(ctx);
    const result = await ctx.executePrivileged(Contracts.readCollectedSnapshot, {
      sinceCapturedAt: stored?.capturedAt ?? "",
      knownHashes: (stored?.files ?? [])
        .filter((f) => f.contentHash)
        .map((f) => ({ path: f.path, hash: f.contentHash })),
      knownBackups: (stored?.backups ?? []).map((b) => b.name),
    });
    if (!result.ok) return fail(result.error || "导入脚本采集快照失败。");
    if (result.unchanged) {
      return { ok: true, unchanged: true, changedFiles: 0, totalFiles: stored?.files.length ?? 0, capturedAt: result.capturedAt, summary: `快照已是最新（脚本采集于 ${result.capturedAt}），无变化文件需导入。`, error: "" };
    }
    const oldFiles = new Map((stored?.files ?? []).map((f) => [f.path, f]));
    const oldBackups = new Map((stored?.backups ?? []).map((b) => [b.name, b]));
    let changedFiles = 0;
    const candidate = {
      files: result.files.map((f) => {
        if (f.changed) changedFiles += 1;
        return {
          path: f.path, group: f.group, scene: f.scene, sizeBytes: f.sizeBytes,
          chars: f.chars, modifiedAt: f.modifiedAt, readonly: f.readonly,
          truncated: f.truncated, contentHash: f.contentHash,
          content: f.changed ? f.content : (oldFiles.get(f.path)?.content ?? ""),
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
      hooks: result.hooks,
      backups: result.backups.map((b) => ({
        name: b.name, sizeBytes: b.sizeBytes, modifiedAt: b.modifiedAt,
        sourcePath: b.sourcePath, truncated: b.truncated,
        content: b.changed ? b.content : (oldBackups.get(b.name)?.content ?? ""),
      })),
      backupDir: result.backupDir || BACKUP_DIR,
      capturedAt: result.capturedAt,
    };
    const validated = snapshotSchema.safeParse(candidate);
    if (!validated.success) {
      return fail(`脚本采集快照校验失败，已拒绝导入：${validated.error.issues[0]?.message ?? "格式错误"}`);
    }
    const { summary } = await storeSnapshot(ctx, validated.data);
    return {
      ok: true, unchanged: false, changedFiles,
      totalFiles: validated.data.files.length, capturedAt: result.capturedAt,
      summary: `已增量导入每日脚本采集快照（采集于 ${result.capturedAt}，${validated.data.files.length} 个文件中 ${changedFiles} 个变化、其余未传内容，零 AI）。${summary}`,
      error: "",
    };
  } catch (e) {
    return fail(`导入脚本采集快照失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function loadOverview(ctx: Ctx): Promise<z.infer<typeof overviewResponse>> {
  if (!isOwner(ctx)) return EMPTY_OVERVIEW;
  // Stuck running turns (>10 min, no write-back) become 超时失败 here,
  // on every open/poll, so nothing shows 执行中 forever.
  await expireStaleRuns(ctx);
  // Checked-but-unpushed runs (incl. pre-queue legacy ones whose
  // in-task push necessarily failed) are queued for the main agent on
  // open; the user never has to retry manually.
  await sweepPendingPushes(ctx);
  const db = ctx.db<typeof schema>();
  const [desiredRows, metaRows, runs, snapshot, whitelistRows] = await Promise.all([
    db.select().from(schema.hookDesired),
    db.select().from(schema.meta).where(eq(schema.meta.id, 1)),
    loadRuns(ctx),
    loadSnapshot(ctx),
    db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist),
  ]);
  // Daily snapshot is collected by a pure script hook (zero AI); import
  // it incrementally on open when the stored snapshot is over an hour
  // old. Failure is silent here — the stored snapshot still serves and
  // manual 同步快照 can fall back to waking Muse.
  let snapshotFresh = snapshot;
  if (!snapshot || snapshotAgeMs(snapshot.capturedAt) > 3600_000) {
    const imported = await importCollectedSnapshot(ctx);
    if (imported.ok && !imported.unchanged) snapshotFresh = await loadSnapshot(ctx);
  }
  const whitelistCount = whitelistRows.length;
  const desired = new Map(desiredRows.map((r) => [r.hookId, r.desiredEnabled === 1]));
  const withDesired = (hooks: Snapshot["hooks"]) =>
    hooks.map((h) => ({
      ...h,
      desiredEnabled:
        desired.has(h.id) && desired.get(h.id) !== h.enabled
          ? (desired.get(h.id) ?? null)
          : null,
    }));

  let liveError = "";
  try {
    const live = await ctx.executePrivileged(Contracts.readMemoryState, {});
    if (live.memoryChars > 0 && live.files.length > 0) {
      return {
        isOwner: true,
        files: live.files,
        groupOrder: live.groupOrder,
        memoryChars: live.memoryChars,
        topicCount: live.topicCount,
        dailyCount: live.dailyCount,
        peopleCount: live.peopleCount,
        auditOk: live.auditOk,
        auditOutput: live.auditOutput,
        auditWarnings: live.auditWarnings,
        hooks: withDesired(live.hooks),
        backups: live.backups.map((b) => ({ ...b, truncated: false })),
        backupDir: live.backupDir || BACKUP_DIR,
        backupTotalBytes: live.backups.reduce((sum, b) => sum + b.sizeBytes, 0),
        whitelistCount,
        runs,
        readAt: live.readAt,
        snapshotAt: snapshot?.capturedAt ?? metaRows[0]?.refreshedAt ?? "",
        source: "live",
        error: live.error,
      };
    }
    liveError = live.error || "实时读取返回空数据。";
  } catch (e) {
    liveError = `实时读取本机记忆失败：${e instanceof Error ? e.message : String(e)}`;
  }

  // Live read unavailable in this runtime: serve the stored snapshot
  // (script-collected + incrementally imported, or agent-pushed).
  if (snapshotFresh) {
    const snapshot = snapshotFresh;
    await maybeAutoRefresh(ctx, snapshot);
    return {
      isOwner: true,
      files: snapshot.files.map((f) => ({ path: f.path, group: f.group, scene: f.scene, sizeBytes: f.sizeBytes, chars: f.chars, modifiedAt: f.modifiedAt, readonly: f.readonly, truncated: f.truncated, contentHash: f.contentHash })),
      groupOrder: snapshot.groupOrder,
      memoryChars: snapshot.memoryChars,
      topicCount: snapshot.topicCount,
      dailyCount: snapshot.dailyCount,
      peopleCount: snapshot.peopleCount,
      auditOk: snapshot.auditOk,
      auditOutput: snapshot.auditOutput,
      auditWarnings: snapshot.auditWarnings,
      hooks: withDesired(snapshot.hooks),
      backups: snapshot.backups.map((b) => ({
        name: b.name,
        sizeBytes: b.sizeBytes,
        modifiedAt: b.modifiedAt,
        sourcePath: b.sourcePath,
        truncated: b.truncated,
      })),
      backupDir: snapshot.backupDir || BACKUP_DIR,
      backupTotalBytes: snapshot.backups.reduce((sum, b) => sum + b.sizeBytes, 0),
      whitelistCount,
      runs,
      readAt: snapshot.capturedAt,
      snapshotAt: snapshot.capturedAt,
      source: "snapshot",
      error: "",
    };
  }

  await maybeAutoRefresh(ctx, snapshotFresh);
  return {
    ...EMPTY_OVERVIEW,
    isOwner: true,
    whitelistCount,
    runs,
    snapshotAt: metaRows[0]?.refreshedAt ?? "",
    error: `${liveError} 空间里还没有快照：每日纯脚本钩子采集后打开页面会自动导入，或点「同步快照」立即同步。`,
  };
}

/* ---------------- 会话上下文：发送时带上本会话历史 ----------------
   恢复历史会话不能只恢复 UI 气泡：派发给 Muse 的任务里必须带上该
   sessionId 之前的轮次（用户输入 + Muse 回复），否则「上面那个」
   「刚才的清单」这类指代必然断裂。上下文只作理解指代与延续讨论之用，
   明确标注勿重复执行；本次要求单独标明，冲突时以本次为准。
   上限：最近 20 轮、约 3 万字；超出时从最旧一轮起省略并在派发内容
   里声明省略了几轮，被省略内容不许臆测。 */

const CONTEXT_MAX_TURNS = 20;
const CONTEXT_CHAR_BUDGET = 30_000;

function fmtTimeFull(d: Date | null): string {
  if (!d) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: "UTC",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type TaskRunRow = typeof schema.taskRuns.$inferSelect;

function contextTurnText(row: TaskRunRow, turnNo: number): string {
  const kindLabel = KIND_LABELS[row.kind] ?? row.kind;
  const statusLabel =
    row.status === "done" ? "已完成" : row.status === "running" ? "执行中" : "失败";
  const userText =
    (row.input.trim()
      ? row.kind === "organize" || row.kind === "audit"
        ? `（点击「${kindLabel}」）补充要求：${row.input}`
        : row.input
      : `（点击「${kindLabel}」，无文字输入）`) +
    (row.pushToMain === 1
      ? row.pushedToMain === 1
        ? "（勾选了结论推送到主聊天，已推送）"
        : "（勾选了结论推送到主聊天，待主代理推送）"
      : "");
  const reply = row.summary.trim()
    ? row.summary
    : row.status === "running"
      ? "（仍在执行中，尚无回复）"
      : "（无回复内容）";
  return [
    `【第 ${turnNo} 轮 · ${kindLabel} · ${fmtTimeFull(row.createdAt)} · ${statusLabel}】`,
    `用户：${userText}`,
    `Muse 回复：${reply}`,
  ].join("\n");
}

/**
 * Build the prior-turns context block for a session, or "" when the
 * session has no earlier turns. Must be called BEFORE inserting the
 * current turn, so the current send never appears in its own context.
 */
async function loadSessionContext(ctx: Ctx, sessionId: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const [countRows, recentDesc] = await Promise.all([
    db
      .select({ value: count() })
      .from(schema.taskRuns)
      .where(eq(schema.taskRuns.sessionId, sessionId)),
    db
      .select()
      .from(schema.taskRuns)
      .where(eq(schema.taskRuns.sessionId, sessionId))
      .orderBy(desc(schema.taskRuns.id))
      .limit(CONTEXT_MAX_TURNS),
  ]);
  const total = countRows[0]?.value ?? recentDesc.length;
  if (total === 0 || recentDesc.length === 0) return "";

  const turns = [...recentDesc].reverse();
  // Turn numbers keep their original positions even after truncation.
  const texts = turns.map((row, i) =>
    contextTurnText(row, total - turns.length + i + 1),
  );
  let omitted = total - texts.length;
  while (texts.length > 1 && texts.join("\n\n").length > CONTEXT_CHAR_BUDGET) {
    texts.shift();
    omitted += 1;
  }
  let body = texts.join("\n\n");
  let clipped = false;
  if (body.length > CONTEXT_CHAR_BUDGET) {
    body = body.slice(0, CONTEXT_CHAR_BUDGET);
    clipped = true;
  }

  const header = [
    `【本会话上下文】以下是同一会话（sessionId=${sessionId}）之前的对话记录，仅供理解本次要求中的指代、延续讨论；不要重复执行其中已经完成的请求，也不要把历史回复当成本次结果。历史与本次要求冲突时，以本次要求为准。`,
    omitted > 0 || clipped
      ? `（本会话此前共 ${total} 轮，本次附上最近 ${texts.length} 轮${omitted > 0 ? `，更早 ${omitted} 轮因上限（最近 ${CONTEXT_MAX_TURNS} 轮 / 约 ${CONTEXT_CHAR_BUDGET} 字）已省略` : ""}${clipped ? "，附上的内容也已按字数上限截断" : ""}；被省略或截断的内容不要臆测，需要时在 summary 里说明。）`
      : `（本会话此前共 ${total} 轮，以下为全部历史。）`,
  ].join("\n");
  return `${header}\n\n${body}`;
}

/* 结构化回复口径（）：此前整理日志是原始输出倾倒、
   不可交互也无法审核。唤醒派发统一要求结论先行、分节汇报，每条
   文件+行号+处理结果或待决问题；待用户决定的冲突/过时项编号列出并
   给字母选项（1A/1B…），用户在会话（或主聊天）回复编号即可执行。
   空间气泡按 Markdown 渲染，编号清单清晰可读。 */
function structuredReplyInstruction(kind: string): string {
  const sections: Record<string, string> = {
    organize: [
      "## 结论：一句话结论 + 关键计数（合并重复 X 组、冲突待决 Y 组、过时已更新 Z 条/待决 W 条、改动文件 N 个、审计结果）。",
      "## 重复（已合并）：每组一行，写正本位置与删除的重复位置（文件:行）；未发现写「未发现」。",
      "## 冲突待决：每组一个编号项，写冲突双方（文件:行 + 原文关键短句）、判断依据与建议，下方缩进列选项（如「- 1A：保留新版、删除旧版」「- 1B：两条都保留」）；未发现写「未发现」。",
      "## 过时：已更新的逐条写文件:行 + 更新成什么 + 复核日期；待决的编号续排并列选项；未发现写「未发现」。",
      "## 其他变更：迁移、路由修正、备份位置等逐条列；没有写「无」。",
      "## 待你决定：汇总待决编号（共 N 项、编号范围），提醒回复编号即可（如「1A 2B」），未回复前不执行待决项；没有待决写「无，本次无需你决定」。",
    ].join("\n"),
    audit: [
      "## 结论：一句话结论 + 计数（审计干净/告警 N 条、已自动修复 M 条、待决 K 项）。",
      "## 告警与处理：每条写告警类型 + 文件:行 + 已修复或待处理；无告警写「无告警」。",
      "## 补充核查：有补充要求时逐条汇报核查结果；没有补充要求写「无补充要求」。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如「- 1A：按方案拆分」「- 1B：保持现状」），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
    modify: [
      "## 结论：一句话结论（改了什么、审计结果）。",
      "## 变更明细：逐条写文件:行 + 改了什么 + 备份位置。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如 1A/1B），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
    search: [
      "## 结论：一句话结论（找到/未找到 + 命中数量）。",
      "## 命中清单：逐条写文件:行 + 关键短句 + 日期，区分「记忆正文命中」与「系统/派生文件命中」；未找到写「未找到」。",
      "## 待你决定：通常写「无，本次无需你决定」；确需用户拍板时编号列出并给选项（如 1A/1B）。",
    ].join("\n"),
    cleanup: [
      "第一行以「旁聊钩子候选结果：」开头（任务记录靠此前缀区分来源），随后按下面分节；只报数量与文件位置，绝不复述被清理内容。",
      "## 结论：扫描时间 + 计数（候选 N、白名单排除 M、清理 X、保留 Y、规则节是否在位）。",
      "## 处理明细：逐文件写位置与数量；没有写「无」。",
      "## 待你决定：需用户拍板的事项编号列出并给选项（如 1A/1B），提醒回复编号即可；没有写「无，本次无需你决定」。",
    ].join("\n"),
  };
  return [
    "回复格式（summary 必须严格按此结构写，用户靠它逐条审核）：结论先行、Markdown 分节；禁止原始日志倾倒、禁止把脚本原始输出整段贴进来、禁止长段无结构文本。每条事项一行要点，写清「文件路径:行号 + 处理结果或待决问题」；引用原文只截关键短句，不要整段复制。没有内容的节写「无」或「未发现」，不要省略节标题。待用户决定的事项统一编号（1、2、3…跨节连续编号），每项给出字母选项，用户回复编号（如「1A 2B」）即可执行；用户本次输入若是上一轮待决项的编号回复，按编号对应的选项执行，未提及的编号不要动。分节如下：",
    sections[kind] ?? sections.modify ?? "",
  ].join("\n");
}

function wakeMessage(
  kind: string,
  input: string,
  runId: number,
  token: string,
  sessionId: string,
  context = "",
  pushToMain = false,
): string {
  const common = [
    `用户在「记忆管理」空间里点了按钮，请执行后把结果通过 saveTaskResult 动作写回空间（runId=${runId}，sessionId=${sessionId}，token=${token}，summary 按下方结构化格式写中文回复）。sessionId 是本次对话的会话 ID，必须原样传回，回复会归入该会话。`,
    "协议入口：先打开并遵循 ~/workspace/custom-skills/memory-management/SKILL.md（memory-management skill，整理/审计/修改/检索记忆的统一协议），再按它指向的 ~/MEMORY.md 路由与 ~/memory/topics/memory-architecture.md 执行；聊天里新开旁聊让你整理/审计记忆时也走同一 skill。",
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1 规则与 ~/memory/topics/memory-architecture.md 的 v3 规范：MEMORY.md 只放路由索引、正文进主题文件；秘密永不入记忆；清理类报告只报数量与文件位置、不复述被清理内容。",
    structuredReplyInstruction(kind),
    pushToMain
      ? [
          "【推送到主聊天 · 你不用推送】用户勾选了「结论推送到主聊天」，但推送不由你执行：唤醒任务环境没有 chat.send_message（chat 命名空间只有 chat.list / chat.read_messages），此前让任务自己推送必然失败、自动补推同理。不要尝试发送聊天消息，不要在 summary 里声称已推送，也不要传任何推送回执。",
          `你只需把结构化 summary 通过 saveTaskResult 写回空间：服务端会把结论（摘要 + 待决编号询问 + 会话 ${sessionId}）存入待推送队列并同步待推送镜像（只含条数与 id），每分钟静默钩子发现后唤醒有发送能力的主代理领取、推送到主聊天并回写回执（markPushed）；待推送检查仅靠这个每分钟脚本钩子、无 AI 定时检查兜底，空间据此显示待推送/已推送/推送失败。推送口径：结论摘要只作开头，全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）会完整推到主聊天，使用户看完即可回复编号决策、无需回空间查看。所以 summary 的「结论」节必须一句话讲清结论与关键计数，待决事项必须逐项写全原文要点、文件:行号、编号与每个选项（1A/1B…，没有待决就明确写「无待决事项」），不要只写「详见空间」之类省略——推送内容就是这份 summary 全文。空间内仍保留完整结构化回复与历史。`,
        ].join("\n")
      : "用户未勾选推送：不要给用户发聊天消息，只把结构化回复写回空间。",
    snapshotPushInstruction(token),
  ];
  let instruction: string;
  switch (kind) {
    case "organize":
      instruction = [
        "整理全部记忆：通读 ~/MEMORY.md 路由与 ~/memory/topics/ 主题文件，合并重复内容到同一主题文件，把 MEMORY.md 里任何正文/摘要迁回对应主题文件并只留路由行，补齐缺失路由、修正失效引用，相关内容整理到一起。空间里盘点的系统文档/对齐综合/自我改进/技能/目标/配置/Hermes 等分类只作盘点与参考，除非用户明确要求，不要改动它们。改动前把被改文件备份到 ~/workspace/memory-tools/backups/，备份文件名用「<原文件相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak」格式（空间靠这个格式识别备份来源，同名文件靠路径区分）。最后跑 python3 ~/workspace/memory-tools/memory_audit.py 验证。",
        "内置重复/冲突整理（整理时必做，不是可选）：逐文件检查重复条目（同一事实在多处记录，含跨主题文件）与冲突条目（数值/日期/规则互相矛盾，或与用户当前明确要求冲突）。明确重复（同事实、无歧义）可直接合并为一份正本：保留信息更全/更新的一处，备份被改文件后删除重复条目，路由指向正本。冲突条目不得静默删除或覆盖，也不要静默按旧记忆执行：先在 summary「冲突待决」节逐组编号列出（每组写清文件:行、原文关键短句、判断依据、建议保留哪一条，并给 1A/1B 选项），请用户回复编号决策；只有用户回复明确允许后（结合会话上下文判断本次补充要求是否为对冲突清单的编号回复/确认），才备份后删除/合并被取代条目并回读验证、跑审计；未确认的冲突继续保留并再次编号列出。限制文案白名单只在扫描时排除条目，不豁免重复/冲突处理：白名单条目该合并/修改照常处理，原文改动后失效的白名单记录会在扫描/打开白名单页/同步快照时自动清理，无需手动维护。",
        "内置过时整理（整理时必做，与重复/冲突并列）：逐文件识别过时条目——带日期的状态快照超过 7 天未复核、已过期/已完成/已取消事项仍写成进行中、被后续条目取代的旧结论、时间已过的一次性提醒/截止、与当前日期明显不符的「最新/目前」表述。处理分两类：能从现有记忆核实新状态的，备份被改文件后原地更新并标注复核日期；无法核实或需要删除的，不得静默删除或改写，先在 summary「过时」节逐条编号列出（文件:行、原文关键短句、过时原因、建议更新成什么或删除，并给字母选项），请用户回复编号决策，只有用户回复明确允许后（结合会话上下文判断本次补充要求是否为对过时清单的编号回复/确认），才备份后删除/更新并回读验证、跑审计；未确认的过时条目继续保留并再次编号列出。历史流水（~/memory/YYYY-MM-DD.md 每日流水）本身是历史记录，不因旧而删除或改写，只处理主题文件等处把旧状态当现状陈述的条目。限制文案白名单同样不豁免过时处理。",
        ...(input
          ? [
              `用户补充要求（提示词）：「${input}」。在上述默认整理指令基础上优先按补充要求执行（如重点看某主题、只查某类冲突、只查过时条目）；补充要求与默认指令冲突时以补充要求为准，但冲突/过时条目删除仍须用户明确确认。若补充要求是用户对上一轮冲突/过时清单的编号回复（如「1A 2B」）或确认/允许，按编号选项与确认范围执行删除/合并/更新，未提及/未确认部分不要动。`,
            ]
          : []),
      ].join("\n");
      break;
    case "modify":
      instruction = [
        `按用户要求修改记忆。用户本次的要求是：「${input}」`,
        "若要求涉及旁聊内容且无明确授权，不要写入，在结论里说明原因。",
        "先按 MEMORY.md 路由找到对应主题文件再改；新内容先写主题文件，路由变化时才改 MEMORY.md；改动前备份原文件到 ~/workspace/memory-tools/backups/，备份文件名用「<原文件相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak」格式（空间靠这个格式识别备份来源，同名文件靠路径区分）；写后回读验证，并跑 memory_audit.py。",
      ].join("\n");
      break;
    case "search":
      instruction = `检索记忆，本次的关键词/问题是：「${input}」。先跨 ~/MEMORY.md、~/memory/topics/、~/memory/YYYY-MM-DD.md 每日流水、~/memory/people/ 与 ~/memory/groups/ 检索（可用记忆搜索工具辅助）；空间盘点的其他分类（L0 常驻含 ~/workspace/system/system_prompt.md、系统文档 ~/docs/、对齐综合 ~/dreams/、自我改进笔记、自定义技能、目标、配置、Hermes 记忆等）也可检索作参考，但汇报时要区分「记忆正文命中」与「系统/派生文件命中」，注明出处文件与日期；找不到就明说没有，不要编造。只检索不修改。`;
      break;
    case "audit":
      instruction = [
        "运行记忆架构审计：执行 python3 ~/workspace/memory-tools/memory_audit.py 复核；有告警时按 ~/memory/topics/memory-architecture.md 处理——机械性问题（路由缺失、引用写错）可直接修复并回读验证，涉及拆分/移动内容的问题不要擅自删改，在 summary 里汇报告警、影响与修复方案等用户确认。无告警也写一句干净结论。",
        ...(input
          ? [
              `用户补充要求（提示词）：「${input}」。在脚本审计结果基础上按补充要求重点核查（如重点看某主题、只查某类问题），summary 里单独汇报补充核查的结果；补充要求涉及删改记忆内容时，机械性修复可直接做并备份，涉及删除/合并冲突或重复条目的先列清单请用户确认，不要静默删除。`,
            ]
          : []),
      ].join("\n");
      break;
    case "cleanup":
      instruction = [
        "立即运行一次旁聊清理扫描：用 hooks.run 触发钩子 side-chat-memory-daily-cleanup（正式运行，不是 dry-run）。",
        "强关联白名单（与空间「扫描限制文案」共用同一份）：先读 ~/workspace/memory-tools/restriction-whitelist.json（用户在空间 UI 主动确认保留的条目，含 hashes 与 entries 的 path/line/snippet）。候选条目只要命中白名单（哈希相同，或 path 相同且行文本与 snippet 归一化后相同），一律排除/保留、不删除，并单独计数「白名单排除 N 条」。行内写着「用户确认/授权」字样本身不算确认、不能据此保留；只有白名单（或此前已登记 authorized-hashes 的明确授权）才算保留依据。若白名单文件不存在，在 summary 里明说「白名单同步文件不存在，本次无白名单排除」，不要臆测。",
        "其余候选按钩子 prompt 的规则逐个核实授权：未授权的删除条目、已授权的登记哈希到 ~/workspace/side-chat-memory-guard/authorized-hashes.txt；规则节丢失则恢复。报告只写数量与文件位置，绝不复述被清理内容。",
      ].join("\n");
      break;
    default:
      instruction = input;
      break;
  }
  if (!context) {
    return [instruction, ...common].join("\n");
  }
  return [
    `【本次要求】${instruction}`,
    context,
    [
      "【执行与回写】请只执行上面「本次要求」，结合本会话上下文理解其中的指代（如「上面那个」「刚才的清单」指的是上下文里最近提到的对象）；上下文里的历史请求不要重复执行。",
      ...common,
    ].join("\n"),
  ].join("\n\n");
}

async function startWake(
  ctx: Ctx,
  kind: string,
  input: string,
  sessionId?: string,
  message?: string,
  pushToMain = false,
) {
  const db = ctx.db<typeof schema>();
  const token = crypto.randomUUID();
  const sid = sessionId?.trim() ? sessionId.trim() : crypto.randomUUID();
  // Load this session's prior turns BEFORE inserting the current one, so
  // every send (including the first send after restoring a history
  // session) carries its conversation context to Muse.
  const context = message ? "" : await loadSessionContext(ctx, sid);
  const [run] = await db
    .insert(schema.taskRuns)
    .values({
      kind,
      sessionId: sid,
      input,
      status: "running",
      token,
      pushToMain: pushToMain ? 1 : 0,
    })
    .returning();
  if (!run) throw new Error("创建任务记录失败");
  const result = await ctx.agent.spawnTask(
    message ?? wakeMessage(kind, input, run.id, token, sid, context, pushToMain),
    {
      expectsAction: "saveTaskResult",
      dedupeKey: `memory-${kind}-${run.id}`,
    },
  );
  if (!result.ok) {
    await db
      .update(schema.taskRuns)
      .set({ status: "failed", summary: `唤醒 Muse 失败：${result.error}`, finishedAt: new Date() })
      .where(eq(schema.taskRuns.id, run.id));
  }
  return { runId: run.id, sessionId: sid, ok: result.ok };
}

/* ---------------- 限制文案扫描 + 白名单 ----------------
   背景（）：助手拒绝/限制话术被记进记忆后，常带
   「用户确认/授权」字样，旁聊清理钩子只扫旁聊标记条目且见授权就
   保留，于是扫不到也清不掉；用户自定义记忆里的拒绝/限制文案同样
   扫不到。这里按拒绝/限制话术模式库对快照全量文件逐行扫描（含
   L0、主题、每日流水、人物页与用户自定义记忆等已盘点范围，脚本
   与守卫默认不扫、可勾选包含），命中全部列出由用户勾选：删除走服务端脚本直删（删前备份、回读验证、跑审计，零 AI），或主动加入白名单下次排除。
   授权标记本身永远不算确认——只有用户在界面主动加入白名单才排除。
   扫描是启发式的：正常规则也会命中，所以永不自动删除。 */

const RESTRICTION_PATTERNS: Array<{ label: string; desc: string; re: RegExp }> = [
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

/** Stable content key for a line: path + whitespace-normalized text. */
function restrictionHash(path: string, text: string): string {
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

const restrictionHitOut = z.object({
  hash: z.string(),
  path: z.string(),
  group: z.string(),
  line: z.number(),
  text: z.string(),
  labels: z.array(z.string()),
  matched: z.string(),
});

const whitelistItemOut = z.object({
  hash: z.string(),
  path: z.string(),
  line: z.number(),
  snippet: z.string(),
  addedAt: z.string(),
});

/**
 * Strong link space <-> side-chat hook, zero AI ( user:
 * 添加白名单不需要 AI 介入，这就是直接脚本可以操作的；而且不要刷新
 * 导致空间重新加载）. After every whitelist change (add / remove /
 * clear / stale prune — batch adds merge into this ONE write) the
 * server writes the full whitelist (hashes + entries) straight to
 * ~/workspace/memory-tools/restriction-whitelist.json through the
 * privileged script channel, which the cleanup hook reads to exclude
 * the same entries the restriction scan excludes. No agent is woken,
 * no task_runs record is created, and queries are NOT invalidated —
 * the client patches its whitelist count in place from the returned
 * whitelistCount. The DB change itself already succeeded when this
 * runs; a write failure is reported back honestly (syncOk=false)
 * instead of pretending the hook is in sync. Historical
 * kind='whitelist-sync' task records from the old wake-AI channel
 * stay in 任务记录 as history; no new ones are ever created.
 */
async function writeWhitelistFile(
  ctx: Ctx,
): Promise<{ syncOk: boolean; syncError: string; whitelistCount: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.restrictionWhitelist)
    .orderBy(desc(schema.restrictionWhitelist.addedAt))
    .limit(2000);
  try {
    const result = await ctx.executePrivileged(Contracts.writeRestrictionWhitelist, {
      entries: rows.map((r) => ({
        hash: r.hash,
        path: r.path,
        line: r.lineNo,
        snippet: r.snippet.slice(0, 500),
      })),
    });
    return {
      syncOk: result.ok,
      syncError: result.ok ? "" : result.error || "白名单文件直写失败。",
      whitelistCount: rows.length,
    };
  } catch (e) {
    return {
      syncOk: false,
      syncError: `白名单文件直写失败：${e instanceof Error ? e.message : String(e)}`,
      whitelistCount: rows.length,
    };
  }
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
 * then the hook JSON is direct-written by script (zero AI). Guards
 * that is actually still valid: no snapshot -> prune nothing; a file
 * whose snapshot content is truncated -> keep its unmatched records
 * (the line may sit in the part that was not carried in). Checks the
 * full snapshot regardless of scan scope, so script-file records added
 * with includeScripts are not falsely pruned by a scripts-off scan.
 * Called from scanRestrictions, listWhitelist and saveSnapshot.
 */
async function pruneStaleWhitelist(
  ctx: Ctx,
  snapshot: Snapshot | null,
): Promise<{ pruned: number; syncOk: boolean; syncError: string }> {
  if (!snapshot) return { pruned: 0, syncOk: true, syncError: "" };
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.restrictionWhitelist).limit(2000);
  if (rows.length === 0) return { pruned: 0, syncOk: true, syncError: "" };

  const filesByPath = new Map<string, Snapshot["files"]>();
  for (const f of snapshot.files) {
    const list = filesByPath.get(f.path);
    if (list) list.push(f);
    else filesByPath.set(f.path, [f]);
  }
  // Live hashes per whitelisted path, computed only for paths that
  // actually have records.
  const liveByPath = new Map<string, { hashes: Set<string>; truncated: boolean }>();
  for (const path of new Set(rows.map((r) => r.path))) {
    const files = filesByPath.get(path);
    if (!files) continue;
    const hashes = new Set<string>();
    let truncated = false;
    for (const f of files) {
      if (f.truncated) truncated = true;
      for (const line of f.content.split("\n")) {
        if (!line.trim()) continue;
        hashes.add(restrictionHash(path, line.trim().slice(0, 2000)));
      }
    }
    liveByPath.set(path, { hashes, truncated });
  }

  const stale = rows.filter((r) => {
    const live = liveByPath.get(r.path);
    if (!live) return true; // file no longer in the snapshot
    if (live.hashes.has(r.hash)) return false; //原文行还在，仍有效
    return !live.truncated; // truncated snapshot cannot prove staleness
  });
  if (stale.length === 0) return { pruned: 0, syncOk: true, syncError: "" };

  const gone = await db
    .delete(schema.restrictionWhitelist)
    .where(inArray(schema.restrictionWhitelist.hash, stale.map((r) => r.hash)))
    .returning({ hash: schema.restrictionWhitelist.hash });
  const pruned = gone.length;
  if (pruned === 0) return { pruned: 0, syncOk: true, syncError: "" };
  // Direct script write of the hook JSON — no AI wake, no task record,
  // no query invalidation (the client patches its count in place).
  const sync = await writeWhitelistFile(ctx);
  return { pruned, syncOk: sync.syncOk, syncError: sync.syncError };
}

/* ---------------- 推送主聊天：待推送队列 + 主代理通道 ----------------
   根因（ 实测）：唤醒任务环境没有 chat.send_message，chat
   命名空间只有 chat.list / chat.read_messages。让任务自己推送必然
   失败，自动补推唤醒的还是同一环境、同理失败（已实测补推 2 次仍未
   推送）。换通道：任务只回写结论；勾选推送的轮次完成回写时，服务端
   把待推送结论（摘要 + 待决编号询问 + sessionId）存入 pending_pushes
   队列；推送由有发送能力的主代理执行——主代理用 listPendingPushes
   领取、推送到主聊天、再用 markPushed 回写回执。入队时、每次
   saveSnapshot 后、打开空间/手动同步（refreshMemory）时都会唤醒一次
   「待推送提醒」把队列内容呈给主代理检查；界面按队列如实显示
   待推送/已推送/推送失败，用户全程无需操作、没有手动重试。 */

type PendingPushRow = typeof schema.pendingPushes.$inferSelect;

/** Compose the ready-to-send push text from a structured summary.
    口径（修正）：推送到主聊天的不能只是摘要——结论摘要
    只作开头，其后必须包含全部待决项原文（编号、冲突/过时内容、文件
    行号、每个选项），使用户在主聊天看完即可回复编号决策，无需回空间
    查看。所以 pushText 带完整结构化回复原文，不截断待决清单；主代理
    推送时同样不得只推摘要或删减待决项。 */
function composePushText(
  run: { kind: string; sessionId: string; id?: number },
  summary: string,
): string {
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const sessionId = run.sessionId || `legacy-${run.id ?? 0}`;
  return [
    `记忆管理 · ${kindLabel}结论`,
    "",
    summary.trim(),
    "",
    `以上为全部待决项原文。直接回复编号（如 1A 2B）即可决策，无需回空间查看；主代理收到编号后按 memory-management skill 执行，并把结果同步回记忆管理空间会话（${sessionId}）。`,
  ].join("\n");
}

/**
 * Queue a finished checked run's conclusion for the main agent.
 * Idempotent per run (run_id unique): an already-queued/pushed entry is
 * left untouched, so duplicate write-backs never double-push.
 */
async function enqueuePendingPush(
  ctx: Ctx,
  run: TaskRunRow,
  summary: string,
): Promise<PendingPushRow | null> {
  if (run.pushToMain !== 1 || run.pushedToMain === 1 || !summary.trim()) return null;
  const db = ctx.db<typeof schema>();
  const kindLabel = KIND_LABELS[run.kind] ?? run.kind;
  const now = new Date();
  const inserted = await db
    .insert(schema.pendingPushes)
    .values({
      runId: run.id,
      sessionId: run.sessionId || `legacy-${run.id}`,
      kind: run.kind,
      title: `记忆管理 · ${kindLabel}结论`,
      pushText: composePushText(run, summary),
      summary: summary.slice(0, 24000),
      status: "pending",
      // Preserve why the old in-task channel failed, for honesty in UI/API.
      error: run.pushError || "",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: schema.pendingPushes.runId })
    .returning();
  const row = inserted[0] ?? null;
  // Queue changed (or was already queued): refresh the 1-minute hook's
  // mirror so it wakes the main agent within a minute, zero AI until then.
  await syncPendingMirror(ctx);
  if (row && run.pushError) {
    // Queued now: the run itself is no longer "failed", it is pending.
    await db
      .update(schema.taskRuns)
      .set({ pushError: "" })
      .where(eq(schema.taskRuns.id, run.id));
  }
  return row;
}

/**
 * Mirror the queue to ~/workspace/memory-tools/pending-push.json
 * (count + ids only, never conclusion text) so the
 * memory-pending-push-watch hook can check every minute with a pure
 * script — empty mirror = silent, zero AI; non-empty wakes the main
 * agent. Best-effort: if the privileged write cannot reach the owner's
 * home, the relay wake below remains and the waking agent is instructed
 * to sync the mirror itself. There is no periodic AI cron fallback:
 * the per-minute script hook is the only scheduled pending-push check.
 */
async function syncPendingMirror(ctx: Ctx): Promise<boolean> {
  try {
    const pending = await claimablePushes(ctx);
    const result = await ctx.executePrivileged(Contracts.writePendingMirror, {
      count: pending.length,
      ids: pending.map((p) => p.id),
    });
    return result.ok;
  } catch {
    return false;
  }
}

async function claimablePushes(ctx: Ctx): Promise<PendingPushRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.pendingPushes)
    .orderBy(schema.pendingPushes.id)
    .limit(100);
  return rows.filter((r) => r.status !== "pushed");
}

/* No relay wake ( audit): the old relay spawned an AI task
   on open/saveSnapshot/refresh just to surface the queue — redundant
   now that enqueue/markPushed sync the pending-push mirror and the
   per-minute pure-script hook wakes the main agent only when the
   mirror is non-empty (empty = silent, zero AI), with daily self-heal
   for a stale mirror. Queue changes sync the mirror; that is the
   whole channel. */

/**
 * Legacy sweep on page open: checked runs finished before the queue
 * existed (their in-task push necessarily failed, auto-repush included)
 * are queued for the main agent — only recent ones (7 days, at most 5),
 * so stale conclusions are never suddenly pushed to the main chat.
 * Already-queued entries are left to the per-minute mirror hook.
 */
async function sweepPendingPushes(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const [rows, pushes] = await Promise.all([
      db.select().from(schema.taskRuns).orderBy(desc(schema.taskRuns.id)).limit(500),
      db.select({ runId: schema.pendingPushes.runId }).from(schema.pendingPushes),
    ]);
    const queuedRunIds = new Set(pushes.map((p) => p.runId));
    const weekAgo = Date.now() - 7 * 24 * 3600_000;
    const candidates = rows
      .filter(
        (r) =>
          r.kind !== "repush" &&
          r.pushToMain === 1 &&
          r.pushedToMain !== 1 &&
          r.status !== "running" &&
          r.summary.trim() &&
          !queuedRunIds.has(r.id) &&
          (r.finishedAt ?? r.createdAt).getTime() >= weekAgo,
      )
      .slice(0, 5);
    for (const run of candidates) {
      await enqueuePendingPush(ctx, run, run.summary);
    }
    // Entries queued under the old summary-only口径 get their pushText
    // recomposed to carry the full pending list verbatim.
    for (const p of await claimablePushes(ctx)) {
      if (p.summary.trim() && !p.pushText.includes(p.summary.trim())) {
        await db
          .update(schema.pendingPushes)
          .set({
            pushText: composePushText(
              { kind: p.kind, sessionId: p.sessionId, id: p.runId },
              p.summary,
            ),
            updatedAt: new Date(),
          })
          .where(eq(schema.pendingPushes.id, p.id));
      }
    }
    // Mirror write only when the queue actually changed this sweep —
    // overview polls every few seconds while a task runs and must not
    // rewrite the mirror file each poll.
    if (candidates.length > 0) await syncPendingMirror(ctx);
  } catch {
    // Overview must never fail because of the sweep.
  }
}

export const Actions = {
  getOverview: defineAction({
    description: "返回记忆空间总览：VM 上全部可读的记忆相关文件盘点（L0 常驻含 system_prompt.md、路由主题、人物页、每日流水，以及系统文档/对齐综合/自我改进/技能/目标/钩子状态/配置/Hermes 等各自成类，全部可编辑，密钥不纳入）、审计结果、四个记忆钩子（旁聊清理/架构审计/每分钟待推送检查/每日纯脚本快照采集与维护）的触发记录与最近唤醒任务（仅用户可见）。",
    request: z.object({}),
    response: overviewResponse,
    privileged: [Contracts.readMemoryState, Contracts.writePendingMirror, Contracts.readCollectedSnapshot, Contracts.writeRestrictionWhitelist],
    async handler(ctx) {
      return loadOverview(ctx);
    },
  }),

  getRuns: defineAction({
    description: "轻量轮询最近唤醒任务与待推送回执状态（只读 DB、不读记忆文件）：页面仅在有执行中任务或待推送结论时轮询本动作并原地补丁任务状态，文件变更不触发整页刷新；任务完成时页面再后台热更新一次总览数据（不改路由/滚动/搜索状态）。running 超 10 分钟未回写自动标记超时失败。仅用户可见。",
    request: z.object({}),
    response: z.object({ runs: z.array(runOut) }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { runs: [] };
      await expireStaleRuns(ctx);
      return { runs: await loadRuns(ctx) };
    },
  }),

  readFile: defineAction({
    description: "打开盘点范围内的一个文件供查看编辑（全部可编辑；系统/派生类文件可能被运行时或后台覆盖，保存前自动备份）。大文件可分页：传 offset/limit 只取一段，返回 totalChars 与 hasMore；不传则返回全文。",
    request: z.object({
      path: z.string().min(1).max(200),
      offset: z.number().int().min(0).max(2_000_000).default(0),
      limit: z.number().int().min(1).max(1_000_000).optional(),
    }),
    response: z.object({
      path: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      readonly: z.boolean(),
      totalChars: z.number(),
      offset: z.number(),
      hasMore: z.boolean(),
      error: z.string(),
    }),
    privileged: [Contracts.readMemoryFile],
    async handler(ctx, args) {
      const page = (full: string) => {
        const slice = args.limit ? full.slice(args.offset, args.offset + args.limit) : full.slice(args.offset);
        return {
          content: slice,
          totalChars: full.length,
          offset: args.offset,
          hasMore: args.offset + slice.length < full.length,
        };
      };
      if (!isOwner(ctx)) {
        return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "只有用户能打开记忆文件。" };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.readMemoryFile, { path: args.path });
        if (!live.error) return { ...live, ...page(live.content) };
      } catch {
        // fall through to snapshot
      }
      const snapshot = await loadSnapshot(ctx);
      const file = snapshot?.files.find((f) => f.path === args.path);
      if (file) {
        return {
          path: file.path,
          ...page(file.content),
          sizeBytes: file.sizeBytes,
          modifiedAt: file.modifiedAt,
          readonly: file.readonly,
          error: "",
        };
      }
      return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "实时读取不可用，快照里也没有这个文件；请先同步快照。" };
    },
  }),

  saveFile: defineAction({
    description: "把编辑后的内容保存回原文件（盘点范围内全部可编辑，包括 system_prompt.md 与脚本），保存前自动备份到 ~/workspace/memory-tools/backups/；系统/派生类文件可能被运行时或后台恢复覆盖。",
    request: z.object({
      path: z.string().min(1).max(200),
      content: z.string().max(1_000_000),
    }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      note: z.string(),
      error: z.string(),
    }),
    privileged: [Contracts.writeMemoryFile],
    async handler(ctx, args) {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "只有用户能编辑记忆文件。" };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.writeMemoryFile, args);
        if (live.ok) {
          // Hot update: saving must not reload the
          // page. The client patches the file + overview caches in
          // place from this response (scroll/search/category kept).
          // Keep the stored snapshot consistent too, so a later scan
          // or snapshot-mode read sees the edited content.
          const snapshot = await loadSnapshot(ctx);
          const snapFile = snapshot?.files.find((f) => f.path === args.path);
          if (snapshot && snapFile && !snapFile.truncated) {
            snapFile.content = args.content;
            snapFile.chars = args.content.length;
            snapFile.sizeBytes = live.sizeBytes;
            snapFile.modifiedAt = live.modifiedAt;
            snapFile.contentHash = "";
            if (args.path === "~/MEMORY.md") snapshot.memoryChars = args.content.length;
            if (live.backupName && !snapshot.backups.some((b) => b.name === live.backupName)) {
              snapshot.backups.unshift({
                name: live.backupName,
                sizeBytes: live.backupSizeBytes,
                modifiedAt: live.backupModifiedAt,
                sourcePath: args.path,
                truncated: false,
                content: "",
              });
            }
            const db = ctx.db<typeof schema>();
            await db
              .update(schema.memorySnapshot)
              .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
              .where(eq(schema.memorySnapshot.id, 1));
          }
          return { ...live, note: "" };
        }
      } catch {
        // fall through to snapshot + agent write-back
      }
      // Runtime cannot write home files: store the edit in the snapshot so
      // the page stays consistent, and wake Muse to write the real file
      // (with backup) and refresh the snapshot.
      const snapshot = await loadSnapshot(ctx);
      const file = snapshot?.files.find((f) => f.path === args.path);
      if (!snapshot || !file || file.readonly) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "实时写入不可用且快照里没有这个可编辑文件，保存失败；请先同步快照再重试。" };
      }
      if (file.truncated) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "这个文件太大，快照里只带入了部分内容，在空间里保存会丢失其余部分，已阻止保存；请让 Muse 在本机直接修改。" };
      }
      file.content = args.content;
      file.chars = args.content.length;
      file.sizeBytes = new TextEncoder().encode(args.content).length;
      if (args.path === "~/MEMORY.md") snapshot.memoryChars = args.content.length;
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.memorySnapshot)
        .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
        .where(eq(schema.memorySnapshot.id, 1));
      const token = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const [run] = await db
        .insert(schema.taskRuns)
        .values({ kind: "apply", sessionId, input: args.path, status: "running", token })
        .returning();
      let spawned = false;
      if (run) {
        const message = [
          `用户在「记忆管理」空间里编辑了 ${args.path}，空间运行时写不了 home 文件，编辑已存入空间快照，请你写回原文件。`,
          "先把原文件备份到 ~/workspace/memory-tools/backups/（备份文件名用「<原文件相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak」格式，空间靠这个格式识别备份来源），再把下面分隔线之间的全文原样写入该文件（不要增删任何字符），写后回读验证并跑 python3 ~/workspace/memory-tools/memory_audit.py。",
          snapshotPushInstruction(token),
          `完成后通过 saveTaskResult 写回（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写备份路径与审计结果），不要给用户发聊天消息。失败也要写回原因。`,
          "-----BEGIN FILE CONTENT-----",
          args.content,
          "-----END FILE CONTENT-----",
        ].join("\n");
        const result = await ctx.agent.spawnTask(message, {
          expectsAction: "saveTaskResult",
          dedupeKey: `memory-apply-${run.id}`,
        });
        spawned = result.ok;
        if (!result.ok) {
          await db
            .update(schema.taskRuns)
            .set({ status: "failed", summary: `唤醒 Muse 写回失败：${result.error}`, finishedAt: new Date() })
            .where(eq(schema.taskRuns.id, run.id));
        }
      }
      // Hot update (page must not reload on save); the
      // client patches caches in place, the apply run shows on the
      // next overview fetch.
      return {
        ok: true,
        ...noBackup,
        sizeBytes: file.sizeBytes,
        modifiedAt: file.modifiedAt,
        note: spawned
          ? "已存入空间快照，Muse 正在备份并写回原文件，结果见任务记录。"
          : "已存入空间快照，但唤醒 Muse 写回原文件失败，请稍后点「同步快照」或让 Muse 处理。",
        error: "",
      };
    },
  }),

  deleteFile: defineAction({
    description: "删除盘点范围内的一个文件：服务端脚本直删（先备份到 ~/workspace/memory-tools/backups/、备份失败中止、删后回读验证文件已消失），纯脚本零 AI、不唤醒 Muse、不产生任务记录、不刷新页面；备份可在「记忆备份」里恢复。删除后同步更新空间快照、扫描缓存与失效白名单，列表原地更新。界面删除前必须二次确认。",
    request: z.object({ path: z.string().min(1).max(200) }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      prunedWhitelist: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.deleteMemoryFile, Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, error: "只有用户能删除记忆文件。" };
      }
      let live: Awaited<ReturnType<typeof ctx.executePrivileged<typeof Contracts.deleteMemoryFile>>>;
      try {
        live = await ctx.executePrivileged(Contracts.deleteMemoryFile, { path: args.path });
      } catch (e) {
        return {
          ok: false,
          ...noBackup,
          prunedWhitelist: 0,
          error: `脚本直删不可用，未删除任何文件：${e instanceof Error ? e.message : String(e)}`,
        };
      }
      if (!live.ok) {
        return { ...live, prunedWhitelist: 0 };
      }
      // Keep the stored snapshot consistent (hot update —
      // the client patches the list in place and returns to it
      // preserving category/search/scroll): drop the file, register
      // the backup, clear its scan cache, prune now-stale whitelist
      // records for the deleted file.
      let prunedWhitelist = 0;
      const snapshot = await loadSnapshot(ctx);
      if (snapshot) {
        snapshot.files = snapshot.files.filter((f) => f.path !== args.path);
        if (args.path === "~/MEMORY.md") snapshot.memoryChars = 0;
        if (live.backupName && !snapshot.backups.some((b) => b.name === live.backupName)) {
          snapshot.backups.unshift({
            name: live.backupName,
            sizeBytes: live.backupSizeBytes,
            modifiedAt: live.backupModifiedAt,
            sourcePath: args.path,
            truncated: false,
            content: "",
          });
        }
        const db = ctx.db<typeof schema>();
        await db
          .update(schema.memorySnapshot)
          .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
          .where(eq(schema.memorySnapshot.id, 1));
        await db
          .delete(schema.restrictionScanCache)
          .where(eq(schema.restrictionScanCache.path, args.path));
        const prune = await pruneStaleWhitelist(ctx, snapshot);
        prunedWhitelist = prune.pruned;
      }
      return { ...live, prunedWhitelist };
    },
  }),

  readImageFile: defineAction({
    description: "预览回复/文件里以路径引用的用户图片（如 ~/workspace/your_files/xxx.jpg）：服务端脚本直读图片字节返回供页面内预览，纯脚本零 AI；只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp（上限 10 MB），仅用户可见。",
    request: z.object({ path: z.string().min(1).max(300) }),
    response: z.object({
      path: z.string(),
      mimeType: z.string(),
      dataBase64: z.string(),
      sizeBytes: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.readImageFile],
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { path: args.path, mimeType: "", dataBase64: "", sizeBytes: 0, error: "只有用户能预览图片。" };
      }
      try {
        return await ctx.executePrivileged(Contracts.readImageFile, { path: args.path });
      } catch {
        return {
          path: args.path,
          mimeType: "",
          dataBase64: "",
          sizeBytes: 0,
          // Never surface raw fs errors: they carry absolute home paths.
          error: "图片预览暂时不可用，请稍后重试。",
        };
      }
    },
  }),

  readBackup: defineAction({
    description: "打开一个记忆备份全文供只读查看（备份在 ~/workspace/memory-tools/backups/；保留策略：每源文件留最近 5 份、超 30 天由每日纯脚本钩子自动清理、最新一份永不删）。",
    request: z.object({ name: z.string().min(1).max(200) }),
    response: z.object({
      name: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      sourcePath: z.string(),
      truncated: z.boolean(),
      error: z.string(),
    }),
    privileged: [Contracts.readBackupFile],
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "只有用户能打开记忆备份。" };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.readBackupFile, { name: args.name });
        if (!live.error) return { ...live, truncated: false };
      } catch {
        // fall through to snapshot
      }
      const snapshot = await loadSnapshot(ctx);
      const backup = snapshot?.backups.find((b) => b.name === args.name);
      if (backup) {
        return {
          name: backup.name,
          content: backup.content,
          sizeBytes: backup.sizeBytes,
          modifiedAt: backup.modifiedAt,
          sourcePath: backup.sourcePath,
          truncated: backup.truncated,
          error: backup.truncated
            ? "这个备份较大，内容没有随快照推送进来，暂时不能在空间里预览或恢复；文件本身还在备份目录里。"
            : "",
        };
      }
      return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "快照里没有这个备份；请先同步快照。" };
    },
  }),

  deleteBackups: defineAction({
    description: "删除选中的记忆备份，或清空 ~/workspace/memory-tools/backups/ 全部备份（all=true）；另有自动保留策略（每源文件留最近 5 份、超 30 天清理、最新一份永不删），手动删除不可恢复。",
    request: z.object({
      names: z.array(z.string().min(1).max(200)).max(500).default([]),
      all: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.array(z.string()),
      failed: z.array(z.string()),
      note: z.string(),
      error: z.string(),
    }),
    privileged: [Contracts.deleteBackupFiles],
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, deleted: [], failed: [], note: "", error: "只有用户能删除记忆备份。" };
      }
      const isBackupName = (n: string) => /^\.?[\w][\w.-]*$/.test(n) && !n.includes("..");
      const names = [...new Set(args.names.filter(isBackupName))];
      if (!args.all && names.length === 0) {
        return { ok: false, deleted: [], failed: [], note: "", error: "没有选中要删除的备份。" };
      }
      try {
        const live = await ctx.executePrivileged(Contracts.deleteBackupFiles, {
          names,
          all: args.all,
        });
        if (live.ok) {
          return { ...live, note: "" };
        }
      } catch {
        // fall through to snapshot + agent delete
      }
      // Runtime cannot delete home files: drop them from the snapshot so
      // the page stays consistent, and wake Muse to delete the real
      // files and refresh the snapshot.
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        return { ok: false, deleted: [], failed: names, note: "", error: "实时删除不可用且尚无快照，删除失败；请先同步快照再重试。" };
      }
      const targets = args.all
        ? snapshot.backups.map((b) => b.name)
        : names.filter((n) => snapshot.backups.some((b) => b.name === n));
      snapshot.backups = args.all
        ? []
        : snapshot.backups.filter((b) => !targets.includes(b.name));
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.memorySnapshot)
        .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
        .where(eq(schema.memorySnapshot.id, 1));
      const token = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const [run] = await db
        .insert(schema.taskRuns)
        .values({
          kind: "backup",
          sessionId,
          input: args.all ? "清空全部记忆备份" : `删除 ${targets.length} 个记忆备份`,
          status: "running",
          token,
        })
        .returning();
      let spawned = false;
      if (run) {
        const message = [
          args.all
            ? "用户在「记忆管理」空间里要求清空全部记忆备份。空间运行时删不了 home 文件，空间快照里已先移除，请你删除真实文件。"
            : `用户在「记忆管理」空间里要求删除 ${targets.length} 个记忆备份。空间运行时删不了 home 文件，空间快照里已先移除，请你删除真实文件。`,
          args.all
            ? `删除 ~/workspace/memory-tools/backups/ 目录下的全部文件（当前快照里有 ${targets.length} 个：${targets.join("、") || "无"}；目录里若还有快照之外的文件也一并删除并在 summary 里列出）。只删这个目录里的文件，不要动目录本身，更不要动任何记忆正文文件。`
            : `只删除 ~/workspace/memory-tools/backups/ 下这 ${targets.length} 个文件：${targets.join("、")}。不要删除目录里其他文件，更不要动任何记忆正文文件。`,
          "删后 ls 核实确实不存在；某个文件已经不存在也算完成，在 summary 里注明。",
          snapshotPushInstruction(token),
          `完成后通过 saveTaskResult 写回（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写实际删除的文件名与数量、备份目录剩余数量），不要给用户发聊天消息。失败也要写回原因。`,
        ].join("\n");
        const result = await ctx.agent.spawnTask(message, {
          expectsAction: "saveTaskResult",
          dedupeKey: `memory-backup-delete-${run.id}`,
        });
        spawned = result.ok;
        if (!result.ok) {
          await db
            .update(schema.taskRuns)
            .set({ status: "failed", summary: `唤醒 Muse 删除备份失败：${result.error}`, finishedAt: new Date() })
            .where(eq(schema.taskRuns.id, run.id));
        }
      }
      return {
        ok: true,
        deleted: targets,
        failed: args.all ? [] : names.filter((n) => !targets.includes(n)),
        note: spawned
          ? "已从空间移除，Muse 正在删除备份目录里的真实文件，结果见任务记录。"
          : "已从空间移除，但唤醒 Muse 删除真实文件失败；下次同步快照时它们可能重新出现，请稍后重试或让 Muse 处理。",
        error: "",
      };
    },
  }),

  searchFiles: defineAction({
    description: "在全部管理范围内的记忆文件里即时检索关键词，返回命中文件、行号与片段。",
    request: z.object({ keyword: z.string().trim().min(1).max(100) }),
    response: z.object({
      hits: z.array(z.object({ path: z.string(), line: z.number(), snippet: z.string() })),
      total: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.searchMemoryFiles],
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { hits: [], total: 0, error: "只有用户能检索记忆。" };
      try {
        const live = await ctx.executePrivileged(Contracts.searchMemoryFiles, { keyword: args.keyword });
        if (!live.error && live.total > 0) return live;
      } catch {
        // fall through to snapshot search
      }
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        return { hits: [], total: 0, error: "实时检索不可用且尚无快照，请先同步快照。" };
      }
      const needle = args.keyword.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      let total = 0;
      for (const f of snapshot.files) {
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (line.toLowerCase().includes(needle)) {
            total += 1;
            if (hits.length < 80) {
              hits.push({ path: f.path, line: i + 1, snippet: line.trim().slice(0, 180) });
            }
          }
        }
      }
      return { hits, total, error: "" };
    },
  }),

  wakeMuse: defineAction({
    description: "唤醒 Muse 执行整理/修改/检索记忆、运行审计或立即旁聊清理扫描（派发指令引用 ~/workspace/custom-skills/memory-management/SKILL.md 作为整理/审计协议入口）；整理内置重复/冲突/过时条目整理（明确重复合并正本、冲突与无法核实/需删除的过时编号列出待用户回复编号决策、过时能核实的原地更新标注日期，历史流水不因旧而删），整理与审计的 input 为可选补充提示词（不填按默认指令，也可填上一轮待决项的编号回复如「1A 2B」）；回复强制结构化（结论先行、重复/冲突待决/过时/其他变更分节、每条文件+行号+处理结果或待决问题、待决项编号带选项，禁止原始日志倾倒）；pushToMain=true 时任务本身不推送（唤醒任务环境没有 chat.send_message，让任务自己推送必然失败）：任务只回写结构化结论，服务端把结论（摘要+待决编号询问+sessionId）存入待推送队列，由有发送能力的主代理用 listPendingPushes 领取、推送到主聊天并用 markPushed 回写回执；入队时服务端同步待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数与 id），每分钟纯脚本钩子只读镜像、空静默零 AI、有待推送才唤醒主代理领取推送（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）；空间如实显示待推送/已推送/推送失败，用户无需操作（空间仍保留完整回复）；同一对话框多次发送共用一个 sessionId，每次发送是该会话下的一轮，派发时自动附带该会话最近 20 轮上下文（约 3 万字上限，截断会声明），结果回写到空间的任务记录。",
    request: z.object({
      kind: z.enum(["organize", "modify", "search", "audit", "cleanup"]),
      input: z.string().max(2000).default(""),
      sessionId: z.string().trim().max(100).default(""),
      pushToMain: z.boolean().default(false),
    }),
    response: z.object({ runId: z.number(), sessionId: z.string(), ok: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) throw new Error("只有用户能唤醒 Muse 处理记忆。");
      if ((args.kind === "modify" || args.kind === "search") && !args.input.trim()) {
        throw new Error(args.kind === "modify" ? "先写清要修改什么。" : "先输入检索关键词。");
      }
      return startWake(
        ctx,
        args.kind,
        args.input.trim(),
        args.sessionId,
        undefined,
        args.pushToMain,
      );
    },
  }),

  setHookDesired: defineAction({
    description: "启停记忆钩子：服务端脚本直改钩子定义 JSON 的 enabled 字段并回读验证（纯脚本零 AI、不唤醒 Muse、不产生任务记录），立即生效；历史 kind=toggle 记录保留展示、不再新增。",
    request: z.object({
      hookId: z.enum(["side-chat-memory-daily-cleanup", "memory-architecture-audit", "memory-pending-push-watch", "memory-snapshot-daily"]),
      enabled: z.boolean(),
    }),
    response: z.object({ ok: z.boolean(), enabled: z.boolean().nullable(), error: z.string() }),
    privileged: [Contracts.setHookEnabled],
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, enabled: null, error: "只有用户能启停记忆钩子。" };
      let result: { ok: boolean; enabled: boolean | null; error: string };
      try {
        result = await ctx.executePrivileged(Contracts.setHookEnabled, args);
      } catch (e) {
        result = { ok: false, enabled: null, error: `钩子启停直写失败：${e instanceof Error ? e.message : String(e)}` };
      }
      const db = ctx.db<typeof schema>();
      if (result.ok) {
        // Direct write already took effect: clear any stale desired
        // state so the page never shows a phantom 待生效, and patch the
        // stored snapshot so the card flips immediately even before
        // the next snapshot sync.
        await db.delete(schema.hookDesired).where(eq(schema.hookDesired.hookId, args.hookId));
        const snapshot = await loadSnapshot(ctx);
        const hook = snapshot?.hooks.find((h) => h.id === args.hookId);
        if (snapshot && hook) {
          hook.enabled = args.enabled;
          await db
            .update(schema.memorySnapshot)
            .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
            .where(eq(schema.memorySnapshot.id, 1));
        }
      } else {
        // Honest failure: record the desired state so the page shows
        // 待生效 instead of pretending it toggled. No AI fallback.
        await db
          .insert(schema.hookDesired)
          .values({ hookId: args.hookId, desiredEnabled: args.enabled ? 1 : 0, requestedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.hookDesired.hookId,
            set: { desiredEnabled: args.enabled ? 1 : 0, requestedAt: new Date() },
          });
      }
      return result;
    },
  }),

  stopRuns: defineAction({
    description: "停止执行中的任务：按 sessionId 停该会话全部执行中轮次、按 runId 停单轮、或 allRunning=true 一次停全部执行中任务（批量合并一次操作）。标记为已取消并清空 token，迟到回写会被拒绝；后台任务本身无法从空间强杀，停止表示空间不再等待它。running 超过 10 分钟未回写会在打开空间/轮询时自动标记超时失败。",
    request: z.object({
      sessionId: z.string().trim().max(100).default(""),
      runId: z.number().int().positive().optional(),
      allRunning: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), stopped: z.number(), error: z.string() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, stopped: 0, error: "只有用户能停止任务。" };
      if (!args.allRunning && !args.sessionId && !args.runId) {
        return { ok: false, stopped: 0, error: "没有指定要停止的任务。" };
      }
      await expireStaleRuns(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.taskRuns)
        .where(eq(schema.taskRuns.status, "running"))
        .limit(500);
      const targets = rows.filter(
        (r) =>
          args.allRunning ||
          (args.runId !== undefined && r.id === args.runId) ||
          (!!args.sessionId && (r.sessionId || `legacy-${r.id}`) === args.sessionId),
      );
      for (const r of targets) {
        await db
          .update(schema.taskRuns)
          .set({
            status: "cancelled",
            summary:
              r.summary.trim() ||
              "已手动停止：空间不再等待该任务回写。后台任务若仍在运行，其迟到回写会被拒绝、不会覆盖此状态；需要的话重新发送一次。",
            token: "",
            finishedAt: new Date(),
          })
          .where(eq(schema.taskRuns.id, r.id));
      }
      return { ok: true, stopped: targets.length, error: "" };
    },
  }),

  saveTaskResult: defineAction({
    description: "唤醒任务完成后由 Muse 调用，把执行结果摘要写回空间的任务记录；必须带 sessionId，回复归入该会话。用户勾选了结论推送到主聊天时，任务不要自己推送（任务环境没有 chat.send_message）：只回写 summary，服务端自动把结论存入待推送队列并同步待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数与 id），每分钟静默钩子发现后唤醒主代理领取推送到主聊天并回写 markPushed 回执；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底。",
    request: z.object({
      runId: z.number().int().positive(),
      sessionId: z.string().trim().min(1).max(100),
      token: z.string().min(1).max(100),
      // Structured auditable replies (numbered decision lists) can run
      // long; 8000 chars truncated them mid-list.
      summary: z.string().min(1).max(24000),
      failed: z.boolean().default(false),
      /** Deprecated, ignored: tasks cannot push (no chat.send_message in
          the task environment), so a task-reported receipt is never
          trusted. Kept accepted so in-flight old dispatches don't break;
          the real receipt comes from the main agent via markPushed. */
      pushedToMain: z.boolean().default(false),
      pushError: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean() }),
    privileged: [Contracts.writePendingMirror],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [run] = await db
        .select()
        .from(schema.taskRuns)
        .where(eq(schema.taskRuns.id, args.runId));
      if (
        !run ||
        run.status !== "running" ||
        !run.token ||
        run.token !== args.token ||
        (run.sessionId || `legacy-${run.id}`) !== args.sessionId
      ) {
        return { ok: false };
      }
      const now = new Date();
      await db
        .update(schema.taskRuns)
        .set({
          status: args.failed ? "failed" : "done",
          summary: args.summary,
          finishedAt: now,
        })
        .where(eq(schema.taskRuns.id, args.runId));
      // Checked 「结论推送到主聊天」: queue the conclusion for the main
      // agent (the only channel that can actually send) and wake it to
      // check the queue. A legacy repush turn queues its original run's
      // conclusion instead of its own. Unchecked runs never queue.
      if (run.pushToMain === 1 && run.pushedToMain !== 1) {
        let target: TaskRunRow = { ...run, summary: args.summary };
        if (run.kind === "repush" && run.repushOfRunId) {
          const [original] = await db
            .select()
            .from(schema.taskRuns)
            .where(eq(schema.taskRuns.id, run.repushOfRunId));
          if (original) target = original;
        }
        await enqueuePendingPush(ctx, target, target.summary);
      }
      return { ok: true };
    },
  }),

  saveSnapshot: defineAction({
    description: "保存 Muse 从本机采集的真实记忆快照（文件清单与内容、审计结果、钩子触发记录），供页面在实时读取不可用时展示；空数据会被拒绝；按 contentHash 增量合并（未变化文件可不带内容、保留已存内容）；保存后自动清理原文已修改/删除的失效限制文案白名单记录并服务端直写 restriction-whitelist.json 同步旁聊钩子（零 AI、不产生任务记录）；若有勾选推送的结论在待推送队列里，同步待推送镜像供每分钟脚本钩子唤醒主代理领取推送。每日快照由纯脚本钩子采集、打开空间时零 AI 增量导入，本动作是手动/兜底通道。",
    request: z.object({
      stateBase64: z.string().min(100).max(12_000_000),
      token: z.string().max(100).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      summary: z.string(),
      error: z.string(),
      prunedWhitelist: z.number(),
    }),
    privileged: [Contracts.writePendingMirror, Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Owner, or the spawned agent carrying a running run's token.
      let authorized = isOwner(ctx);
      if (!authorized && args.token) {
        const [run] = await db
          .select()
          .from(schema.taskRuns)
          .where(eq(schema.taskRuns.token, args.token));
        authorized = !!run && run.status === "running";
      }
      if (!authorized) {
        return { ok: false, summary: "", error: "只有用户或被唤醒的 Muse 能推送快照。", prunedWhitelist: 0 };
      }
      let parsed: Snapshot;
      try {
        const binary = atob(args.stateBase64);
        const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
        const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const result = snapshotSchema.safeParse(json);
        if (!result.success) {
          return { ok: false, summary: "", error: `快照数据不完整，已拒绝：${result.error.issues[0]?.message ?? "格式错误"}`, prunedWhitelist: 0 };
        }
        parsed = result.data;
      } catch (e) {
        return { ok: false, summary: "", error: `快照解析失败，已拒绝：${e instanceof Error ? e.message : String(e)}`, prunedWhitelist: 0 };
      }
      // Incremental merge: an incoming file whose contentHash matches
      // the stored one may omit content; keep the stored content then.
      const stored = await loadSnapshot(ctx);
      if (stored) {
        const oldByPath = new Map(stored.files.map((f) => [f.path, f]));
        for (const f of parsed.files) {
          const old = oldByPath.get(f.path);
          if (old && f.contentHash && old.contentHash === f.contentHash && !f.content) {
            f.content = old.content;
          }
        }
        const oldBackups = new Map(stored.backups.map((b) => [b.name, b]));
        for (const b of parsed.backups) {
          const old = oldBackups.get(b.name);
          if (old && !b.content && !b.truncated) b.content = old.content;
        }
      }
      const { summary, prunedWhitelist } = await storeSnapshot(ctx, parsed);
      return { ok: true, summary, error: "", prunedWhitelist };
    },
  }),

  scanRestrictions: defineAction({
    description: "扫描全部记忆文件（含 L0、主题、每日流水、人物页与用户自定义记忆，脚本与守卫默认不扫）里的拒绝/限制话术，逐行列出命中供用户勾选删除或加入白名单；带索引缓存：文件 contentHash 未变时复用上次命中、不重扫（白名单过滤在缓存之后，白名单增删不使缓存失效），返回 cachedFiles/rescannedFiles；白名单条目自动排除并计数，原文已修改/删除的失效白名单记录自动清理并服务端直写 restriction-whitelist.json 同步旁聊钩子（零 AI、不产生任务记录、不刷新页面，返回 whitelistCount 供界面原地更新计数），授权标记不算确认、永不自动删除命中行。",
    request: z.object({ includeScripts: z.boolean().default(false) }),
    response: z.object({
      hits: z.array(restrictionHitOut),
      totalHits: z.number(),
      excludedWhitelist: z.number(),
      scannedFiles: z.number(),
      truncatedFiles: z.number(),
      capped: z.boolean(),
      snapshotAt: z.string(),
      patterns: z.array(z.object({ label: z.string(), desc: z.string() })),
      prunedWhitelist: z.number(),
      pruneSyncOk: z.boolean(),
      pruneSyncError: z.string(),
      whitelistCount: z.number(),
      cachedFiles: z.number(),
      rescannedFiles: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      const patterns = RESTRICTION_PATTERNS.map((p) => ({ label: p.label, desc: p.desc }));
      const empty = {
        hits: [],
        totalHits: 0,
        excludedWhitelist: 0,
        scannedFiles: 0,
        truncatedFiles: 0,
        capped: false,
        snapshotAt: "",
        patterns,
        prunedWhitelist: 0,
        pruneSyncOk: true,
        pruneSyncError: "",
        whitelistCount: 0,
        cachedFiles: 0,
        rescannedFiles: 0,
      };
      if (!isOwner(ctx)) return { ...empty, error: "只有用户能扫描限制文案。" };
      const snapshot = await loadSnapshot(ctx);
      if (!snapshot) {
        return { ...empty, error: "尚无记忆快照，无法扫描；请先点「同步快照」再扫。" };
      }
      // Drop stale whitelist records first so the exclusion set and the
      // sidebar count only ever carry still-valid entries.
      const prune = await pruneStaleWhitelist(ctx, snapshot);
      const db = ctx.db<typeof schema>();
      const whitelist = new Set(
        (await db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist)).map(
          (r) => r.hash,
        ),
      );
      const hits: Array<z.infer<typeof restrictionHitOut>> = [];
      let totalHits = 0;
      let excludedWhitelist = 0;
      let scannedFiles = 0;
      let truncatedFiles = 0;
      let cachedFiles = 0;
      let rescannedFiles = 0;
      const HIT_CAP = 3000;
      // Index cache: unchanged files (same contentHash) reuse their
      // cached hits; only changed/new files get the line-by-line scan.
      const cacheRows = await db.select().from(schema.restrictionScanCache).limit(1000);
      const cacheByPath = new Map(cacheRows.map((r) => [r.path, r]));
      const livePaths = new Set(snapshot.files.map((f) => f.path));
      for (const row of cacheRows) {
        if (!livePaths.has(row.path)) {
          await db.delete(schema.restrictionScanCache).where(eq(schema.restrictionScanCache.path, row.path));
        }
      }
      type CachedHit = z.infer<typeof restrictionHitOut>;
      const scanOneFile = (f: Snapshot["files"][number]): CachedHit[] => {
        const out: CachedHit[] = [];
        const lines = f.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (!line.trim()) continue;
          const labels: string[] = [];
          let matched = "";
          for (const p of RESTRICTION_PATTERNS) {
            const m = p.re.exec(line);
            if (m) {
              labels.push(p.label);
              if (!matched) matched = m[0];
            }
          }
          if (labels.length === 0) continue;
          const text = line.trim().slice(0, 2000);
          out.push({ hash: restrictionHash(f.path, text), path: f.path, group: f.group, line: i + 1, text, labels, matched });
        }
        return out;
      };
      for (const f of snapshot.files) {
        if (!args.includeScripts && f.group.startsWith("脚本与守卫")) continue;
        scannedFiles += 1;
        if (f.truncated) truncatedFiles += 1;
        const cacheKey = f.contentHash || restrictionHash(f.path, f.content);
        let fileHits: CachedHit[] | null = null;
        const cached = cacheByPath.get(f.path);
        if (cached && cached.contentHash === cacheKey) {
          try {
            const parsedCache: unknown = JSON.parse(cached.hitsJson);
            if (Array.isArray(parsedCache)) fileHits = parsedCache as CachedHit[];
          } catch {
            fileHits = null;
          }
        }
        if (fileHits) {
          cachedFiles += 1;
          // Group may have moved since caching; hits carry current group.
          fileHits = fileHits.map((h) => ({ ...h, group: f.group }));
        } else {
          rescannedFiles += 1;
          fileHits = scanOneFile(f);
          await db
            .insert(schema.restrictionScanCache)
            .values({ path: f.path, contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() })
            .onConflictDoUpdate({
              target: schema.restrictionScanCache.path,
              set: { contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() },
            });
        }
        for (const hit of fileHits) {
          if (whitelist.has(hit.hash)) {
            excludedWhitelist += 1;
            continue;
          }
          totalHits += 1;
          if (hits.length < HIT_CAP) hits.push(hit);
        }
      }
      return {
        hits,
        totalHits,
        excludedWhitelist,
        scannedFiles,
        truncatedFiles,
        capped: totalHits > hits.length,
        snapshotAt: snapshot.capturedAt,
        patterns,
        prunedWhitelist: prune.pruned,
        pruneSyncOk: prune.syncOk,
        pruneSyncError: prune.syncError,
        whitelistCount: whitelist.size,
        cachedFiles,
        rescannedFiles,
        error: "",
      };
    },
  }),

  listWhitelist: defineAction({
    description: "列出限制文案白名单：用户主动确认保留、下次扫描自动排除的条目（文件、行号、片段、加入时间）；打开时先按当前快照自动清理原文已修改/删除的失效记录，并服务端直写 ~/workspace/memory-tools/restriction-whitelist.json 同步旁聊钩子（纯脚本零 AI、不唤醒 Muse、不产生任务记录、不刷新页面），返回清理条数与 whitelistCount 供界面原地更新计数。",
    request: z.object({}),
    response: z.object({
      items: z.array(whitelistItemOut),
      prunedWhitelist: z.number(),
      pruneSyncOk: z.boolean(),
      pruneSyncError: z.string(),
      whitelistCount: z.number(),
      error: z.string(),
    }),
    privileged: [Contracts.writeRestrictionWhitelist],
    async handler(ctx) {
      if (!isOwner(ctx))
        return {
          items: [],
          prunedWhitelist: 0,
          pruneSyncOk: true,
          pruneSyncError: "",
          whitelistCount: 0,
          error: "只有用户能查看限制文案白名单。",
        };
      const prune = await pruneStaleWhitelist(ctx, await loadSnapshot(ctx));
      // One direct script write per open (prune already wrote when it
      // removed records): keeps the hook JSON converged with the DB even
      // if an older sync left it stale. Zero AI, no task record, and no
      // query invalidation — the page never reloads for this.
      const sync =
        prune.pruned > 0
          ? { syncOk: prune.syncOk, syncError: prune.syncError }
          : await writeWhitelistFile(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.restrictionWhitelist)
        .orderBy(desc(schema.restrictionWhitelist.addedAt))
        .limit(2000);
      return {
        items: rows.map((r) => ({
          hash: r.hash,
          path: r.path,
          line: r.lineNo,
          snippet: r.snippet,
          addedAt: fmtTimeFull(r.addedAt),
        })),
        prunedWhitelist: prune.pruned,
        pruneSyncOk: sync.syncOk,
        pruneSyncError: sync.syncError,
        whitelistCount: rows.length,
        error: "",
      };
    },
  }),

  addToWhitelist: defineAction({
    description: "把用户在扫描结果里勾选确认保留的限制文案加入白名单（批量合并一次写入），下次扫描自动排除；服务端直写 ~/workspace/memory-tools/restriction-whitelist.json 供旁聊清理钩子共用排除，纯脚本零 AI、不唤醒 Muse、不产生任务记录、不刷新页面，返回 whitelistCount 供界面原地更新计数；只有用户主动确认才加入，行内的授权标记不算确认。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(200),
            line: z.number().int().min(0),
            text: z.string().min(1).max(2000),
          }),
        )
        .min(1)
        .max(1000),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      error: z.string(),
      syncOk: z.boolean(),
      syncError: z.string(),
      whitelistCount: z.number(),
    }),
    privileged: [Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, added: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0 };
      const seen = new Set<string>();
      const valid = args.items.filter((it) => {
        if (restrictionHash(it.path, it.text) !== it.hash || seen.has(it.hash)) return false;
        seen.add(it.hash);
        return true;
      });
      if (valid.length === 0) {
        return { ok: false, added: 0, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再加入白名单。", syncOk: false, syncError: "", whitelistCount: 0 };
      }
      const db = ctx.db<typeof schema>();
      for (const it of valid) {
        await db
          .insert(schema.restrictionWhitelist)
          .values({ hash: it.hash, path: it.path, lineNo: it.line, snippet: it.text.slice(0, 500), addedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.restrictionWhitelist.hash,
            set: { lineNo: it.line, snippet: it.text.slice(0, 500) },
          });
      }
      // Batch add merges into ONE direct script write of the hook JSON:
      // no AI wake, no task record, no query invalidation / page reload.
      const sync = await writeWhitelistFile(ctx);
      return { ok: true, added: valid.length, error: "", ...sync };
    },
  }),

  removeFromWhitelist: defineAction({
    description: "从限制文案白名单移除选中条目，或清空全部（all=true）；移除后下次扫描会重新出现；服务端直写更新后的 ~/workspace/memory-tools/restriction-whitelist.json 供旁聊清理钩子共用，纯脚本零 AI、不唤醒 Muse、不产生任务记录、不刷新页面，返回 whitelistCount 供界面原地更新计数。",
    request: z.object({
      hashes: z.array(z.string().min(1).max(100)).max(2000).default([]),
      all: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      removed: z.number(),
      error: z.string(),
      syncOk: z.boolean(),
      syncError: z.string(),
      whitelistCount: z.number(),
    }),
    privileged: [Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, removed: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0 };
      if (!args.all && args.hashes.length === 0) {
        return { ok: false, removed: 0, error: "没有选中要移除的白名单条目。", syncOk: false, syncError: "", whitelistCount: 0 };
      }
      const db = ctx.db<typeof schema>();
      let removed = 0;
      if (args.all) {
        const rows = await db.select({ hash: schema.restrictionWhitelist.hash }).from(schema.restrictionWhitelist);
        removed = rows.length;
        await db.delete(schema.restrictionWhitelist);
      } else {
        const gone = await db
          .delete(schema.restrictionWhitelist)
          .where(inArray(schema.restrictionWhitelist.hash, [...new Set(args.hashes)]))
          .returning({ hash: schema.restrictionWhitelist.hash });
        removed = gone.length;
      }
      // One direct script write of the hook JSON: no AI wake, no task
      // record, no query invalidation / page reload.
      const sync = await writeWhitelistFile(ctx);
      return { ok: true, removed, error: "", ...sync };
    },
  }),

  deleteRestrictionLines: defineAction({
    description: "删除用户在限制文案扫描结果里勾选的条目：服务端脚本直删（逐文件先备份到 ~/workspace/memory-tools/backups/、按原文精确匹配删行含从属 quote/claim/来源子行、回读验证、跑记忆审计），纯脚本零 AI、不唤醒 Muse、不产生任务记录；批量勾选合并一次操作、一次汇总提示。原文已不存在的条目报未找到、不硬删相近行；不登记任何白名单或授权。删除后同步更新空间快照与扫描缓存，重新扫描不会再出现已删行。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(200),
            line: z.number().int().min(1),
            text: z.string().min(1).max(2000),
          }),
        )
        .min(1)
        .max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.number(),
      notFound: z.number(),
      files: z.array(
        z.object({
          path: z.string(),
          deleted: z.number(),
          notFound: z.number(),
          backupPath: z.string(),
          error: z.string(),
        }),
      ),
      auditOk: z.boolean().nullable(),
      auditWarnings: z.array(z.string()),
      error: z.string(),
    }),
    privileged: [Contracts.deleteRestrictionLines],
    async handler(ctx, args) {
      const empty = { deleted: 0, notFound: 0, files: [], auditOk: null, auditWarnings: [] as string[] };
      if (!isOwner(ctx)) return { ok: false, ...empty, error: "只有用户能删除限制文案。" };
      const valid = args.items.filter((it) => restrictionHash(it.path, it.text) === it.hash);
      if (valid.length === 0) {
        return { ok: false, ...empty, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再删除。" };
      }
      let result: Awaited<ReturnType<typeof ctx.executePrivileged<typeof Contracts.deleteRestrictionLines>>>;
      try {
        result = await ctx.executePrivileged(Contracts.deleteRestrictionLines, {
          items: valid.map((it) => ({ path: it.path, line: it.line, text: it.text })),
        });
      } catch (e) {
        return {
          ok: false,
          ...empty,
          error: `脚本直删失败，未删除任何条目：${e instanceof Error ? e.message : String(e)}`,
        };
      }
      if (result.deleted > 0) {
        // Keep the stored snapshot consistent with the real files so
        // an immediate rescan does not resurrect deleted lines: apply
        // the same exact-text removal to snapshot content, drop the
        // scan-cache rows for touched files, and clear contentHash so
        // the next import/scan treats them as changed.
        const snapshot = await loadSnapshot(ctx);
        if (snapshot) {
          const byPath = new Map<string, typeof valid>();
          for (const it of valid) {
            const list = byPath.get(it.path);
            if (list) list.push(it);
            else byPath.set(it.path, [it]);
          }
          for (const [path, fileItems] of byPath) {
            const file = snapshot.files.find((f) => f.path === path);
            if (!file || file.truncated) continue;
            const lines = file.content.split("\n");
            const removeIdx = new Set<number>();
            for (const it of fileItems) {
              let best = -1;
              let bestDist = Number.POSITIVE_INFINITY;
              for (let i = 0; i < lines.length; i++) {
                if (removeIdx.has(i)) continue;
                if ((lines[i] ?? "").trim().slice(0, 2000) !== it.text) continue;
                const dist = Math.abs(i + 1 - it.line);
                if (dist < bestDist) {
                  bestDist = dist;
                  best = i;
                }
              }
              if (best < 0) continue;
              removeIdx.add(best);
              for (let j = best + 1; j < lines.length; j++) {
                if (/^\s+(quote|claim|sources?|原文|来源)\s*[:：]/i.test(lines[j] ?? "")) removeIdx.add(j);
                else break;
              }
            }
            if (removeIdx.size === 0) continue;
            file.content = lines.filter((_, i) => !removeIdx.has(i)).join("\n");
            file.chars = file.content.length;
            file.sizeBytes = new TextEncoder().encode(file.content).length;
            file.contentHash = "";
            if (path === "~/MEMORY.md") snapshot.memoryChars = file.content.length;
          }
          const db = ctx.db<typeof schema>();
          await db
            .update(schema.memorySnapshot)
            .set({ stateJson: JSON.stringify(snapshot), updatedAt: new Date() })
            .where(eq(schema.memorySnapshot.id, 1));
          for (const path of byPath.keys()) {
            await db
              .delete(schema.restrictionScanCache)
              .where(eq(schema.restrictionScanCache.path, path));
          }
        }
        // Hot update: the client rescans and patches in
        // place, preserving scroll/selection; no page reload.
      }
      return result;
    },
  }),

  listPendingPushes: defineAction({
    description: "主代理领取待推送队列：列出勾选了「结论推送到主聊天」、已完成但尚未推送到主聊天的结论（pushText 为可直接原样推送的全文：结论摘要作开头+全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）+sessionId，summary 为完整结构化回复）。唤醒任务环境没有 chat.send_message、任务自己推不了，推送必须由有发送能力的主代理执行：领取后把每条完整推送到主聊天，不得只推摘要、不得删减待决项，使用户看完即可回复编号决策；成功后调用 markPushed {id, ok:true}，失败调用 markPushed {id, ok:false, error:原因} 保留队列自动重试。处理完把待推送镜像 ~/workspace/memory-tools/pending-push.json 同步为剩余状态（只写 count 与 ids，不含结论原文）；每分钟静默钩子只读镜像、空静默零 AI、有才唤醒（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）。用户回复编号后主代理按 memory-management skill 执行并同步回空间会话。仅用户/主代理可见。",
    request: z.object({}),
    response: z.object({
      pushes: z.array(
        z.object({
          id: z.number(),
          runId: z.number(),
          sessionId: z.string(),
          kind: z.string(),
          kindLabel: z.string(),
          title: z.string(),
          pushText: z.string(),
          summary: z.string(),
          status: z.string(),
          attempts: z.number(),
          error: z.string(),
          createdAt: z.string(),
        }),
      ),
      error: z.string(),
    }),
    privileged: [Contracts.writePendingMirror],
    async handler(ctx) {
      if (!isOwner(ctx)) return { pushes: [], error: "只有用户/主代理能领取待推送队列。" };
      const rows = await claimablePushes(ctx);
      // Self-heal the 1-minute hook's mirror from the real queue.
      await syncPendingMirror(ctx);
      return {
        pushes: rows.map((p) => ({
          id: p.id,
          runId: p.runId,
          sessionId: p.sessionId,
          kind: p.kind,
          kindLabel: KIND_LABELS[p.kind] ?? p.kind,
          title: p.title,
          pushText: p.pushText,
          summary: p.summary,
          status: p.status,
          attempts: p.attempts,
          error: p.error,
          createdAt: fmtTimeFull(p.createdAt),
        })),
        error: "",
      };
    },
  }),

  markPushed: defineAction({
    description: "主代理推送回执：把 listPendingPushes 领取的条目推送到主聊天后调用。ok=true 表示已真正推送成功，空间显示「已推送主聊天」与时间；ok=false 并传 error 原因，条目保留在队列（状态推送失败）等主代理下次检查自动重试，用户无需操作。不要在未真正发送时传 ok=true。回执后服务端同步待推送镜像（~/workspace/memory-tools/pending-push.json，只含剩余条数与 id），每分钟静默钩子据此空静默/有唤醒；主代理也应把镜像同步为剩余状态作双保险。",
    request: z.object({
      id: z.number().int().positive(),
      ok: z.boolean(),
      error: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string() }),
    privileged: [Contracts.writePendingMirror],
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "", error: "只有用户/主代理能回写推送回执。" };
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.pendingPushes)
        .where(eq(schema.pendingPushes.id, args.id));
      if (!row) return { ok: false, status: "", error: "待推送条目不存在（可能已被处理）。" };
      if (row.status === "pushed") {
        await syncPendingMirror(ctx);
        return { ok: true, status: "pushed", error: "" };
      }
      const now = new Date();
      const status = args.ok ? ("pushed" as const) : ("failed" as const);
      const error = args.ok ? "" : args.error || "主代理推送失败（未注明原因）";
      await db
        .update(schema.pendingPushes)
        .set({
          status,
          attempts: row.attempts + 1,
          error,
          updatedAt: now,
          pushedAt: args.ok ? now : row.pushedAt,
        })
        .where(eq(schema.pendingPushes.id, args.id));
      await db
        .update(schema.taskRuns)
        .set({
          pushedToMain: args.ok ? 1 : 0,
          pushedAt: args.ok ? now : null,
          pushError: error,
        })
        .where(eq(schema.taskRuns.id, row.runId));
      await syncPendingMirror(ctx);
      return { ok: true, status, error: "" };
    },
  }),

  refreshMemory: defineAction({
    description: "同步记忆快照，零 AI 优先：先增量导入纯脚本钩子每日 02:20 采集的 ~/workspace/memory-tools/memory-snapshot.json（只传 contentHash 变化的文件）。mode=auto（定时调用）只做零 AI 导入、绝不唤醒 AI；mode=manual（页面「同步快照」按钮）导入失败时才唤醒 Muse 采集推送兜底。同时同步待推送镜像，每分钟纯脚本钩子发现待推送后唤醒主代理领取推送（零 AI 检查）。每日刷新不再需要 AI 定时任务：脚本钩子采集 + 打开空间/手动同步时增量导入。",
    request: z.object({
      mode: z.enum(["auto", "manual"]).default("auto"),
    }),
    response: z.object({ ok: z.boolean(), snapshotAt: z.string(), summary: z.string() }),
    privileged: [Contracts.writePendingMirror, Contracts.readCollectedSnapshot, Contracts.writeRestrictionWhitelist],
    async handler(ctx, args) {
      // Scheduled and post-submit runs arrive as the owner's delegate
      // (isOwner true); a missing or non-owner viewer is never authorized.
      if (!isOwner(ctx)) {
        return { ok: false, snapshotAt: "", summary: "只有用户能刷新。" };
      }
      // Zero-AI path first: import the script-collected snapshot file.
      const imported = await importCollectedSnapshot(ctx);
      await syncPendingMirror(ctx);
      if (imported.ok) {
        return { ok: true, snapshotAt: imported.capturedAt, summary: imported.summary };
      }
      if (args.mode === "auto") {
        // Scheduled path never wakes AI: the daily script hook keeps
        // collecting, and the next open/manual sync imports it.
        const snapshot = await loadSnapshot(ctx);
        return {
          ok: false,
          snapshotAt: snapshot?.capturedAt ?? "",
          summary: `零 AI 导入脚本采集快照未成功（${imported.error}），定时刷新不唤醒 AI；每日纯脚本钩子仍在采集，打开空间或手动点「同步快照」时会再导入。`,
        };
      }
      const snapshot = await loadSnapshot(ctx);
      const { ok } = await startSnapshotRefresh(ctx, "手动同步快照（零 AI 导入不可用，唤醒 Muse 采集兜底）");
      return {
        ok,
        snapshotAt: snapshot?.capturedAt ?? "",
        summary: ok
          ? `零 AI 导入不可用（${imported.error}），已唤醒 Muse 采集并推送最新快照${snapshot ? `（当前快照采集于 ${snapshot.capturedAt}）` : "（当前尚无快照）"}，完成后页面自动更新。`
          : "唤醒 Muse 失败，快照未刷新。",
      };
    },
  }),
} satisfies ActionsModule;
