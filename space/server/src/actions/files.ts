// actions/files.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import { isAllowedBackupName, isReadonlyScriptPath, normalizeManagedPath } from "../pathPolicy";
import * as schema from "../schema";
import { codePointLength, mergeDeleteBackupsPayload, buildDeleteFileOp } from "../serverLogic";
import { isOwner, keyedSerializer, loadEffectiveScopeEntries, loadWritableScopeEntries, removedDefaultWriteError, sha256Hex } from "../domain/db";
import { canonicalImagePath, decodeBase64, failImagePreviewCas, IMAGE_MAX_BYTES, IMAGE_PENDING_TIMEOUT_MS, imageMagicMatches, imageMimeForPath, loadImagePreviewRow, storeImagePreview } from "../domain/images";
import { EMPTY_WRITE_QUEUE, type ImagePreviewOut, imagePreviewResponse, writeQueueOut, type WriteQueueSummary } from "../domain/schemas";
import { loadSnapshot, rollbackSnapshotFile, type Snapshot, type SnapshotFile, updateSnapshotOptimistic } from "../domain/snapshot";
import { enqueueWriteOp, type WriteOpRow } from "../domain/writeQueueEnqueue";
import { cancelPendingWriteOps, loadPendingWriteOp, loadWriteQueueSummary, restoreCancelledWriteOps } from "../domain/writeQueueState";

export const fileActions = {
  readFile: defineAction({
    description: "打开盘点范围内的一个文件供查看编辑（普通记忆文本可编辑，执行类脚本只读；系统/派生类文件可能被运行时或后台覆盖，落盘前自动备份）。内容以空间快照为准（叠加尚未落盘的写队列编辑与 AI 最近推送的状态）。大文件可分段取：传 offset/limit（字符偏移+长度）只取一段，返回 totalChars 与 hasMore；不传则返回全文（服务端切片，客户端不做分页懒加载 UI）。",
    request: z.object({
      path: z.string().min(1).max(300),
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
      const scopeEntries = await loadEffectiveScopeEntries(ctx);
      const path = normalizeManagedPath(args.path, scopeEntries);
      if (!path) {
        return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "这个路径不在记忆管理范围内，不能打开。" };
      }
      // Snapshot first: it carries queued optimistic edits and the last
      // AI-pushed state; live privileged read (sandbox FS in prod) only
      // serves files the snapshot does not have yet.
      const snapshot = await loadSnapshot(ctx);
      const file = snapshot?.files.find((f) => f.path === path);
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
      try {
        const live = await ctx.executePrivileged(Contracts.readMemoryFile, { path, scopeEntries });
        if (!live.error) return { ...live, ...page(live.content) };
      } catch {
        // fall through to the honest error below
      }
      return { path: args.path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, totalChars: 0, offset: 0, hasMore: false, error: "快照里没有这个文件，实时读取也不可用；请先同步快照。" };
    },
  }),
  saveFile: defineAction({
    description: "保存编辑后的文件内容（普通记忆文本可编辑，包括 system_prompt.md；执行类脚本只读、保存会被拒绝；系统/派生类文件可能被运行时或后台恢复覆盖）：路径先经管理范围校验，内容立即存入空间快照、界面原地热更新不刷新，真实文件写入入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 运行 apply_write_queue.py 落盘（落盘前自动备份到 ~/workspace/memory-tools/backups/，文件入队后被 AI/手动改动则冲突不覆盖、保留队列等用户决定）。同一文件多次保存只保留最新一份待落盘。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      path: z.string().min(1).max(300),
      content: z.string().max(1_000_000),
      // Restore-from-backup after the source file was deleted in the
      // space: recreate the snapshot entry (only for paths a backup or
      // a queued delete proves were managed files).
      createIfMissing: z.boolean().default(false),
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
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "只有用户能编辑记忆文件。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Entry-point path policy (1.2): snapshot presence alone never
      // authorizes a path. Writability uses the CURRENT scope only
      // (static unremoved + state.added; retiredCustom grace entries
      // are import-validation only and never authorize a save);
      // script/guard paths stay readonly below.
      const path = normalizeManagedPath(
        args.path,
        await loadWritableScopeEntries(ctx),
      );
      if (!path) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: `这个路径不在当前记忆管理范围内，未保存：${args.path}（若刚从「盘点范围」删除了覆盖它的自定义条目，先恢复该条目才能编辑）`, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      // Execution-class scripts are readonly (1.3 A).
      if (isReadonlyScriptPath(path)) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: "执行类脚本只读，不能在空间里编辑保存。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const removedErr = await removedDefaultWriteError(ctx, path);
      if (removedErr) {
        return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "", error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const queuedDelete =
        args.createIfMissing &&
        (await loadPendingWriteOp(ctx, `delete-file:${path}`)) !== null;
      let baseContent: string | null = null;
      let prevFile: SnapshotFile | null = null;
      let recreated = false;
      let modifiedAt = "";
      let abortError = "";
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        baseContent = null;
        prevFile = null;
        recreated = false;
        modifiedAt = "";
        abortError = "";
        let file = snapshot.files.find((f) => f.path === path);
        if (!file && args.createIfMissing) {
          const knownManaged =
            queuedDelete ||
            snapshot.backups.some((b) => b.sourcePath === path);
          if (knownManaged) {
            file = {
              path,
              group: "恢复文件",
              scene: "由备份恢复，落盘后下次快照自动归类",
              sizeBytes: 0,
              chars: 0,
              modifiedAt: "",
              readonly: false,
              truncated: false,
              contentHash: "",
              content: "",
            };
            snapshot.files.push(file);
            recreated = true;
          }
        }
        if (!file || file.readonly) {
          abortError = "快照里没有这个可编辑文件，保存失败；请先同步快照再重试。";
          return false;
        }
        if (file.truncated) {
          abortError = "这个文件太大，快照里只带入了部分内容，在空间里保存会丢失其余部分，已阻止保存；请让 Muse 在本机直接修改。";
          return false;
        }
        baseContent = file.content;
        modifiedAt = file.modifiedAt;
        // Pre-edit entry for enqueue-failure rollback (null when
        // this save recreated the entry).
        prevFile = recreated
          ? null
          : (JSON.parse(JSON.stringify(file)) as SnapshotFile);
        file.content = args.content;
        file.chars = codePointLength(args.content);
        file.sizeBytes = new TextEncoder().encode(args.content).length;
        file.contentHash = "";
        if (path === "~/MEMORY.md") snapshot.memoryChars = codePointLength(args.content);
        return true;
      });
      if (outcome !== "ok" || baseContent === null) {
        return {
          ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "",
          error:
            abortError ||
            (outcome === "conflict"
              ? "保存冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "尚无快照，保存失败；请先同步快照再重试。"),
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // baseHash lets the apply script detect a file changed by
      // AI/manual edits after enqueue and refuse to overwrite it.
      // Recreated-after-delete semantics: base is "file does not
      // exist" (baseHash=""), NOT sha256("") — the queued delete-file
      // lands first, then this save must create the file; a non-empty
      // baseHash would make the script refuse to recreate it.
      // A second save before flush inherits the still-queued save's
      // baseHash (the true on-disk base; the snapshot content is only
      // the intermediate queued version) and must NOT cancel the
      // queued delete-file, or the inherited base would not match
      // the file still on disk.
      let cancelledDeletes: WriteOpRow[] = [];
      let writeQueue: WriteQueueSummary;
      try {
      const pendingSave = await loadPendingWriteOp(ctx, `save-file:${path}`);
      let inheritedBaseHash: string | null = null;
      let inheritedAltBaseHashes: string[] = [];
      if (pendingSave) {
        try {
          const prev = JSON.parse(pendingSave.payloadJson) as {
            baseHash?: unknown;
            altBaseHashes?: unknown;
          };
          if (typeof prev.baseHash === "string") {
            inheritedBaseHash = prev.baseHash;
          }
          // A repaired chained sibling accepts two on-disk states
          // (flushing base / flushing result); a further save
          // replacing it inherits both, or the already-landed
          // state conflicts again on the next link of the chain.
          if (Array.isArray(prev.altBaseHashes)) {
            inheritedAltBaseHashes = prev.altBaseHashes.filter(
              (h): h is string =>
                typeof h === "string" && /^[0-9a-f]{64}$/.test(h),
            ).slice(0, 4);
          }
        } catch {
          // Unparseable queued payload: fall back to snapshot base.
        }
      }
      const baseIsMissing = recreated || inheritedBaseHash === "";
      const baseHash = baseIsMissing
        ? ""
        : (inheritedBaseHash ?? (await sha256Hex(baseContent)));
      const newHash = await sha256Hex(args.content);
      if (!baseIsMissing) {
        cancelledDeletes = await cancelPendingWriteOps(ctx, `delete-file:${path}`);
      }
      writeQueue = await enqueueWriteOp(ctx, {
        kind: "save-file",
        dedupeKey: `save-file:${path}`,
        payload: {
          path,
          content: args.content,
          baseHash,
          newHash,
          ...(inheritedAltBaseHashes.length > 0
            ? { altBaseHashes: inheritedAltBaseHashes }
            : {}),
          // Explicit recreate markers for the apply script, alongside
          // baseHash="" (base = file does not exist).
          ...(baseIsMissing
            ? { baseMissing: true, createIfMissing: true }
            : {}),
        },
        summary: `保存文件 ${path}`,
      });
      } catch (e) {
        // Atomicity: the optimistic snapshot edit must not stand
        // without its queue op (UI would show content that never
        // lands and a later snapshot store would silently revert
        // it). Roll the snapshot back and restore any queued
        // delete this save cancelled.
        await rollbackSnapshotFile(ctx, path, prevFile, args.content);
        await restoreCancelledWriteOps(ctx, cancelledDeletes);
        return {
          ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", note: "",
          error: `保存入队失败，已回滚空间快照、未保存：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      return {
        ok: true,
        ...noBackup,
        sizeBytes: new TextEncoder().encode(args.content).length,
        modifiedAt,
        note: `已保存到空间并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘到真实文件，落盘前自动备份。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),
  deleteFile: defineAction({
    description: "删除盘点范围内的一个文件：路径先经管理范围校验，立即从空间快照移除、列表原地更新不刷新，真实删除入写队列（payload 带 baseHash 版本核对：落盘时文件已被改动或 baseHash 缺失即冲突保留、不删新版）——用户离开空间/页面隐藏时统一批量唤醒 Muse 运行 apply_write_queue.py 落盘（先备份到 ~/workspace/memory-tools/backups/、备份失败中止删除、删后回读验证，备份可在「记忆备份」里恢复）。该文件失效白名单在删除落盘后由扫描/同步自动清理（删除未落盘前不清理，防冲突失败误删确认记录）。界面删除前必须二次确认。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({ path: z.string().min(1).max(300) }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      prunedWhitelist: z.number(),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
      if (!isOwner(ctx)) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: "只有用户能删除记忆文件。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      // Current writable scope only (retiredCustom never authorizes
      // a delete; see loadWritableScopeEntries).
      const path = normalizeManagedPath(
        args.path,
        await loadWritableScopeEntries(ctx),
      );
      if (!path) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: `这个路径不在当前记忆管理范围内，未删除：${args.path}（若刚从「盘点范围」删除了覆盖它的自定义条目，先恢复该条目才能删除）`, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      if (isReadonlyScriptPath(path)) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: "执行类脚本只读，不可编辑也不可删除；修改走宿主机/运维通道。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      const removedErr = await removedDefaultWriteError(ctx, path);
      if (removedErr) {
        return { ok: false, ...noBackup, prunedWhitelist: 0, note: "", error: removedErr, writeQueue: await loadWriteQueueSummary(ctx) };
      }
      let afterDelete: Snapshot | null = null;
      const deleted: { file: SnapshotFile | null } = {
        file: null,
      };
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        afterDelete = null;
        const found = snapshot.files.find((f) => f.path === path) ?? null;
        deleted.file = found
          ? (JSON.parse(JSON.stringify(found)) as SnapshotFile)
          : null;
        if (!deleted.file) return false;
        snapshot.files = snapshot.files.filter((f) => f.path !== path);
        if (path === "~/MEMORY.md") snapshot.memoryChars = 0;
        afterDelete = snapshot;
        return true;
      });
      if (outcome !== "ok" || !afterDelete) {
        return {
          ok: false, ...noBackup, prunedWhitelist: 0, note: "",
          error:
            outcome === "conflict"
              ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "快照里没有这个文件，未删除；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      const db = ctx.db<typeof schema>();
      let cancelledSaves: WriteOpRow[] = [];
      let writeQueue: WriteQueueSummary;
      try {
        // Version the owner saw, for the apply script's delete check:
        // a queued save's baseHash is the true on-disk version (the
        // snapshot content is only the queued edit); else the
        // collector's full-content hash; else hash the snapshot
        // content when it is not truncated. No verifiable version ->
        // baseHash "" and the script conflicts instead of deleting
        // sight unseen (resync, then delete again).
        let fallbackBaseHash = "";
        if (deleted.file) {
          if (/^[0-9a-f]{64}$/.test(deleted.file.contentHash)) {
            fallbackBaseHash = deleted.file.contentHash;
          } else if (!deleted.file.truncated) {
            fallbackBaseHash = await sha256Hex(deleted.file.content);
          }
        }
        const pendingSave = await loadPendingWriteOp(ctx, `save-file:${path}`);
        // Inherit the queued save's full proven-state set
        // (base + altBaseHashes + landed newHash), not just its
        // baseHash: the cancelled save may have landed, or the
        // disk may hold an earlier chain state it accepted
        // (buildDeleteFileOp).
        const deleteOp = buildDeleteFileOp(
          path,
          pendingSave?.payloadJson ?? null,
          fallbackBaseHash,
        );
        // Deleting cancels any queued save for this file.
        cancelledSaves = await cancelPendingWriteOps(ctx, `save-file:${path}`);
        writeQueue = await enqueueWriteOp(ctx, deleteOp);
      } catch (e) {
        // Atomicity: restore the optimistic removal and any queued
        // save the delete cancelled; nothing was deleted.
        await rollbackSnapshotFile(ctx, path, deleted.file, null);
        await restoreCancelledWriteOps(ctx, cancelledSaves);
        return {
          ok: false, ...noBackup, prunedWhitelist: 0, note: "",
          error: `删除入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      // Scan cache + whitelist cleanup are DEFERRED until the
      // delete actually lands: pruning whitelist records now (file
      // only optimistically gone) would destroy confirmed entries
      // if the delete conflicts/fails on disk. After landing, the
      // next scan/list/snapshot-store prune sees the done
      // delete-file proof and cleans up then. The scan cache row
      // is dropped now only as a rescan hint (content-hash keyed,
      // harmless if the delete never lands).
      await db
        .delete(schema.restrictionScanCache)
        .where(eq(schema.restrictionScanCache.path, path))
        .catch(() => undefined);
      return {
        ok: true,
        ...noBackup,
        prunedWhitelist: 0,
        note: `已从空间移除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删除真实文件，删除前先备份、可在「记忆备份」恢复；该文件白名单记录在删除落盘后自动清理。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),
  readImageFile: defineAction({
    description: "预览回复/文件里以路径引用的用户图片（如 ~/workspace/your_files/xxx.jpg）：已缓存的图片直接返回（零 AI）；未缓存时先试服务端脚本直读，空间运行时读不到用户 home 文件时唤醒 Muse 把图片字节送进空间并缓存，返回 pending 供页面轮询 getImagePreview。只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp（上限 10 MB），仅用户可见。force=true 重新读取最新文件。",
    request: z.object({
      path: z.string().min(1).max(300),
      force: z.boolean().default(false),
    }),
    response: imagePreviewResponse,
    privileged: [Contracts.readImageFile],
    async handler(ctx, args): Promise<ImagePreviewOut> {
      const fail = (path: string, error: string): ImagePreviewOut => ({
        path, status: "failed", url: "", mimeType: "", sizeBytes: 0, error,
      });
      if (!isOwner(ctx)) return fail(args.path, "只有用户能预览图片。");
      const path = canonicalImagePath(args.path);
      if (!path) {
        return fail(
          args.path,
          "这个图片路径不在可预览范围内（只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp）。",
        );
      }
      // Serialize claim/direct-store/spawn per path: two
      // concurrent reads must not both mint tokens and wake
      // two agents (the first write-back then loses its token).
      return keyedSerializer.run(`image:${path}`, async () => {
        const row = await loadImagePreviewRow(ctx, path);
        if (row?.status === "ready" && row.blobKey && !args.force) {
          return {
            path, status: "ready", url: await ctx.blobs.getUrl(row.blobKey),
            mimeType: row.mimeType, sizeBytes: row.sizeBytes, error: "",
          };
        }
        if (
          row?.status === "pending" &&
          Date.now() - row.requestedAt.getTime() < IMAGE_PENDING_TIMEOUT_MS
        ) {
          // A fetch is already in flight; never wake a second agent.
          return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
        }
        // Zero-AI first: direct script read. In the current runtime the
        // privileged filesystem is an isolated sandbox without the real
        // home, so this normally misses — the agent channel below is
        // what actually delivers the bytes (same as saveSnapshot).
        try {
          const live = await ctx.executePrivileged(Contracts.readImageFile, { path });
          if (!live.error && live.dataBase64) {
            const bytes = decodeBase64(live.dataBase64);
            if (bytes && bytes.length <= IMAGE_MAX_BYTES && imageMagicMatches(imageMimeForPath(path), bytes)) {
              const stored = await storeImagePreview(ctx, path, bytes);
              if (stored) return stored;
            }
          } else if (live.error.includes("图片太大")) {
            return fail(path, live.error);
          }
        } catch {
          // Fall through to the agent channel.
        }
        const token = crypto.randomUUID();
        const db = ctx.db<typeof schema>();
        const now = new Date();
        await db
          .insert(schema.imagePreviews)
          .values({ path, status: "pending", error: "", token, requestedAt: now, updatedAt: now })
          .onConflictDoUpdate({
            target: schema.imagePreviews.path,
            set: { status: "pending", error: "", token, requestedAt: now, updatedAt: now },
          });
        const message = [
          `用户在「记忆管理」空间里点开了图片预览 ${path}。空间运行时读不到用户 home 里的文件，需要你把这张图片的字节送进空间（只做这一件事，不要发聊天消息，不要改任何文件）。`,
          `先确认该文件存在、是图片且不超过 10 MB；然后调用 saveImagePreview 动作：path 传 ${path}，token 传 ${token}，dataBase64 传 {"$file": "<该图片的绝对路径>"}。`,
          "文件不存在或超过 10 MB 时，调用 saveImagePreview 传同样的 path 与 token、error 写明原因（如「文件不存在，可能已移动」），不要传 dataBase64。",
        ].join("\n");
        let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
        try {
          result = await ctx.agent.spawnTask(message, {
            expectsAction: "saveImagePreview",
            dedupeKey: `image-preview-${token}`,
          });
        } catch (e) {
          // Throwing spawn = failed wake, never fake pending.
          result = {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          };
        }
        if (!result.ok) {
          const error = `唤醒 Muse 读取图片失败：${result.error}`;
          const transitioned = await failImagePreviewCas(
            ctx, path, token, error,
          ).catch(() => false);
          // CAS lost = a newer request owns the row now; report
          // its pending state instead of our stale failure.
          return transitioned
            ? fail(path, error)
            : { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
        }
        return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
      });
    },
  }),
  getImagePreview: defineAction({
    description: "轮询一张路径引用图片的预览状态（readImageFile 返回 pending 后页面每几秒查一次）：ready 返回图片地址，pending 继续等，failed 返回原因。仅用户可见。",
    request: z.object({ path: z.string().min(1).max(300) }),
    response: imagePreviewResponse,
    async handler(ctx, args): Promise<ImagePreviewOut> {
      const fail = (path: string, error: string): ImagePreviewOut => ({
        path, status: "failed", url: "", mimeType: "", sizeBytes: 0, error,
      });
      if (!isOwner(ctx)) return fail(args.path, "只有用户能预览图片。");
      const path = canonicalImagePath(args.path);
      if (!path) return fail(args.path, "这个图片路径不在可预览范围内。");
      const row = await loadImagePreviewRow(ctx, path);
      if (!row) return fail(path, "尚未请求读取这张图片。");
      if (row.status === "ready" && row.blobKey) {
        return {
          path, status: "ready", url: await ctx.blobs.getUrl(row.blobKey),
          mimeType: row.mimeType, sizeBytes: row.sizeBytes, error: "",
        };
      }
      if (row.status === "pending") {
        if (Date.now() - row.requestedAt.getTime() >= IMAGE_PENDING_TIMEOUT_MS) {
          // CAS on the observed token: if a force re-read minted
          // a newer pending generation meanwhile, this stale
          // timeout must not fail it — report the current row.
          const transitioned = await failImagePreviewCas(
            ctx, path, row.token, "读取图片超时，请重试。",
          );
          if (transitioned) {
            // Token cleared: a late agent save is rejected (3.8).
            return fail(path, "读取图片超时，请重试。");
          }
          const current = await loadImagePreviewRow(ctx, path);
          if (current?.status === "ready" && current.blobKey) {
            return {
              path, status: "ready",
              url: await ctx.blobs.getUrl(current.blobKey),
              mimeType: current.mimeType,
              sizeBytes: current.sizeBytes, error: "",
            };
          }
          if (current?.status === "pending") {
            return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
          }
          return fail(path, current?.error || "图片读取失败，请重试。");
        }
        return { path, status: "pending", url: "", mimeType: "", sizeBytes: 0, error: "" };
      }
      return fail(path, row.error || "图片读取失败，请重试。");
    },
  }),
  saveImagePreview: defineAction({
    description: "被唤醒的 Muse 把用户图片字节送进空间缓存（readImageFile 唤醒时下发的 token 校验；dataBase64 传 {\"$file\": \"<图片绝对路径>\"}，文件不存在/过大时改传 error）。字节经大小与图片格式校验后存入 blob，后续预览直接打开、零 AI。",
    request: z.object({
      path: z.string().min(1).max(300),
      token: z.string().min(1).max(100),
      dataBase64: z.string().max(14_500_000).default(""),
      error: z.string().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string() }),
    async handler(ctx, args) {
      const path = canonicalImagePath(args.path);
      if (!path) return { ok: false, error: "图片路径不在可预览范围内。" };
      const row = await loadImagePreviewRow(ctx, path);
      if (!row || !row.token || row.token !== args.token) {
        return { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      // Token 时效 (3.8): late image write-backs past the pending
      // window are rejected and the preview is marked failed.
      // Every transition CASes on the verified token: between
      // the check above and the write, a force re-read may have
      // minted a newer generation this stale write-back must
      // not fail/overwrite.
      if (Date.now() - row.requestedAt.getTime() > IMAGE_PENDING_TIMEOUT_MS) {
        await failImagePreviewCas(ctx, path, args.token, "读取图片超时，请重试。");
        return { ok: false, error: "图片回写 token 已超时，已拒绝。" };
      }
      if (args.error && !args.dataBase64) {
        // Never surface absolute home paths in the page.
        const clean = args.error.replace(/\/home\/[^\s"'）)]+/g, "~/…").slice(0, 300);
        const transitioned = await failImagePreviewCas(ctx, path, args.token, clean);
        return transitioned
          ? { ok: true, error: "" }
          : { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      const bytes = decodeBase64(args.dataBase64);
      if (!bytes || bytes.length === 0) return { ok: false, error: "图片字节为空或不是有效 base64。" };
      if (bytes.length > IMAGE_MAX_BYTES) {
        const transitioned = await failImagePreviewCas(
          ctx, path, args.token,
          `图片太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB），空间内预览上限 10 MB。`,
        );
        return transitioned
          ? { ok: true, error: "" }
          : { ok: false, error: "图片回写 token 无效或已过期。" };
      }
      if (!imageMagicMatches(imageMimeForPath(path), bytes)) {
        return { ok: false, error: "送回的字节与图片扩展名格式不一致，已拒绝。" };
      }
      const stored = await storeImagePreview(ctx, path, bytes, args.token);
      return stored
        ? { ok: true, error: "" }
        : { ok: false, error: "图片回写 token 无效或已过期。" };
    },
  }),
  readBackup: defineAction({
    description: "打开一个记忆备份全文供只读查看（备份在 ~/workspace/memory-tools/backups/；备份保留清理是 opt-in、默认关闭只报告不删，用户在 retention-config.json 显式启用后每日纯脚本钩子才清理：每源文件留最近 5 份、超 30 天清理、最新一份永不删；不启用时只靠手动删除/清空）。内容以空间快照为准。",
    request: z.object({ name: z.string().min(1).max(255) }),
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
      if (!isAllowedBackupName(args.name)) {
        return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "备份文件名不合法。" };
      }
      const snapshot = await loadSnapshot(ctx);
      const backup = snapshot?.backups.find((b) => b.name === args.name);
      // A snapshot backup whose carried content is shorter (in
      // bytes) than its declared size is truncated whatever the
      // flag says (legacy/poisoned rows): restoring it would
      // write a prefix over the source file.
      const backupContentIncomplete =
        !!backup &&
        backup.sizeBytes > 0 &&
        new TextEncoder().encode(backup.content).length < backup.sizeBytes;
      if (backup && (backup.content || backup.truncated || backupContentIncomplete)) {
        if (backupContentIncomplete && !backup.truncated) {
          return {
            name: backup.name,
            content: backup.content,
            sizeBytes: backup.sizeBytes,
            modifiedAt: backup.modifiedAt,
            sourcePath: backup.sourcePath,
            truncated: true,
            error: "这个备份在快照里的内容不完整（短于备份大小），禁止用截断内容恢复；文件本身还在备份目录里，请同步快照或让 Muse 在本机恢复。",
          };
        }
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
      try {
        const live = await ctx.executePrivileged(Contracts.readBackupFile, {
          name: args.name,
          // Validation scope (incl. retiredCustom grace) so a backup
          // of a custom-added file still resolves its sourcePath.
          scopeEntries: await loadEffectiveScopeEntries(ctx),
        });
        if (!live.error) {
          return {
            ...live,
            error: live.truncated
              ? "这个备份超过 1 MB，空间里只带入了截断内容，禁止用截断内容恢复；文件本身还在备份目录里，请让 Muse 在本机恢复。"
              : "",
          };
        }
      } catch {
        // fall through to the honest error below
      }
      if (backup) {
        return {
          name: backup.name,
          content: backup.content,
          sizeBytes: backup.sizeBytes,
          modifiedAt: backup.modifiedAt,
          sourcePath: backup.sourcePath,
          truncated: backup.truncated,
          error: "这个备份的内容还没有随快照推送进来，暂时不能预览或恢复；点「同步快照」后再试。",
        };
      }
      return { name: args.name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", truncated: false, error: "快照里没有这个备份；请先同步快照。" };
    },
  }),
  deleteBackups: defineAction({
    description: "删除选中的记忆备份，或清空备份（all=true）：all 只表示入队时把当前快照里的全部备份名展开进 payload.names，落盘脚本只删这份展开清单、绝不重扫备份目录，入队后新建的备份不会被扫掉；删除前脚本全量预检，任一名字非法/是子目录/符号链接则整批拒绝、不部分删除；名字已不存在（回执丢失重试、保留清理或手动删过）按已删除计数、不卡死整批，其余存在的照常删除。立即从空间快照移除、列表原地更新不刷新，真实删除入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘（只删备份目录内文件）。另有备份保留清理（opt-in、默认关闭只报告不删，用户在 retention-config.json 显式启用后才清理：每源文件留最近 5 份、超 30 天清理、最新一份永不删；不启用时只靠这里手动删除/清空），手动删除不可恢复。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      names: z.array(z.string().min(1).max(255)).max(500).default([]),
      all: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.array(z.string()),
      failed: z.array(z.string()),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      return keyedSerializer.run("file-write", async () => {
      if (!isOwner(ctx)) {
        return { ok: false, deleted: [], failed: [], note: "", error: "只有用户能删除记忆备份。", writeQueue: EMPTY_WRITE_QUEUE };
      }
      const names = [...new Set(args.names.filter(isAllowedBackupName))];
      const invalidNames = [...new Set(args.names.filter((n) => !isAllowedBackupName(n)))];
      if (!args.all && names.length === 0) {
        return { ok: false, deleted: [], failed: invalidNames, note: "", error: "没有选中要删除的备份（或备份名不合法）。", writeQueue: await loadWriteQueueSummary(ctx) };
      }
      let targets: string[] = [];
      let removedBackups: Snapshot["backups"] = [];
      const outcome = await updateSnapshotOptimistic(ctx, (snapshot) => {
        targets = args.all
          ? snapshot.backups.map((b) => b.name)
          : names.filter((n) => snapshot.backups.some((b) => b.name === n));
        removedBackups = JSON.parse(
          JSON.stringify(
            snapshot.backups.filter((b) => targets.includes(b.name)),
          ),
        ) as Snapshot["backups"];
        snapshot.backups = args.all
          ? []
          : snapshot.backups.filter((b) => !targets.includes(b.name));
        return true;
      });
      if (outcome !== "ok") {
        return {
          ok: false, deleted: [], failed: names, note: "",
          error:
            outcome === "conflict"
              ? "删除冲突：快照被并发更新，重试仍未成功，请刷新后重试。"
              : "尚无快照，删除失败；请先同步快照再重试。",
          writeQueue: await loadWriteQueueSummary(ctx),
        };
      }
      // Merge with an already-queued PENDING backup deletion (one op
      // total). names is the ONLY deletion list apply honours —
      // for all=true it is the snapshot expansion captured above;
      // merging unions the expanded lists, never widens to a
      // directory listing at apply time. A FAILED op's names are NOT
      // merged (same pending threshold as delete-lines): a name that
      // already failed preflight would poison every retry of the new
      // deletion, so the fresh payload replaces the failed row alone.
      let writeQueue: WriteQueueSummary;
      try {
        const existing = await loadPendingWriteOp(ctx, "delete-backups");
        const payload = mergeDeleteBackupsPayload(existing, targets, args.all);
        writeQueue = await enqueueWriteOp(ctx, {
          kind: "delete-backups",
          dedupeKey: "delete-backups",
          payload,
          summary: payload.all
            ? "清空全部记忆备份"
            : `删除 ${payload.names.length} 个记忆备份`,
        });
      } catch (e) {
        // Roll the optimistic removal back: backups stay listed.
        try {
          await updateSnapshotOptimistic(ctx, (snapshot) => {
            const present = new Set(snapshot.backups.map((b) => b.name));
            const restore = removedBackups.filter((b) => !present.has(b.name));
            if (restore.length === 0) return false;
            snapshot.backups = [...snapshot.backups, ...restore];
            return true;
          });
        } catch { /* error response still reports the failure */ }
        return {
          ok: false, deleted: [], failed: targets, note: "",
          error: `删除备份入队失败，已回滚空间快照、未删除：${e instanceof Error ? e.message : String(e)}`,
          writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
        };
      }
      return {
        ok: true,
        deleted: targets,
        failed: args.all
          ? invalidNames
          : [...invalidNames, ...names.filter((n) => !targets.includes(n))],
        note: `已从空间移除并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘删除备份目录里的真实文件。`,
        error: "",
        writeQueue,
      };
      });
    },
  }),
};
