// actions/settings.ts — action definitions moved verbatim from actions.ts (move-only refactor, stage 3).
import { defineAction, z } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import { validateInventoryScopeEdit } from "../pathPolicy";
import * as schema from "../schema";
import { updateResultMayOverwrite } from "../serverLogic";
import { runGetPraiseMemorySetting, runSetPraiseMemorySetting, serializePraiseDesiredState } from "../praiseMemorySetting";
import { emptyAbout, loadAbout, loadMainChatUpdatePrompt, mutateRepoUpdateState, startUpdateCheckWake } from "../domain/about";
import { appStateSet, fmtTimeFull, isOwner, keyedSerializer, RETIRED_CUSTOM_WINDOW_MS } from "../domain/db";
import { expireStaleRuns } from "../domain/runs";
import { aboutOut, EMPTY_WRITE_QUEUE, inventoryScopeOut, RUN_TIMEOUT_MS, writeQueueOut } from "../domain/schemas";
import { EMPTY_INVENTORY_SCOPE, enqueueEvidenceCardSetting, enqueueInventoryScopeSetting, enqueuePraiseMemorySetting, EVIDENCE_CARD_ENQUEUE_FAILED_KEY, EVIDENCE_CARD_FILE, EVIDENCE_CARD_STATE_KEY, type EvidenceDesiredState, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY, INVENTORY_SCOPE_FILE, INVENTORY_SCOPE_STATE_KEY, inventoryScopeResponse, type InventoryScopeState, loadEvidenceDesiredState, loadEvidencePendingStatus, loadInventoryScopeState, loadPraiseDesiredState, loadPraisePendingStatus, PRAISE_MEMORY_ENQUEUE_FAILED_KEY, PRAISE_MEMORY_STATE_KEY, type RetiredCustomEntry } from "../domain/settings";
import { maybeAutoFlushWriteQueue } from "../domain/writeQueueFlush";
import { loadWriteQueueSummary } from "../domain/writeQueueState";

export const settingsActions = {
  getEvidenceCardSetting: defineAction({
    description: "读取「记忆证据卡片开关」期望状态与落盘对账：desiredEnabled/enabled 是空间 app_state 里的期望状态（true 默认=汇报附导航卡片，false=一行简版证据），pendingFlush/pendingStatus 是期望 settingId 与写队列 evidence-card-setting op 的对账（pending/flushing/failed/enqueue-failed/unconfirmed）；只有 done op 的 settingId 与期望一致才显示已生效（从未切换的默认开除外），旧版裸 1/0 期望状态读取为未确认（读取不迁移，点重试同步才补 settingId 并入队）；损坏的期望状态报错并保留原值、不覆盖不同步。仅用户可见。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:evidence", async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: true, desiredEnabled: true, pendingFlush: false, pendingStatus: "" as const, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能查看证据卡片开关。" };
        }
        // Read path: no migration, no write side effects.
        // Legacy bare values read unconfirmed (UI retry-sync =
        // explicit set migrates); corrupt values error with the
        // raw state preserved, never synced as a default.
        const desired = await loadEvidenceDesiredState(ctx);
        if (desired.corrupt) {
          return {
            ok: false,
            enabled: desired.enabled,
            desiredEnabled: desired.enabled,
            pendingFlush: true,
            pendingStatus: "unconfirmed" as const,
            writeQueue: await loadWriteQueueSummary(ctx),
            error: "记忆证据卡片开关的期望状态已损坏（无法解析），已保留原值未覆盖；请重新切换开关修复。",
          };
        }
        const pendingStatus = await loadEvidencePendingStatus(ctx, desired);
        return {
          ok: true,
          enabled: desired.enabled,
          desiredEnabled: desired.enabled,
          pendingFlush: pendingStatus !== "",
          pendingStatus,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "",
        };
      });
    },
  }),
  setEvidenceCardSetting: defineAction({
    description: "设置「记忆证据卡片开关」：enabled=true=汇报附导航卡片（默认），false=一行简版证据。期望状态与 settingId 单键原子持久化到空间 app_state，再把同步到本机 ~/workspace/memory-tools/evidence-card.json 入写队列（op 携带同一 settingId，最新状态合并、离开空间/滞留超时/页面不在时统一批量落盘）；返回 desiredEnabled+pendingFlush/pendingStatus 对账显示，只有 done op settingId 与期望一致才显示已生效，入队失败 pendingStatus=enqueue-failed 并持久化标记，落盘失败保留重试、不静默。仅用户可触发。",
    request: z.object({
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:evidence", async () => {
        if (!isOwner(ctx)) {
          return { ok: false, enabled: true, desiredEnabled: true, pendingFlush: false, pendingStatus: "" as const, writeQueue: EMPTY_WRITE_QUEUE, error: "只有用户能修改证据卡片开关。" };
        }
        const settingId = crypto.randomUUID();
        const desired: EvidenceDesiredState = { enabled: args.enabled, settingId, present: true, corrupt: false };
        await appStateSet(ctx, EVIDENCE_CARD_STATE_KEY, JSON.stringify({ enabled: args.enabled, settingId }));
        try {
          await enqueueEvidenceCardSetting(ctx, args.enabled, settingId);
        } catch (e) {
          await appStateSet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY, "1").catch(() => undefined);
          return {
            ok: false,
            enabled: args.enabled,
            desiredEnabled: args.enabled,
            pendingFlush: true,
            pendingStatus: "enqueue-failed" as const,
            writeQueue: await loadWriteQueueSummary(ctx),
            error: `开关已在空间内保存，但同步到 ${EVIDENCE_CARD_FILE} 入队失败：${e instanceof Error ? e.message : String(e)}`,
          };
        }
        await appStateSet(ctx, EVIDENCE_CARD_ENQUEUE_FAILED_KEY, "0").catch(() => undefined);
        await maybeAutoFlushWriteQueue(ctx);
        const pendingStatus = await loadEvidencePendingStatus(ctx, desired);
        return {
          ok: true,
          enabled: args.enabled,
          desiredEnabled: args.enabled,
          pendingFlush: pendingStatus !== "",
          pendingStatus,
          writeQueue: await loadWriteQueueSummary(ctx),
          error: "",
        };
      });
    },
  }),
  getPraiseMemorySetting: defineAction({
    description: "读取「夸奖记忆开关」期望状态与落盘对账：desiredEnabled/enabled 是空间 app_state 里的期望状态（true=明确夸奖时记录被夸内容，false 默认=不记录），pendingFlush/pendingStatus 是期望 settingId 与写队列 praise-memory-setting op 的对账（pending/flushing/failed/enqueue-failed/unconfirmed）；pendingFlush=true 时期望未证明落盘到本机 ~/workspace/memory-tools/praise-memory.json、未生效，Muse 仍按旧文件执行，界面按 pendingStatus 区分显示待落盘/落盘失败/入队失败/未确认（失败/入队失败/未确认提供重试同步，待落盘/落盘中只轮询与刷新）；旧版裸 1/0 期望状态读取为未确认（读取不迁移、无写副作用，点重试同步才补 settingId 并入队）；损坏的期望状态报错并保留原值、不覆盖不同步；只有 done op 的 settingId 与期望一致才显示已生效（从未切换的默认关除外）。仅用户可见。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:praise", async () => {
        // Behaviour (owner gate, default OFF): praiseMemorySetting
        // runner, behaviour-tested with injected effects.
        return runGetPraiseMemorySetting({
          owner: isOwner(ctx),
          emptyWriteQueue: EMPTY_WRITE_QUEUE,
          loadDesired: () => loadPraiseDesiredState(ctx),
          loadPendingStatus: (desired) => loadPraisePendingStatus(ctx, desired),
          loadWriteQueue: () => loadWriteQueueSummary(ctx),
        });
      });
    },
  }),
  setPraiseMemorySetting: defineAction({
    description: "设置「夸奖记忆开关」：enabled=true=用户明确夸奖时记录被夸内容，false=不记录（默认）。先持久化到空间 app_state（期望状态），再把同步到本机 ~/workspace/memory-tools/praise-memory.json 入写队列；本机文件是唯一生效状态源，落盘前 Muse 仍按旧文件执行（praise-memory-setting op，最新状态合并、离开空间/滞留超时/页面不在时统一批量落盘，与证据卡片开关同一确定性通道）；期望状态与 settingId 单键原子持久化、op 携带同一 settingId；返回 desiredEnabled+pendingFlush/pendingStatus 供界面对账显示（按 pendingStatus 区分待落盘/失败/未确认，只有 done op settingId 与期望一致才显示已生效；入队失败 pendingStatus=enqueue-failed），落盘失败保留在队列重试、不静默。仅用户可触发。",
    request: z.object({
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean(),
      desiredEnabled: z.boolean(),
      pendingFlush: z.boolean(),
      pendingStatus: z.enum(["", "pending", "flushing", "failed", "enqueue-failed", "unconfirmed"]),
      writeQueue: writeQueueOut,
      error: z.string(),
    }),
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:praise", async () => {
        // Behaviour (owner gate, persist -> enqueue -> auto-flush,
        // enqueue-failure honesty): praiseMemorySetting runner,
        // behaviour-tested with injected effects.
        return runSetPraiseMemorySetting(
          {
            owner: isOwner(ctx),
            emptyWriteQueue: EMPTY_WRITE_QUEUE,
            mintSettingId: () => crypto.randomUUID(),
            persist: (enabled, settingId) =>
              appStateSet(
                ctx,
                PRAISE_MEMORY_STATE_KEY,
                serializePraiseDesiredState(enabled, settingId),
              ),
            enqueue: (enabled, settingId) =>
              enqueuePraiseMemorySetting(ctx, enabled, settingId),
            markEnqueueFailed: () =>
              appStateSet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY, "1"),
            clearEnqueueFailed: () =>
              appStateSet(ctx, PRAISE_MEMORY_ENQUEUE_FAILED_KEY, "0"),
            maybeAutoFlush: () => maybeAutoFlushWriteQueue(ctx),
            loadPendingStatus: (desired) => loadPraisePendingStatus(ctx, desired),
            loadWriteQueue: () => loadWriteQueueSummary(ctx),
          },
          args.enabled,
        );
      });
    },
  }),
  getInventoryScope: defineAction({
    description: "读取「盘点范围」管理状态：默认范围清单（与采集器/pathPolicy 静态清单一致，含脚本/守卫只读区标记与已被删除的默认条目）、自定义条目（home 内 .md 文件/目录）、有效条目总数与写队列同步状态。范围变更经写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json，下次采集生效，只影响采集/显示、不影响审计路由与记忆文件。仅用户可见。",
    request: z.object({}),
    response: inventoryScopeOut,
    async handler(ctx) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:inventory", async () => {
        if (!isOwner(ctx)) {
          return inventoryScopeResponse(ctx, EMPTY_INVENTORY_SCOPE, {
            ok: false,
            redact: true,
            error: "只有用户能查看盘点范围。",
          });
        }
        // Read path: no migration, no write side effects.
        // Legacy settingId-less state reads unconfirmed (UI
        // retry-sync = explicit set migrates); corrupt state
        // errors with the raw value preserved — the empty lists
        // in the response are NOT authoritative.
        const state = await loadInventoryScopeState(ctx);
        if (state.corrupt) {
          return inventoryScopeResponse(ctx, state, {
            ok: false,
            error: "盘点范围期望状态已损坏（无法解析），已保留原值未覆盖；请重新保存盘点范围修复。",
          });
        }
        return inventoryScopeResponse(ctx, state, { ok: true });
      });
    },
  }),
  setInventoryScope: defineAction({
    description: "保存「盘点范围」全量清单：added 为自定义条目原文数组（home 内相对路径，可带 ~/；.md 文件或以 / 结尾的目录，脚本/守卫只读区、密钥、隐藏路径与已被默认范围覆盖的路径会被拒绝并说明原因），removedDefaults 为要删除的默认条目 id 数组（删除默认范围必须 confirmRemoveDefaults=true，未确认返回 needsConfirm=true 且不保存）。先持久化到空间 app_state，再把完整有效清单入写队列同步到本机 ~/workspace/memory-tools/inventory-scope.json（inventory-scope-setting op，最新清单合并、离开空间/滞留超时/页面不在时统一批量落盘）；下次采集生效（删除的自定义条目在空间校验侧保留 7 天窗口、存量快照不失效，窗口后导入过滤其条目），只影响采集/显示、不删文件、不影响审计路由；删除默认条目后其文件不再采集、空间内也不可编辑（与 apply 脚本一致，MEMORY.md 例外）。返回 writeQueue 供界面显示待落盘/失败，失败保留重试、不静默。仅用户可触发。",
    request: z.object({
      added: z.array(z.string().max(300)).max(100),
      removedDefaults: z.array(z.string().max(300)).max(200),
      confirmRemoveDefaults: z.boolean().default(false),
    }),
    response: inventoryScopeOut,
    async handler(ctx, args) {
      // Serialized per setting: persist -> enqueue -> marker
      // -> autoflush is one critical section, so concurrent
      // toggles (or a get migrating legacy state) can never
      // interleave into desired/queue settingId mismatch.
      return keyedSerializer.run("setting:inventory", async () => {
        if (!isOwner(ctx)) {
          // Never echo the stored scope back to a non-owner.
          return inventoryScopeResponse(ctx, EMPTY_INVENTORY_SCOPE, {
            ok: false,
            redact: true,
            error: "只有用户能修改盘点范围。",
          });
        }
        const prev = await loadInventoryScopeState(ctx);
        const validated = validateInventoryScopeEdit(
          args.added,
          args.removedDefaults,
          args.confirmRemoveDefaults,
        );
        if (!validated.ok) {
          return inventoryScopeResponse(ctx, prev, {
            ok: false,
            needsConfirm: validated.needsConfirm,
            error: validated.error,
          });
        }
        const nowMs = Date.now();
        const newKeys = new Set(
          validated.added.map((e) => `${e.kind}:${e.path}`),
        );
        const retiredCustom: RetiredCustomEntry[] = [
          ...prev.retiredCustom.filter(
            (r) =>
              nowMs - r.removedAtMs <= RETIRED_CUSTOM_WINDOW_MS &&
              !newKeys.has(`${r.kind}:${r.path}`),
          ),
          ...prev.added
            .filter((e) => !newKeys.has(`${e.kind}:${e.path}`))
            .map((e) => ({ path: e.path, kind: e.kind, removedAtMs: nowMs })),
        ].slice(-100);
        const state: InventoryScopeState = {
          added: validated.added,
          removedDefaults: validated.removedDefaults,
          settingId: crypto.randomUUID(),
          retiredCustom,
          updatedAt: `${fmtTimeFull(new Date())}（Asia/Shanghai）`,
          corrupt: false,
        };
        await appStateSet(
          ctx,
          INVENTORY_SCOPE_STATE_KEY,
          JSON.stringify(state),
        );
        try {
          await enqueueInventoryScopeSetting(ctx, state);
        } catch (e) {
          await appStateSet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY, "1").catch(() => undefined);
          return inventoryScopeResponse(ctx, state, {
            ok: false,
            error: `盘点范围已在空间内保存，但同步到 ${INVENTORY_SCOPE_FILE} 入队失败：${e instanceof Error ? e.message : String(e)}`,
          });
        }
        await appStateSet(ctx, INVENTORY_SCOPE_ENQUEUE_FAILED_KEY, "0").catch(() => undefined);
        await maybeAutoFlushWriteQueue(ctx);
        return inventoryScopeResponse(ctx, state, { ok: true });
      });
    },
  }),
  getAbout: defineAction({
    description: "「关于」信息（简化模型）：只比对本地与远端是否不同——有本地克隆比 HEAD、无克隆（普通默认）比版本戳 ~/workspace/memory-tools/scheme-version.json 的 commit（规范格式 {version:1,commit,deployedAt,source}，旧格式由 check_update.py 归一化）；不同即显示有更新，界面提供「复制更新提示词」引导用户粘贴到主聊天更新（空间不自动派发、不拉取）。含本地/远端版本、上次检查与状态、每日更新检查钩子状态。打开时先经特权通道读本地版本戳 scheme-version.json 自动刷新（主聊天更新后版本戳已变、旧检查状态随之覆盖并按已知远端重算，不必等下次检查；读不到版本戳保留已持久化状态），其余只读已持久化状态与快照钩子记录，不唤醒 AI、不联网。仅用户可见。",
    request: z.object({}),
    response: aboutOut,
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) return emptyAbout("只有用户能查看关于信息。");
      return loadAbout(ctx);
    },
  }),
  checkUpdate: defineAction({
    description: "检查方案更新（只比对不同）：唤醒 Muse 运行 check_update.py——有本地克隆比 HEAD 与远端 main、无克隆比版本戳 commit 与远端 main，不同即有更新（不做祖先/分叉判定）；结果经 saveUpdateCheckResult 回写（本地/远端版本、是否有更新、版本戳规范字段 version/commit/deployedAt/source）；无网络/远端不可达如实回写无法判定，缺版本戳回写 needsDeployStamp。只检查、绝不拉取/合并/部署、绝不自动派发更新到主聊天（有更新时用户在「关于」复制提示词粘贴到主聊天）。服务端去重：已有检查在跑时复用、不重复唤醒。仅用户可触发。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      runId: z.number(),
      error: z.string(),
      alreadyRunning: z.boolean(),
      status: z.string(),
      about: aboutOut,
    }),
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { ok: false, runId: 0, error: "只有用户能检查更新。", alreadyRunning: false, status: "failed", about: emptyAbout("只有用户能检查更新。") };
      }
      const started = await startUpdateCheckWake(ctx);
      return { ...started, about: await loadAbout(ctx) };
    },
  }),
  getUpdatePrompt: defineAction({
    description: "获取更新提示词（仅「有更新」时）：返回供用户复制、粘贴到主聊天发送的预填更新提示词全文——提示词要求 Muse 先展示变更清单等用户确认，确认后才备份、拉取/合并增量部署（保留本地修改、不覆盖记忆数据）、部署后验证并汇报、验证通过才更新版本戳。纯只读：不创建任务、不入待推送队列、不唤醒任何代理、不自动派发到主聊天执行；空间内不拉取、不合并、不部署。当前未显示有更新或上次检查无法判定时拒绝并说明。仅用户可触发。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      prompt: z.string(),
      error: z.string(),
    }),
    privileged: [Contracts.readSchemeVersion],
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return { ok: false, prompt: "", error: "只有用户能获取更新提示词。" };
      }
      return loadMainChatUpdatePrompt(ctx);
    },
  }),
  saveUpdateCheckResult: defineAction({
    description: "更新检查回写：被唤醒的 Muse 把 check_update.py 判定结果传回（runId+sessionId+token 校验，12 分钟过期；localVersion/remoteVersion/updateAvailable/cloneExists/needsDeployStamp/inconclusive/error 用脚本输出原值，schemeVersion/schemeCommit/schemeDeployedAt/schemeSource 用脚本 stamp 归一化原值、stamp 为 null 时 schemeVersion 传 0 其余传空；无网络/远端不可达 inconclusive=true、updateAvailable=null 并在 message 写明原因，不要编造版本）。只记录版本状态供「关于」卡片显示有更新/已是最新/无法判定。",
    request: z.object({
      runId: z.number().int().positive(),
      sessionId: z.string().trim().min(1).max(100),
      token: z.string().trim().min(1).max(100),
      localVersion: z.string().max(100).default(""),
      remoteVersion: z.string().max(100).default(""),
      updateAvailable: z.boolean().nullable().default(null),
      cloneExists: z.boolean().nullable().default(null),
      needsDeployStamp: z.boolean().default(false),
      schemeVersion: z.number().int().min(0).max(100).default(0),
      schemeCommit: z.string().max(100).default(""),
      schemeDeployedAt: z.string().max(100).default(""),
      schemeSource: z.string().max(20).default(""),
      inconclusive: z.boolean().default(false),
      error: z.string().max(500).default(""),
      message: z.string().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [run] = await db
        .select()
        .from(schema.taskRuns)
        .where(eq(schema.taskRuns.id, args.runId));
      if (
        !run ||
        run.kind !== "update-check" ||
        run.status !== "running" ||
        !run.token ||
        run.token !== args.token ||
        (run.sessionId || `legacy-${run.id}`) !== args.sessionId
      ) {
        return { ok: false, error: "更新检查回写校验失败（任务/token 不匹配）。" };
      }
      if (Date.now() - run.createdAt.getTime() > RUN_TIMEOUT_MS) {
        await expireStaleRuns(ctx);
        return { ok: false, error: "更新检查回写已超时（12 分钟），已拒绝。" };
      }
      // The check result is authoritative as-is: never backfill
      // from the previous state with || prev. A missing deploy
      // stamp (schemeVersion 0 / empty scheme fields) must clear
      // the displayed stamp, not resurrect the old one; likewise
      // an empty local/remote from this check clears the old
      // version display instead of showing a stale SHA.
      const status = args.needsDeployStamp
        ? "needs-deploy-stamp"
        : args.inconclusive || args.updateAvailable === null
          ? "inconclusive"
          : args.updateAvailable
            ? "update-available"
            : "up-to-date";
      // ok is decided by committed alone: a null verdict (a newer
      // check already owns the state) and CAS retry exhaustion
      // both mean this result did NOT land, however many times
      // the callback ran.
      const { committed } = await mutateRepoUpdateState(ctx, (prev) => {
        if (!updateResultMayOverwrite(prev.checkRunId, args.runId)) {
          return null;
        }
        return {
          localVersion: args.localVersion,
          remoteVersion: args.remoteVersion,
          updateAvailable: args.needsDeployStamp ? null : args.updateAvailable,
          cloneExists: args.cloneExists,
          needsDeployStamp: args.needsDeployStamp,
          schemeVersion: args.schemeVersion,
          schemeCommit: args.schemeCommit,
          schemeDeployedAt: args.schemeDeployedAt,
          schemeSource: args.schemeSource,
          status,
          lastCheckedAt: `${fmtTimeFull(new Date())}（Asia/Shanghai）`,
          checkRunId: args.runId,
          message:
            args.message ||
            args.error ||
            (args.needsDeployStamp
              ? "缺版本戳（部署时漏写 scheme-version.json），无法判定是否有更新。"
              : args.inconclusive
                ? "远端检查无结论（网络/远端不可达）。"
                : ""),
        };
      });
      if (!committed) {
        return {
          ok: false,
          error:
            "本次检查回写未落盘（已有更新的检查结果，或并发写入冲突重试耗尽），未覆盖现有状态。",
        };
      }
      return { ok: true, error: "" };
    },
  }),
};
