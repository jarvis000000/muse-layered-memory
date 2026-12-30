// domain/about.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq } from "drizzle-orm";
import { Contracts } from "@space/privileged";
import * as schema from "../schema";
import { casMutate, decideUpdateCheckClaim, updateCheckClaimHolder, updateCheckingMayOverwrite } from "../serverLogic";
import { appStateCasSet, appStateGet } from "./db";
import { expireStaleRuns } from "./runs";
import { type AboutOut } from "./schemas";
import { fmtCapturedAt, loadSnapshot } from "./snapshot";

/* ---------------- 关于 / 方案更新（简化模型） ----------------
   Only one question is ever checked: does local differ from remote?
   - clone present: local HEAD vs remote main SHA;
   - no clone (ordinary default): deploy-stamp commit vs remote main.
   Different = 有更新 (local ahead / diverged included — no ancestry
   verdict, no divergence state machine). The space never pulls,
   merges or deploys, and never auto-dispatches an update to the
   main chat (the old pending-push handoff is removed): when an
   update exists the About card offers 「复制更新提示词」 and
   guides the owner to paste it into the main chat themselves.
   The prompt makes Muse first show the change list and wait for
   the owner's confirmation there; only then back up, pull/merge
   and incrementally deploy, preserving local changes and never
   overwriting memory data, then verify and report. checkUpdate
   only checks (wakes Muse to run check_update.py and write the
   verdict back).
   Deploy stamp canonical schema (script / dispatch / guide agree):
   ~/workspace/memory-tools/scheme-version.json
     {"version":1,"commit":"<SHA>","deployedAt":"<ISO8601>",
      "source":"archive"|"clone"}
   Legacy stamps ({"version":"<SHA>","mode":"maintainer"} /
   {"commitSha":"<SHA>",...}) are normalized by check_update.py;
   the next deploy rewrites the file canonically (the migration). */

const ABOUT_REPO = "muse-layered-memory";

const ABOUT_REPO_URL = "https://github.com/jarvis000000/muse-layered-memory";

const ABOUT_CLONE_PATH = "~/workspace/muse-layered-memory";

const UPDATE_CHECK_SCRIPT = "~/workspace/memory-tools/check_update.py";

const SCHEME_VERSION_FILE = "~/workspace/memory-tools/scheme-version.json";

interface RepoUpdateState {
  localVersion: string;
  remoteVersion: string;
  updateAvailable: boolean | null;
  cloneExists: boolean | null;
  needsDeployStamp: boolean;
  schemeVersion: number;
  schemeCommit: string;
  schemeDeployedAt: string;
  schemeSource: string;
  status: string;
  lastCheckedAt: string;
  message: string;
  /** Run that claimed/resulted this state (overwrite guard). */
  checkRunId?: number;
}

const EMPTY_REPO_UPDATE: RepoUpdateState = {
  localVersion: "",
  remoteVersion: "",
  updateAvailable: null,
  cloneExists: null,
  needsDeployStamp: false,
  schemeVersion: 0,
  schemeCommit: "",
  schemeDeployedAt: "",
  schemeSource: "",
  status: "unknown",
  lastCheckedAt: "",
  message: "",
};

function parseRepoUpdateState(raw: string): RepoUpdateState {
  try {
    if (!raw) return { ...EMPTY_REPO_UPDATE };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Legacy persisted state (pre-simplification) carried
    // schemeVersion as a string (sometimes the SHA itself),
    // schemeCommitSha, diverged/needsClone flags and statuses like
    // diverged/reporting/deploying. Normalize on read: a legacy
    // diverged verdict is simply 有更新 now.
    const legacyCommit =
      typeof parsed.schemeCommitSha === "string"
        ? parsed.schemeCommitSha
        : typeof parsed.schemeVersion === "string" &&
            /^[0-9a-fA-F]{7,64}$/.test(parsed.schemeVersion)
          ? parsed.schemeVersion
          : "";
    const schemeCommit =
      typeof parsed.schemeCommit === "string" && parsed.schemeCommit
        ? parsed.schemeCommit
        : legacyCommit;
    let status = String(parsed.status ?? "unknown");
    if (
      status === "diverged" ||
      status === "reporting" ||
      status === "deploying" ||
      status === "resolving-divergence" ||
      status === "awaiting-confirmation"
    ) {
      status =
        parsed.updateAvailable === true || status === "diverged"
          ? "update-available"
          : "inconclusive";
    }
    return {
      localVersion: String(parsed.localVersion ?? ""),
      remoteVersion: String(parsed.remoteVersion ?? ""),
      updateAvailable:
        status === "update-available"
          ? true
          : typeof parsed.updateAvailable === "boolean"
            ? parsed.updateAvailable
            : null,
      cloneExists:
        typeof parsed.cloneExists === "boolean" ? parsed.cloneExists : null,
      needsDeployStamp:
        parsed.needsDeployStamp === true || status === "needs-deploy-stamp",
      schemeVersion:
        typeof parsed.schemeVersion === "number"
          ? parsed.schemeVersion
          : schemeCommit
            ? 1
            : 0,
      schemeCommit,
      schemeDeployedAt: String(parsed.schemeDeployedAt ?? ""),
      schemeSource: String(parsed.schemeSource ?? ""),
      checkRunId:
        typeof parsed.checkRunId === "number" ? parsed.checkRunId : undefined,
      status,
      lastCheckedAt: String(parsed.lastCheckedAt ?? ""),
      message: String(parsed.message ?? ""),
    };
  } catch {
    return { ...EMPTY_REPO_UPDATE };
  }
}

async function loadRepoUpdateState(ctx: Ctx): Promise<RepoUpdateState> {
  return parseRepoUpdateState(await appStateGet(ctx, "repo_update_state"));
}

/**
 * CAS read-modify-write of repo_update_state: every writer
 * (check starter stamping "checking", result receipt, stamp
 * refresh, spawn-failure cleanup) recomputes from the FRESHEST
 * persisted state and lands only if it did not move underneath —
 * an unconditional set let a slow starter overwrite a fast
 * check's result (stuck at checking) and a stamp refresh clobber
 * a concurrent verdict. mutate returns null to leave state as-is.
 * Returns {state, committed}: committed is true only when the
 * desired state actually landed (or already stood); a null
 * verdict and CAS retry exhaustion are committed=false, so a
 * caller reporting success must read committed — never a flag
 * set inside the callback, which also fires on attempts whose
 * CAS then loses. The loop itself is serverLogic.casMutate
 * (behaviour-tested with injected effects); the parse reads the
 * SAME raw value the CAS guards, never a second read.
 */
export async function mutateRepoUpdateState(
  ctx: Ctx,
  mutate: (prev: RepoUpdateState) => RepoUpdateState | null,
): Promise<{ state: RepoUpdateState; committed: boolean }> {
  return casMutate<RepoUpdateState>(
    {
      readRaw: () => appStateGet(ctx, "repo_update_state"),
      parse: parseRepoUpdateState,
      cas: (prevRaw, next) =>
        appStateCasSet(ctx, "repo_update_state", prevRaw, JSON.stringify(next)),
    },
    mutate,
  );
}

function shortVersion(v: string): string {
  return v.length > 12 ? v.slice(0, 12) : v;
}

function repoMode(state: RepoUpdateState): "normal" | "maintainer" {
  return state.cloneExists === true ? "maintainer" : "normal";
}

function shaEqualVersion(a: string, b: string): boolean {
  if (!a || !b) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 7 && long.toLowerCase().startsWith(short.toLowerCase());
}

/** About auto-refresh from the local deploy stamp: a main-chat update
    rewrites ~/workspace/memory-tools/scheme-version.json but nothing
    rewrites the persisted check state, so About kept showing the old
    local version / 有更新 until the next check. Read the stamp live
    (privileged, zero AI, no network) and let a valid stamp override
    the stale persisted scheme fields; in normal mode the verdict is
    recomputed against the last known remote. A missing/invalid/
    unreadable stamp (or a channel failure) keeps the persisted state
    untouched — never wipe a good state on a failed read. The refreshed
    state is persisted so getUpdatePrompt converges too. */
async function refreshRepoStateFromStamp(
  ctx: Ctx,
  state: RepoUpdateState,
): Promise<RepoUpdateState> {
  try {
    const stamp = await ctx.executePrivileged(Contracts.readSchemeVersion, {});
    if (!stamp.ok || !stamp.commit) return state;
    // Recompute from the freshest persisted state under CAS: the
    // `state` argument may predate a concurrent check result.
    const { state: refreshed } = await mutateRepoUpdateState(ctx, (prev) => {
      const next: RepoUpdateState = {
        ...prev,
        schemeVersion: stamp.version || 1,
        schemeCommit: stamp.commit,
        schemeDeployedAt: stamp.deployedAt,
        schemeSource: stamp.source,
        needsDeployStamp: false,
      };
      if (prev.cloneExists !== true) {
        next.localVersion = stamp.commit;
        if (prev.remoteVersion) {
          const same = shaEqualVersion(stamp.commit, prev.remoteVersion);
          next.updateAvailable = !same;
          if (prev.status !== "checking") {
            next.status = same ? "up-to-date" : "update-available";
            next.message = same
              ? "本地版本戳已更新，与上次检查的远端版本相同，已是最新。"
              : "本地版本戳已更新，与上次检查的远端版本仍不同，有更新。";
          }
        } else if (prev.status === "needs-deploy-stamp") {
          next.status = "unknown";
          next.message = "";
        }
      }
      return next;
    });
    return refreshed;
  } catch {
    return state;
  }
}

/** Non-owner About: empty shell, no real version/hook/run state
 * (and no stamp refresh side effect). checkUpdate used to return
 * loadAbout(ctx) here, leaking the owner's real About state. */
export function emptyAbout(error: string): AboutOut {
  return {
    repo: ABOUT_REPO, repoUrl: ABOUT_REPO_URL,
    clonePath: ABOUT_CLONE_PATH,
    checkScript: UPDATE_CHECK_SCRIPT, localVersion: "",
    remoteVersion: "", updateAvailable: null,
    cloneExists: null, needsDeployStamp: false,
    mode: "normal" as const,
    schemeVersion: 0, schemeCommit: "", schemeDeployedAt: "",
    schemeSource: "",
    schemeVersionFile: SCHEME_VERSION_FILE,
    status: "unknown", statusText: "尚未检查过",
    lastCheckedAt: "", message: "", hookEnabled: null,
    hookLastFormalAt: "", hookLastFormalResult: "",
    hookNextFormalAt: "", latestRunId: 0,
    error,
  };
}

export async function loadAbout(ctx: Ctx): Promise<AboutOut> {
  const state = await refreshRepoStateFromStamp(
    ctx,
    await loadRepoUpdateState(ctx),
  );
  const snapshot = await loadSnapshot(ctx);
  const hook = snapshot?.hooks.find((h) => h.id === "memory-repo-update-check");
  const db = ctx.db<typeof schema>();
  const runs = await db
    .select()
    .from(schema.taskRuns)
    .where(eq(schema.taskRuns.kind, "update-check"))
    .orderBy(desc(schema.taskRuns.id))
    .limit(5);
  const latest = runs[0];
  const mode = repoMode(state);
  let status = state.status;
  let message = state.message;
  if (latest?.status === "running") {
    status = "checking";
  } else if (
    latest?.status === "done" &&
    status === "checking"
  ) {
    status = "inconclusive";
    message =
      "检查任务已结束但未回写版本结果，无法判定是否有更新；见任务记录，可重新检查。";
  } else if (latest?.status === "failed" && status === "checking") {
    status = "failed";
    message = latest.summary || "检查更新失败，见任务记录。";
  }
  const statusText =
    status === "up-to-date"
      ? "已是最新版本"
      : status === "update-available"
        ? "有更新（本地与远端不同）"
        : status === "checking"
          ? "正在检查更新…"
          : status === "needs-deploy-stamp"
            ? "缺版本戳，无法判定（部署时漏写）"
            : status === "inconclusive"
              ? "本次检查无法判定（无网络/远端不可达）"
              : status === "failed"
                ? "更新检查失败（见说明与任务记录）"
                : "尚未检查过";
  return {
    repo: ABOUT_REPO,
    repoUrl: ABOUT_REPO_URL,
    clonePath: ABOUT_CLONE_PATH,
    checkScript: UPDATE_CHECK_SCRIPT,
    localVersion: shortVersion(
      mode === "normal"
        ? state.schemeCommit || state.localVersion
        : state.localVersion,
    ),
    remoteVersion: shortVersion(state.remoteVersion),
    updateAvailable: state.updateAvailable,
    cloneExists: state.cloneExists,
    needsDeployStamp: state.needsDeployStamp,
    mode,
    schemeVersion: state.schemeVersion,
    schemeCommit: shortVersion(state.schemeCommit),
    schemeDeployedAt: state.schemeDeployedAt,
    schemeSource: state.schemeSource,
    schemeVersionFile: SCHEME_VERSION_FILE,
    status,
    statusText,
    lastCheckedAt: state.lastCheckedAt || fmtCapturedAt(hook?.lastFormalAt ?? ""),
    message,
    hookEnabled: hook?.enabled ?? null,
    hookLastFormalAt: fmtCapturedAt(hook?.lastFormalAt ?? ""),
    hookLastFormalResult: hook?.lastFormalResult ?? "",
    hookNextFormalAt: fmtCapturedAt(hook?.nextFormalAt ?? ""),
    latestRunId: latest?.id ?? 0,
    error: "",
  };
}

/** Wake Muse for an update CHECK only (never pull/deploy).
    Server-side dedupe: a running check is reused. Spawn failures
    clean the run row up to failed and persist the failed state. */
export async function startUpdateCheckWake(ctx: Ctx): Promise<{
  ok: boolean;
  runId: number;
  error: string;
  alreadyRunning: boolean;
  status: string;
}> {
  const db = ctx.db<typeof schema>();
  await expireStaleRuns(ctx);
  // Running checks only, smallest id first: the fixed minimum id is
  // the claim holder every concurrent starter agrees on (see
  // decideUpdateCheckClaim — the old any-other-running rule let two
  // starters cancel each other and leave no check running).
  const runningIds = async (): Promise<number[]> =>
    (
      await db
        .select({ id: schema.taskRuns.id })
        .from(schema.taskRuns)
        .where(
          and(
            eq(schema.taskRuns.kind, "update-check"),
            eq(schema.taskRuns.status, "running"),
          ),
        )
        .orderBy(asc(schema.taskRuns.id))
        .limit(20)
    ).map((r) => r.id);
  const reuse = (runId: number) => ({
    ok: true,
    runId,
    error: "",
    alreadyRunning: true,
    status: `已有检查更新任务在运行（任务 #${runId}），已复用该任务，未重复唤醒。`,
  });
  const holder = updateCheckClaimHolder(await runningIds());
  if (holder !== null) return reuse(holder);

  const token = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  let run: typeof schema.taskRuns.$inferSelect | undefined;
  try {
    [run] = await db
      .insert(schema.taskRuns)
      .values({
        kind: "update-check",
        sessionId,
        input: "检查方案是否有新版本（只比对本地与远端是否不同）",
        status: "running",
        token,
      })
      .returning();
    if (!run) {
      return {
        ok: false, runId: 0, error: "创建任务记录失败",
        alreadyRunning: false, status: "failed",
      };
    }
    // Claim by fixed minimum id: proceed only as the smallest
    // running id; a later contender cancels only itself and reuses
    // the holder, so concurrent starters can never cancel each
    // other into zero running checks. Newer contenders behind us
    // see us as holder and cancel themselves.
    const claim = decideUpdateCheckClaim(await runningIds(), run.id);
    if (!claim.proceed) {
      await db
        .update(schema.taskRuns)
        .set({
          status: "cancelled",
          summary: `与任务 #${claim.reuseId} 重复（同 kind 已有 running），已取消本次唤醒并复用该任务。`,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(schema.taskRuns.id, run.id),
            eq(schema.taskRuns.status, "running"),
          ),
        );
      return reuse(claim.reuseId);
    }
    const message = [
      "用户在「记忆管理」空间的「关于」卡片点了「检查更新」。不要给用户发聊天消息，不要拉取/合并/部署任何更新，只做检查并回写。判定口径只有一个：本地与远端是否不同（有克隆比 HEAD、无克隆比版本戳 commit），不同 = 有更新，不做祖先/分叉判定。",
      `运行 python3 ${UPDATE_CHECK_SCRIPT}（无参数即可：脚本自己判定有无克隆，输出一行 JSON：local/remote/update_available/clone_exists/needs_deploy_stamp/inconclusive/mode/status/stamp/error，其中 stamp 是归一化版本戳 {version,commit,deployedAt,source} 或 null）。脚本缺失或运行失败时如实回写 inconclusive=true、updateAvailable=null 与原因，不要编造版本。`,
      `然后调用 saveUpdateCheckResult 动作回写（runId=${run.id}，sessionId=${sessionId}，token=${token}）：localVersion=脚本 local（无则空）、remoteVersion=脚本 remote（无则空）、updateAvailable=脚本 update_available（inconclusive 时传 null）、cloneExists=脚本 clone_exists、needsDeployStamp=脚本 needs_deploy_stamp、inconclusive=脚本 inconclusive、error=脚本 error、schemeVersion/schemeCommit/schemeDeployedAt/schemeSource 用脚本 stamp 原值（stamp 为 null 时 schemeVersion 传 0、其余传空）；message 一句话说明结论（已是最新/有更新/缺版本戳/无法判定及原因）。`,
      `最后通过 saveTaskResult 写回任务记录（runId=${run.id}，sessionId=${sessionId}，token=${token}，summary 写清本地/远端版本与是否有更新；有更新也只报告，不要拉取、不要自动派发更新——更新由用户在空间「关于」复制更新提示词、粘贴到主聊天后，先展示变更清单等用户确认再执行）。`,
    ].join("\n");
    const result = await ctx.agent.spawnTask(message, {
      expectsAction: "saveTaskResult",
      dedupeKey: `memory-update-check-${run.id}`,
    });
    if (!result.ok) throw new Error(result.error);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    if (run) {
      try {
        await db
          .update(schema.taskRuns)
          .set({
            status: "failed",
            summary: `唤醒 Muse 失败：${detail}`,
            finishedAt: new Date(),
          })
          .where(
              and(
                eq(schema.taskRuns.id, run.id),
                eq(schema.taskRuns.status, "running"),
              ),
            );
        await mutateRepoUpdateState(ctx, (prev) =>
          run && updateCheckingMayOverwrite(prev, run.id)
            ? {
                ...prev,
                status: "failed",
                message: `唤醒 Muse 失败：${detail}`,
                checkRunId: run.id,
              }
            : null,
        );
      } catch {
        // Cleanup itself failed: still report the spawn failure.
      }
    }
    return {
      ok: false,
      runId: run?.id ?? 0,
      error: `唤醒 Muse 失败：${detail}`,
      alreadyRunning: false,
      status: "failed",
    };
  }
  // Stamp checking under CAS + guard: a fast check may already
  // have receipted its result before this stamp lands — never
  // overwrite that verdict back to checking.
  await mutateRepoUpdateState(ctx, (prev) =>
    updateCheckingMayOverwrite(prev, run.id)
      ? { ...prev, status: "checking", message: "", checkRunId: run.id }
      : null,
  );
  return {
    ok: true,
    runId: run.id,
    error: "",
    alreadyRunning: false,
    status: "checking",
  };
}

/** The copy-paste main-chat update prompt. This text is the whole
    update contract, in two phases the owner controls from the main
    chat: (1) show the change list and WAIT for confirmation — no
    pull/merge/deploy before that; (2) after confirmation, back up,
    preserve local changes, never overwrite memory data, deploy
    incrementally, verify, rewrite the stamp canonically, report.
    The space only hands this text to the owner to copy; it never
    dispatches it anywhere. */
function buildMainChatUpdatePrompt(state: RepoUpdateState): string {
  const local =
    state.cloneExists === true
      ? state.localVersion || state.schemeCommit || "未知"
      : state.schemeCommit || state.localVersion || "未知（无版本戳）";
  const remote = state.remoteVersion || "未知";
  return [
    `请帮我更新记忆方案 muse-layered-memory（仓库 ${ABOUT_REPO_URL}）。我刚在记忆管理空间「关于」看到有更新（本地 ${local}，远端 ${remote}），把空间给的更新提示词复制到主聊天发给你。分两阶段做：先展示变更清单等我确认，我确认之前不要拉取合并、不要部署、不要覆盖任何文件。`,
    ``,
    `【第一阶段：只核查 + 展示变更清单，然后停下来等我确认】`,
    `1. 复核现状：运行 python3 ${UPDATE_CHECK_SCRIPT} 确认本地与远端仍不同，记下本地/远端 SHA 与模式（有本地克隆比 HEAD、无克隆比版本戳）。已相同就只报告已是最新并结束；无法判定（无网络/远端不可达）如实报告原因并停手，不要猜版本。`,
    `2. 摸清变更（只读获取远端信息，不动工作区与已部署文件）：有本地克隆 ${ABOUT_CLONE_PATH} 就只 fetch 远端 main（不 merge、不 checkout），列出本地..远端的提交清单与文件级变更（git log / diff --stat，并标出本地独有提交与未提交改动）；无本地克隆就把远端归档（${ABOUT_REPO_URL}/archive/<远端SHA>.tar.gz）下载到临时目录校验完整，与已部署副本逐文件比对，列出将新增/覆盖/删除的文件。`,
    `3. 展示变更清单给我确认，至少包含：本地→远端版本；提交与文件变更概览（按工具脚本/钩子/skill/空间源码/文档分组）；将被覆盖的已部署文件清单；检测到的本地改动（未提交改动、本地独有提交、部署配置/slug 替换/本地适配）及逐项保留方案；预计冲突或拿不准的项；备份计划（备份什么、放哪里）；明确不动的记忆数据清单（见第 6 条）；部署后验证计划。清单展示完就停，等我在主聊天回复确认；我没确认或提出调整时不要进入第二阶段。`,
    ``,
    `【第二阶段：我确认后才执行】`,
    `4. 先备份、验证备份再动手：完整备份本地未提交改动（patch + 未跟踪文件拷贝/清单）、本地独有提交（记 SHA 并建备份分支或 bundle），以及全部将被覆盖的已部署文件（~/workspace/memory-tools/ 脚本、~/hooks/scripts/ 钩子、skill、空间源码副本）到带时间戳的备份目录；回读校验备份完整并报告备份位置。任一备份失败就停手报告，不要带病更新。`,
    `5. 引入新内容、保留本地修改：有本地克隆就 merge 远端 main（不用 rebase 改写本地历史，绝不 reset --hard / checkout 硬盖、绝不 force push）；冲突逐个解，本地部署相关改动（部署配置、本地适配、slug/名称替换、三边契约一致性）默认保留本地版并逐项报告保留了什么、远端改动如何兼容，拿不准的停下来问我、不要自行覆盖。无本地克隆就用第一阶段已校验的归档增量部署：被覆盖文件先备份，检测到的本地改动默认保留不覆盖并逐项报告。增量部署范围：工具脚本同步到 ~/workspace/memory-tools/、钩子脚本同步到 ~/hooks/scripts/（注册/启用状态不变）、skill 同步到 ~/workspace/custom-skills/memory-management/SKILL.md（保留本地 slug 替换）、空间源码同步到已部署空间副本（保留本地 slug/名称替换）并按平台方式重建/更新空间；AGENTS.md 只合并规则段、不整文件覆盖。部署脚本只能从仓库源码同步（repo→deployed），禁止从空间快照、ts-spaces 空间副本或备份恢复脚本；审计 drift 修复方向固定 repo→deployed。`,
    `6. 绝不覆盖记忆数据：~/MEMORY.md、~/memory/**、L0 常驻文件、备份目录、白名单/授权哈希/基线、盘点范围与证据开关等用户数据与状态一律不动；模板与我的实际文件冲突时以我的文件为准、只报告差异。`,
    `7. 部署后验证，验证通过才写版本戳：跑仓库测试（space 下 bun run typecheck 与 bun test、python3 -m unittest discover -s space/tests）、python3 ~/workspace/memory-tools/memory_audit.py，并确认钩子注册/启用状态未被改动。任一验证失败：先用第 4 条备份回滚被覆盖文件、如实报告失败与回滚结果，不要写新版本戳、不要带病宣称完成。验证全部通过后，原子写版本戳 ${SCHEME_VERSION_FILE}，格式固定 {"version":1,"commit":"<远端SHA>","deployedAt":"<当前 ISO8601 时间>","source":"archive"}（克隆部署写 "clone"；source 只能是这两个字面值之一，不要把说明写进值里；旧格式版本戳就此迁移）；再复跑 check_update.py 确认本地与远端已相同（或说明本地领先的提交），并确认空间「关于」显示已是最新。`,
    `8. 汇报：更新前/后版本、备份位置、实际 merge/部署了什么、冲突与保留本地改动的清单、记忆数据未动的确认、版本戳已更新、测试/审计/check_update 结果。本地合并提交如需推送等我另行确认，不要自行推送。`,
  ].join("\n");
}

/** Return the copy-paste update prompt when (and only when) the
    last check shows an update. Pure read: creates no run, no
    pending-push row, no mirror write, no wake — the owner copies
    the text into the main chat themselves. */
export async function loadMainChatUpdatePrompt(ctx: Ctx): Promise<{
  ok: boolean;
  prompt: string;
  error: string;
}> {
  const state = await refreshRepoStateFromStamp(
    ctx,
    await loadRepoUpdateState(ctx),
  );
  if (state.status === "inconclusive" || state.updateAvailable === null) {
    return {
      ok: false,
      prompt: "",
      error:
        "上次检查无法判定（无网络/远端不可达），暂不提供更新提示词；请先点「检查更新」重试判定。方案本体功能不受影响。",
    };
  }
  if (state.updateAvailable !== true && state.status !== "update-available") {
    return {
      ok: false,
      prompt: "",
      error:
        "当前未显示有更新（本地与远端相同或尚未检查）；先点「检查更新」，显示有更新后再复制更新提示词。",
    };
  }
  return { ok: true, prompt: buildMainChatUpdatePrompt(state), error: "" };
}
