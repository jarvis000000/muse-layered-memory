// actions/writeQueue.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { hasTimestampedBackupNote, isAllowedBackupName, isL0Path, readonlyWriteError } from "../pathPolicy";
import * as schema from "../schema";
import { boolSettingReceiptNoteOk, buildWriteQueuePreviewItem, cappedList, shouldClearHookDesired } from "../serverLogic";
import { fmtTimeFull, isOwner } from "../domain/db";
import { EMPTY_WRITE_QUEUE, writeQueueOut, writeQueuePreviewItemOut } from "../domain/schemas";
import { cancelReadonlyWriteOps, readonlyRowTargets, WRITE_FLUSH_TIMEOUT_MS, type WriteOpRow } from "../domain/writeQueueEnqueue";
import { flushWriteQueue, maybeAutoFlushWriteQueue } from "../domain/writeQueueFlush";
import { expireStaleWriteOps, failFlushingWriteOps, loadWriteQueueSummary } from "../domain/writeQueueState";

export const writeQueueActions = {
  listWriteQueue: defineAction({
    description: "写队列落盘预览（只读、仅用户）：列出全部未落盘操作（pending/flushing/failed，不含已完成；另含最近已取消的操作 cancelled（只读脚本/工具文件操作注明只读不可落盘；被更新设置（夸奖/证据卡片/盘点范围）或更新排队载荷取代的 superseded 注明已被取代；均不会重试，superseded/cancelledKind 字段显式标明取消原因））的类型、目标文件、摘要、入队时间（Asia/Shanghai）、状态、尝试次数与失败原因，供用户点「待落盘 N 项」弹窗查看将要落盘的内容再决定立即落盘。不返回 payloadJson/batchId/token（载荷可能含文件全文），不触发落盘、不唤醒 AI。",
    request: z.object({}),
    response: z.object({
      items: z.array(writeQueuePreviewItemOut),
      capped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { items: [], capped: false, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能查看落盘预览。" };
      }
      // Read path: a stale-sweep failure must not take the preview
      // down (same best-effort rule as loadWriteQueueSummary).
      await expireStaleWriteOps(ctx).catch(() => undefined);
      const db = ctx.db<typeof schema>();
      // Non-done only, newest 501: done history can no longer push
      // pending ops out of the preview window, and capped tells
      // the page the list is truncated instead of silently short.
      const [activeFetched, cancelledFetched] = await Promise.all([
        db
          .select()
          .from(schema.writeQueue)
          .where(
            inArray(schema.writeQueue.status, ["pending", "flushing", "failed"]),
          )
          .orderBy(desc(schema.writeQueue.id))
          .limit(501),
        db
          .select()
          .from(schema.writeQueue)
          .where(eq(schema.writeQueue.status, "cancelled"))
          .orderBy(desc(schema.writeQueue.id))
          .limit(20),
      ]);
      const { items: activeRows, capped } = cappedList(activeFetched, 500);
      const rows = [...activeRows, ...cancelledFetched].sort(
        (a, b) => b.id - a.id,
      );
      const items = [...rows]
        .reverse()
        .map((row) => buildWriteQueuePreviewItem(row, fmtTimeFull));
      return { items, capped, writeQueue: await loadWriteQueueSummary(ctx), error: "" };
    },
  }),
  flushWriteQueue: defineAction({
    description: "统一落盘写队列：把攒下的全部写真实 home 的操作（白名单同步、待推送镜像、记忆证据卡片开关同步、文件保存/删除、删限制文案行、钩子启停、删备份）一次性批量唤醒 Muse，按三步机械落盘——先调用 getWriteQueueBatch(batchId, token) 取 ops 并把 ops JSON 落到临时文件，再运行 python3 ~/workspace/memory-tools/MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --batch <id> --ops <mktemp 建的 600 临时文件>（token 只走环境变量不进 argv；脚本不自己取数，--batch/token 仅为回执标识，归属校验在服务端），最后把脚本输出 JSON 原样传给 saveWriteQueueResult 逐项回执并 saveTaskResult。页面在用户离开空间/页面隐藏时自动调用（reason=leave），也可手动点「立即落盘」（reason=manual）；滞留超过 2 分钟的操作由 getRuns/getOverview 轮询后台落盘，每日刷新强制检查落盘；落盘失败项保留在队列重试。队列为空或已在落盘时不重复唤醒（并发抢占原子化）。仅用户可触发。",
    request: z.object({
      reason: z.enum(["leave", "manual"]).default("manual"),
    }),
    response: z.object({
      ok: z.boolean(),
      flushed: z.number(),
      alreadyFlushing: z.boolean(),
      runId: z.number(),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return {
          ok: false,
          flushed: 0,
          alreadyFlushing: false,
          runId: 0,
          writeQueue: EMPTY_WRITE_QUEUE,
          error: "只有用户能触发统一落盘。",
        };
      }
      return flushWriteQueue(ctx, args.reason);
    },
  }),
  getWriteQueueBatch: defineAction({
    description: "落盘派发第一步（取数）：被唤醒的 Muse 调用本动作取本批写队列全部操作载荷（batchId+token 归属校验在服务端，token 在落盘派发里下发，12 分钟过期）：返回 ops 数组（opId、kind、summary、payloadJson，payloadJson 是 JSON 字符串、解析后即载荷）。Muse 把 ops JSON 落到临时文件，再运行 MEMORY_WRITE_QUEUE_TOKEN=<token> apply_write_queue.py --batch <id> --ops <mktemp 建的 600 临时文件>（token 只走环境变量不进 argv）——脚本不自己取数、也不校验归属，--batch/token 仅为回执标识；不要逐条手动执行 ops。",
    request: z.object({
      batchId: z.string().min(1).max(100),
      token: z.string().min(1).max(100),
    }),
    response: z.object({
      ok: z.boolean(),
      ops: z.array(
        z.object({
          opId: z.number(),
          kind: z.string(),
          summary: z.string(),
          payloadJson: z.string(),
        }),
      ),
      error: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.writeQueue)
        .where(eq(schema.writeQueue.batchId, args.batchId))
        .orderBy(asc(schema.writeQueue.id));
      const flushingRows = rows.filter(
        (r) => r.status === "flushing" && r.token && r.token === args.token,
      );
      if (flushingRows.length === 0) {
        return { ok: false, ops: [], error: "落盘批次不存在或 token 无效/已过期。" };
      }
      if (
        flushingRows.some(
          (r) => Date.now() - r.updatedAt.getTime() > WRITE_FLUSH_TIMEOUT_MS,
        )
      ) {
        await expireStaleWriteOps(ctx);
        return {
          ok: false,
          ops: [],
          error: "落盘 token 已超时（12 分钟），本批已置为落盘失败保留重试。",
        };
      }
      // Readonly script/tool ops are never handed to the agent, even
      // in a batch dispatched before this guard existed: cancel them
      // terminally and return only the legitimate remainder.
      const cancelled = await cancelReadonlyWriteOps(ctx, flushingRows);
      const cancelledIds = new Set(cancelled.map((r) => r.id));
      const valid = flushingRows.filter((r) => !cancelledIds.has(r.id));
      if (valid.length === 0) {
        return {
          ok: false,
          ops: [],
          error: `本批操作全部指向只读脚本/工具文件，已取消且不会落盘：${cancelled
            .flatMap((r) => readonlyRowTargets(r))
            .join("、")}。不要用文件工具兜底，不要从快照内容回写；部署脚本只能从仓库源码同步（repo→deployed）。`,
        };
      }
      return {
        ok: true,
        ops: valid.map((r) => ({
          opId: r.id,
          kind: r.kind,
          summary: r.summary,
          payloadJson: r.payloadJson,
        })),
        error: "",
      };
    },
  }),
  saveWriteQueueResult: defineAction({
    description: "落盘派发第三步（回执）：被唤醒的 Muse 把 apply_write_queue.py 输出的 JSON 原样传回（batchId+token 归属校验在服务端，12 分钟过期；results 每项 {opId, ok, error, note}，summary/audit 为脚本原值）。results 必须覆盖本批全部 opId，漏项保持落盘中不置完成。回执契约（与脚本侧统一，服务端校验防造假）：save-file/delete-file/delete-lines 实际改动时 note 必须含 backups/<合法备份名>；delete-backups 的 note 必须含「已删备份 X 个」计数（另有已不存在/保留本批新备份计数时一并计入，合计须与载荷 names 去重后条数一致），且 note 中所列每个 .bak 名都必须在载荷 names 内（部分名字已不存在按已不存在计数、不算失败）；无操作回执须明说已是目标内容/文件已不存在/无匹配行等 no-op 文案；save-file 新建文件回执须含「新建」标记；涉及 L0 常驻文件的回执加强校验：note 须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-…>.pre-edit.bak 形式的时间戳备份名且与该文件对应（delete-file 用 .pre-delete.bak），随便一个 .bak 名不合规标失败；evidence-card-setting 回执 note 须含 evidence-card.json 与 enabled=true/false 且与载荷一致；praise-memory-setting 回执 note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致；inventory-scope-setting 回执 note 须含 inventory-scope.json 与 entries=<条目数> 且与载荷 entries 长度一致；whitelist-sync 回执 note 须含 restriction-whitelist.json 与 entries=<条目数> 且与载荷一致，并含旧文件 backups/<备份名> 或新建标记；pending-mirror 回执 note 须含 pending-push.json 与 count=<N>、ids=<N> 且与载荷一致；hook-toggle 回执 note 须含 hooks/definitions/<hookId>.json 与 enabled=true/false 且与载荷一致。指向只读脚本/工具文件（hooks/scripts/*.sh 含 -2、workspace/memory-tools/*.py、ts-spaces 副本、守卫、证据流水）的 save-file/delete-file/delete-lines 操作 ok=true 回执一律拒绝并终态取消、永不重试（落盘脚本本就拒绝这类目标，成功回执必为伪造/误报）。伪造的裸 ok=true（无可验证证据）一律拒绝、保留队列重试。缺失/不合规按失败保留重试；ok=false 保留在队列重试。不要假装成功。",
    request: z.object({
      batchId: z.string().min(1).max(100),
      token: z.string().min(1).max(100),
      // Script receipt passed through verbatim: {ok, summary,
      // results:[{opId,ok,error,note}], audit}.
      ok: z.boolean().optional(),
      audit: z.unknown().optional(),
      results: z
        .array(
          z.object({
            opId: z.number().int().positive(),
            ok: z.boolean(),
            // Long receipts must not be rejected wholesale: a
            // multi-file delete-lines note carries one segment per
            // file (path + backup name) and a delete-backups note
            // lists deleted names, so both easily pass 1000 chars
            // (the apply script additionally segments/caps its
            // notes well under this bound, preserving the evidence
            // segments). Error likewise lists preflight problems.
            error: z.string().max(100_000).default(""),
            note: z.string().max(100_000).default(""),
          }),
        )
        .max(500),
      summary: z.string().max(2000).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      done: z.number(),
      failed: z.number(),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.writeQueue)
        .where(eq(schema.writeQueue.batchId, args.batchId));
      const valid = new Map(
        rows
          .filter((r) => r.status === "flushing" && r.token && r.token === args.token)
          .map((r) => [r.id, r]),
      );
      if (valid.size === 0) {
        return {
          ok: false,
          done: 0,
          failed: 0,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "落盘批次不存在或 token 无效/已过期，回执未接受。",
        };
      }
      // Token 时效 (3.8): a receipt arriving after the 12-minute flush
      // window is rejected and the batch is failed-retained, never
      // silently applied late.
      if (
        [...valid.values()].some(
          (r) => Date.now() - r.updatedAt.getTime() > WRITE_FLUSH_TIMEOUT_MS,
        )
      ) {
        await expireStaleWriteOps(ctx);
        return {
          ok: false,
          done: 0,
          failed: 0,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "落盘回执已超时（12 分钟），未接受；本批已置为落盘失败保留重试。",
        };
      }
      const now = new Date();
      // Script-level failure with no per-op results: fail the whole
      // batch (retained for retry) with the script's own summary —
      // except readonly script/tool ops, cancelled terminally first
      // so they are never retained for retry.
      if (args.ok === false && args.results.length === 0) {
        // Shared transition: readonly ops cancel terminally, ops
        // a newer payload queued behind cancel as
        // superseded-by-queued (becoming failed would collide
        // with the unique index), the rest fail-retain. The
        // reported failed count is only rows that truly failed.
        // Per-row isolation: one row's transition failure must
        // not throw the whole-batch receipt away — it stays
        // flushing for the stale-expire sweep and is reported.
        const outcome = await failFlushingWriteOps(
          ctx,
          [...valid.values()].map((row) => ({
            row,
            error:
              args.summary.trim() ||
              "落盘脚本执行失败（未注明原因），已保留在队列重试。",
            batchId: args.batchId,
            token: args.token,
          })),
          { continueOnError: true },
        );
        return {
          ok: outcome.errors.size === 0,
          done: 0,
          failed: outcome.failed,
          writeQueue: await loadWriteQueueSummary(ctx),
          error:
            outcome.errors.size > 0
              ? `${outcome.errors.size} 项失败转换未落定（保持落盘中待超时重试）：${[...outcome.errors.values()].join("；")}`
              : "",
        };
      }
      const receipted = new Set(args.results.map((r) => r.opId));
      const missing = [...valid.keys()].filter((id) => !receipted.has(id));
      const unknown = [...receipted].filter((id) => !valid.has(id));
      // A successful save/delete must name its backup: note has to
      // contain ~/workspace/memory-tools/backups/<legal backup name>.
      // Explicit no-op receipts (already target content / file already
      // gone) legitimately have no backup to name.
      // Receipt contract shared with apply_write_queue.py (note text
      // the script emits; server validation keeps anti-forgery
      // strength — a bare "ok" never lands an op):
      //  - save-file/delete-file/delete-lines that actually changed a
      //    file: note contains backups/<legal backup name>.bak
      //  - delete-backups: 已删/已不存在/保留 counts sum to the
      //    payload names count and every listed .bak name is in
      //    the payload (it creates no new backup of its own)
      //  - explicit no-op: 已是目标内容/版本、文件已不存在、无匹配行
      //    等文案 (nothing changed, so no backup exists to name)
      //  - save-file creating a new file: note contains 「新建」
      //    (no original existed to back up)
      const backupNameIn = (note: string, prefix: string): boolean => {
        const re = new RegExp(`${prefix}([^\\s\"'）)，,、;；]+)`, "g");
        for (const m of note.matchAll(re)) {
          const name = (m[1] ?? "").replace(/[。.]+$/, "");
          if (name.endsWith(".bak") && isAllowedBackupName(name)) return true;
        }
        return false;
      };
      // delete-backups receipt, verified against the payload: the
      // note's accounting (已删备份 X 个 + 已不存在 Y 个 + 保留本批
      // 新备份 Z 个) must sum to the payload's deduped names count,
      // and every .bak name the note lists must be one of those
      // payload names — naming some unrelated legal .bak (or a
      // count that does not account for the whole list) is not
      // evidence this op landed. Partially-missing lists are a
      // success shape, not a failure: names already gone (receipt
      // lost on the first attempt, retention, manual cleanup)
      // count as 已不存在 instead of wedging the op in preflight
      // forever. The script caps how many names it lists, so the
      // listed names are a subset check, the counts are the total.
      const deleteBackupsNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let names: unknown;
        try {
          names = (JSON.parse(op.payloadJson) as { names?: unknown }).names;
        } catch {
          return false;
        }
        if (!Array.isArray(names) || !names.every((n) => typeof n === "string"))
          return false;
        const payloadNames = new Set(names as string[]);
        const countOf = (re: RegExp): number | null => {
          const m = note.match(re);
          return m ? Number(m[1]) : null;
        };
        const deleted = countOf(/(?:已删|删除)备份\s*(\d+)\s*个/);
        if (deleted === null) return false;
        const missing = countOf(/已不存在\s*(\d+)\s*个/) ?? 0;
        const kept = countOf(/保留本批新备份\s*(\d+)\s*个/) ?? 0;
        if (deleted + missing + kept !== payloadNames.size) return false;
        const listed = note
          .split(/[\s、；;，,：:（）()]+/)
          .map((t) => t.replace(/^backups\//, "").replace(/[。.]+$/, ""))
          .filter((t) => t.endsWith(".bak"));
        if (!listed.every((t) => payloadNames.has(t) && isAllowedBackupName(t)))
          return false;
        // Something actually deleted must name at least one of the
        // deleted payload names as evidence.
        if (deleted > 0 && listed.length === 0) return false;
        return true;
      };
      const backupNoteOk = (op: WriteOpRow, note: string): boolean => {
        const kind = op.kind;
        if (!note.trim()) return false;
        // A dry-run receipt proves nothing was written, however it is
        // phrased (script dry-run notes carry a no-op marker).
        if (/dry-?run/i.test(note)) return false;
        if (kind === "delete-backups") return deleteBackupsNoteOk(op, note);
        if (backupNameIn(note, "backups/")) return true;
        if (kind === "save-file" && /新建/.test(note)) return true;
        if (
          /已是目标(内容|版本)|内容已是目标|文件已不存在|原文已不存在|无匹配行|已删除过|无需(保存|删除)|no-?op|already (saved|deleted|gone)/i.test(
            note,
          )
        ) {
          return true;
        }
        return false;
      };
      const needsBackupNote = new Set([
        "save-file",
        "delete-file",
        "delete-lines",
        "delete-backups",
      ]);
      // L0 strengthened validation: an op touching an L0 standing
      // file (root-owned; landed either by the script or by the
      // agent's file-tool fallback) must name a TIMESTAMPED backup of
      // that exact file — backups/<encoded rel>.<YYYYMMDD-HHMMSS[-…]>
      // .(pre-edit|pre-delete|pre-delete-lines).bak — not just any
      // backups/<name>.bak. Explicit no-op / 新建 receipts stay exempt
      // (nothing was overwritten, so no backup exists). For
      // delete-lines the note is per-file segments joined by "；": an
      // L0 segment saying 无匹配行/原文已不存在 exempts that file even
      // when another file in the same op really changed.
      const l0PathsOf = (op: WriteOpRow): string[] => {
        try {
          const payload = JSON.parse(op.payloadJson) as {
            path?: unknown;
            items?: Array<{ path?: unknown }>;
          };
          const paths =
            op.kind === "delete-lines"
              ? (payload.items ?? []).map((it) => it.path)
              : [payload.path];
          return [
            ...new Set(
              paths.filter(
                (x): x is string => typeof x === "string" && isL0Path(x),
              ),
            ),
          ];
        } catch {
          return [];
        }
      };
      const noopNote =
        /已是目标(内容|版本)|内容已是目标|文件已不存在|原文已不存在|无匹配行|已删除过|无需(保存|删除)|no-?op|already (saved|deleted|gone)/i;
      const l0NoteOk = (op: WriteOpRow, note: string): boolean => {
        const l0Paths = l0PathsOf(op);
        if (l0Paths.length === 0) return true;
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        const segments = note.split(/[；;]/);
        return l0Paths.every((path) => {
          const rel = path.replace(/^~\//, "");
          if (hasTimestampedBackupNote(note, rel)) return true;
          if (op.kind === "save-file" && /新建/.test(note)) return true;
          const segment = segments.find((seg) => seg.includes(path));
          // Per-file segment present: only ITS no-op wording exempts.
          if (segment) return noopNote.test(segment);
          // No per-file segment (free-form fallback note): a global
          // explicit no-op is the only exemption left.
          return noopNote.test(note);
        });
      };
      // Boolean setting receipts (evidence-card / praise-memory):
      // note must prove the target file and the exact state landed
      // (enabled=true|false matching the payload); a bare ok or a
      // dry-run note never lands the op.
      const evidenceNoteOk = (op: WriteOpRow, note: string): boolean =>
        boolSettingReceiptNoteOk(op.payloadJson, note, "evidence-card.json");
      const praiseNoteOk = (op: WriteOpRow, note: string): boolean =>
        boolSettingReceiptNoteOk(op.payloadJson, note, "praise-memory.json");
      // Inventory-scope receipt: note must prove the target file and
      // the exact entry count landed (entries=<N> matching payload).
      const inventoryScopeNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        try {
          const entries = (JSON.parse(op.payloadJson) as { entries?: unknown })
            .entries;
          count = Array.isArray(entries) ? entries.length : null;
        } catch {
          return false;
        }
        if (typeof count !== "number") return false;
        return (
          note.includes("inventory-scope.json") &&
          new RegExp(`entries=${count}(?!\\d)`).test(note)
        );
      };
      // Mirror/setting ops (batch 3): same evidence bar as the
      // setting ops — the note must name the target file and the
      // exact count/state landed, cross-checked against the payload.
      // A forged bare ok=true (or a dry-run note) never lands them.
      const whitelistNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            entries?: unknown;
            hashes?: unknown;
          };
          count = Array.isArray(payload.entries)
            ? payload.entries.length
            : Array.isArray(payload.hashes)
              ? payload.hashes.length
              : null;
        } catch {
          return false;
        }
        if (typeof count !== "number") return false;
        // Old whitelist file was backed up, or there was none (新建):
        // either is verifiable evidence; neither means forged.
        const evidence =
          backupNameIn(note, "backups/") ||
          (/新建/.test(note) && /原文件已不存在/.test(note));
        return (
          note.includes("restriction-whitelist.json") &&
          new RegExp(`entries=${count}(?!\\d)`).test(note) &&
          evidence
        );
      };
      const pendingMirrorNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let count: unknown;
        let ids: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            count?: unknown;
            ids?: unknown;
          };
          ids = Array.isArray(payload.ids) ? payload.ids.length : null;
          // Apply semantics: a non-empty ids list defines count.
          count =
            typeof ids === "number" && ids > 0 ? ids : payload.count;
        } catch {
          return false;
        }
        if (typeof count !== "number" || typeof ids !== "number") {
          return false;
        }
        return (
          note.includes("pending-push.json") &&
          new RegExp(`count=${count}(?!\\d)`).test(note) &&
          new RegExp(`ids=${ids}(?!\\d)`).test(note)
        );
      };
      const hookToggleNoteOk = (op: WriteOpRow, note: string): boolean => {
        if (!note.trim() || /dry-?run/i.test(note)) return false;
        let hookId: unknown;
        let enabled: unknown;
        try {
          const payload = JSON.parse(op.payloadJson) as {
            hookId?: unknown;
            id?: unknown;
            enabled?: unknown;
          };
          hookId = payload.hookId ?? payload.id;
          enabled = payload.enabled;
        } catch {
          return false;
        }
        if (typeof hookId !== "string" || typeof enabled !== "boolean") {
          return false;
        }
        return (
          note.includes(`hooks/definitions/${hookId}.json`) &&
          note.includes(hookId) &&
          note.includes(`enabled=${enabled}`)
        );
      };
      /** Why an ok=true receipt violates its contract, or null. */
      const contractProblem = (op: WriteOpRow, note: string): string | null => {
        // Readonly script/tool op: an ok=true receipt is NEVER
        // accepted, however well-formed the note — the apply script
        // refuses these targets, so a success claim is forged or
        // mistaken (e.g. a file-tool fallback write-back of stale
        // snapshot content). The op is cancelled terminally below.
        const readonlyTargets = readonlyRowTargets(op);
        if (readonlyTargets.length > 0) {
          return `${readonlyWriteError(readonlyTargets)}；ok=true 回执已拒绝`;
        }
        const kind = op.kind;
        if (kind === "evidence-card-setting") {
          return evidenceNoteOk(op, note)
            ? null
            : "证据卡片开关回执不符合契约（note 须含 evidence-card.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "praise-memory-setting") {
          return praiseNoteOk(op, note)
            ? null
            : "夸奖记忆开关回执不符合契约（note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "inventory-scope-setting") {
          return inventoryScopeNoteOk(op, note)
            ? null
            : "盘点范围回执不符合契约（note 须含 inventory-scope.json 与 entries=<条目数> 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "whitelist-sync") {
          return whitelistNoteOk(op, note)
            ? null
            : "白名单同步回执不符合契约（note 须含 restriction-whitelist.json 与 entries=<条目数> 且与载荷一致，并含旧文件 backups/<备份名> 或新建/原文件已不存在标记，dry-run 不算落盘）";
        }
        if (kind === "pending-mirror") {
          return pendingMirrorNoteOk(op, note)
            ? null
            : "待推送镜像回执不符合契约（note 须含 pending-push.json 与 count=<N>、ids=<N> 且与载荷一致，dry-run 不算落盘）";
        }
        if (kind === "hook-toggle") {
          return hookToggleNoteOk(op, note)
            ? null
            : "钩子启停回执不符合契约（note 须含 hooks/definitions/<hookId>.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）";
        }
        if (needsBackupNote.has(kind) && !backupNoteOk(op, note)) {
          return "落盘回执不符合契约（改动类 note 须含 backups/<备份名>，delete-backups 须含「已删备份 X 个」且已删+已不存在+保留本批新备份计数与载荷 names 条数一致、所列 .bak 名都在载荷 names 内，no-op 须明说已是目标内容/文件已不存在/无匹配行，新建须含「新建」标记）";
        }
        if (!l0NoteOk(op, note)) {
          return "L0 文件回执不符合加强契约（note 须含 backups/<相对路径，/ 换成 __>.<YYYYMMDD-HHMMSS-…>.pre-edit.bak 形式的时间戳备份名且与该 L0 文件对应；delete-file 用 .pre-delete.bak，no-op/新建须明说）";
        }
        return null;
      };
      let done = 0;
      let failed = 0;
      const problems: string[] = [];
      const seenReceiptIds = new Set<number>();
      for (const result of args.results) {
        if (seenReceiptIds.has(result.opId)) {
          problems.push(`回执含重复 opId=${result.opId}，重复项已忽略`);
          continue;
        }
        seenReceiptIds.add(result.opId);
        const op = valid.get(result.opId);
        if (!op) continue;
        const readonlyTargets = readonlyRowTargets(op);
        const problem = result.ok
          ? contractProblem(op, result.note)
          : readonlyTargets.length > 0
            ? readonlyWriteError(readonlyTargets)
            : null;
        if (result.ok && !problem) {
          const landed = await db
            .update(schema.writeQueue)
            .set({
              status: "done",
              error: "",
              batchId: "",
              token: "",
              appliedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.writeQueue.id, op.id),
                eq(schema.writeQueue.status, "flushing"),
                eq(schema.writeQueue.batchId, args.batchId),
              ),
            )
            .returning({ id: schema.writeQueue.id });
          if (landed.length > 0) done += 1;
          // Hook toggle landed: clear the recorded desired state
          // so the page never shows a phantom 待生效 afterwards —
          // but only if it is still THIS toggle's desired state.
          // A re-toggle while flushing (newer desired + queued op
          // behind) must keep its 待生效.
          if (op.kind === "hook-toggle" && landed.length > 0) {
            try {
              const payload = JSON.parse(op.payloadJson) as {
                hookId?: string;
                enabled?: boolean;
              };
              if (payload.hookId && typeof payload.enabled === "boolean") {
                const [desiredRow] = await db
                  .select()
                  .from(schema.hookDesired)
                  .where(eq(schema.hookDesired.hookId, payload.hookId));
                const activeToggles = await db
                  .select({ id: schema.writeQueue.id })
                  .from(schema.writeQueue)
                  .where(
                    and(
                      eq(
                        schema.writeQueue.dedupeKey,
                        `hook-toggle:${payload.hookId}`,
                      ),
                      inArray(schema.writeQueue.status, [
                        "pending",
                        "flushing",
                        "failed",
                      ]),
                    ),
                  )
                  .limit(10);
                if (
                  shouldClearHookDesired({
                    desiredEnabled: desiredRow
                      ? desiredRow.desiredEnabled === 1
                      : null,
                    landedEnabled: payload.enabled,
                    activeToggleOps: activeToggles.filter(
                      (t) => t.id !== op.id,
                    ).length,
                  })
                ) {
                  await db
                    .delete(schema.hookDesired)
                    .where(
                      and(
                        eq(schema.hookDesired.hookId, payload.hookId),
                        eq(
                          schema.hookDesired.desiredEnabled,
                          payload.enabled ? 1 : 0,
                        ),
                      ),
                    );
                }
              }
            } catch {
              // Payload parse failure never blocks the receipt.
            }
          }
        } else {
          if (problem) {
            problems.push(
              `opId=${op.id}（${op.kind}）${problem}，未置已落盘`,
            );
          }
          // Shared transition: readonly ops cancel terminally,
          // ops a newer payload queued behind cancel as
          // superseded-by-queued (becoming failed would collide
          // with the unique index), the rest fail-retain. Only a
          // row that truly became failed counts as failed.
          // Per-row isolation: a transition failure here must not
          // abort the remaining receipts in this batch.
          const outcome = await failFlushingWriteOps(
            ctx,
            [
            {
              row: op,
              error: problem
                ? `${problem}，未置已落盘，已保留在队列重试。`
                : result.error.trim() ||
                  "落盘失败（执行者未注明原因），已保留在队列，下次离开空间或点「立即落盘」重试。",
              readonlyError: problem
                ? `${problem}，未置已落盘，已取消且不会重试。`
                : undefined,
              batchId: args.batchId,
              token: args.token,
            },
            ],
            { continueOnError: true },
          );
          failed += outcome.failed;
          const transitionError = outcome.errors.get(op.id);
          if (transitionError) {
            problems.push(
              `opId=${op.id}（${op.kind}）失败转换未落定，保持落盘中待超时重试：${transitionError}`,
            );
          }
        }
      }
      // Missing opIds stay flushing (never silently done) until a
      // complete receipt arrives or the stale sweep fails them for
      // retry. Ops enqueued during this batch land in a follow-up
      // batch right away when nobody is in the space.
      if (missing.length > 0) {
        problems.push(
          `回执漏项 opId=${missing.join(",")}，已保持落盘中，未置完成`,
        );
      }
      if (unknown.length > 0) {
        problems.push(`回执含本批外 opId=${unknown.join(",")}，已忽略`);
      }
      await maybeAutoFlushWriteQueue(ctx);
      return {
        ok: problems.length === 0,
        done,
        failed,
        writeQueue: await loadWriteQueueSummary(ctx),
        error: problems.join("；"),
      };
    },
  }),
};
