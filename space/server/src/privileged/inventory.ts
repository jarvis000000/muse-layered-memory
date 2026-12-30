// privileged/inventory.ts — moved verbatim from privileged.ts (move-only refactor, stage 2).
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SCRIPT_EXTRA, guessSourceName, isAllowedBackupName, isEvidenceLogName, isInventoried, isReadonlyScriptPath, type EffectiveScopeEntry } from "../pathPolicy";
import { codePointLength } from "../serverLogic";
import { CONTENT_CAP, FILE_HASH_CAP_BYTES, fmtShanghai, matchSourcePath, readBoundedText, realpathWithin, streamHash } from "./fs";

type FileOut = {
  path: string; group: string; scene: string; sizeBytes: number;
  chars: number; modifiedAt: string; readonly: boolean; truncated: boolean;
  contentHash: string;
};

/* ---------------- 记忆备份：~/workspace/memory-tools/backups/ ----------------
   Every page edit / organize / modify backs the original file up here
   first. Retention is opt-in (default off, report-only; owner enables via
   retention-config.json, daily script hook): when enabled, per
   source keep newest 5, delete >30 days, never the newest copy.
   Backup names carry the original relative path ("/" encoded as "__",
   so same-named files like NOTES.md/SKILL.md/GOAL.md stay
   distinguishable) + UTC timestamp with a microsecond/random suffix
   (same-second backups cannot overwrite each other) + kind:
     memory__topics__example.md.20261226-031500-123456.pre-edit.bak
   Older second-precision and page-edit names still parse (see
   guessSourceName in pathPolicy.ts). Names may contain Unicode. */

export const BACKUP_DIR_REL = "workspace/memory-tools/backups";

export const BACKUP_DIR_DISPLAY = `~/${BACKUP_DIR_REL}/`;

type BackupOut = {
  name: string; sizeBytes: number; modifiedAt: string; sourcePath: string;
  contentHash: string;
};

export async function listBackups(home: string, managedPaths: string[]): Promise<BackupOut[]> {
  let names: string[] = [];
  try {
    names = await readdir(join(home, BACKUP_DIR_REL));
  } catch {
    return [];
  }
  const entries: Array<BackupOut & { mtimeMs: number }> = [];
  for (const name of names) {
    if (!isAllowedBackupName(name)) continue;
    try {
      const abs = join(home, BACKUP_DIR_REL, name);
      const s = await lstat(abs);
      // A symlinked backup could point anywhere; never list/follow it.
      if (!s.isFile() || s.isSymbolicLink() || s.nlink > 1) continue;
      if (!(await realpathWithin(home, abs, BACKUP_DIR_REL))) continue;
      entries.push({
        name,
        sizeBytes: s.size,
        modifiedAt: fmtShanghai(s.mtimeMs),
        sourcePath: matchSourcePath(guessSourceName(name), managedPaths),
        contentHash: await streamHash(abs),
        mtimeMs: s.mtimeMs,
      });
    } catch {
      // Vanished between readdir and stat; skip it.
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.map(({ mtimeMs: _mtimeMs, ...rest }) => rest);
}

export async function inventoriedMeta(
  home: string,
  rel: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): Promise<{ size: number; mtimeMs: number; chars: number; contentHash: string; hardlink: boolean } | null> {
  const abs = join(home, rel);
  const realRel = await realpathWithin(home, abs);
  if (!realRel || (realRel !== rel && !isInventoried(realRel, scopeEntries)))
    return null;
  let handle;
  try {
    handle = await open(
      abs,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const st = await handle.stat();
    if (!st.isFile()) return null;
    if (st.nlink > 1) {
      return { size: st.size, mtimeMs: st.mtimeMs, chars: 0, contentHash: "", hardlink: true };
    }
    const hash = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let chars = 0;
    let pos = 0;
    const buf = Buffer.alloc(262144);
    const cap = Math.min(st.size, FILE_HASH_CAP_BYTES);
    while (pos < cap) {
      const { bytesRead } = await handle.read(
        buf, 0, Math.min(buf.length, cap - pos), pos,
      );
      if (!bytesRead) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      hash.update(chunk);
      chars += codePointLength(decoder.decode(chunk, { stream: true }));
    }
    if (st.size > FILE_HASH_CAP_BYTES) {
      hash.update(`\0oversize\0${st.size}`);
      chars = st.size;
    } else {
      chars += codePointLength(decoder.decode());
    }
    return { size: st.size, mtimeMs: st.mtimeMs, chars, contentHash: hash.digest("hex"), hardlink: false };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Streaming line search over an inventoried file (bounded
    chunks, capped line carry): returns matching line numbers +
    snippets and the total match count without loading the file. */
export async function searchInventoried(
  home: string,
  rel: string,
  needle: string,
  scopeEntries: readonly EffectiveScopeEntry[],
  maxHits: number,
): Promise<{ hits: Array<{ line: number; snippet: string }>; total: number }> {
  const abs = join(home, rel);
  const realRel = await realpathWithin(home, abs);
  if (!realRel || (realRel !== rel && !isInventoried(realRel, scopeEntries)))
    return { hits: [], total: 0 };
  let handle;
  const hits: Array<{ line: number; snippet: string }> = [];
  let total = 0;
  try {
    handle = await open(
      abs,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const st = await handle.stat();
    // Hardlink: never search (the other name may be a secret
    // path). Scan is byte-capped like the hash cap.
    if (!st.isFile() || st.nlink > 1) return { hits, total };
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const buf = Buffer.alloc(262144);
    let carry = "";
    let lineNo = 0;
    let pos = 0;
    const scanLine = (line: string) => {
      lineNo += 1;
      if (line.toLowerCase().includes(needle)) {
        total += 1;
        if (hits.length < maxHits)
          hits.push({ line: lineNo, snippet: line.trim().slice(0, 180) });
      }
    };
    while (pos < FILE_HASH_CAP_BYTES) {
      const { bytesRead } = await handle.read(
        buf, 0, Math.min(buf.length, FILE_HASH_CAP_BYTES - pos), pos,
      );
      if (!bytesRead) break;
      pos += bytesRead;
      carry += decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      let idx: number;
      while ((idx = carry.indexOf("\n")) >= 0) {
        scanLine(carry.slice(0, idx));
        carry = carry.slice(idx + 1);
      }
      // A single line longer than 1M chars: scan what we have as
      // one line rather than growing carry without bound.
      if (carry.length > 1_000_000) {
        scanLine(carry);
        carry = "";
      }
    }
    carry += decoder.decode();
    if (carry) scanLine(carry);
    return { hits, total };
  } catch {
    return { hits, total };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read an inventoried file only if its real path is still inside the
    home and still inventoried (or exactly the named path, for listed
    files whose names fall outside the pattern inventory). */
async function readInventoriedText(
  home: string,
  rel: string,
  scopeEntries?: readonly EffectiveScopeEntry[],
): Promise<string | null> {
  const abs = join(home, rel);
  const realRel = await realpathWithin(home, abs);
  if (!realRel || (realRel !== rel && !isInventoried(realRel, scopeEntries)))
    return null;
  // Bounded head read (4 bytes/char worst case + slack): callers
  // slice to CONTENT_CAP chars; a huge file never loads whole.
  return readBoundedText(abs, CONTENT_CAP * 4 + 1024, {
    nofollow: true,
    singleLink: true,
  });
}

async function fileInfo(
  home: string,
  rel: string,
  group: string,
  scene: string,
  readonly?: boolean,
  scopeEntries?: readonly EffectiveScopeEntry[],
): Promise<FileOut | null> {
  const meta = await inventoriedMeta(home, rel, scopeEntries);
  if (!meta) return null;
  return {
    path: `~/${rel}`,
    group,
    scene,
    sizeBytes: meta.size,
    chars: meta.chars,
    modifiedAt: fmtShanghai(meta.mtimeMs),
    // Execution-class scripts are readonly in the inventory (1.3 A).
    readonly: meta.hardlink || (readonly ?? isReadonlyScriptPath(rel)),
    truncated: meta.hardlink || meta.chars > CONTENT_CAP,
    contentHash: meta.contentHash,
  };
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

export async function listManagedFiles(
  home: string,
  scopeEntries: readonly EffectiveScopeEntry[] = [],
) {
  const memoryText = (await readInventoriedText(home, "MEMORY.md")) ?? "";
  const { routes, groupOrder } = parseRouting(memoryText);
  const files: Array<FileOut> = [];
  const seen = new Set<string>();

  async function add(rel: string, group: string, scene: string) {
    if (seen.has(rel)) return;
    // Inventory contract (shared with collector + apply script):
    // STATIC inventory only — a path routed from MEMORY.md but
    // outside pathPolicy.isInventoried is NOT collected, displayed
    // or writable. Routing alone never expands the inventory;
    // adding a managed location means adding it to the static
    // lists on all three sides.
    if (!isInventoried(rel, scopeEntries)) return;
    seen.add(rel);
    const info = await fileInfo(home, rel, group, scene, undefined, scopeEntries);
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
  // Static-inventory contract: routed paths outside isInventoried are
  // skipped by add() above, exactly like the collector/apply script.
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

  let groups: string[] = [];
  try {
    groups = (await readdir(join(home, "memory/groups"))).filter((f) => f.endsWith(".md")).sort();
  } catch {
    groups = [];
  }
  for (const name of groups) {
    if (name === "INDEX.md") continue;
    await add(`memory/groups/${name}`, "群组页", "群组（一组一页）");
  }

  // 素材详情: collector parity (memory/materials/*.md, INDEX is the
  // routed index and already added above when present).
  let materials: string[] = [];
  try {
    materials = (await readdir(join(home, "memory/materials"))).filter((f) => f.endsWith(".md")).sort();
  } catch {
    materials = [];
  }
  for (const name of materials) {
    if (name === "INDEX.md") continue;
    await add(`memory/materials/${name}`, "素材详情", "提示词素材详情（一材一页）");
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

  let evidence: string[] = [];
  try {
    evidence = (await readdir(join(home, "memory")))
      .filter(isEvidenceLogName)
      .sort()
      .reverse();
  } catch {
    evidence = [];
  }
  for (const name of evidence) {
    await add(
      `memory/${name}`,
      "记忆证据流水",
      "本对话记忆证据流水（脚本写入，只读展示，最新节置顶）",
    );
  }

  // Extra inventory categories — mirror of EXTRA_CATEGORIES in
  // tools/collect_memory_snapshot.py. Each kind gets its own category;
  // scripts are readonly, secrets are never listed.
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
        if (e.name.startsWith(".")) continue;
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) await rec(rel);
        else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(rel);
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
        "hooks/definitions/memory-repo-update-check.json",
        "hooks/logs/side-chat-memory-daily-cleanup.jsonl",
        "hooks/logs/memory-architecture-audit.jsonl",
        "hooks/logs/memory-pending-push-watch.jsonl",
        "hooks/logs/memory-snapshot-daily.jsonl",
        "hooks/logs/memory-repo-update-check.jsonl",
        "hooks/state/side-chat-memory-daily-cleanup-baseline-hashes.txt",
        "hooks/state/candidates.json",
        "hooks/state/side-chat-memory-daily-cleanup-last-scan-date", "hooks/state/memory-architecture-audit-last-scan-date",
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
      scene: "记忆方案文档与快照采集脚本（脚本只读不可编辑）",
      rels: [
        "workspace/your_files/memory-system-reuse-guide.md",
        ...(await subFiles("workspace/ts-spaces", [
          "tools/collect_memory_snapshot.py",
          "tools/backup_retention.py",
          "tools/apply_write_queue.py",
        ])),
      ],
    },
    {
      group: "脚本与守卫",
      scene: "记忆清理/审计脚本与守卫（只读不可编辑；改坏会影响定时清理与审计）",
      rels: SCRIPT_EXTRA,
    },
  ];
  for (const cat of extraCategories) {
    for (const rel of [...new Set(cat.rels)].sort()) {
      await add(rel, cat.group, cat.scene);
    }
  }

  // Custom盘点范围 (owner additions via effective scope): file
  // entries directly, dir entries walked for .md/.MD with hidden
  // segments pruned — same collection rules as the collector.
  // add() re-checks isInventoried(rel, scopeEntries), so anything
  // outside the custom scope still never lists.
  let customCount = 0;
  for (const entry of scopeEntries) {
    if (entry.source !== "custom" || customCount >= 500) continue;
    if (entry.kind === "file") {
      await add(entry.path, "自定义盘点范围", "用户自定义盘点范围（文件）");
      customCount += 1;
    } else if (entry.kind === "dir") {
      for (const rel of await walkMd(entry.path)) {
        if (customCount >= 500) break;
        await add(rel, "自定义盘点范围", "用户自定义盘点范围（目录）");
        customCount += 1;
      }
    }
  }

  const order = [
    "路由索引", ...groupOrder, "人物页", "群组页", "素材详情", "每日流水", "记忆证据流水", "未路由主题（审计会告警）",
    ...extraCategories.map((c) => c.group), "自定义盘点范围",
  ];
  const presentGroups = order.filter((g) => files.some((f) => f.group === g));
  for (const f of files) {
    if (!presentGroups.includes(f.group)) presentGroups.push(f.group);
  }
  files.sort((a, b) => presentGroups.indexOf(a.group) - presentGroups.indexOf(b.group));

  return {
    files,
    groupOrder: presentGroups,
    memoryChars: codePointLength(memoryText),
    topicCount: topics.length,
    dailyCount: daily.length,
    peopleCount: people.filter((n) => n !== "INDEX.md").length,
  };
}

export function parseCollectedHooks(raw: unknown) {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      const hooksIn = Array.isArray(raw) ? raw : [];
      return hooksIn.flatMap((h) => {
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
}
