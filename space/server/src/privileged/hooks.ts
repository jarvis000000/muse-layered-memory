// privileged/hooks.ts — moved verbatim from privileged.ts (move-only refactor, stage 2).
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fmtShanghai, readBoundedText, realpathWithin } from "./fs";

type HookOut = {
  id: string; kind: "daily" | "push"; name: string; enabled: boolean | null; pollIntervalSecs: number;
  triggerDesc: string; scriptPath: string; extraPaths: string[];
  lastPollAt: string; lastFormalAt: string; lastFormalResult: string;
  nextFormalAt: string;
  records: Array<{ at: string; label: string; result: string; dryRun: boolean }>;
};

type LogRow = {
  started_at_ms?: number;
  outcome?: string;
  reason?: string;
  dry_run?: boolean;
  payload?: Record<string, unknown>;
  script_logs?: Array<Record<string, unknown>>;
};

export const HOOKS = [
  {
    id: "side-chat-memory-daily-cleanup",
    kind: "daily",
    name: "旁聊默认不记忆 + 每日清理",
    triggerDesc: "每小时纯脚本轮询 · 每天 00:30（Asia/Shanghai，UTC+8）后正式扫一次 · 无异常静默零 AI，有候选才唤醒 Muse 核实清理",
    scriptPath: "~/hooks/scripts/side-chat-memory-daily-cleanup.sh",
    extraPaths: [
      "~/workspace/side-chat-memory-guard/README.md",
      "~/workspace/side-chat-memory-guard/authorized-hashes.txt",
      "~/hooks/logs/side-chat-memory-daily-cleanup.jsonl",
    ],
    formalHour: 0,
    formalMinute: 30,
  },
  {
    id: "memory-architecture-audit",
    kind: "daily",
    name: "记忆架构审计",
    triggerDesc: "每小时纯脚本轮询 · 每天 01:10（Asia/Shanghai，UTC+8）后正式扫一次 · 跑 memory_audit.py，干净静默，有新告警才唤醒 Muse",
    scriptPath: "~/hooks/scripts/memory-architecture-audit.sh",
    extraPaths: [
      "~/workspace/memory-tools/memory_audit.py",
      "~/hooks/logs/memory-architecture-audit.jsonl",
    ],
    formalHour: 1,
    formalMinute: 10,
  },
  {
    id: "memory-pending-push-watch",
    kind: "push",
    name: "待推送结论检查（每分钟）",
    triggerDesc: "每分钟纯脚本只读待推送镜像 ~/workspace/memory-tools/pending-push.json（只含条数、id、setAt fencing 时间戳与 updatedAt 落盘时间戳，不含结论原文）· 空静默零 AI，有待推送才唤醒主代理领取推送到主聊天；同一批待推送 10 分钟内不重复唤醒；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底",
    scriptPath: "~/hooks/scripts/memory-pending-push-watch.sh",
    extraPaths: [
      "~/workspace/memory-tools/pending-push.json",
      "~/hooks/logs/memory-pending-push-watch.jsonl",
    ],
    formalHour: 0,
    formalMinute: 0,
  },
  {
    id: "memory-snapshot-daily",
    kind: "daily",
    name: "快照采集（每小时）与每日维护（纯脚本）",
    triggerDesc: "每小时纯脚本正式采集一次快照（Asia/Shanghai）到 ~/workspace/memory-tools/memory-snapshot.json（零 AI；打开空间时快照超过 30 分钟自动同步），备份保留检查与日志轮转仍每天 02:20 后跑一次：备份保留检查（opt-in、默认关闭只报告将删除数、不真删；用户在 retention-config.json 启用后才真删：每源文件留最近 5 份、超 30 天清理、最新一份永不删）与记忆钩子日志轮转（保留最近 500 行）；成功静默，失败才唤醒 Muse",
    scriptPath: "~/hooks/scripts/memory-snapshot-daily.sh",
    extraPaths: [
      "~/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
      "~/workspace/ts-spaces/memory-manager/tools/backup_retention.py",
      "~/hooks/logs/memory-snapshot-daily.jsonl",
    ],
    formalHour: 2,
    formalMinute: 20,
    // Collection is formal on EVERY hourly poll (only the 02:20
    // maintenance is daily): nextFormalAt is the next poll, never
    // tomorrow 02:20 (mirror of hourlyCollect in the collector).
    hourlyCollect: true,
  },
  {
    id: "memory-repo-update-check",
    kind: "daily",
    name: "每日仓库更新检查",
    triggerDesc: "每小时纯脚本轮询 · 每天（Asia/Shanghai，UTC+8）首次轮询正式检查一次 · 跑 check_update.py 只比对本地与远端是否不同（不同即有更新），有更新才唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新、永不自动拉取；无克隆（archive 模式）是默认常态、不提示克隆，缺版本戳才提醒补戳，无更新或无法判定静默零 AI",
    scriptPath: "~/hooks/scripts/memory-repo-update-check.sh",
    extraPaths: [
      "~/workspace/memory-tools/check_update.py",
      "~/hooks/logs/memory-repo-update-check.jsonl",
    ],
    formalHour: 0,
    formalMinute: 0,
    // No time-of-day gate in the hook script: the first poll of the
    // Shanghai day IS the formal run (mirror of firstPollDaily in
    // collect_memory_snapshot.py).
    firstPollDaily: true,
  },
] as const;

function classifyRecord(hookId: string, row: LogRow): { label: string; result: string; formal: boolean } {
  const payload = row.payload ?? {};
  const messages = (row.script_logs ?? []).map((l) => String(l.message ?? ""));
  const isFormalLog = messages.some((m) =>
    /daily scan|daily audit|baseline established|daily snapshot|snapshot collected|snapshot collect|repo update|check inconclusive/.test(m),
  );
  const isUpdateCheckFormal =
    hookId === "memory-repo-update-check" &&
    (typeof payload.update_available === "boolean" ||
      typeof payload.clone_exists === "boolean" ||
      typeof payload.needs_deploy_stamp === "boolean");
  const hasCandidates = typeof payload.candidates === "number" || Array.isArray(payload.candidates);
  const hasWarnings = typeof payload.warnings === "number";
  const auditFailed =
    hookId === "memory-architecture-audit" &&
    (row.outcome === "failed" ||
      row.outcome === "error" ||
      (typeof payload.error === "string" && payload.error !== "") ||
      payload.ok === false ||
      /audit[^.]*\b(fail|failed|failure|error)\b|审计(执行)?失败/i.test(row.reason ?? "") ||
      messages.some((m) => /audit[^.]*\b(fail|failed|failure|error)\b|审计(执行)?失败/i.test(m)));
  const formal =
    isFormalLog ||
    hasCandidates ||
    hasWarnings ||
    auditFailed ||
    isUpdateCheckFormal ||
    row.outcome === "wake";

  let result = "";
  if (hookId === "side-chat-memory-daily-cleanup") {
    const count = Array.isArray(payload.candidates)
      ? payload.candidates.length
      : typeof payload.candidates === "number"
        ? payload.candidates
        : null;
    if (typeof payload.baselined_candidates === "number") {
      result = `建立基线 ${payload.baselined_candidates} 条（部署前条目不回溯清理）`;
    } else if (count !== null) {
      result =
        count === 0
          ? "无疑似未授权旁聊记忆候选"
          : `发现 ${count} 条候选，已唤醒 Muse 核实（结果见任务记录/主聊天，只报数量与位置）`;
    }
    if (payload.rule_ok === false) result += "；AGENTS.md 规则节丢失";
    else if (payload.rule_ok === true && formal) result += "；规则节在位";
  } else if (hookId === "memory-snapshot-daily") {
    if (typeof payload.files === "number") {
      // Retention is opt-in (default OFF, report-only): backupsDeleted
      // is then the WOULD-delete count, and rendering it as 已删除
      // claims deletions that never happened. Only an explicit
      // enabled=true without dryRun (payload.retentionEnabled /
      // retentionDryRun, or the legacy enabled/dryRun spellings) may
      // render as actually deleted; absent fields = default off.
      const retentionCount =
        typeof payload.backupsDeleted === "number" ? payload.backupsDeleted : 0;
      const retentionEnabled =
        payload.retentionEnabled === true || payload.enabled === true;
      const retentionDryRun =
        row.dry_run === true ||
        payload.retentionDryRun === true ||
        payload.dryRun === true;
      const retentionText =
        retentionEnabled && !retentionDryRun
          ? `备份保留已删除 ${retentionCount} 个`
          : retentionDryRun && retentionEnabled
            ? `备份保留将删除 ${retentionCount} 个（演练，未删除）`
            : `备份保留将删除 ${retentionCount} 个（保留策略默认关闭，未删除）`;
      result = `已采集快照 ${payload.files} 个文件 · ${retentionText} · 日志轮转 ${typeof payload.logsRotated === "number" ? payload.logsRotated : 0} 个（纯脚本零 AI）`;
    } else if (typeof payload.error === "string" && payload.error) {
      result = `快照采集/维护失败，已唤醒 Muse：${payload.error}`;
    }
  } else if (hookId === "memory-repo-update-check") {
    // Same classification as collect_memory_snapshot.py classify().
    // Archive mode (no clone) is the ordinary default: clone_exists
    // === false alone is normal and must fall through to the
    // update/inconclusive/up-to-date wording — never prompt to
    // clone. Only a missing deploy stamp (needs_deploy_stamp, or
    // the legacy needs_clone from a pre-archive check_update.py)
    // gets the stamp reminder.
    // Broken .git + successful stamp fallback: check_update.py still
    // carries the "ignored broken .git … fell back to deploy stamp"
    // note in error, but the verdict itself succeeded — never classify
    // that as 更新检查失败 (mirror of collector classify()).
    const brokenGitNote =
      typeof payload.error === "string" &&
      payload.error.includes("broken .git") &&
      payload.inconclusive !== true &&
      payload.needs_deploy_stamp !== true
        ? "（已忽略损坏的 .git，回退版本戳比对）"
        : "";
    if (payload.needs_deploy_stamp === true || payload.needs_clone === true) {
      result = "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）";
    } else if (payload.diverged === true) {
      result = `本地与远端不同（分叉也只按不同计），已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）${brokenGitNote}`;
    } else if (payload.update_available === true) {
      result = `本地与远端不同、有更新，已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）${brokenGitNote}`;
    } else if (payload.error === "check_update.py missing") {
      result = "更新检查脚本缺失，已唤醒 Muse 重新部署（只提醒一次）";
    } else if (payload.inconclusive === true) {
      result = "远端检查无结论（网络/远端不可达），当天不再重试";
    } else if (payload.update_available === false) {
      result = `已是最新版本，无更新${brokenGitNote}`;
    } else if (typeof payload.error === "string" && payload.error) {
      result = `更新检查失败：${payload.error}`;
    }
  } else if (hookId === "memory-pending-push-watch") {
    if (typeof payload.count === "number") {
      result =
        payload.count === 0
          ? "无待推送，静默零 AI"
          : `待推送 ${payload.count} 条${row.outcome === "wake" ? "，已唤醒主代理推送到主聊天" : ""}`;
    }
  } else if (auditFailed) {
    // The audit itself failed to execute — distinct from "ran and
    // found warnings"; never report it as clean or as a warning count.
    const detail =
      typeof payload.error === "string" && payload.error
        ? payload.error
        : (row.reason ?? "");
    result = `审计执行失败，已唤醒 Muse 处理${detail ? `：${detail}` : ""}`;
  } else {
    if (typeof payload.warnings === "number") {
      result = payload.degraded === true || payload.status === "degraded" ? "审计降级：验证不完整（无克隆等），不算通过" : payload.warnings === 0 ? "审计干净，告警 0" : `审计告警 ${payload.warnings} 条，已唤醒 Muse 处理`;
    }
  }

  let label: string;
  if (row.outcome === "admission_refused") label = "触发被拒";
  else if (hookId === "memory-pending-push-watch") {
    if (row.dry_run) label = row.outcome === "wake" ? "手动测试（会唤醒）" : "手动测试检查";
    else label = row.outcome === "wake" ? "检查 · 已唤醒主代理" : "自动检查（静默）";
  } else if (row.dry_run) label = formal ? "手动测试（正式扫描逻辑）" : "手动测试轮询";
  else if (formal) label = row.outcome === "wake" ? "正式扫描 · 已唤醒 Muse" : "正式扫描";
  else label = "自动轮询";
  if (!result) {
    const reasonMap: Record<string, string> = {
      "already scanned today": "今天已正式扫过，本轮跳过",
      "before daily scan window": "未到正式扫描时间，本轮跳过",
      "baseline established; pre-existing entries not retroactively cleaned": "已建立基线，部署前条目不回溯清理",
      "no unauthorized side-chat memory candidates": "无疑似未授权旁聊记忆候选",
      "memory architecture audit clean": "审计干净，告警 0",
      "daily audit degraded": "审计降级：验证不完整，不算通过",
      "memory architecture audit failed": "审计执行失败，已唤醒 Muse 处理",
      "audit script failed": "审计执行失败，已唤醒 Muse 处理",
      "memory architecture audit error": "审计执行失败，已唤醒 Muse 处理",
      "side-chat memory cleanup candidates found": "发现候选，已唤醒 Muse 核实",
      "memory architecture audit warnings": "审计有告警，已唤醒 Muse 处理",
      "no pending pushes": "无待推送，静默零 AI",
      "pending-push mirror missing": "待推送镜像不存在，已唤醒主代理自愈同步（每天至多一次）",
      "memory pending pushes waiting": "有待推送，已唤醒主代理推送到主聊天",
      "daily snapshot collected": "快照已采集（纯脚本零 AI）",
      "snapshot collected": "快照已采集（纯脚本零 AI）",
      "pending-push mirror self-heal": "待推送镜像缺失/损坏/过期，已唤醒主代理自愈同步",
      "daily snapshot failed": "快照采集失败，已唤醒 Muse",
      "snapshot collect failed": "快照采集失败，已唤醒 Muse",
      "already collected today": "今天已采集过，本轮跳过",
      "before daily snapshot window": "未到维护时间，本轮跳过维护",
      "pending pushes already woken within 10 minutes": "同一批待推送 10 分钟内已唤醒过，本轮静默不重复唤醒",
      "already checked today": "今天已正式查过，本轮跳过",
      "no update": "已是最新版本，无更新",
      "remote check inconclusive": "远端检查无结论（网络/远端不可达），当天不再重试",
      "memory repo update available": "本地与远端不同、有更新，已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）",
      "memory repo diverged from remote": "本地与远端不同（分叉也只按不同计），已唤醒 Muse 提示到空间「关于」点「复制更新提示词」粘贴到主聊天更新（不自动拉取）",
      "memory scheme deploy stamp missing": "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）",
      "memory scheme deploy stamp missing (already notified)": "缺版本戳（无克隆为默认常态，不提示克隆），已提醒过，本轮静默不重复唤醒",
      "check_update.py missing (already notified)": "更新检查脚本缺失，已提醒过，本轮静默不重复唤醒",
      // Legacy reason from the pre-archive hook; same stamp reminder.
      "memory repo clone missing": "缺版本戳（无克隆为默认常态，不提示克隆），已唤醒 Muse 提示补版本戳（只提醒一次）",
      "memory repo update check failed": "更新检查脚本缺失，已唤醒 Muse（只提醒一次）",
      "repo update already notified": "该新版本已提醒过，本轮静默",
    };
    result = reasonMap[row.reason ?? ""] ?? row.reason ?? row.outcome ?? "";
    if (row.outcome === "admission_refused" && row.reason) result = row.reason;
  }
  return { label, result, formal };
}

export function nextFormalAt(
  hour: number,
  minute: number,
  lastFormalMs: number,
  opts: { firstPoll?: boolean; pollSecs?: number; hourly?: boolean } = {},
): string {
  const OFFSET = 8 * 3600_000;
  const now = Date.now();
  const sh = new Date(now + OFFSET);
  let candidate =
    Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate(), hour, minute) - OFFSET;
  const lastSh = lastFormalMs ? new Date(lastFormalMs + OFFSET) : null;
  const formalToday =
    lastSh !== null &&
    lastSh.getUTCFullYear() === sh.getUTCFullYear() &&
    lastSh.getUTCMonth() === sh.getUTCMonth() &&
    lastSh.getUTCDate() === sh.getUTCDate();
  if (opts.hourly) {
    // Snapshot collect: formal on every hourly poll, so the next
    // formal run is simply the next poll (maintenance keeps its
    // own daily 02:20 gate inside the hook script).
    return fmtShanghai(now + (opts.pollSecs ?? 3600) * 1000);
  }
  if (opts.firstPoll) {
    // memory-repo-update-check has no time-of-day gate: the first
    // poll of the day is the formal run (collector next_formal
    // first_poll口径). Not run yet today -> the next poll today
    // (now + poll interval), never tomorrow 00:00. Already run
    // today -> tomorrow's first poll, earliest boundary tomorrow
    // 00:00 Shanghai.
    if (formalToday) return fmtShanghai(candidate + 86400_000);
    return fmtShanghai(now + (opts.pollSecs ?? 3600) * 1000);
  }
  if (candidate <= now || formalToday) candidate += 86400_000;
  return fmtShanghai(candidate);
}

/** Actual space slug: $MEMORY_SPACE_SLUG > canonical
    memory-manager (when present) > single ts-spaces candidate
    carrying tools/collect_memory_snapshot.py > canonical. An
    existing deployment keeps its slug (e.g. ji-yi-guan-li). */
async function resolveSpaceSlug(home: string): Promise<string> {
  const env = process.env.MEMORY_SPACE_SLUG ?? "";
  if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(env)) return env;
  try {
    const names = (await readdir(join(home, "workspace/ts-spaces"), {
      withFileTypes: true,
    }))
      .filter((e) => e.isDirectory() && /^[\w-]+$/.test(e.name))
      .map((e) => e.name)
      .sort();
    if (names.includes("memory-manager")) return "memory-manager";
    const cands: string[] = [];
    for (const name of names) {
      try {
        await access(
          join(home, "workspace/ts-spaces", name, "tools/collect_memory_snapshot.py"),
        );
        cands.push(name);
      } catch { /* not the memory space */ }
    }
    if (cands.length === 1) return cands[0] ?? "memory-manager";
  } catch { /* no ts-spaces */ }
  return "memory-manager";
}

export async function readHook(home: string, def: (typeof HOOKS)[number]): Promise<HookOut> {
  let enabled: boolean | null = null;
  let pollIntervalSecs = 3600;
  try {
    const defRel = `hooks/definitions/${def.id}.json`;
    if (!(await realpathWithin(home, join(home, defRel), "hooks/definitions"))) {
      throw new Error("hook definition realpath outside hooks/definitions");
    }
    const defText = await readBoundedText(join(home, defRel), 262144, { nofollow: true, singleLink: true });
    if (defText === null) throw new Error("hook definition unreadable/oversize");
    const raw = JSON.parse(defText) as Record<string, unknown>;
    if (typeof raw.enabled === "boolean") enabled = raw.enabled;
    if (typeof raw.poll_interval_secs === "number") pollIntervalSecs = raw.poll_interval_secs;
  } catch {
    // Definition unreadable: enabled stays null, page says so honestly.
  }

  let rows: LogRow[] = [];
  try {
    const logRel = `hooks/logs/${def.id}.jsonl`;
    if (!(await realpathWithin(home, join(home, logRel), "hooks/logs"))) {
      throw new Error("hook log realpath outside hooks/logs");
    }
    // Tail only: hook logs grow unbounded; last 300 rows live in
    // the final chunk.
    const text = await readBoundedText(join(home, logRel), 2 * 1024 * 1024, {
      nofollow: true,
      singleLink: true,
      tail: true,
    });
    if (text === null) throw new Error("hook log unreadable");
    rows = text
      .split("\n")
      .filter(Boolean)
      .slice(-300)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as LogRow];
        } catch {
          return [];
        }
      });
  } catch {
    rows = [];
  }

  const classified = rows.map((row) => ({ row, ...classifyRecord(def.id, row) }));
  const autoRows = classified.filter((c) => !c.row.dry_run && c.row.outcome !== "admission_refused");
  const lastPoll = autoRows[autoRows.length - 1];
  const formalRows = autoRows.filter((c) => c.formal);
  const lastFormal = formalRows[formalRows.length - 1];

  const spaceSlug = await resolveSpaceSlug(home);
  return {
    id: def.id,
    kind: def.kind,
    name: def.name,
    enabled,
    pollIntervalSecs,
    triggerDesc: def.triggerDesc,
    scriptPath: def.scriptPath,
    extraPaths: def.extraPaths.map((p) =>
      p.replace("ts-spaces/memory-manager/", `ts-spaces/${spaceSlug}/`),
    ),
    lastPollAt: lastPoll?.row.started_at_ms ? fmtShanghai(lastPoll.row.started_at_ms) : "",
    lastFormalAt: lastFormal?.row.started_at_ms ? fmtShanghai(lastFormal.row.started_at_ms) : "",
    lastFormalResult: lastFormal?.result ?? "",
    // Push watch: lastFormalAt = last wake, nextFormalAt = next 1-minute
    // check (approx). Daily hooks keep their formal-window meaning.
    nextFormalAt:
      enabled === false
        ? ""
        : def.kind === "push"
          ? fmtShanghai(Date.now() + pollIntervalSecs * 1000)
          : nextFormalAt(def.formalHour, def.formalMinute, lastFormal?.row.started_at_ms ?? 0, {
              firstPoll: "firstPollDaily" in def && def.firstPollDaily === true,
              pollSecs: pollIntervalSecs,
              hourly: "hourlyCollect" in def && def.hourlyCollect === true,
            }),
    records: [...classified]
      .reverse()
      .slice(0, 30)
      .map((c) => ({
        at: c.row.started_at_ms ? fmtShanghai(c.row.started_at_ms) : "",
        label: c.label,
        result: c.result,
        dryRun: c.row.dry_run === true,
      })),
  };
}
