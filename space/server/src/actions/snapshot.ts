// actions/snapshot.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { pendingClaimReport, markPushedDecision, parseAuditStateMirror, pushClaimable, resolveAuditState } from "../serverLogic";
import { appStateGet, fmtTimeFull, isOwner, keyedSerializer, loadEffectiveScopeEntries, touchPageSeen, writeAuditMirrorCas } from "../domain/db";
import { claimablePushes, enqueuePendingMirror, enqueuePendingPush, type PendingPushRow } from "../domain/push";
import { expireStaleRuns, loadRunsCapped, startWake, type TaskRunRow } from "../domain/runs";
import { EMPTY_WRITE_QUEUE, KIND_LABELS, RUN_TIMEOUT_MS, runOut, writeQueueOut, type WriteQueueSummary } from "../domain/schemas";
import { fmtCapturedAt, loadSnapshot, type Snapshot, SNAPSHOT_PUSH_KINDS, snapshotVersionOf, updateSnapshotOptimistic, validateSnapshotData } from "../domain/snapshot";
import { storeSnapshot } from "../domain/snapshotImport";
import { enqueueWriteOp } from "../domain/writeQueueEnqueue";
import { maybeAutoFlushWriteQueue, maybeFlushStrandedWriteQueue } from "../domain/writeQueueFlush";
import { loadWriteQueueSummary } from "../domain/writeQueueState";

export const snapshotActions = {
  getRuns: defineAction({
    description: "轻量轮询（只读 DB、不读记忆文件）：最近唤醒任务与待推送回执状态、写队列状态（待落盘/落盘中/落盘失败）、外部快照版本。页面打开期间定时轮询并原地补丁：任务状态、队列计数直接更新；外部快照版本变化（AI 编辑文件后推送了新快照）时页面把新数据增量合并进当前视图——不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被 AI 改动时提示冲突不覆盖。running 超 12 分钟未回写自动标记超时失败，落盘超 12 分钟未回执标记落盘失败保留重试（两窗口统一 12 分钟）；待落盘滞留超过 2 分钟时本次轮询先后台批量落盘一次。仅用户可见。",
    request: z.object({}),
    response: z.object({
      runs: z.array(runOut),
      runsCapped: z.boolean().default(false),
      writeQueue: writeQueueOut,
      snapshotVersion: z.string(),
      auditOk: z.boolean().nullable(),
      auditWarnings: z.array(z.string()),
      auditDegradedReasons: z.array(z.string()),
      snapshotAt: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { runs: [], runsCapped: false, writeQueue: EMPTY_WRITE_QUEUE, snapshotVersion: "", auditOk: null, auditWarnings: [], auditDegradedReasons: [], snapshotAt: "" };
      }
      await touchPageSeen(ctx);
      await expireStaleRuns(ctx);
      // P0-3: stranded (>2 min) write ops land in the background from
      // this poll, even while the page stays open.
      await maybeFlushStrandedWriteQueue(ctx);
      const [runsResult, writeQueue, snapshotVersion] = await Promise.all([
        loadRunsCapped(ctx),
        loadWriteQueueSummary(ctx),
        snapshotVersionOf(ctx),
      ]);
      // Audit slice mirrored by storeSnapshot; a missing OR corrupt
      // mirror backfills from the stored snapshot (and rewrites the
      // mirror, self-healing) instead of blanking the audit badge.
      const mirrored = await appStateGet(ctx, "audit_state");
      let auditState = parseAuditStateMirror(mirrored);
      if (!auditState) {
        const snap = await loadSnapshot(ctx);
        const resolved = resolveAuditState(
          mirrored,
          snap
            ? {
                auditOk: snap.auditOk,
                auditWarnings: snap.auditWarnings,
                auditDegradedReasons: snap.auditDegradedReasons ?? [],
                capturedAt: snap.capturedAt,
              }
            : null,
        );
        auditState = resolved.state;
        if (resolved.backfill) {
          // CAS, never a bare set: a newer mirror written by a
          // concurrent storeSnapshot between the read above and
          // this backfill must not be clobbered by the older
          // snapshot slice (writeAuditMirrorCas re-reads, drops
          // the write when a strictly newer mirror stands).
          await writeAuditMirrorCas(ctx, auditState);
        }
      }
      const auditOk = auditState.auditOk;
      const auditWarnings = auditState.auditWarnings;
      const auditDegradedReasons = auditState.auditDegradedReasons;
      const snapshotAt = fmtCapturedAt(auditState.capturedAt);
      return { runs: runsResult.runs, runsCapped: runsResult.capped, writeQueue, snapshotVersion, auditOk, auditWarnings, auditDegradedReasons, snapshotAt };
    },
  }),
  wakeMuse: defineAction({
    description: "唤醒 Muse 执行整理/修改/检索记忆、运行审计或立即旁聊清理扫描（派发指令引用 ~/workspace/custom-skills/memory-management/SKILL.md 作为整理/审计协议入口）；整理内置重复/冲突/过时条目整理（明确重复合并正本、冲突与无法核实/需删除的过时编号列出待用户回复编号决策、过时能核实的原地更新标注日期，历史流水不因旧而删），整理与审计的 input 为可选补充提示词（不填按默认指令，也可填上一轮待决项的编号回复如「1A 2B」）；回复强制结构化（结论先行、重复/冲突待决/过时/其他变更分节、每条文件+行号+处理结果或待决问题、待决项编号带选项，禁止原始日志倾倒）；pushToMain=true 时任务本身不推送（唤醒任务环境没有 chat.send_message，让任务自己推送必然失败）：任务只回写结构化结论，服务端把结论（摘要+待决编号询问+sessionId）存入待推送队列，由有发送能力的主代理用 listPendingPushes 领取、推送到主聊天并用 markPushed 回写回执；入队时待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户离开空间时批量落盘、不在空间时立即落盘），每分钟纯脚本钩子只读镜像、空静默零 AI、有待推送才唤醒主代理领取推送（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）；任务改动文件后推送的新快照会原地热合并进打开着的页面（不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被改动时提示冲突不覆盖）；空间如实显示待推送/已推送/推送失败，用户无需操作（空间仍保留完整回复）；同一对话框多次发送共用一个 sessionId，每次发送是该会话下的一轮，派发时自动附带该会话最近 20 轮上下文（约 3 万字上限，截断会声明），结果回写到空间的任务记录。",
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
    description: "启停记忆钩子：状态立即在空间界面原地更新不刷新，钩子定义 JSON 的 enabled 改动入写队列——用户离开空间/页面隐藏时统一批量唤醒 Muse 落盘到真实 home 并回读验证（同一钩子多次启停只保留最新状态）。落盘前页面显示待落盘项数，落盘失败保留队列重试。返回 writeQueue 供界面显示待落盘项数。",
    request: z.object({
      hookId: z.enum(["side-chat-memory-daily-cleanup", "memory-architecture-audit", "memory-pending-push-watch", "memory-snapshot-daily", "memory-repo-update-check"]),
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean().nullable(),
      note: z.string(),
      error: z.string(),
      writeQueue: writeQueueOut,
    }),
    async handler(ctx, args) {
      // Serialized per hook: desired -> optimistic snapshot
      // -> enqueue (and enqueue-failure rollback) is one
      // critical section; concurrent toggles of the same
      // hook can never interleave into desired/queue mismatch.
      return keyedSerializer.run(`hook:${args.hookId}`, async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: null, note: "", error: "只有用户能启停记忆钩子。", writeQueue: EMPTY_WRITE_QUEUE };
        }
        const db = ctx.db<typeof schema>();
        const [prevDesired] = await db
          .select()
          .from(schema.hookDesired)
          .where(eq(schema.hookDesired.hookId, args.hookId));
        // Record desired state (cleared on flush receipt) and patch the
        // stored snapshot so the card flips immediately in place.
        const requestedAt = new Date();
        await db
          .insert(schema.hookDesired)
          .values({ hookId: args.hookId, desiredEnabled: args.enabled ? 1 : 0, requestedAt })
          .onConflictDoUpdate({
            target: schema.hookDesired.hookId,
            set: { desiredEnabled: args.enabled ? 1 : 0, requestedAt },
          });
        let hookName = "";
        let prevEnabled: boolean | null = null;
        let hookFound = false;
        await updateSnapshotOptimistic(ctx, (snapshot) => {
          const hook = snapshot.hooks.find((h) => h.id === args.hookId);
          if (!hook) return false;
          hookFound = true;
          hookName = hook.name;
          prevEnabled = hook.enabled;
          hook.enabled = args.enabled;
          return true;
        });
        let writeQueue: WriteQueueSummary;
        try {
          writeQueue = await enqueueWriteOp(ctx, {
            kind: "hook-toggle",
            dedupeKey: `hook-toggle:${args.hookId}`,
            // settingId/setAt: off -> on rollback must not hash-collide
            // with the earlier done "on" op and get deduped away.
            payload: {
              hookId: args.hookId,
              enabled: args.enabled,
              settingId: crypto.randomUUID(),
              setAt: new Date().toISOString(),
            },
            summary: `${args.enabled ? "启用" : "停用"}钩子 ${hookName || args.hookId}`,
          });
        } catch (e) {
          // Roll desired state + snapshot card back: no phantom
          // 待生效 for an op that never queued. Only undo our own
          // desired value (a concurrent toggle wins).
          try {
            if (prevDesired) {
              await db
                .update(schema.hookDesired)
                .set({
                  desiredEnabled: prevDesired.desiredEnabled,
                  requestedAt: prevDesired.requestedAt,
                })
                .where(
                  and(
                    eq(schema.hookDesired.hookId, args.hookId),
                    eq(schema.hookDesired.desiredEnabled, args.enabled ? 1 : 0),
                    eq(schema.hookDesired.requestedAt, requestedAt),
                  ),
                );
            } else {
              await db
                .delete(schema.hookDesired)
                .where(
                  and(
                    eq(schema.hookDesired.hookId, args.hookId),
                    eq(schema.hookDesired.desiredEnabled, args.enabled ? 1 : 0),
                    eq(schema.hookDesired.requestedAt, requestedAt),
                  ),
                );
            }
            if (hookFound) {
              await updateSnapshotOptimistic(ctx, (snapshot) => {
                const hook = snapshot.hooks.find((h) => h.id === args.hookId);
                if (!hook || hook.enabled !== args.enabled) return false;
                hook.enabled = prevEnabled;
                return true;
              });
            }
          } catch { /* error response still reports the failure */ }
          return {
            ok: false,
            enabled: prevEnabled,
            note: "",
            error: `钩子启停入队失败，已回滚期望状态、未生效：${e instanceof Error ? e.message : String(e)}`,
            writeQueue: await loadWriteQueueSummary(ctx).catch(() => EMPTY_WRITE_QUEUE),
          };
        }
        return {
          ok: true,
          enabled: args.enabled,
          note: `已${args.enabled ? "启用" : "停用"}并入写队列（待落盘 ${writeQueue.total} 项），离开空间时统一落盘到钩子定义。`,
          error: "",
          writeQueue,
        };
      });
    },
  }),
  stopRuns: defineAction({
    description: "停止执行中的任务：按 sessionId 停该会话全部执行中轮次、按 runId 停单轮、或 allRunning=true 一次停全部执行中任务（批量合并一次操作）。标记为已取消并清空 token，迟到回写会被拒绝；后台任务本身无法从空间强杀，停止表示空间不再等待它。running 超过 12 分钟未回写会在打开空间/轮询时自动标记超时失败。",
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
      // Targets queried by their defining condition: a first-500
      // running window silently left the requested run unstopped
      // once 500 other runs were running.
      const scope = args.allRunning
        ? undefined
        : args.runId !== undefined
          ? eq(schema.taskRuns.id, args.runId)
          : sql`coalesce(nullif(${schema.taskRuns.sessionId}, ''), 'legacy-' || ${schema.taskRuns.id}) = ${args.sessionId}`;
      const targets = await db
        .select()
        .from(schema.taskRuns)
        .where(
          scope
            ? and(eq(schema.taskRuns.status, "running"), scope)
            : eq(schema.taskRuns.status, "running"),
        )
        .orderBy(asc(schema.taskRuns.id));
      let stopped = 0;
      for (const r of targets) {
        const updated = await db
          .update(schema.taskRuns)
          .set({
            status: "cancelled",
            summary:
              r.summary.trim() ||
              "已手动停止：空间不再等待该任务回写。后台任务若仍在运行，其迟到回写会被拒绝、不会覆盖此状态；需要的话重新发送一次。",
            token: "",
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.taskRuns.id, r.id),
              eq(schema.taskRuns.status, "running"),
            ),
          )
          .returning({ id: schema.taskRuns.id });
        stopped += updated.length;
      }
      return { ok: true, stopped, error: "" };
    },
  }),
  saveTaskResult: defineAction({
    description: "唤醒任务完成后由 Muse 调用，把执行结果摘要写回空间的任务记录；必须带 sessionId，回复归入该会话。用户勾选了结论推送到主聊天时，任务不要自己推送（任务环境没有 chat.send_message）：只回写 summary，服务端自动把结论存入待推送队列，待推送镜像（~/workspace/memory-tools/pending-push.json，只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户离开空间时批量落盘、不在空间时立即落盘），每分钟静默钩子发现后唤醒主代理领取推送到主聊天并回写 markPushed 回执；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底。",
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
      // Token 时效 (3.8): results arriving after the 12-minute run
      // window are rejected and the run is expired to failed, even if
      // no poll happened in between to sweep it.
      if (Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS) {
        await expireStaleRuns(ctx);
        return { ok: false };
      }
      const now = new Date();
      // Guarded transition: a stop/timeout landing between the
      // read above and this write wins; the late result neither
      // resurrects the run nor queues a push.
      const transitioned = await db
        .update(schema.taskRuns)
        .set({
          status: args.failed ? "failed" : "done",
          summary: args.summary,
          finishedAt: now,
        })
        .where(
          and(
            eq(schema.taskRuns.id, args.runId),
            eq(schema.taskRuns.status, "running"),
            eq(schema.taskRuns.token, args.token),
          ),
        )
        .returning({ id: schema.taskRuns.id });
      if (transitioned.length === 0) return { ok: false };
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
    description: "保存 Muse 从本机采集的真实记忆快照（文件清单与内容、审计结果、钩子触发记录）供页面展示；空数据会被拒绝；按 contentHash 增量合并（未变化文件可不带内容、保留已存内容）；保存时把尚未落盘的写队列操作叠加在快照上（用户已入队的编辑不会被 AI 快照冲掉），并 bump 外部快照版本——打开着的页面会把新数据原地热合并（不整页刷新、不改路由、保留滚动/搜索/编辑状态，正在编辑的文件被 AI 改动时提示冲突不覆盖）。保存后自动清理失效白名单记录，白名单与待推送镜像的真实文件写入入写队列统一落盘。快照由纯脚本钩子每小时采集、打开空间时零 AI 增量导入，本动作是手动/兜底通道。鉴权：用户本人（平台 viewer）可直接推送；被唤醒任务须带其派发 token 且绑定本任务（runId+sessionId 与 token 对应任务一致、任务在跑未超时），且只有派发里要求推送快照的任务类型（organize/modify/search/audit/cleanup/refresh）可用其 token 推送，writeback/update-check 等其他任务的 token 不能推送快照。",
    request: z.object({
      stateBase64: z.string().min(100).max(12_000_000),
      // Run binding for spawned-task pushes (dispatch passes both);
      // optional only so an in-flight pre-binding dispatch still
      // works within its 12-minute window — it remains bound by the
      // per-run token + SNAPSHOT_PUSH_KINDS allowlist.
      runId: z.number().int().positive().optional(),
      sessionId: z.string().trim().max(100).default(""),
      token: z.string().max(100).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      summary: z.string(),
      error: z.string(),
      prunedWhitelist: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Owner (platform viewer, see isOwner), or the spawned agent
      // whose dispatch asked for a snapshot push: token must resolve
      // to a running, unexpired run of a SNAPSHOT_PUSH_KINDS kind,
      // and any runId/sessionId supplied must match that same run —
      // a token minted for another purpose (writeback batch,
      // update-check) or another run cannot push a snapshot.
      let authorized = isOwner(ctx);
      if (!authorized && args.token) {
        const [run] = await db
          .select()
          .from(schema.taskRuns)
          .where(eq(schema.taskRuns.token, args.token));
        if (
          run &&
          run.status === "running" &&
          Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS
        ) {
          // Token 时效 (3.8): expired callback tokens are rejected and
          // the run is swept to timeout-failed.
          await expireStaleRuns(ctx);
          return { ok: false, summary: "", error: "快照推送 token 已超时（12 分钟），已拒绝；任务已标记超时失败。", prunedWhitelist: 0 };
        }
        authorized =
          !!run &&
          run.status === "running" &&
          SNAPSHOT_PUSH_KINDS.has(run.kind) &&
          (args.runId === undefined || args.runId === run.id) &&
          (!args.sessionId ||
            args.sessionId === (run.sessionId || `legacy-${run.id}`));
      }
      if (!authorized) {
        return { ok: false, summary: "", error: "只有用户或被派发推送快照的 Muse 能推送快照（token 须与对应任务绑定）。", prunedWhitelist: 0 };
      }
      let parsed: Snapshot;
      try {
        const binary = atob(args.stateBase64);
        const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
        const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const result = validateSnapshotData(
          json,
          await loadEffectiveScopeEntries(ctx),
        );
        if (!result.ok) {
          return { ok: false, summary: "", error: `快照数据不完整，已拒绝：${result.error}`, prunedWhitelist: 0 };
        }
        parsed = result.snapshot;
        if (result.dropped > 0) {
          parsed.auditWarnings = [
            ...parsed.auditWarnings,
            `导入过滤：${result.dropped} 个已不在盘点范围的条目已过滤（不整份拒绝）`,
          ].slice(0, 100);
        }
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
          // !truncated: a metadata-only/truncated file must not
          // backfill the previously stored full text (same guard the
          // backups branch below already had).
          if (old && !f.truncated && f.contentHash && old.contentHash === f.contentHash && !f.content) {
            f.content = old.content;
          }
        }
        const oldBackups = new Map(stored.backups.map((b) => [b.name, b]));
        for (const b of parsed.backups) {
          const old = oldBackups.get(b.name);
          // Hash must prove same bytes (legacy no-hash incoming
          // keeps old behavior only when old also has no hash).
          if (
            old && !b.content && !b.truncated &&
            (b.contentHash
              ? old.contentHash === b.contentHash
              : !old.contentHash)
          ) b.content = old.content;
        }
      }
      try {
        const { summary, prunedWhitelist, stored: storedSnapshot } =
          await storeSnapshot(ctx, parsed);
        if (!storedSnapshot) {
          return { ok: false, summary: "", error: summary, prunedWhitelist: 0 };
        }
        return { ok: true, summary, error: "", prunedWhitelist };
      } catch (e) {
        return {
          ok: false, summary: "",
          error: `快照保存失败：${e instanceof Error ? e.message : String(e)}`,
          prunedWhitelist: 0,
        };
      }
    },
  }),
  listPendingPushes: defineAction({
    description: "主代理领取待推送队列：列出勾选了「结论推送到主聊天」、已完成但尚未推送到主聊天的结论（pushText 为可直接原样推送的全文：结论摘要作开头+全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）+sessionId，summary 为完整结构化回复）。唤醒任务环境没有 chat.send_message、任务自己推不了，推送必须由有发送能力的主代理执行：领取后把每条完整推送到主聊天，不得只推摘要、不得删减待决项，使用户看完即可回复编号决策；成功后调用 markPushed {id, attempts, ok:true}，失败调用 markPushed {id, attempts, ok:false, error:原因} 保留队列自动重试——attempts 必须回传本动作领取返回的 attempts（领取代次，必填），代次不一致的回执会被拒绝、须重新领取。处理完把待推送镜像 ~/workspace/memory-tools/pending-push.json 同步为剩余状态（只写 count、ids、setAt 与 updatedAt，setAt/updatedAt 写当前时间，不含结论原文）作双保险；服务端同时把镜像写入入写队列、离开空间/页面不在时统一落盘。每分钟静默钩子只读镜像、空静默零 AI、有才唤醒（待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底）。用户回复编号后主代理按 memory-management skill 执行并同步回空间会话。方案更新不在待推送队列里：旧版 kind=update-main-chat 条目已不可领取、不会自动派发到主聊天执行，更新由用户在空间「关于」复制更新提示词粘贴到主聊天。仅用户/主代理可见。",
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
      capped: z.boolean().default(false),
      error: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { pushes: [], capped: false, error: "只有用户/主代理能领取待推送队列。" };
      const db = ctx.db<typeof schema>();
      const outstanding = await claimablePushes(ctx);
      const nowMs = Date.now();
      const candidates = outstanding.filter((r) =>
        pushClaimable(
          { status: r.status, kind: r.kind, updatedAtMs: r.updatedAt.getTime() },
          nowMs,
        ),
      );
      // Claim atomically per row (status+updatedAt guard): two
      // main agents listing at once can never both receive the
      // same entry — the loser matches 0 rows. attempts is the
      // claim generation markPushed echoes back. A claim whose
      // receipt never arrives expires (pushClaimable TTL) and the
      // entry becomes claimable again instead of wedging.
      const claimed: PendingPushRow[] = [];
      for (const row of candidates.slice(0, 100)) {
        const now = new Date();
        const won = await db
          .update(schema.pendingPushes)
          .set({
            status: "claimed",
            attempts: sql`${schema.pendingPushes.attempts} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.pendingPushes.id, row.id),
              eq(schema.pendingPushes.status, row.status),
              eq(schema.pendingPushes.updatedAt, row.updatedAt),
            ),
          )
          .returning();
        if (won[0]) claimed.push(won[0]);
      }
      // Self-heal the 1-minute hook's mirror from the real queue.
      // Forced: this claim path is also the hook's
      // missing/corrupt/stale-mirror self-heal entry, and the
      // server cannot see the mirror file — a same-state landed
      // dedupe here would never rewrite a broken mirror.
      // Mirror enqueue failure must not swallow the claim that
      // already landed above: report it in `error` alongside
      // the claimed pushes (pendingClaimReport), never throw
      // past them leaving entries claimed-but-undelivered.
      let mirrorError = "";
      try {
        await enqueuePendingMirror(ctx, { forceResync: true });
        // Land the mirror now when nobody is in the space (the
        // claimer is the main agent, not the page): without this
        // the self-heal mirror stranded in the queue and the
        // hook kept waking on the stale/broken file.
        await maybeAutoFlushWriteQueue(ctx);
      } catch (e) {
        mirrorError = e instanceof Error ? e.message : String(e);
      }
      const claimReport = pendingClaimReport({
        candidateCount: candidates.length,
        cap: 100,
        mirrorError,
      });
      return {
        pushes: claimed.map((p) => ({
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
        capped: claimReport.capped,
        error: claimReport.error,
      };
    },
  }),
  markPushed: defineAction({
    description: "主代理推送回执：把 listPendingPushes 领取的条目推送到主聊天后调用，必须回传领取时返回的 attempts（领取代次，必填）：只有 status=claimed 且 attempts 与领取代次一致的回执才生效，领取过期被他人重新领取后旧回执一律拒绝（已推送的幂等回执也须同代）。ok=true 表示已真正推送成功，空间显示「已推送主聊天」与时间；ok=false 并传 error 原因，条目保留在队列（状态推送失败）等主代理下次检查自动重试，用户无需操作。不要在未真正发送时传 ok=true。回执后服务端把待推送镜像（~/workspace/memory-tools/pending-push.json，只含剩余条数、id、setAt 与 updatedAt）写入入写队列、离开空间/页面不在时统一落盘，每分钟静默钩子据此空静默/有唤醒；主代理也应把镜像同步为剩余状态作双保险（手工写镜像时 count、ids、setAt、updatedAt 一并写，setAt/updatedAt 写当前时间，不含结论原文）。",
    request: z.object({
      id: z.number().int().positive(),
      ok: z.boolean(),
      error: z.string().trim().max(500).default(""),
      /** Claim generation from listPendingPushes (attempts),
       * REQUIRED: the receipt only lands for that exact claim —
       * a stale claimer whose claim expired and was re-claimed
       * cannot receipt over the new claim, and a pushed row only
       * receipts idempotently for the generation that pushed it
       * (serverLogic.markPushedDecision). */
      attempts: z.number().int().min(0),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "", error: "只有用户/主代理能回写推送回执。" };
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.pendingPushes)
        .where(eq(schema.pendingPushes.id, args.id));
      if (!row) return { ok: false, status: "", error: "待推送条目不存在（可能已被处理）。" };
      const decision = markPushedDecision(row, args.attempts);
      if (decision === "already-pushed") {
        await enqueuePendingMirror(ctx);
        await maybeAutoFlushWriteQueue(ctx);
        return { ok: true, status: "pushed", error: "" };
      }
      if (decision !== "transition") {
        return {
          ok: false,
          status: row.status,
          error:
            decision === "reject-not-claimed"
              ? "待推送条目尚未被领取（或领取已回执失效），本次回执未生效；请先用 listPendingPushes 领取，并回传领取返回的 attempts 再回执。"
              : "待推送条目已被重新领取（attempts 代次不一致），本次回执未生效；请重新领取后再推送，并回传新的 attempts。",
        };
      }
      const now = new Date();
      const status = args.ok ? ("pushed" as const) : ("failed" as const);
      const error = args.ok ? "" : args.error || "主代理推送失败（未注明原因）";
      // Guarded transition: only from the exact claim (status=
      // claimed AND the receipt's attempts generation). A
      // concurrent receipt or re-claim matches 0 rows and this
      // receipt does not land twice.
      const transitioned = await db
        .update(schema.pendingPushes)
        .set({
          status,
          error,
          updatedAt: now,
          pushedAt: args.ok ? now : row.pushedAt,
        })
        .where(
          and(
            eq(schema.pendingPushes.id, args.id),
            eq(schema.pendingPushes.status, "claimed"),
            eq(schema.pendingPushes.attempts, args.attempts),
          ),
        )
        .returning({ id: schema.pendingPushes.id });
      if (transitioned.length === 0) {
        const [current] = await db
          .select()
          .from(schema.pendingPushes)
          .where(eq(schema.pendingPushes.id, args.id));
        // Idempotent only for the same generation that pushed.
        if (
          current &&
          markPushedDecision(current, args.attempts) === "already-pushed"
        ) {
          await enqueuePendingMirror(ctx);
          await maybeAutoFlushWriteQueue(ctx);
          return { ok: true, status: "pushed", error: "" };
        }
        return {
          ok: false,
          status: current?.status ?? "",
          error: "待推送条目已被重新领取或状态已变化，本次回执未生效；请重新领取后再推送，并回传新的 attempts。",
        };
      }
      await db
        .update(schema.taskRuns)
        .set({
          pushedToMain: args.ok ? 1 : 0,
          pushedAt: args.ok ? now : null,
          pushError: error,
        })
        .where(eq(schema.taskRuns.id, row.runId));
      await enqueuePendingMirror(ctx);
      // Nobody-in-space receipt: land the remaining-state
      // mirror immediately or the hook re-wakes on the stale
      // non-empty mirror until the owner next opens/leaves.
      await maybeAutoFlushWriteQueue(ctx);
      return { ok: true, status, error: "" };
    },
  }),
};
