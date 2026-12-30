// actions/restrictions.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import { isEvidenceLogPath, isReadonlyScriptPath, normalizeManagedPath } from "../pathPolicy";
import * as schema from "../schema";
import { restrictionScanCachePlan, cappedList, codePointLength } from "../serverLogic";
import { fmtTimeFull, isOwner, keyedSerializer, loadEffectiveScopeEntries, loadWritableScopeEntries, removedDefaultWriteError, sha256Hex } from "../domain/db";
import { enqueueWhitelistSync, pruneStaleWhitelist, RESTRICTION_PATTERNS, restrictionHash } from "../domain/restrictions";
import { EMPTY_WRITE_QUEUE, restrictionHitOut, whitelistItemOut, writeQueueOut, type WriteQueueSummary } from "../domain/schemas";
import { fmtCapturedAt, loadSnapshot, type Snapshot, updateSnapshotOptimistic } from "../domain/snapshot";
import { deleteLinesContextHashAt, type DeleteLinesStage, type DeleteLinesStageItem, enqueueWriteOp, SUBORDINATE_LINE_RE } from "../domain/writeQueueEnqueue";
import { loadPendingWriteOp, loadWriteQueueSummary } from "../domain/writeQueueState";

export const restrictionActions = {
  scanRestrictions: defineAction({
    description: "扫描全部记忆文件（含 L0、主题、每日流水、人物页与用户自定义记忆，脚本与守卫默认不扫，证据流水 memory/evidence-*.md 永不扫——它是脚本写的汇报证据、引用限制话术不算命中）里的拒绝/限制话术，逐行列出命中供用户勾选删除或加入白名单；带索引缓存：文件 contentHash 未变时复用上次命中、不重扫（白名单过滤在缓存之后，白名单增删不使缓存失效），返回 cachedFiles/rescannedFiles；白名单条目自动排除并计数，原文已修改/删除的失效白名单记录自动清理，白名单同步旁聊钩子文件入写队列、离开空间时统一落盘（不刷新页面，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数），授权标记不算确认、永不自动删除命中行。",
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
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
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
        writeQueue: EMPTY_WRITE_QUEUE,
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
          const text = line.trim(); // full line: hash/snippet contract, no truncation
          out.push({ hash: restrictionHash(f.path, text), path: f.path, group: f.group, line: i + 1, text, labels, matched });
        }
        return out;
      };
      for (const f of snapshot.files) {
        // Evidence logs quote past reports verbatim (restriction
        // wording included): never scan them, and drop any stale
        // cached hits from before this exclusion existed.
        if (isEvidenceLogPath(f.path)) {
          if (cacheByPath.has(f.path)) {
            await db
              .delete(schema.restrictionScanCache)
              .where(eq(schema.restrictionScanCache.path, f.path));
          }
          continue;
        }
        if (!args.includeScripts && f.group.startsWith("脚本与守卫")) continue;
        scannedFiles += 1;
        if (f.truncated) truncatedFiles += 1;
        // Cache completeness (restrictionScanCachePlan): only a
        // complete file may reuse/populate the cache. Partial
        // (truncated / chars beyond carried content / hash
        // mismatch) hits used to be cached under the full
        // contentHash and replayed as complete once the budget
        // recovered. Partial files rescan fresh and leave no
        // cache row behind.
        const carriedHash = /^[0-9a-f]{64}$/.test(f.contentHash)
          ? await sha256Hex(f.content)
          : undefined;
        const cachePlan = restrictionScanCachePlan({
          ...f,
          carriedHash,
          fallbackHash: restrictionHash(f.path, f.content),
        });
        const cacheKey = cachePlan.cacheKey;
        let fileHits: CachedHit[] | null = null;
        const cached = cacheByPath.get(f.path);
        if (cacheKey && cached && cached.contentHash === cacheKey) {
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
          if (cacheKey) {
            await db
              .insert(schema.restrictionScanCache)
              .values({ path: f.path, contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() })
              .onConflictDoUpdate({
                target: schema.restrictionScanCache.path,
                set: { contentHash: cacheKey, hitsJson: JSON.stringify(fileHits), scannedAt: new Date() },
              });
          } else if (cached) {
            // Drop any stale row for a now-partial file so it can
            // never be replayed as complete later.
            await db
              .delete(schema.restrictionScanCache)
              .where(eq(schema.restrictionScanCache.path, f.path));
          }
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
        snapshotAt: fmtCapturedAt(snapshot.capturedAt),
        patterns,
        prunedWhitelist: prune.pruned,
        pruneSyncOk: prune.syncOk,
        pruneSyncError: prune.syncError,
        whitelistCount: whitelist.size,
        cachedFiles,
        rescannedFiles,
        writeQueue: await loadWriteQueueSummary(ctx),
        error: "",
      };
    },
  }),
  listWhitelist: defineAction({
    description: "列出限制文案白名单：用户主动确认保留、下次扫描自动排除的条目（文件、行号、片段、加入时间）；打开时先按当前快照自动清理原文已修改/删除的失效记录，白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘（不刷新页面），返回清理条数、whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数。",
    request: z.object({}),
    response: z.object({
      items: z.array(whitelistItemOut),
      prunedWhitelist: z.number(),
      pruneSyncOk: z.boolean(),
      pruneSyncError: z.string(),
      whitelistCount: z.number(),
      capped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx))
        return {
          items: [],
          capped: false,
          prunedWhitelist: 0,
          pruneSyncOk: true,
          pruneSyncError: "",
          whitelistCount: 0,
          writeQueue: EMPTY_WRITE_QUEUE,
          error: "只有用户能查看限制文案白名单。",
        };
      const prune = await pruneStaleWhitelist(ctx, await loadSnapshot(ctx));
      // Enqueue one whitelist-sync per open (prune already enqueued
      // when it removed records; identical state already landed is
      // skipped): keeps the hook JSON converged with the DB after the
      // leave-flush. The page never reloads for this.
      const sync =
        prune.pruned > 0
          ? {
              syncOk: prune.syncOk,
              syncError: prune.syncError,
              writeQueue: await loadWriteQueueSummary(ctx),
            }
          : await enqueueWhitelistSync(ctx);
      const db = ctx.db<typeof schema>();
      const fetched = await db
        .select()
        .from(schema.restrictionWhitelist)
        .orderBy(desc(schema.restrictionWhitelist.addedAt))
        .limit(2001);
      const { items: rows, capped } = cappedList(fetched, 2000);
      const [countRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.restrictionWhitelist);
      return {
        capped,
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
        whitelistCount: Number(countRow?.n ?? rows.length),
        writeQueue: sync.writeQueue,
        error: "",
      };
    },
  }),
  addToWhitelist: defineAction({
    description: "把用户在扫描结果里勾选确认保留的限制文案加入白名单（批量合并），下次扫描立即自动排除、界面原地更新不刷新；白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数；只有用户主动确认才加入，行内的授权标记不算确认。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(300),
            line: z.number().int().min(0),
            text: z.string().min(1).max(100_000),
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
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, added: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: EMPTY_WRITE_QUEUE };
      const scopeEntries = await loadEffectiveScopeEntries(ctx);
      const seen = new Set<string>();
      const valid = args.items.flatMap((it) => {
        const path = normalizeManagedPath(it.path, scopeEntries);
        if (!path || restrictionHash(path, it.text) !== it.hash || seen.has(it.hash)) return [];
        seen.add(it.hash);
        return [{ ...it, path }];
      });
      if (valid.length === 0) {
        return { ok: false, added: 0, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再加入白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const db = ctx.db<typeof schema>();
      for (const it of valid) {
        await db
          .insert(schema.restrictionWhitelist)
          .values({ hash: it.hash, path: it.path, lineNo: it.line, snippet: it.text, addedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.restrictionWhitelist.hash,
            set: { lineNo: it.line, snippet: it.text },
          });
      }
      // Batch add merges into ONE queued whitelist-sync op (latest
      // state wins); page patches in place, never reloads.
      const sync = await enqueueWhitelistSync(ctx);
      return { ok: true, added: valid.length, error: "", ...sync };
    },
  }),
  removeFromWhitelist: defineAction({
    description: "从限制文案白名单移除选中条目，或清空全部（all=true）；移除后下次扫描会重新出现、界面原地更新不刷新；白名单同步旁聊钩子文件（~/workspace/memory-tools/restriction-whitelist.json）入写队列、离开空间时统一落盘，返回 whitelistCount 与 writeQueue 供界面原地更新计数与待落盘项数。",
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
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx))
        return { ok: false, removed: 0, error: "只有用户能管理限制文案白名单。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: EMPTY_WRITE_QUEUE };
      if (!args.all && args.hashes.length === 0) {
        return { ok: false, removed: 0, error: "没有选中要移除的白名单条目。", syncOk: false, syncError: "", whitelistCount: 0, writeQueue: await loadWriteQueueSummary(ctx) };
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
      // One queued whitelist-sync op; page patches in place. The
      // owner's own deletion carries the anti-wipe marker past the
      // apply-side guard: force=true for selected entries (single
      // or multi-select), all=true for the explicit clear-all —
      // but only when entries were actually removed. Removing
      // nothing (stale selection, clear-all on an already-empty
      // DB) exports unmarked, so an empty-DB export can never wipe
      // the hook file.
      const sync = await enqueueWhitelistSync(ctx, {
        force: !args.all && removed > 0,
        all: args.all && removed > 0,
      });
      return { ok: true, removed, error: "", ...sync };
    },
  }),
  deleteRestrictionLines: defineAction({
    description: "删除用户在限制文案扫描结果里勾选的条目：立即从空间快照删行、列表原地更新不刷新（重扫不会复活已删行），真实文件删行入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘（payload 带每文件 baseHash/afterHash 与每条上下文哈希，落盘脚本校验后才删：文件已变化冲突拒绝、重试已删报已删除过不误删第二处相同行；逐文件先备份到 ~/workspace/memory-tools/backups/、删行含从属 quote/claim/来源子行、回读验证、跑记忆审计）。多次勾选删除按 stages 合并为一项待落盘。原文已不存在的条目报未找到且不入队、不硬删相近行；快照中截断的文件整批拒绝（无法生成哈希校验）；不登记任何白名单或授权。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      items: z
        .array(
          z.object({
            hash: z.string().min(1).max(100),
            path: z.string().min(1).max(300),
            line: z.number().int().min(1),
            text: z.string().min(1).max(100_000),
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
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const empty = {
        deleted: 0,
        notFound: 0,
        files: [] as Array<{ path: string; deleted: number; notFound: number; backupPath: string; error: string }>,
        auditOk: null,
        auditWarnings: [] as string[],
        note: "",
      };
      if (!isOwner(ctx)) {
        return { ok: false, ...empty, error: "只有用户能删除限制文案。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Entry-point path policy (1.2): every item path must be inside
      // the CURRENT writable scope (static unremoved + state.added;
      // retiredCustom grace entries never authorize delete-lines);
      // one illegal path rejects the batch.
      const scopeEntries = await loadWritableScopeEntries(ctx);
      const normalizedItems: typeof args.items = [];
      for (const it of args.items) {
        const path = normalizeManagedPath(it.path, scopeEntries);
        if (!path) {
          return { ok: false, ...empty, error: `条目路径不在记忆管理范围内，未删除任何条目：${it.path}`, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        if (isReadonlyScriptPath(path)) {
          return { ok: false, ...empty, error: `执行类脚本只读，不能删行：${path}`, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        const removedErr = await removedDefaultWriteError(ctx, path);
        if (removedErr) {
          return { ok: false, ...empty, error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
        }
        normalizedItems.push({ ...it, path });
      }
      // Multiplicity semantics (shared with the apply script's
      // counting): identical text at several lines in one file is
      // several items — each selected occurrence deletes one line,
      // and the script's readback count must equal the number of
      // items carrying that text (not capped at 1). Only exact
      // duplicates (same hash+path+line, e.g. a double submit) are
      // deduped here.
      const seenOccurrence = new Set<string>();
      const valid = normalizedItems.filter((it) => {
        if (restrictionHash(it.path, it.text) !== it.hash) return false;
        const key = `${it.hash}\n${it.path}\n${it.line}`;
        if (seenOccurrence.has(key)) return false;
        seenOccurrence.add(key);
        return true;
      });
      if (valid.length === 0) {
        return { ok: false, ...empty, error: "条目校验失败（内容与扫描结果不一致），请重新扫描后再删除。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      // Optimistic snapshot removal (hot update; rescan cannot
      // resurrect deleted lines) + enqueue the real-file deletion
      // as guarded stages: per file, baseHash = sha256 of the
      // snapshot content the selection was made against, afterHash
      // = content after this batch's removals, and each item gets a
      // contextHash of its exact occurrence. Only occurrences
      // verified in the snapshot are enqueued — not-found items are
      // reported, never queued for a blind text match on disk, and
      // a truncated file (no full content to hash) rejects the
      // whole batch untouched instead of queueing unguarded.
      const byPath = new Map<string, typeof valid>();
      for (const it of valid) {
        const list = byPath.get(it.path);
        if (list) list.push(it);
        else byPath.set(it.path, [it]);
      }
      type StageDraft = {
        path: string;
        before: string;
        after: string;
        linesBefore: string[];
        assignments: Array<{ item: (typeof valid)[number]; idx: number }>;
      };
      let files: typeof empty.files = [];
      let deleted = 0;
      let notFound = 0;
      let stageDrafts: StageDraft[] = [];
      let truncatedPaths: string[] = [];
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        files = [];
        deleted = 0;
        notFound = 0;
        stageDrafts = [];
        truncatedPaths = [];
        for (const [path, fileItems] of byPath) {
          const file = snapshot.files.find((f) => f.path === path);
          let fileDeleted = 0;
          let fileNotFound = 0;
          if (!file) {
            fileNotFound = fileItems.length;
          } else if (file.truncated) {
            truncatedPaths.push(path);
            fileNotFound = fileItems.length;
          } else {
            const before = file.content;
            const lines = before.split("\n");
            const removeIdx = new Set<number>();
            const assignments: StageDraft["assignments"] = [];
            for (const it of fileItems) {
              let best = -1;
              let bestDist = Number.POSITIVE_INFINITY;
              for (let i = 0; i < lines.length; i++) {
                if (removeIdx.has(i)) continue;
                if ((lines[i] ?? "").trim() !== it.text.trim()) continue;
                const dist = Math.abs(i + 1 - it.line);
                if (dist < bestDist) {
                  bestDist = dist;
                  best = i;
                }
              }
              if (best < 0) {
                fileNotFound += 1;
                continue;
              }
              fileDeleted += 1;
              assignments.push({ item: it, idx: best });
              removeIdx.add(best);
              for (let j = best + 1; j < lines.length; j++) {
                if (SUBORDINATE_LINE_RE.test(lines[j] ?? ""))
                  removeIdx.add(j);
                else break;
              }
            }
            if (removeIdx.size > 0) {
              file.content = lines.filter((_, i) => !removeIdx.has(i)).join("\n");
              file.chars = codePointLength(file.content);
              file.sizeBytes = new TextEncoder().encode(file.content).length;
              file.contentHash = "";
              if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(file.content);
              stageDrafts.push({
                path,
                before,
                after: file.content,
                linesBefore: lines,
                assignments,
              });
            }
          }
          deleted += fileDeleted;
          notFound += fileNotFound;
          files.push({ path, deleted: fileDeleted, notFound: fileNotFound, backupPath: "", error: "" });
        }
        // Truncated file in the batch: abort without writing the
        // snapshot, so no file is half-deleted in the UI either.
        return truncatedPaths.length === 0;
      });
      if (outcome !== "ok") {
        return {
          ok: false, ...empty,
          error:
            truncatedPaths.length > 0
              ? `文件内容在快照中被截断，无法生成 baseHash/上下文哈希，未删除任何条目：${truncatedPaths.join("、")}。请让 Muse 在本机处理该文件。`
              : outcome === "conflict"
                ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
                : "尚无记忆快照，未删除任何条目；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      const db = ctx.db<typeof schema>();
      // Hash the captured before/after contents (the optimistic
      // callback is sync; captures reset per CAS attempt, so these
      // are exactly the contents that landed in the snapshot).
      const newStages: DeleteLinesStage[] = [];
      for (const draft of stageDrafts) {
        const items: DeleteLinesStageItem[] = [];
        for (const { item, idx } of draft.assignments) {
          items.push({
            hash: item.hash,
            path: item.path,
            line: item.line,
            text: item.text,
            contextHash: await deleteLinesContextHashAt(
              draft.linesBefore,
              idx,
              item.text,
            ),
          });
        }
        newStages.push({
          path: draft.path,
          baseHash: await sha256Hex(draft.before),
          afterHash: await sha256Hex(draft.after),
          items,
        });
      }
      if (newStages.length === 0) {
        // Every selected line was already gone from the snapshot:
        // nothing to queue (and nothing unguarded to blind-delete).
        return {
          ok: true,
          deleted,
          notFound,
          files,
          auditOk: null,
          auditWarnings: [],
          note: "所选条目原文已不存在，未入写队列。",
          error: "",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // Merge with any already-queued PENDING line deletions (one
      // op total) by appending stages: a second batch for the same
      // file was selected against the optimistic content after the
      // first stage, so its baseHash chains onto the first stage's
      // afterHash and apply verifies them sequentially. A FAILED
      // op's stages are NOT merged into the new deletion: a stage
      // that already failed (conflict — the file moved under it)
      // would be re-verified first on every retry and poison the
      // new stages behind it forever, so the new payload replaces
      // the failed row alone; the failed lines stay on disk and a
      // rescan (after the next snapshot sync) rediscovers them for
      // a fresh guarded re-delete. A legacy unguarded payload (no
      // stages) is likewise NOT merged (safe direction: nothing
      // blind-deleted).
      const existing = await loadPendingWriteOp(ctx, "delete-lines");
      let stages = newStages;
      if (existing && existing.status === "pending") {
        try {
          const prev = JSON.parse(existing.payloadJson) as {
            stages?: DeleteLinesStage[];
          };
          // Readonly stages from a legacy queued op are dropped, not
          // merged: carrying them into the new payload would either
          // poison this legitimate deletion at the enqueue guard or,
          // worse, land a script edit.
          const prevStages = (Array.isArray(prev.stages) ? prev.stages : [])
            .filter(
              (s) =>
                s &&
                typeof s.path === "string" &&
                !isReadonlyScriptPath(s.path) &&
                typeof s.baseHash === "string" &&
                typeof s.afterHash === "string" &&
                Array.isArray(s.items) &&
                s.items.length > 0 &&
                s.items.every(
                  (i) => i && typeof i.contextHash === "string",
                ),
            );
          stages = [...prevStages, ...newStages];
        } catch {
          // Keep only the fresh guarded stages.
        }
      }
      const items = stages.flatMap((s) => s.items);
      let writeQueue: WriteQueueSummary;
      try {
        writeQueue = await enqueueWriteOp(ctx, {
          kind: "delete-lines",
          dedupeKey: "delete-lines",
          payload: { version: 2, items, stages },
          summary: `删除限制文案 ${items.length} 条（涉及 ${new Set(items.map((i) => i.path)).size} 个文件，baseHash+上下文哈希校验，落盘前逐文件备份）`,
        });
      } catch (e) {
        // Roll every optimistic line deletion back (only where the
        // snapshot still shows our after-content).
        for (const draft of stageDrafts) {
          try {
            await updateSnapshotOptimistic(ctx, (snapshot) => {
              const file = snapshot.files.find((f) => f.path === draft.path);
              if (!file || file.content !== draft.after) return false;
              file.content = draft.before;
              file.chars = codePointLength(draft.before);
              file.sizeBytes = new TextEncoder().encode(draft.before).length;
              file.contentHash = "";
              if (draft.path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(draft.before);
              return true;
            });
          } catch { /* continue restoring other files */ }
        }
        return {
          ok: false, ...empty,
          error: `删除限制文案入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      for (const path of byPath.keys()) {
        await db
          .delete(schema.restrictionScanCache)
          .where(eq(schema.restrictionScanCache.path, path))
          .catch(() => undefined);
      }
      return {
        ok: true,
        deleted,
        notFound,
        files,
        auditOk: null,
        auditWarnings: [],
        note: `已从空间删除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删真实文件行（baseHash+上下文哈希校验，文件已变化则冲突拒绝、重试已删不误删第二处相同行），落盘前逐文件备份并跑审计。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),
};
