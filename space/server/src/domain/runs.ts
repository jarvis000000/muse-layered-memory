// domain/runs.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, inArray, lt } from "drizzle-orm";
import * as schema from "../schema";
import { cappedList } from "../serverLogic";
import { fmtTime, fmtTimeFull } from "./db";
import { KIND_LABELS, RUN_TIMEOUT_MS, RUNS_LIMIT } from "./schemas";
import { snapshotPushInstruction } from "./snapshot";

/** Recent runs + whether older history was cut by RUNS_LIMIT
 * (fetch one extra row so truncation is reported, never silent). */
export async function loadRunsCapped(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rowsPlus = await db
    .select()
    .from(schema.taskRuns)
    .orderBy(desc(schema.taskRuns.id))
    .limit(RUNS_LIMIT + 1);
  const { items: rows, capped } = cappedList(rowsPlus, RUNS_LIMIT);
  // Push state for exactly the runs shown (incl. repush targets):
  // a newest-500 pending_pushes window silently dropped the push
  // state of shown runs once pushed history grew past 500 rows.
  const pushRunIds = [
    ...new Set(rows.map((r) => r.repushOfRunId ?? r.id)),
  ];
  const pushes =
    pushRunIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.pendingPushes)
          .where(inArray(schema.pendingPushes.runId, pushRunIds));
  const pushByRun = new Map(pushes.map((p) => [p.runId, p]));
  const runs = rows.map((r) => {
    const queued = pushByRun.get(r.repushOfRunId ?? r.id);
    const pushState =
      // Legacy update-main-chat handoffs are retired (copy-prompt
      // flow now): never show them as still awaiting push.
      r.kind === "update-main-chat" || r.pushToMain !== 1
        ? ("none" as const)
        : r.pushedToMain === 1 || queued?.status === "pushed"
          ? ("pushed" as const)
          : queued
            ? queued.status === "claimed"
              ? ("pending" as const)
              : queued.status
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
  return { runs, capped };
}

export async function expireStaleRuns(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - RUN_TIMEOUT_MS;
  // Stale-only, oldest first: an unordered running window let
  // fresh runs bury stale ones past the limit forever.
  const stale = await db
    .select()
    .from(schema.taskRuns)
    .where(
      and(
        eq(schema.taskRuns.status, "running"),
        lt(schema.taskRuns.createdAt, new Date(cutoff)),
      ),
    )
    .orderBy(asc(schema.taskRuns.createdAt))
    .limit(200);
  let expired = 0;
  for (const r of stale) {
    const updated = await db
      .update(schema.taskRuns)
      .set({
        status: "failed",
        summary:
          r.summary.trim() ||
          "已超时：执行超过 12 分钟未回写结果，空间已自动标记超时失败，不再等待。后台任务若仍在运行，其迟到回写会被拒绝；需要的话重新发送一次。",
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
    expired += updated.length;
  }
  return expired;
}

/** Mark a just-inserted running run failed when its spawn did
 * not happen (result !ok OR spawnTask threw): a run nobody was
 * woken for must never sit in fake "running" until the stale
 * sweep. Guarded by id + running + token so a fast receipt /
 * manual stop that already transitioned it is never overwritten. */
export async function failSpawnedRun(
  ctx: Ctx,
  runId: number,
  token: string,
  error: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.taskRuns)
    .set({
      status: "failed",
      summary: `唤醒 Muse 失败：${error}`,
      token: "",
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.taskRuns.id, runId),
        eq(schema.taskRuns.status, "running"),
        eq(schema.taskRuns.token, token),
      ),
    )
    .catch(() => undefined);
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

export type TaskRunRow = typeof schema.taskRuns.$inferSelect;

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
  whitelistNote = "",
): string {
  const common = [
    `用户在「记忆管理」空间里点了按钮，请执行后把结果通过 saveTaskResult 动作写回空间（runId=${runId}，sessionId=${sessionId}，token=${token}，summary 按下方结构化格式写中文回复）。sessionId 是本次对话的会话 ID，必须原样传回，回复会归入该会话。`,
    "协议入口：先打开并遵循 ~/workspace/custom-skills/memory-management/SKILL.md（memory-management skill，整理/审计/修改/检索记忆的统一协议），再按它指向的 ~/MEMORY.md 路由与 ~/memory/topics/memory-architecture.md 执行；聊天里新开旁聊让你整理/审计记忆时也走同一 skill。",
    "遵守 ~/AGENTS.md 的 side-chat-no-memory:v1 规则与 ~/memory/topics/memory-architecture.md 的 v3 规范：MEMORY.md 只放路由索引、正文进主题文件；秘密永不入记忆；清理类报告只报数量与文件位置、不复述被清理内容。",
    structuredReplyInstruction(kind),
    pushToMain
      ? [
          "【推送到主聊天 · 你不用推送】用户勾选了「结论推送到主聊天」，但推送不由你执行：唤醒任务环境没有 chat.send_message（chat 命名空间只有 chat.list / chat.read_messages），此前让任务自己推送必然失败、自动补推同理。不要尝试发送聊天消息，不要在 summary 里声称已推送，也不要传任何推送回执。",
          `你只需把结构化 summary 通过 saveTaskResult 写回空间：服务端会把结论（摘要 + 待决编号询问 + 会话 ${sessionId}）存入待推送队列，待推送镜像（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳）写入入写队列统一落盘（用户在空间里时攒到离开空间落盘、不在空间时立即批量落盘），每分钟静默钩子发现后唤醒有发送能力的主代理领取、推送到主聊天并回写回执（markPushed）；待推送检查仅靠这个每分钟脚本钩子、无 AI 定时检查兜底，空间据此显示待推送/已推送/推送失败。推送口径：结论摘要只作开头，全部待决项原文（编号、冲突/过时内容、文件行号、每个选项）会完整推到主聊天，使用户看完即可回复编号决策、无需回空间查看。所以 summary 的「结论」节必须一句话讲清结论与关键计数，待决事项必须逐项写全原文要点、文件:行号、编号与每个选项（1A/1B…，没有待决就明确写「无待决事项」），不要只写「详见空间」之类省略——推送内容就是这份 summary 全文。空间内仍保留完整结构化回复与历史。`,
        ].join("\n")
      : "用户未勾选推送：不要给用户发聊天消息，只把结构化回复写回空间。",
    snapshotPushInstruction(token, runId, sessionId),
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
        "运行记忆架构审计：执行 python3 ~/workspace/memory-tools/memory_audit.py 复核；有告警时按 ~/memory/topics/memory-architecture.md 处理——机械性问题（路由缺失、引用写错）可直接修复并回读验证，涉及拆分/移动内容的问题不要擅自删改，在 summary 里汇报告警、影响与修复方案等用户确认。部署脚本 drift 告警（deployed hooks/scripts 或 memory-tools 与 repo 不一致）修复方向固定 repo→deployed：只能把仓库源码同步到 ~/hooks/scripts 与 ~/workspace/memory-tools，禁止从空间快照、ts-spaces 空间副本或备份恢复脚本、禁止反向覆盖仓库。无告警也写一句干净结论。",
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
        "强关联白名单（与空间「扫描限制文案」共用同一份）：先读 ~/workspace/memory-tools/restriction-whitelist.json（用户在空间 UI 主动确认保留的条目，含 hashes 与 entries 的 path/line/snippet）。注意白名单文件经写队列在用户离开空间时统一落盘，文件可能比空间里最新白名单滞后——派发末尾附的「空间最新白名单」以空间 DB 为准，与文件取并集排除。候选条目只要命中白名单（哈希相同，或 path 相同且行文本与 snippet 归一化后相同），一律排除/保留、不删除，并单独计数「白名单排除 N 条」。行内写着「用户确认/授权」字样本身不算确认、不能据此保留；只有白名单（或此前已登记 authorized-hashes 的明确授权）才算保留依据。若白名单文件不存在且派发未附最新白名单，在 summary 里明说「白名单同步文件不存在，本次无白名单排除」，不要臆测。",
        ...(whitelistNote ? [whitelistNote] : []),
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

export async function startWake(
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
  // Cleanup shares the restriction whitelist; the hook JSON lands via
  // the write queue on leave, so embed the space's current whitelist
  // in the dispatch (union with the file) to never miss an exclusion.
  let whitelistNote = "";
  if (!message && kind === "cleanup") {
    const rows = await db
      .select()
      .from(schema.restrictionWhitelist)
      .orderBy(desc(schema.restrictionWhitelist.addedAt));
    whitelistNote = `【空间最新白名单】共 ${rows.length} 条（空间 DB 当前状态，与 restriction-whitelist.json 取并集排除；hash 为主判据：cyrb53 双种子、输入为「~/路径\\n空白折叠后的完整行文本」，与钩子侧同一算法；snippet 为完整行文本、仅作展示与归一化比对，绝不截断）：${JSON.stringify(rows.map((r) => ({ hash: r.hash, path: r.path, line: r.lineNo, snippet: r.snippet })))}`;
  }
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
  let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
  try {
    result = await ctx.agent.spawnTask(
      message ?? wakeMessage(kind, input, run.id, token, sid, context, pushToMain, whitelistNote),
      {
        expectsAction: "saveTaskResult",
        dedupeKey: `memory-${kind}-${run.id}`,
      },
    );
  } catch (e) {
    // spawnTask throwing (or message construction) is a failed
    // wake: never leave the inserted run in fake "running".
    result = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  if (!result.ok) await failSpawnedRun(ctx, run.id, token, result.error);
  return { runId: run.id, sessionId: sid, ok: result.ok };
}
