import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

// Live, zero-AI access to the user's memory files and the two memory hooks
// on this machine. Paths are whitelist-checked here; the client can only
// ever name a file in the inventory below. Everything in the inventory is
// editable (owner's explicit call: do not block editing just because the
// runtime/background jobs may restore or overwrite a file — the page warns
// about that and every save backs the original up first). The only
// exclusion is secrets/credentials, which are never listed. Keep the
// inventory in sync with tools/collect_memory_snapshot.py.

export const Contracts = definePrivilegedContracts({
  readMemoryState: {
    request: z.object({}),
    response: z.object({
      files: z.array(z.object({
        path: z.string(),
        group: z.string(),
        scene: z.string(),
        sizeBytes: z.number(),
        chars: z.number(),
        modifiedAt: z.string(),
        readonly: z.boolean(),
        truncated: z.boolean(),
        contentHash: z.string(),
      })),
      groupOrder: z.array(z.string()),
      memoryChars: z.number(),
      topicCount: z.number(),
      dailyCount: z.number(),
      peopleCount: z.number(),
      auditOk: z.boolean().nullable(),
      auditOutput: z.string(),
      auditWarnings: z.array(z.string()),
      hooks: z.array(z.object({
        id: z.string(),
        kind: z.enum(["daily", "push"]),
        name: z.string(),
        enabled: z.boolean().nullable(),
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
      })),
      backups: z.array(z.object({
        name: z.string(),
        sizeBytes: z.number(),
        modifiedAt: z.string(),
        sourcePath: z.string(),
      })),
      backupDir: z.string(),
      readAt: z.string(),
      error: z.string(),
    }),
  },
  readBackupFile: {
    request: z.object({ name: z.string().max(200) }),
    response: z.object({
      name: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      sourcePath: z.string(),
      error: z.string(),
    }),
  },
  deleteBackupFiles: {
    request: z.object({
      names: z.array(z.string().max(200)).max(500),
      all: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      deleted: z.array(z.string()),
      failed: z.array(z.string()),
      error: z.string(),
    }),
  },
  readMemoryFile: {
    request: z.object({ path: z.string().max(200) }),
    response: z.object({
      path: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      readonly: z.boolean(),
      error: z.string(),
    }),
  },
  writeMemoryFile: {
    request: z.object({
      path: z.string().max(200),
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
      error: z.string(),
    }),
  },
  // Delete one inventoried file straight from disk — zero AI. The
  // original is backed up to backups/ first (same naming as edits, so
  // 记忆备份 can restore it); if the backup cannot be written the
  // delete is aborted. Readback: the file must be gone afterwards.
  deleteMemoryFile: {
    request: z.object({ path: z.string().max(200) }),
    response: z.object({
      ok: z.boolean(),
      backupPath: z.string(),
      backupName: z.string(),
      backupSizeBytes: z.number(),
      backupModifiedAt: z.string(),
      error: z.string(),
    }),
  },
  // Preview one user image referenced by path in a reply/file (e.g.
  // ~/workspace/your_files/xxx.jpg). Only image files under the user's
  // own output/media folders are readable; bytes come back base64 so
  // the page can show them without any external URL.
  readImageFile: {
    request: z.object({ path: z.string().max(300) }),
    response: z.object({
      path: z.string(),
      mimeType: z.string(),
      dataBase64: z.string(),
      sizeBytes: z.number(),
      error: z.string(),
    }),
  },
  // Pending-push mirror for the 1-minute silent hook: count + ids only,
  // never conclusion text. The hook reads only this file (zero AI when
  // empty). It is the only scheduled pending-push check — there is no
  // periodic AI cron fallback if this write cannot reach the owner's home.
  writePendingMirror: {
    request: z.object({
      count: z.number().int().min(0).max(1000),
      ids: z.array(z.number().int().positive()).max(1000),
    }),
    response: z.object({ ok: z.boolean(), error: z.string() }),
  },
  // Incremental import of ~/workspace/memory-tools/memory-snapshot.json
  // (written daily by the pure-script memory-snapshot-daily hook, zero
  // AI). The server sends the hashes it already stores; only new/changed
  // files (and backups) come back with content, unchanged ones are
  // metadata-only. capturedAt not newer than `sinceCapturedAt` returns
  // unchanged=true with no file payload at all.
  readCollectedSnapshot: {
    request: z.object({
      sinceCapturedAt: z.string().max(40),
      knownHashes: z.array(z.object({
        path: z.string().max(200),
        hash: z.string().max(80),
      })).max(600),
      knownBackups: z.array(z.string().max(200)).max(600),
    }),
    response: z.object({
      ok: z.boolean(),
      unchanged: z.boolean(),
      capturedAt: z.string(),
      groupOrder: z.array(z.string()),
      memoryChars: z.number(),
      topicCount: z.number(),
      dailyCount: z.number(),
      peopleCount: z.number(),
      auditOk: z.boolean().nullable(),
      auditOutput: z.string(),
      auditWarnings: z.array(z.string()),
      hooks: z.array(z.object({
        id: z.string(),
        kind: z.enum(["daily", "push"]),
        name: z.string(),
        enabled: z.boolean().nullable(),
        pollIntervalSecs: z.number(),
        triggerDesc: z.string(),
        scriptPath: z.string(),
        extraPaths: z.array(z.string()),
        lastPollAt: z.string(),
        lastFormalAt: z.string(),
        lastFormalResult: z.string(),
        nextFormalAt: z.string(),
        records: z.array(z.object({
          at: z.string(), label: z.string(), result: z.string(), dryRun: z.boolean(),
        })),
      })),
      files: z.array(z.object({
        path: z.string(), group: z.string(), scene: z.string(),
        sizeBytes: z.number(), chars: z.number(), modifiedAt: z.string(),
        readonly: z.boolean(), truncated: z.boolean(), contentHash: z.string(),
        content: z.string(), changed: z.boolean(),
      })),
      backups: z.array(z.object({
        name: z.string(), sizeBytes: z.number(), modifiedAt: z.string(),
        sourcePath: z.string(), truncated: z.boolean(),
        content: z.string(), changed: z.boolean(),
      })),
      backupDir: z.string(),
      error: z.string(),
    }),
  },
  // Restriction-whitelist mirror for the side-chat cleanup hook. The
  // server writes the full user-confirmed whitelist straight to
  // ~/workspace/memory-tools/restriction-whitelist.json through this
  // script channel on every add/remove/prune — zero AI, no wake task,
  // no task record. Atomic tmp+rename with readback verification.
  writeRestrictionWhitelist: {
    request: z.object({
      entries: z.array(z.object({
        hash: z.string().min(1).max(100),
        path: z.string().min(1).max(200),
        line: z.number().int().min(0),
        snippet: z.string().max(500),
      })).max(2000),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string(),
      count: z.number(),
    }),
  },
  searchMemoryFiles: {
    request: z.object({ keyword: z.string().min(1).max(100) }),
    response: z.object({
      hits: z.array(
        z.object({ path: z.string(), line: z.number(), snippet: z.string() }),
      ),
      total: z.number(),
      error: z.string(),
    }),
  },
  // Hook enable/disable straight to the definition JSON — zero AI
  // ( audit: toggling a hook is a one-field file edit, it
  // never needed an agent wake + task record). Only the four memory
  // hooks are toggleable from this space; atomic tmp+rename with
  // readback verification of the enabled flag.
  setHookEnabled: {
    request: z.object({
      hookId: z.enum([
        "side-chat-memory-daily-cleanup",
        "memory-architecture-audit",
        "memory-pending-push-watch",
        "memory-snapshot-daily",
      ]),
      enabled: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      enabled: z.boolean().nullable(),
      error: z.string(),
    }),
  },
  // Delete user-selected restriction lines straight from the files —
  // zero AI ( audit: backup + delete exact lines + verify
  // is mechanical; only judgment work wakes Muse). Per file: backup
  // to backups/ first, delete lines whose trimmed text matches the
  // selected text (closest to the scanned line number when a text
  // repeats, one occurrence per selected item), plus conservative
  // subordinate quote/claim/source sub-lines; atomic write, readback
  // verification, then the architecture audit script. Lines that no
  // longer exist are reported as notFound, never guessed at.
  deleteRestrictionLines: {
    request: z.object({
      items: z
        .array(
          z.object({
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
  },
});



/**
 * The privileged runtime's homedir() may not be the owner's home (and "~"
 * is never expanded by fs). Try each candidate and use the first one that
 * actually contains MEMORY.md; fall back to homedir() so errors stay honest.
 */
function homeCandidates(): string[] {
  return [homedir(), process.env.HOME ?? "", "/home/hatch"].filter(
    (v, i, a) => v && a.indexOf(v) === i,
  );
}

async function resolveHome(): Promise<string> {
  const candidates = homeCandidates();
  // Prefer a candidate that is a full owner home (MEMORY.md *and*
  // workspace/): a sandbox copy may carry MEMORY.md alone, and picking
  // it made workspace/your_files images ENOENT even though the file
  // exists in the real home.
  let firstWithMemory = "";
  for (const candidate of candidates) {
    try {
      await access(join(candidate, "MEMORY.md"));
    } catch {
      continue;
    }
    if (!firstWithMemory) firstWithMemory = candidate;
    try {
      await access(join(candidate, "workspace"));
      return candidate;
    } catch {
      // MEMORY.md-only candidate; keep looking for a full home.
    }
  }
  return firstWithMemory || candidates[0] || homedir();
}

type FileOut = {
  path: string; group: string; scene: string; sizeBytes: number;
  chars: number; modifiedAt: string; readonly: boolean; truncated: boolean;
  contentHash: string;
};

/** Files larger than this are listed truncated and cannot be edited in the
    space (editing truncated content would destroy the rest). */
const CONTENT_CAP = 950_000;
type HookOut = {
  id: string; kind: "daily" | "push"; name: string; enabled: boolean | null; pollIntervalSecs: number;
  triggerDesc: string; scriptPath: string; extraPaths: string[];
  lastPollAt: string; lastFormalAt: string; lastFormalResult: string;
  nextFormalAt: string;
  records: Array<{ at: string; label: string; result: string; dryRun: boolean }>;
};

const MANAGED_ROOT = [
  "MEMORY.md",
  "IDENTITY.md",
  "USER.md",
  "SOUL.md",
  "AGENTS.md",
  "HEARTBEAT.md",
  "TOOLS.md",
  "PROACTIVE_PREFERENCES.md",
];
const SCRIPT_EXTRA = [
  "hooks/scripts/side-chat-memory-daily-cleanup.sh",
  "hooks/scripts/memory-architecture-audit.sh",
  "hooks/scripts/memory-pending-push-watch.sh",
  "hooks/scripts/memory-snapshot-daily.sh",
  "workspace/memory-tools/memory_audit.py",
  "workspace/side-chat-memory-guard/README.md",
  "workspace/side-chat-memory-guard/authorized-hashes.txt",
];

/** Exact extra inventory files (glob categories are matched by pattern). */
const EXTRA_EXACT = [
  "workspace/system/system_prompt.md",
  "assets/onboarding_tour/memory_import.md",
  "hooks/definitions/side-chat-memory-daily-cleanup.json",
  "hooks/definitions/memory-architecture-audit.json",
  "hooks/definitions/memory-pending-push-watch.json",
  "hooks/definitions/memory-snapshot-daily.json",
  "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
  "hooks/logs/memory-architecture-audit.jsonl",
  "hooks/logs/memory-pending-push-watch.jsonl",
  "hooks/logs/memory-snapshot-daily.jsonl",
  "workspace/memory-tools/pending-push.json",
  "hooks/state/baseline-hashes.txt",
  "hooks/state/candidates.json",
  "hooks/state/last-scan-date",
  ".hermes/memories/MEMORY.md",
  ".hermes/memories/USER.md",
  ".hermes/SOUL.md",
  "config/skills.yaml",
  "config/home.yaml",
  "config/workspace-state.json",
  "user/voice_lifecycle.json",
  ".MEMORY.md.new",
  "workspace/your_files/memory-system-reuse-guide.md",
  "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
  "workspace/ts-spaces/memory-manager/tools/backup_retention.py",
];

const EXTRA_PATTERNS: RegExp[] = [
  /^docs\/[\w./-]+\.md$/,
  /^dreams\/[\w./-]+\.md$/,
  /^workspace\/self_improvement\/[\w.-]+\/NOTES\.md$/,
  /^workspace\/custom-skills\/[\w.-]+\/(SKILL\.md|skill\.yaml)$/,
  /^workspace\/goals\/[\w.-]+\/GOAL\.md$/,
  /^workspace\/cron\.d\/minutely\/heartbeat[\w@.:-]*\.md$/,
  /^workspace\/cron\.d\/minutely\/memory-pending-push-check[\w@.:-]*\.md$/,
  /^workspace\/cron\.d\/daily\/memory-manager-[\w@.:-]*\.md$/,
  /^\.hermes\/pending\/memory\/[\w.-]+\.json$/,
];

function isManagedMd(rel: string): boolean {
  if (MANAGED_ROOT.includes(rel)) return true;
  if (/^memory\/topics\/[\w.-]+\.md$/.test(rel)) return true;
  if (/^memory\/people\/[\w.-]+\.md$/.test(rel)) return true;
  if (/^memory\/groups\/[\w.-]+\.md$/.test(rel)) return true;
  if (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel)) return true;
  return false;
}

/** Every inventoried file is readable AND editable in the space. */
function isInventoried(rel: string): boolean {
  if (rel.includes("..")) return false;
  if (isManagedMd(rel)) return true;
  if (SCRIPT_EXTRA.includes(rel) || EXTRA_EXACT.includes(rel)) return true;
  return EXTRA_PATTERNS.some((re) => re.test(rel));
}

/* ---------------- 记忆备份：~/workspace/memory-tools/backups/ ----------------
   Every page edit / organize / modify backs the original file up here
   first. Retention (owner-approved , daily script hook):
   per source keep newest 5, delete >30 days, never the newest copy.
   Backup names carry
   the original relative path ("/" encoded as "__", so same-named files
   like NOTES.md/SKILL.md/GOAL.md stay distinguishable) + timestamp:
     example-file.md.pre-edit.bak
     example-preferences.md.pre-edit.bak (older naming)
     example-topic.md.page-edit.bak
     MEMORY-backup.md
     MEMORY-backup.md (older page-edit naming) */

const BACKUP_DIR_REL = "workspace/memory-tools/backups";
export const BACKUP_DIR_DISPLAY = `~/${BACKUP_DIR_REL}/`;

type BackupOut = {
  name: string; sizeBytes: number; modifiedAt: string; sourcePath: string;
};

function isBackupName(name: string): boolean {
  return /^\.?[\w][\w.-]*$/.test(name) && !name.includes("..");
}

/** Original filename guessed from a backup name, or "" when unrecognized. */
function guessSourceName(name: string): string {
  const patterns: Array<[RegExp, (m: RegExpExecArray) => string]> = [
    [/^(.+)\.\d{8}-\d{6}\..+$/, (m) => (m[1] ?? "").replaceAll("__", "/")],
    [/^(.+)-\d{4}-\d{2}-\d{2}(?:-\d{2}-\d{2}-\d{2})?-page-edit\.md$/, (m) => `${m[1]}.md`],
    [/^(.+)-\d{4}-\d{2}-\d{2}-.+\.md$/, (m) => `${m[1]}.md`],
    [/^(.+)-\d{4}-\d{2}-\d{2}\.md$/, (m) => `${m[1]}.md`],
  ];
  for (const [re, build] of patterns) {
    const m = re.exec(name);
    if (m) return build(m);
  }
  return "";
}

/** Managed path for a guessed source name, only when the basename is unique. */
function matchSourcePath(sourceName: string, managedPaths: string[]): string {
  if (!sourceName) return "";
  const exact = managedPaths.find((p) => p === `~/${sourceName}`);
  if (exact) return exact;
  const matches = managedPaths.filter((p) => basename(p) === sourceName);
  return matches.length === 1 ? (matches[0] ?? "") : "";
}

async function listBackups(home: string, managedPaths: string[]): Promise<BackupOut[]> {
  let names: string[] = [];
  try {
    names = await readdir(join(home, BACKUP_DIR_REL));
  } catch {
    return [];
  }
  const entries: Array<BackupOut & { mtimeMs: number }> = [];
  for (const name of names) {
    if (!isBackupName(name)) continue;
    try {
      const s = await stat(join(home, BACKUP_DIR_REL, name));
      if (!s.isFile()) continue;
      entries.push({
        name,
        sizeBytes: s.size,
        modifiedAt: fmtShanghai(s.mtimeMs),
        sourcePath: matchSourcePath(guessSourceName(name), managedPaths),
        mtimeMs: s.mtimeMs,
      });
    } catch {
      // Vanished between readdir and stat; skip it.
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.map(({ mtimeMs: _mtimeMs, ...rest }) => rest);
}

function fmtShanghai(epochMs: number): string {
  if (!epochMs) return "";
  return new Date(epochMs).toLocaleString("zh-CN", {
    timeZone: "UTC",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

async function fileInfo(
  home: string,
  rel: string,
  group: string,
  scene: string,
  readonly = false,
): Promise<FileOut | null> {
  try {
    const abs = join(home, rel);
    const s = await stat(abs);
    if (!s.isFile()) return null;
    const raw = await readFile(abs, "utf8");
    return {
      path: `~/${rel}`,
      group,
      scene,
      sizeBytes: s.size,
      chars: raw.length,
      modifiedAt: fmtShanghai(s.mtimeMs),
      readonly,
      truncated: raw.length > CONTENT_CAP,
      contentHash: createHash("sha256").update(raw, "utf8").digest("hex"),
    };
  } catch {
    return null;
  }
}

/** Parse MEMORY.md routing tables: ## group headings + | scene | `~/path` | rows. */
function parseRouting(memoryText: string) {
  const routes = new Map<string, { group: string; scene: string }>();
  const groupOrder: string[] = [];
  let group = "";
  for (const line of memoryText.split("\n")) {
    const heading = /^##\s+(.+)$/.exec(line.trim());
    if (heading?.[1]) {
      group = heading[1].trim();
      if (!groupOrder.includes(group)) groupOrder.push(group);
      continue;
    }
    const row = /^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|$/.exec(line.trim());
    if (!row?.[1] || !row[2] || row[1] === "场景" || /^-+$/.test(row[1])) {
      continue;
    }
    const paths = [...row[2].matchAll(/~\/([\w./-]+\.md)/g)].map((m) => m[1]);
    for (const p of paths) {
      if (p && !routes.has(p)) routes.set(p, { group, scene: row[1].trim() });
    }
  }
  return { routes, groupOrder };
}

function runAudit(home: string): Promise<{ ok: boolean | null; output: string; warnings: string[] }> {
  return new Promise((resolve) => {
    execFile(
      "python3",
      [join(home, "workspace/memory-tools/memory_audit.py")],
      { timeout: 20_000 },
      (err, stdout, stderr) => {
        const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (!output && err) {
          resolve({ ok: null, output: `审计脚本运行失败：${err.message}`, warnings: [] });
          return;
        }
        if (/can't open file|No such file/.test(output)) {
          resolve({ ok: null, output: "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", warnings: [] });
          return;
        }
        const warnings = output
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- "))
          .map((l) => l.slice(2));
        resolve({ ok: !err, output, warnings });
      },
    );
  });
}

type LogRow = {
  started_at_ms?: number;
  outcome?: string;
  reason?: string;
  dry_run?: boolean;
  payload?: Record<string, unknown>;
  script_logs?: Array<Record<string, unknown>>;
};

const HOOKS = [
  {
    id: "side-chat-memory-daily-cleanup",
    kind: "daily",
    name: "旁聊默认不记忆 + 每日清理",
    triggerDesc: "每小时纯脚本轮询 · 每天 00:30（UTC）后正式扫一次 · 无异常静默零 AI，有候选才唤醒 Muse 核实清理",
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
    triggerDesc: "每小时纯脚本轮询 · 每天 01:10（UTC）后正式扫一次 · 跑 memory_audit.py，干净静默，有新告警才唤醒 Muse",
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
    triggerDesc: "每分钟纯脚本只读待推送镜像 ~/workspace/memory-tools/pending-push.json（只含条数与 id，不含结论原文）· 空静默零 AI，有待推送才唤醒主代理领取推送到主聊天；同一批待推送 10 分钟内不重复唤醒；待推送检查仅靠这个每分钟脚本钩子，无 AI 定时检查兜底",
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
    name: "每日快照采集与维护（纯脚本）",
    triggerDesc: "每小时纯脚本轮询 · 每天 02:20（UTC）后采集一次快照到 ~/workspace/memory-tools/memory-snapshot.json（零 AI，打开空间/手动同步时增量导入，只传变化文件），同时执行备份保留（每源文件留最近 5 份、超 30 天清理、最新一份永不删）与记忆钩子日志轮转（保留最近 500 行）；成功静默，失败才唤醒 Muse",
    scriptPath: "~/hooks/scripts/memory-snapshot-daily.sh",
    extraPaths: [
      "~/workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
      "~/workspace/ts-spaces/memory-manager/tools/backup_retention.py",
      "~/hooks/logs/memory-snapshot-daily.jsonl",
    ],
    formalHour: 2,
    formalMinute: 20,
  },
] as const;

function classifyRecord(hookId: string, row: LogRow): { label: string; result: string; formal: boolean } {
  const payload = row.payload ?? {};
  const messages = (row.script_logs ?? []).map((l) => String(l.message ?? ""));
  const isFormalLog = messages.some((m) =>
    /daily scan|daily audit|baseline established|daily snapshot/.test(m),
  );
  const hasCandidates = typeof payload.candidates === "number" || Array.isArray(payload.candidates);
  const hasWarnings = typeof payload.warnings === "number";
  const formal = isFormalLog || hasCandidates || hasWarnings || row.outcome === "wake";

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
      result = `已采集快照 ${payload.files} 个文件 · 备份保留删除 ${typeof payload.backupsDeleted === "number" ? payload.backupsDeleted : 0} 个 · 日志轮转 ${typeof payload.logsRotated === "number" ? payload.logsRotated : 0} 个（纯脚本零 AI）`;
    } else if (typeof payload.error === "string" && payload.error) {
      result = `每日采集/维护失败，已唤醒 Muse：${payload.error}`;
    }
  } else if (hookId === "memory-pending-push-watch") {
    if (typeof payload.count === "number") {
      result =
        payload.count === 0
          ? "无待推送，静默零 AI"
          : `待推送 ${payload.count} 条${row.outcome === "wake" ? "，已唤醒主代理推送到主聊天" : ""}`;
    }
  } else {
    if (typeof payload.warnings === "number") {
      result = payload.warnings === 0 ? "审计干净，告警 0" : `审计告警 ${payload.warnings} 条，已唤醒 Muse 处理`;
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
      "side-chat memory cleanup candidates found": "发现候选，已唤醒 Muse 核实",
      "memory architecture audit warnings": "审计有告警，已唤醒 Muse 处理",
      "no pending pushes": "无待推送，静默零 AI",
      "pending-push mirror missing": "待推送镜像不存在，已唤醒主代理自愈同步（每天至多一次）",
      "memory pending pushes waiting": "有待推送，已唤醒主代理推送到主聊天",
      "daily snapshot collected": "每日快照已采集（纯脚本零 AI）",
      "pending-push mirror self-heal": "待推送镜像缺失/损坏/过期，已唤醒主代理自愈同步",
      "daily snapshot failed": "每日快照采集失败，已唤醒 Muse",
      "already collected today": "今天已采集过，本轮跳过",
      "before daily snapshot window": "未到每日采集时间，本轮跳过",
      "pending pushes already woken within 10 minutes": "同一批待推送 10 分钟内已唤醒过，本轮静默不重复唤醒",
    };
    result = reasonMap[row.reason ?? ""] ?? row.reason ?? row.outcome ?? "";
    if (row.outcome === "admission_refused" && row.reason) result = row.reason;
  }
  return { label, result, formal };
}

function nextFormalAt(hour: number, minute: number, lastFormalMs: number): string {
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
  if (candidate <= now || formalToday) candidate += 86400_000;
  return fmtShanghai(candidate);
}

async function readHook(home: string, def: (typeof HOOKS)[number]): Promise<HookOut> {
  let enabled: boolean | null = null;
  let pollIntervalSecs = 3600;
  try {
    const raw = JSON.parse(
      await readFile(join(home, `hooks/definitions/${def.id}.json`), "utf8"),
    ) as Record<string, unknown>;
    if (typeof raw.enabled === "boolean") enabled = raw.enabled;
    if (typeof raw.poll_interval_secs === "number") pollIntervalSecs = raw.poll_interval_secs;
  } catch {
    // Definition unreadable: enabled stays null, page says so honestly.
  }

  let rows: LogRow[] = [];
  try {
    const text = await readFile(join(home, `hooks/logs/${def.id}.jsonl`), "utf8");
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

  return {
    id: def.id,
    kind: def.kind,
    name: def.name,
    enabled,
    pollIntervalSecs,
    triggerDesc: def.triggerDesc,
    scriptPath: def.scriptPath,
    extraPaths: [...def.extraPaths],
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
          : nextFormalAt(def.formalHour, def.formalMinute, lastFormal?.row.started_at_ms ?? 0),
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

async function listManagedFiles(home: string) {
  let memoryText = "";
  try {
    memoryText = await readFile(join(home, "MEMORY.md"), "utf8");
  } catch {
    memoryText = "";
  }
  const { routes, groupOrder } = parseRouting(memoryText);
  const files: Array<FileOut> = [];
  const seen = new Set<string>();

  async function add(rel: string, group: string, scene: string) {
    if (seen.has(rel)) return;
    seen.add(rel);
    const info = await fileInfo(home, rel, group, scene);
    if (info) files.push(info);
  }

  await add("MEMORY.md", "路由索引", "纯路由索引：什么场景打开哪个记忆文件（不放正文）");
  // L0: standing identity/rules injected every chat, plus TOOLS.md and the
  // system base-prompt snapshot (system-generated, may be restored by the
  // runtime, but editable — save backs the original up first).
  for (const rel of [
    "IDENTITY.md", "USER.md", "SOUL.md", "AGENTS.md", "TOOLS.md",
    "workspace/system/system_prompt.md",
  ]) {
    const route = routes.get(rel);
    await add(rel, route?.group ?? "常驻身份与守则（L0，自动注入）", route?.scene ?? rel);
  }

  let topics: string[] = [];
  try {
    topics = (await readdir(join(home, "memory/topics"))).filter((f) => f.endsWith(".md")).sort();
  } catch {
    topics = [];
  }
  for (const name of topics) {
    const rel = `memory/topics/${name}`;
    const route = routes.get(rel);
    await add(rel, route?.group ?? "未路由主题（审计会告警）", route?.scene ?? "未在 MEMORY.md 路由中出现");
  }

  // Routed files outside topics/L0 (people INDEX, groups INDEX, ...).
  for (const [rel, route] of routes) {
    await add(rel, route.group, route.scene);
  }

  let people: string[] = [];
  try {
    people = (await readdir(join(home, "memory/people"))).filter((f) => f.endsWith(".md")).sort();
  } catch {
    people = [];
  }
  for (const name of people) {
    if (name === "INDEX.md") continue;
    await add(`memory/people/${name}`, "人物页", "已联系人物（一人一页）");
  }

  let daily: string[] = [];
  try {
    daily = (await readdir(join(home, "memory")))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse();
  } catch {
    daily = [];
  }
  for (const name of daily) {
    await add(`memory/${name}`, "每日流水", "当天事件与来源");
  }

  // Extra inventory categories — mirror of EXTRA_CATEGORIES in
  // tools/collect_memory_snapshot.py. Each kind gets its own category;
  // everything is editable, secrets are never listed.
  async function walkMd(relDir: string): Promise<string[]> {
    const out: string[] = [];
    async function rec(dir: string) {
      let entries;
      try {
        entries = await readdir(join(home, dir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) await rec(rel);
        else if (e.isFile() && e.name.endsWith(".md")) out.push(rel);
      }
    }
    await rec(relDir);
    return out.sort();
  }
  async function subFiles(
    relDir: string,
    names: string[],
  ): Promise<string[]> {
    let subs: string[] = [];
    try {
      subs = (await readdir(join(home, relDir), { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
    return subs.flatMap((sub) => names.map((n) => `${relDir}/${sub}/${n}`));
  }
  async function dirFiles(
    relDir: string,
    keep: (name: string) => boolean,
  ): Promise<string[]> {
    try {
      return (await readdir(join(home, relDir)))
        .filter(keep)
        .sort()
        .map((n) => `${relDir}/${n}`);
    } catch {
      return [];
    }
  }

  const extraCategories: Array<{
    group: string;
    scene: string;
    rels: string[];
  }> = [
    {
      group: "常驻偏好与心跳",
      scene: "心跳检查清单 / 主动消息偏好（常驻文件）",
      rels: ["HEARTBEAT.md", "PROACTIVE_PREFERENCES.md"],
    },
    {
      group: "系统文档",
      scene: "Muse 系统文档（运行时可能覆盖，修改前自动备份）",
      rels: [...(await walkMd("docs")), "assets/onboarding_tour/memory_import.md"],
    },
    {
      group: "对齐综合与证据",
      scene: "dreams 对齐综合与证据（后台生成，可能被覆盖，修改前自动备份）",
      rels: await walkMd("dreams"),
    },
    {
      group: "自我改进笔记",
      scene: "后台自我改进笔记（可能被后台任务覆盖，修改前自动备份）",
      rels: await subFiles("workspace/self_improvement", ["NOTES.md"]),
    },
    {
      group: "自定义技能",
      scene: "自定义技能定义（程序性记忆，修改前自动备份）",
      rels: await subFiles("workspace/custom-skills", ["SKILL.md", "skill.yaml"]),
    },
    {
      group: "目标定义",
      scene: "目标 GOAL.md（修改前自动备份）",
      rels: await subFiles("workspace/goals", ["GOAL.md"]),
    },
    {
      group: "钩子定义与状态",
      scene: "记忆钩子定义/日志/状态（运行时可能覆盖，修改前自动备份）",
      rels: [
        "hooks/definitions/side-chat-memory-daily-cleanup.json",
        "hooks/definitions/memory-architecture-audit.json",
        "hooks/definitions/memory-pending-push-watch.json",
        "hooks/definitions/memory-snapshot-daily.json",
        "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
        "hooks/logs/memory-architecture-audit.jsonl",
        "hooks/logs/memory-pending-push-watch.jsonl",
        "hooks/logs/memory-snapshot-daily.jsonl",
        "hooks/state/baseline-hashes.txt",
        "hooks/state/candidates.json",
        "hooks/state/last-scan-date",
        "workspace/memory-tools/pending-push.json",
      ],
    },
    {
      group: "定时任务定义（记忆相关）",
      scene: "记忆相关定时任务定义（调度器可能覆盖，修改前自动备份）",
      rels: [
        ...(await dirFiles(
          "workspace/cron.d/minutely",
          (n) =>
            (n.startsWith("heartbeat") || n.startsWith("memory-pending-push-check")) &&
            n.endsWith(".md"),
        )),
        ...(await dirFiles(
          "workspace/cron.d/daily",
          (n) => n.startsWith("memory-manager-") && n.endsWith(".md"),
        )),
      ],
    },
    {
      group: "Hermes 记忆",
      scene:
        "Hermes 自己的记忆文件（VM 上另一套独立 agent，非 Muse 记忆层；没有 Hermes 的 VM 无此分类。可能被 Hermes 覆盖，修改前自动备份）",
      rels: [
        ".hermes/memories/MEMORY.md",
        ".hermes/memories/USER.md",
        ".hermes/SOUL.md",
        ...(await dirFiles(".hermes/pending/memory", (n) => n.endsWith(".json"))),
      ],
    },
    {
      group: "配置与状态",
      scene: "运行配置与状态（运行时可能覆盖，修改前自动备份）",
      rels: [
        "config/skills.yaml",
        "config/home.yaml",
        "config/workspace-state.json",
        "user/voice_lifecycle.json",
      ],
    },
    {
      group: "遗留草稿",
      scene: "遗留的 MEMORY 草稿（修改前自动备份）",
      rels: [".MEMORY.md.new"],
    },
    {
      group: "记忆方案与采集工具",
      scene: "记忆方案文档与快照采集脚本（修改前自动备份）",
      rels: [
        "workspace/your_files/memory-system-reuse-guide.md",
        "workspace/ts-spaces/memory-manager/tools/collect_memory_snapshot.py",
      ],
    },
    {
      group: "脚本与守卫",
      scene: "记忆清理/审计脚本与守卫（可编辑；改坏会影响定时清理与审计，修改前自动备份）",
      rels: SCRIPT_EXTRA,
    },
  ];
  for (const cat of extraCategories) {
    for (const rel of [...new Set(cat.rels)].sort()) {
      await add(rel, cat.group, cat.scene);
    }
  }

  const order = [
    "路由索引", ...groupOrder, "人物页", "每日流水", "未路由主题（审计会告警）",
    ...extraCategories.map((c) => c.group),
  ];
  const presentGroups = order.filter((g) => files.some((f) => f.group === g));
  for (const f of files) {
    if (!presentGroups.includes(f.group)) presentGroups.push(f.group);
  }
  files.sort((a, b) => presentGroups.indexOf(a.group) - presentGroups.indexOf(b.group));

  return {
    files,
    groupOrder: presentGroups,
    memoryChars: memoryText.length,
    topicCount: topics.length,
    dailyCount: daily.length,
    peopleCount: people.filter((n) => n !== "INDEX.md").length,
  };
}

export const handlers = definePrivilegedHandlers(Contracts, {
  readMemoryState: async () => {
    const home = await resolveHome();
    try {
      const listed = await listManagedFiles(home);
      const [audit, hooks, backups] = await Promise.all([
        runAudit(home),
        Promise.all(HOOKS.map((h) => readHook(home, h))),
        listBackups(home, listed.files.map((f) => f.path)),
      ]);
      return {
        ...listed,
        auditOk: audit.ok,
        auditOutput: audit.output,
        auditWarnings: audit.warnings,
        hooks,
        backups,
        backupDir: BACKUP_DIR_DISPLAY,
        readAt: fmtShanghai(Date.now()),
        error:
          listed.memoryChars === 0
            ? "读不到 ~/MEMORY.md，本机记忆文件不可见（可能不在用户环境打开）。"
            : "",
      };
    } catch (e) {
      return {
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
        backupDir: BACKUP_DIR_DISPLAY,
        readAt: fmtShanghai(Date.now()),
        error: `读不到本机记忆文件：${e instanceof Error ? e.message : String(e)}`,
      };
    }
  },

  readMemoryFile: async ({ path }) => {
    const home = await resolveHome();
    const rel = path.replace(/^~\//, "");
    if (!isInventoried(rel)) {
      return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, error: "这个路径不在记忆管理范围内，不能打开。" };
    }
    try {
      const abs = join(home, rel);
      const [raw, s] = await Promise.all([readFile(abs, "utf8"), stat(abs)]);
      const truncated = raw.length > CONTENT_CAP;
      const marker = `\n\n[空间快照截断：全文 ${raw.length} 字，只带入部分内容，此文件不能在空间里编辑，以免保存时丢失其余部分。]\n`;
      return {
        path: `~/${rel}`,
        content: truncated
          ? rel.endsWith(".jsonl")
            ? marker + raw.slice(-CONTENT_CAP)
            : raw.slice(0, CONTENT_CAP) + marker
          : raw,
        sizeBytes: s.size,
        modifiedAt: fmtShanghai(s.mtimeMs),
        readonly: false,
        error: "",
      };
    } catch (e) {
      return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: false, error: `打开失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  writeMemoryFile: async ({ path, content }) => {
    const home = await resolveHome();
    const rel = path.replace(/^~\//, "");
    const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
    if (!isInventoried(rel)) {
      return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", error: "这个路径不在可编辑的记忆文件范围内。" };
    }
    try {
      const abs = join(home, rel);
      const backupDir = join(home, BACKUP_DIR_REL);
      await mkdir(backupDir, { recursive: true });
      // <原文件相对路径，/ 编码为 __>.<YYYYMMDD-HHMMSS>.pre-edit.bak — the
      // space parses this back to the exact source file for 记忆备份/restore,
      // so same-named files (NOTES.md/SKILL.md/GOAL.md) stay distinguishable.
      const stamp = new Date()
        .toLocaleString("sv-SE", { timeZone: "UTC", hour12: false })
        .replace(/[-: ]/g, "")
        .replace(/^(\d{8})(\d{6})$/, "$1-$2");
      const backupName = `${rel.replaceAll("/", "__")}.${stamp}.pre-edit.bak`;
      let backup = noBackup;
      try {
        const old = await readFile(abs, "utf8");
        await writeFile(join(backupDir, backupName), old, "utf8");
        const bs = await stat(join(backupDir, backupName));
        backup = {
          backupPath: `~/workspace/memory-tools/backups/${backupName}`,
          backupName,
          backupSizeBytes: bs.size,
          backupModifiedAt: fmtShanghai(bs.mtimeMs),
        };
      } catch {
        backup = noBackup;
      }
      await writeFile(abs, content, "utf8");
      const s = await stat(abs);
      return { ok: true, ...backup, sizeBytes: s.size, modifiedAt: fmtShanghai(s.mtimeMs), error: "" };
    } catch (e) {
      return { ok: false, ...noBackup, sizeBytes: 0, modifiedAt: "", error: `保存失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  deleteMemoryFile: async ({ path }) => {
    const home = await resolveHome();
    const rel = path.replace(/^~\//, "");
    const noBackup = { backupPath: "", backupName: "", backupSizeBytes: 0, backupModifiedAt: "" };
    if (!isInventoried(rel)) {
      return { ok: false, ...noBackup, error: "这个路径不在记忆管理范围内，未删除。" };
    }
    try {
      const abs = join(home, rel);
      const s = await stat(abs);
      if (!s.isFile()) {
        return { ok: false, ...noBackup, error: "目标不是文件，未删除。" };
      }
      // Backup first; a failed backup aborts the delete (never lose
      // the only copy). Same naming as edits so 记忆备份 can restore.
      const backupDir = join(home, BACKUP_DIR_REL);
      await mkdir(backupDir, { recursive: true });
      const stamp = new Date()
        .toLocaleString("sv-SE", { timeZone: "UTC", hour12: false })
        .replace(/[-: ]/g, "")
        .replace(/^(\d{8})(\d{6})$/, "$1-$2");
      const backupName = `${rel.replaceAll("/", "__")}.${stamp}.pre-edit.bak`;
      const original = await readFile(abs);
      await writeFile(join(backupDir, backupName), original);
      const bs = await stat(join(backupDir, backupName));
      if (bs.size !== original.length) {
        return { ok: false, ...noBackup, error: "备份写入不完整，已中止删除，原文件未动。" };
      }
      await unlink(abs);
      // Readback verification: the file must really be gone.
      let gone = false;
      try {
        await access(abs);
      } catch {
        gone = true;
      }
      if (!gone) {
        return {
          ok: false,
          backupPath: `~/workspace/memory-tools/backups/${backupName}`,
          backupName,
          backupSizeBytes: bs.size,
          backupModifiedAt: fmtShanghai(bs.mtimeMs),
          error: "删除后回读发现文件仍在，删除未生效（备份已生成）。",
        };
      }
      return {
        ok: true,
        backupPath: `~/workspace/memory-tools/backups/${backupName}`,
        backupName,
        backupSizeBytes: bs.size,
        backupModifiedAt: fmtShanghai(bs.mtimeMs),
        error: "",
      };
    } catch (e) {
      return { ok: false, ...noBackup, error: `删除失败，原文件未动：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  readImageFile: async ({ path }) => {
    // Same privileged channel as readMemoryFile, but read the bytes
    // directly (no fs.stat on a guessed home path): the privileged
    // runtime's homedir may be a sandbox copy without workspace/, so
    // try every home candidate and take the first that yields bytes.
    // Errors only ever name the ~/… path, never an absolute path.
    let rel = path.trim().replace(/^[`'"]+|[`'"]+$/g, "").replace(/:\d+$/, "");
    if (rel.startsWith("your_files/")) rel = `workspace/${rel}`;
    rel = rel.replace(/^~\//, "").replace(/^\/+/, "");
    const displayPath = `~/${rel}`;
    const fail = (error: string) => ({ path: displayPath, mimeType: "", dataBase64: "", sizeBytes: 0, error });
    // Only the user's own image output/media folders; no traversal.
    const allowed =
      !rel.includes("..") &&
      /^(workspace\/your_files|workspace\/user|user\/media_library\/image)\/.+\.(jpe?g|png|gif|webp)$/i.test(rel);
    if (!allowed) {
      return fail("这个图片路径不在可预览范围内（只支持 ~/workspace/your_files/、~/workspace/user/、~/user/media_library/image/ 下的 jpg/png/gif/webp）。");
    }
    const ext = (rel.split(".").pop() ?? "").toLowerCase();
    const mimeType =
      ext === "jpg" || ext === "jpeg"
        ? "image/jpeg"
        : ext === "png"
          ? "image/png"
          : ext === "gif"
            ? "image/gif"
            : "image/webp";
    for (const home of homeCandidates()) {
      let handle;
      try {
        handle = await open(join(home, rel), "r");
        const s = await handle.stat();
        if (!s.isFile()) continue;
        if (s.size > 10 * 1024 * 1024) {
          return fail(`图片太大（${(s.size / 1024 / 1024).toFixed(1)} MB），空间内预览上限 10 MB。`);
        }
        const bytes = await handle.readFile();
        return {
          path: displayPath,
          mimeType,
          dataBase64: bytes.toString("base64"),
          sizeBytes: bytes.length,
          error: "",
        };
      } catch {
        // Wrong home candidate / unreadable there: try the next one.
      } finally {
        await handle?.close().catch(() => undefined);
      }
    }
    return fail(`图片文件读不到（${displayPath}）：文件可能已移动，或当前环境无权读取。`);
  },
  readBackupFile: async ({ name }) => {
    const home = await resolveHome();
    if (!isBackupName(name)) {
      return { name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", error: "备份文件名不合法。" };
    }
    try {
      const abs = join(home, BACKUP_DIR_REL, name);
      const [content, s, listed] = await Promise.all([
        readFile(abs, "utf8"),
        stat(abs),
        listManagedFiles(home),
      ]);
      return {
        name,
        content: content.slice(0, 1_000_000),
        sizeBytes: s.size,
        modifiedAt: fmtShanghai(s.mtimeMs),
        sourcePath: matchSourcePath(
          guessSourceName(name),
          listed.files.map((f) => f.path),
        ),
        error: "",
      };
    } catch (e) {
      return { name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "", error: `打开备份失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  deleteBackupFiles: async ({ names, all }) => {
    const home = await resolveHome();
    try {
      const targets = all
        ? (await readdir(join(home, BACKUP_DIR_REL))).filter(isBackupName)
        : names.filter(isBackupName);
      const deleted: string[] = [];
      const failed: string[] = [];
      for (const name of targets) {
        try {
          const abs = join(home, BACKUP_DIR_REL, name);
          const s = await stat(abs);
          if (!s.isFile()) {
            failed.push(name);
            continue;
          }
          await unlink(abs);
          deleted.push(name);
        } catch {
          failed.push(name);
        }
      }
      return { ok: true, deleted, failed, error: "" };
    } catch (e) {
      return { ok: false, deleted: [], failed: [], error: `删除备份失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  writePendingMirror: async ({ count, ids }) => {
    const home = await resolveHome();
    try {
      const dir = join(home, "workspace/memory-tools");
      await mkdir(dir, { recursive: true });
      const target = join(dir, "pending-push.json");
      const tmp = join(dir, `.pending-push.json.tmp-${process.pid}`);
      // Count + ids + timestamp only — never conclusion text. The
      // timestamp lets the watch hook detect a stale/corrupt mirror
      // and wake the main agent once to re-sync (self-heal).
      await writeFile(
        tmp,
        `${JSON.stringify({ count, ids, updatedAt: new Date().toISOString() })}\n`,
        "utf8",
      );
      await rename(tmp, target);
      return { ok: true, error: "" };
    } catch (e) {
      return { ok: false, error: `待推送镜像写入失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },


  readCollectedSnapshot: async ({ sinceCapturedAt, knownHashes, knownBackups }) => {
    const empty = {
      ok: false, unchanged: false, capturedAt: "", groupOrder: [] as string[],
      memoryChars: 0, topicCount: 0, dailyCount: 0, peopleCount: 0,
      auditOk: null as boolean | null, auditOutput: "", auditWarnings: [] as string[],
      hooks: [] as Array<{
        id: string; kind: "daily" | "push"; name: string;
        enabled: boolean | null; pollIntervalSecs: number; triggerDesc: string;
        scriptPath: string; extraPaths: string[]; lastPollAt: string;
        lastFormalAt: string; lastFormalResult: string; nextFormalAt: string;
        records: Array<{ at: string; label: string; result: string; dryRun: boolean }>;
      }>,
      files: [] as Array<{
        path: string; group: string; scene: string; sizeBytes: number;
        chars: number; modifiedAt: string; readonly: boolean;
        truncated: boolean; contentHash: string; content: string; changed: boolean;
      }>,
      backups: [] as Array<{
        name: string; sizeBytes: number; modifiedAt: string;
        sourcePath: string; truncated: boolean; content: string; changed: boolean;
      }>,
      backupDir: BACKUP_DIR_DISPLAY, error: "",
    };
    const home = await resolveHome();
    let raw: string;
    try {
      raw = await readFile(join(home, "workspace/memory-tools/memory-snapshot.json"), "utf8");
    } catch (e) {
      return { ...empty, error: `读不到每日脚本采集的快照文件：${e instanceof Error ? e.message : String(e)}` };
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { ...empty, error: "每日脚本采集的快照文件不是合法 JSON，已拒绝导入。" };
    }
    const capturedAt = typeof data.capturedAt === "string" ? data.capturedAt : "";
    const filesIn = Array.isArray(data.files) ? data.files : [];
    if (!capturedAt || filesIn.length === 0 || typeof data.memoryChars !== "number" || data.memoryChars <= 0) {
      return { ...empty, error: "每日脚本采集的快照为空或不完整，已拒绝导入。" };
    }
    // Same or older capture than the server already stores: transfer nothing.
    if (sinceCapturedAt && capturedAt <= sinceCapturedAt) {
      return { ...empty, ok: true, unchanged: true, capturedAt };
    }
    const known = new Map(knownHashes.map((k) => [k.path, k.hash]));
    const knownBackupSet = new Set(knownBackups);
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const files = filesIn.flatMap((f) => {
      if (!f || typeof f !== "object") return [];
      const r = f as Record<string, unknown>;
      const path = str(r.path);
      if (!path) return [];
      const contentHash = str(r.contentHash);
      const changed = !contentHash || known.get(path) !== contentHash;
      return [{
        path, group: str(r.group), scene: str(r.scene),
        sizeBytes: num(r.sizeBytes), chars: num(r.chars),
        modifiedAt: str(r.modifiedAt), readonly: r.readonly === true,
        truncated: r.truncated === true, contentHash,
        // Incremental: unchanged files carry no content across the channel.
        content: changed ? str(r.content) : "",
        changed,
      }];
    });
    const backupsIn = Array.isArray(data.backups) ? data.backups : [];
    const backups = backupsIn.flatMap((b) => {
      if (!b || typeof b !== "object") return [];
      const r = b as Record<string, unknown>;
      const name = str(r.name);
      if (!name) return [];
      const changed = !knownBackupSet.has(name);
      return [{
        name, sizeBytes: num(r.sizeBytes), modifiedAt: str(r.modifiedAt),
        sourcePath: str(r.sourcePath), truncated: r.truncated === true,
        content: changed ? str(r.content) : "",
        changed,
      }];
    });
    const hooksIn = Array.isArray(data.hooks) ? data.hooks : [];
    const hooks = hooksIn.flatMap((h) => {
      if (!h || typeof h !== "object") return [];
      const r = h as Record<string, unknown>;
      const recordsIn = Array.isArray(r.records) ? r.records : [];
      return [{
        id: str(r.id),
        kind: (r.kind === "push" ? "push" : "daily") as "daily" | "push",
        name: str(r.name),
        enabled: typeof r.enabled === "boolean" ? r.enabled : null,
        pollIntervalSecs: num(r.pollIntervalSecs) || 3600,
        triggerDesc: str(r.triggerDesc), scriptPath: str(r.scriptPath),
        extraPaths: Array.isArray(r.extraPaths) ? r.extraPaths.map(str) : [],
        lastPollAt: str(r.lastPollAt), lastFormalAt: str(r.lastFormalAt),
        lastFormalResult: str(r.lastFormalResult), nextFormalAt: str(r.nextFormalAt),
        records: recordsIn.flatMap((rec) => {
          if (!rec || typeof rec !== "object") return [];
          const q = rec as Record<string, unknown>;
          return [{ at: str(q.at), label: str(q.label), result: str(q.result), dryRun: q.dryRun === true }];
        }),
      }];
    });
    return {
      ok: true, unchanged: false, capturedAt,
      groupOrder: Array.isArray(data.groupOrder) ? data.groupOrder.map(str) : [],
      memoryChars: num(data.memoryChars), topicCount: num(data.topicCount),
      dailyCount: num(data.dailyCount), peopleCount: num(data.peopleCount),
      auditOk: typeof data.auditOk === "boolean" ? data.auditOk : null,
      auditOutput: str(data.auditOutput),
      auditWarnings: Array.isArray(data.auditWarnings) ? data.auditWarnings.map(str) : [],
      hooks, files, backups,
      backupDir: str(data.backupDir) || BACKUP_DIR_DISPLAY,
      error: "",
    };
  },

  writeRestrictionWhitelist: async ({ entries }) => {
    const home = await resolveHome();
    try {
      const dir = join(home, "workspace/memory-tools");
      await mkdir(dir, { recursive: true });
      const target = join(dir, "restriction-whitelist.json");
      const tmp = join(dir, `.restriction-whitelist.json.tmp-${process.pid}`);
      const payload = {
        version: 1,
        source: "memory-manager restriction whitelist (user-confirmed in UI)",
        updatedAt: new Date().toISOString(),
        count: entries.length,
        hashes: entries.map((e) => e.hash),
        entries,
      };
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmp, target);
      // Readback verification: valid JSON, count/hashes/entries agree
      // with what was written. A mismatch is reported, never hidden.
      const back = JSON.parse(await readFile(target, "utf8")) as {
        count?: unknown;
        hashes?: unknown;
        entries?: unknown;
      };
      const hashes = Array.isArray(back.hashes) ? back.hashes : [];
      const backEntries = Array.isArray(back.entries) ? back.entries : [];
      const verified =
        back.count === entries.length &&
        hashes.length === entries.length &&
        backEntries.length === entries.length &&
        entries.every((e, i) => hashes[i] === e.hash);
      if (!verified) {
        return { ok: false, error: "白名单文件回读验证不一致。", count: entries.length };
      }
      return { ok: true, error: "", count: entries.length };
    } catch (e) {
      return {
        ok: false,
        error: `白名单文件直写失败：${e instanceof Error ? e.message : String(e)}`,
        count: entries.length,
      };
    }
  },

  setHookEnabled: async ({ hookId, enabled }) => {
    const home = await resolveHome();
    try {
      const target = join(home, `hooks/definitions/${hookId}.json`);
      const raw = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
      if (raw.id !== hookId) {
        return { ok: false, enabled: null, error: `钩子定义 id 不匹配（${String(raw.id)}），未改动。` };
      }
      raw.enabled = enabled;
      raw.updated_at_ms = Date.now();
      const tmp = join(home, `hooks/definitions/.${hookId}.json.tmp-${process.pid}`);
      await writeFile(tmp, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      await rename(tmp, target);
      const back = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
      if (back.enabled !== enabled) {
        return { ok: false, enabled: typeof back.enabled === "boolean" ? back.enabled : null, error: "钩子定义回读验证不一致。" };
      }
      return { ok: true, enabled, error: "" };
    } catch (e) {
      return { ok: false, enabled: null, error: `钩子启停直写失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },

  deleteRestrictionLines: async ({ items }) => {
    const home = await resolveHome();
    const byPath = new Map<string, typeof items>();
    for (const it of items) {
      const list = byPath.get(it.path);
      if (list) list.push(it);
      else byPath.set(it.path, [it]);
    }
    const files: Array<{ path: string; deleted: number; notFound: number; backupPath: string; error: string }> = [];
    let deletedTotal = 0;
    let notFoundTotal = 0;
    for (const [path, fileItems] of byPath) {
      const rel = path.replace(/^~\//, "");
      if (!isInventoried(rel)) {
        files.push({ path, deleted: 0, notFound: fileItems.length, backupPath: "", error: "不在记忆管理范围内，未删除。" });
        notFoundTotal += fileItems.length;
        continue;
      }
      try {
        const abs = join(home, rel);
        const original = await readFile(abs, "utf8");
        const lines = original.split("\n");
        const removeIdx = new Set<number>();
        let deleted = 0;
        let notFound = 0;
        for (const it of fileItems) {
          // Exact trimmed-text match (scan text is trim+slice(2000));
          // repeats resolve to the occurrence nearest the scanned line.
          let best = -1;
          let bestDist = Number.POSITIVE_INFINITY;
          for (let i = 0; i < lines.length; i++) {
            if (removeIdx.has(i)) continue;
            const line = lines[i] ?? "";
            if (line.trim().slice(0, 2000) !== it.text) continue;
            const dist = Math.abs(i + 1 - it.line);
            if (dist < bestDist) {
              bestDist = dist;
              best = i;
            }
          }
          if (best < 0) {
            notFound += 1;
            continue;
          }
          removeIdx.add(best);
          deleted += 1;
          // Conservative subordinate lines only: indented
          // quote/claim/source continuations directly below.
          for (let j = best + 1; j < lines.length; j++) {
            const sub = lines[j] ?? "";
            if (/^\s+(quote|claim|sources?|原文|来源)\s*[:：]/i.test(sub)) removeIdx.add(j);
            else break;
          }
        }
        if (deleted === 0) {
          files.push({ path, deleted: 0, notFound, backupPath: "", error: "" });
          notFoundTotal += notFound;
          continue;
        }
        const backupDir = join(home, BACKUP_DIR_REL);
        await mkdir(backupDir, { recursive: true });
        const stamp = new Date()
          .toLocaleString("sv-SE", { timeZone: "UTC", hour12: false })
          .replace(/[-: ]/g, "")
          .replace(/^(\d{8})(\d{6})$/, "$1-$2");
        const backupName = `${rel.replaceAll("/", "__")}.${stamp}.pre-edit.bak`;
        await writeFile(join(backupDir, backupName), original, "utf8");
        const kept = lines.filter((_, i) => !removeIdx.has(i));
        const tmp = `${abs}.tmp-${process.pid}`;
        await writeFile(tmp, kept.join("\n"), "utf8");
        await rename(tmp, abs);
        // Readback verification: each deleted text's occurrence count
        // must drop by exactly the number deleted for that text.
        const back = await readFile(abs, "utf8");
        const countOf = (text: string, target: string) =>
          text.split("\n").filter((l) => l.trim().slice(0, 2000) === target).length;
        const perText = new Map<string, number>();
        for (const it of fileItems) perText.set(it.text, (perText.get(it.text) ?? 0) + 1);
        let verified = true;
        for (const [text, wanted] of perText) {
          const gone = countOf(original, text) - countOf(back, text);
          if (gone < 0 || gone > wanted) verified = false;
        }
        files.push({
          path,
          deleted,
          notFound,
          backupPath: `~/workspace/memory-tools/backups/${backupName}`,
          error: verified ? "" : "回读验证异常：删除后原文计数不符合预期，请查看备份核对。",
        });
        deletedTotal += deleted;
        notFoundTotal += notFound;
      } catch (e) {
        files.push({ path, deleted: 0, notFound: fileItems.length, backupPath: "", error: `删除失败：${e instanceof Error ? e.message : String(e)}` });
        notFoundTotal += fileItems.length;
      }
    }
    const audit = deletedTotal > 0 ? await runAudit(home) : { ok: null, output: "", warnings: [] as string[] };
    const anyError = files.some((f) => f.error);
    return {
      ok: deletedTotal > 0 || !anyError,
      deleted: deletedTotal,
      notFound: notFoundTotal,
      files,
      auditOk: audit.ok,
      auditWarnings: audit.warnings,
      error: anyError && deletedTotal === 0 ? "未能删除任何条目，详见各文件结果。" : "",
    };
  },

  searchMemoryFiles: async ({ keyword }) => {
    const home = await resolveHome();
    try {
      const { files } = await listManagedFiles(home);
      const needle = keyword.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      let total = 0;
      for (const f of files) {
        const rel = f.path.replace(/^~\//, "");
        let text = "";
        try {
          text = await readFile(join(home, rel), "utf8");
        } catch {
          continue;
        }
        const lines = text.split("\n");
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
    } catch (e) {
      return { hits: [], total: 0, error: `检索失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },
});
