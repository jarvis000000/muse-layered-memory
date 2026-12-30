// privileged.ts — moved verbatim from privileged.ts (move-only refactor, stage 2).
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { guessSourceName, isAllowedBackupName, isAllowedSnapshotBackup, isReadonlyScriptPath, normalizeManagedPath } from "./pathPolicy";
import { codePointLength, collectedFileTransfer, sliceCodePoints, sliceCodePointsTail, duplicateSnapshotKey, isValidCapturedAt, normalizeSchemeStamp, parseCapturedAtMs } from "./serverLogic";
import { readStampText, runAudit } from "./privileged/audit";
import { CONTENT_CAP, fmtShanghai, homeCandidates, matchSourcePath, readBoundedBytes, realpathWithin, resolveHome } from "./privileged/fs";
import { HOOKS, readHook } from "./privileged/hooks";
import { BACKUP_DIR_DISPLAY, BACKUP_DIR_REL, inventoriedMeta, listBackups, listManagedFiles, parseCollectedHooks, searchInventoried } from "./privileged/inventory";

// Live, zero-AI READ access to the user's memory files and the memory
// hooks on this machine. Paths are whitelist-checked here (pathPolicy.ts
// is the single inventory source); the client can only ever name a file
// in that inventory. This module is read-only: every write that must
// land in the real home goes through the write queue and the mechanical
// apply_write_queue.py script, never through a privileged handler
// (the old write contracts were unused and have been removed).
// Execution-class scripts are listed readonly (owner decision 1.3 A:
// 脚本只读不可编辑); ordinary memory text stays editable via the queue.
// Secrets/credentials are never listed. Keep the inventory in sync with
// tools/collect_memory_snapshot.py. The owner's custom 盘点范围
// additions live in app_state (actions side); the effective scope
// travels with readMemoryState / readMemoryFile /
// readCollectedSnapshot / searchMemoryFiles requests so custom-added
// .md paths list and validate here exactly as in actions (the live
// listing includes custom entries and memory/materials, like the
// collector). Out-of-inventory snapshot entries are filtered and
// counted (droppedEntries), never whole-snapshot rejection.
// removedDefaults never shrink validation (pathPolicy only consults
// custom entries).

export const Contracts = definePrivilegedContracts({
  readMemoryState: {
    request: z.object({
      // Effective inventory scope (actions side); custom entries make
      // the live listing include custom盘点 files + materials parity
      // with the collector. Inline literal (contract extraction).
      scopeEntries: z
        .array(
          z.object({
            path: z.string().max(300),
            kind: z.enum(["file", "dir", "pattern"]),
            source: z.enum(["default", "custom"]),
            label: z.string().max(100),
            readonly: z.boolean(),
          }),
        )
        .max(300)
        .default([]),
    }),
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
      auditDegradedReasons: z.array(z.string()),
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
        contentHash: z.string(),
      })),
      backupDir: z.string(),
      readAt: z.string(),
      error: z.string(),
    }),
  },
  readBackupFile: {
    request: z.object({
      name: z.string().max(255),
      // Effective inventory scope from app_state (actions side) so
      // the backup's sourcePath can resolve against custom-added
      // files too. Inline literal (contract extraction), keep in
      // sync with readMemoryFile below.
      scopeEntries: z
        .array(
          z.object({
            path: z.string().max(300),
            kind: z.enum(["file", "dir", "pattern"]),
            source: z.enum(["default", "custom"]),
            label: z.string().max(100),
            readonly: z.boolean(),
          }),
        )
        .max(300)
        .default([]),
    }),
    response: z.object({
      name: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      sourcePath: z.string(),
      // True when the backup is larger than the 1,000,000-char channel
      // cap and content is only a prefix — restoring from it would
      // destroy the rest, so callers must refuse to restore.
      truncated: z.boolean(),
      error: z.string(),
    }),
  },
  readMemoryFile: {
    request: z.object({
      path: z.string().max(300),
      // Effective inventory scope from app_state (actions side); only
      // source:"custom" .md entries widen validation. Inline (not a
      // shared const) because contract extraction carries only this
      // literal. Keep in sync with readCollectedSnapshot below.
      scopeEntries: z
        .array(
          z.object({
            path: z.string().max(300),
            kind: z.enum(["file", "dir", "pattern"]),
            source: z.enum(["default", "custom"]),
            label: z.string().max(100),
            readonly: z.boolean(),
          }),
        )
        .max(300)
        .default([]),
    }),
    response: z.object({
      path: z.string(),
      content: z.string(),
      sizeBytes: z.number(),
      modifiedAt: z.string(),
      readonly: z.boolean(),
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
  // Incremental import of ~/workspace/memory-tools/memory-snapshot.json
  // (written hourly by the pure-script memory-snapshot-daily hook,
  // zero AI; only backup maintenance runs once daily after 02:20). The server sends the hashes it already stores; only new/changed
  // files (and backups) come back with content, unchanged ones are
  // metadata-only. capturedAt not newer than `sinceCapturedAt` returns
  // unchanged=true with no file payload at all.
  readCollectedSnapshot: {
    request: z.object({
      // Effective inventory scope from app_state (actions side); only
      // source:"custom" .md entries widen validation. Inline (not a
      // shared const) because contract extraction carries only this
      // literal. Keep in sync with readMemoryFile above.
      scopeEntries: z
        .array(
          z.object({
            path: z.string().max(300),
            kind: z.enum(["file", "dir", "pattern"]),
            source: z.enum(["default", "custom"]),
            label: z.string().max(100),
            readonly: z.boolean(),
          }),
        )
        .max(300)
        .default([]),
      sinceCapturedAt: z.string().max(40),
      knownHashes: z.array(z.object({
        path: z.string().max(300),
        hash: z.string().max(80),
        // Stored-copy completeness: a budget-omitted stored file
        // must re-transfer when the collect carries it complete,
        // even though the hash never moved.
        hasContent: z.boolean().default(false),
      })).max(2000),
      // {name,hash,hasContent}: same-name backup rewrites and
      // budget-truncated-then-available backups must re-transfer;
      // name-only known set kept stale/empty content forever.
      knownBackups: z.array(z.object({
        name: z.string().max(255),
        hash: z.string().max(80),
        hasContent: z.boolean(),
      })).max(1000),
    }),
    response: z.object({
      ok: z.boolean(),
      unchanged: z.boolean(),
      capturedAt: z.string(),
      // Content fingerprint embedded by the collector ("" for
      // legacy snapshot files predating it).
      fingerprint: z.string(),
      groupOrder: z.array(z.string()),
      memoryChars: z.number(),
      topicCount: z.number(),
      dailyCount: z.number(),
      peopleCount: z.number(),
      auditOk: z.boolean().nullable(),
      auditOutput: z.string(),
      auditWarnings: z.array(z.string()),
      auditDegradedReasons: z.array(z.string()),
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
        contentHash: z.string(),
        content: z.string(), changed: z.boolean(),
      })),
      backupDir: z.string(),
      // Out-of-inventory entries filtered out instead of rejecting
      // the whole snapshot (e.g. custom盘点 entry just deleted).
      droppedEntries: z.number(),
      error: z.string(),
    }),
  },
  // Local deploy stamp (~/workspace/memory-tools/scheme-version.json),
  // read live so About reflects a main-chat update immediately instead
  // of the stale persisted check state. Normalized like check_update.py
  // (canonical {version:1,commit,deployedAt,source}; legacy SHA-in-
  // version / commitSha shapes accepted). ok=false (missing/invalid/
  // unreadable) never overwrites the persisted state on the actions side.
  readSchemeVersion: {
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      version: z.number(),
      commit: z.string(),
      deployedAt: z.string(),
      source: z.string(),
      repoDir: z.string(),
      error: z.string(),
    }),
  },
  searchMemoryFiles: {
    request: z.object({
      keyword: z.string().min(1).max(100),
      scopeEntries: z
        .array(
          z.object({
            path: z.string().max(300),
            kind: z.enum(["file", "dir", "pattern"]),
            source: z.enum(["default", "custom"]),
            label: z.string().max(100),
            readonly: z.boolean(),
          }),
        )
        .max(300)
        .default([]),
    }),
    response: z.object({
      hits: z.array(
        z.object({ path: z.string(), line: z.number(), snippet: z.string() }),
      ),
      total: z.number(),
      error: z.string(),
    }),
  },
});

export const handlers = definePrivilegedHandlers(Contracts, {
  readMemoryState: async ({ scopeEntries }) => {
    const home = await resolveHome();
    try {
      const listed = await listManagedFiles(home, scopeEntries);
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
        auditDegradedReasons: audit.degradedReasons,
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
        auditDegradedReasons: [],
        hooks: [],
        backups: [],
        backupDir: BACKUP_DIR_DISPLAY,
        readAt: fmtShanghai(Date.now()),
        error: `读不到本机记忆文件：${e instanceof Error ? e.message : String(e)}`,
      };
    }
  },

  readMemoryFile: async ({ path, scopeEntries }) => {
    const home = await resolveHome();
    const canonical = normalizeManagedPath(path, scopeEntries);
    if (!canonical) {
      return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, error: "这个路径不在记忆管理范围内，不能打开。" };
    }
    const rel = canonical.slice(2);
    try {
      const abs = join(home, rel);
      const meta = await inventoriedMeta(home, rel, scopeEntries);
      if (!meta) {
        return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, error: "这个路径不在记忆管理范围内，不能打开。" };
      }
      if (meta.hardlink) {
        return { path, content: "", sizeBytes: meta.size, modifiedAt: fmtShanghai(meta.mtimeMs), readonly: true, error: "这个文件是硬链接（另一名字未知），已拒绝打开内容。" };
      }
      // Bounded head (tail for .jsonl logs): never the whole file.
      const bounded = await readBoundedBytes(abs, CONTENT_CAP * 4 + 1024, {
        tail: rel.endsWith(".jsonl"),
        nofollow: true,
        singleLink: true,
      });
      if (!bounded) {
        return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: true, error: "这个路径不在记忆管理范围内，不能打开。" };
      }
      const raw = bounded.bytes.toString("utf8");
      const truncated = meta.chars > CONTENT_CAP;
      const marker = `\n\n[空间快照截断：全文 ${meta.chars} 字，只带入部分内容，此文件不能在空间里编辑，以免保存时丢失其余部分。]\n`;
      return {
        path: `~/${rel}`,
        content: truncated
          ? rel.endsWith(".jsonl")
            ? marker + sliceCodePointsTail(raw, CONTENT_CAP)
            : sliceCodePoints(raw, CONTENT_CAP) + marker
          : raw,
        sizeBytes: meta.size,
        modifiedAt: fmtShanghai(meta.mtimeMs),
        readonly: isReadonlyScriptPath(rel),
        error: "",
      };
    } catch (e) {
      return { path, content: "", sizeBytes: 0, modifiedAt: "", readonly: isReadonlyScriptPath(rel), error: `打开失败：${e instanceof Error ? e.message : String(e)}` };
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
        // Symlink escape check: the real path must stay inside one of
        // the allowed image directories of this home candidate.
        const realRel = await realpathWithin(home, join(home, rel));
        if (
          !realRel ||
          !/^(workspace\/your_files|workspace\/user|user\/media_library\/image)\/.+\.(jpe?g|png|gif|webp)$/i.test(realRel)
        ) {
          continue;
        }
        // Open the CHECKED real path with O_NOFOLLOW: opening
        // the requested path without it let a final-component
        // swap to a symlink (after realpathWithin) escape the
        // allowed dirs; opening realRel keeps a legitimate
        // in-scope symlinked image readable while binding the
        // open to the verified target.
        handle = await open(
          join(home, realRel),
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        );
        const s = await handle.stat();
        // Hardlink: the other name is unknowable (could be a
        // secret path) — never serve its bytes as an image.
        if (!s.isFile() || s.nlink > 1) continue;
        if (s.size > 10 * 1024 * 1024) {
          return fail(`图片太大（${(s.size / 1024 / 1024).toFixed(1)} MB），空间内预览上限 10 MB。`);
        }
        // Bounded read: size check binds to bytes actually read
        // (a growing file cannot race past the 10MB cap).
        const cap = 10 * 1024 * 1024;
        const buf = Buffer.alloc(Math.min(cap + 1, s.size + 1));
        let off = 0;
        while (off < buf.length) {
          const { bytesRead } = await handle.read(buf, off, buf.length - off, off);
          if (!bytesRead) break;
          off += bytesRead;
        }
        if (off > cap) {
          return fail(`图片太大（超过 ${(cap / 1024 / 1024).toFixed(0)} MB），空间内预览上限 10 MB。`);
        }
        const bytes = buf.subarray(0, off);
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
  readBackupFile: async ({ name, scopeEntries }) => {
    const home = await resolveHome();
    const fail = (error: string) => ({
      name, content: "", sizeBytes: 0, modifiedAt: "", sourcePath: "",
      truncated: false, error,
    });
    if (!isAllowedBackupName(name)) return fail("备份文件名不合法。");
    try {
      const abs = join(home, BACKUP_DIR_REL, name);
      const s = await lstat(abs);
      if (!s.isFile() || s.isSymbolicLink() || s.nlink > 1) {
        return fail("备份不是普通文件（或为符号链接/硬链接），已拒绝打开。");
      }
      if (!(await realpathWithin(home, abs, BACKUP_DIR_REL))) {
        return fail("备份真实路径不在备份目录内，已拒绝打开。");
      }
      const [bounded, listed] = await Promise.all([
        readBoundedBytes(abs, 4_000_000 + 1024, { nofollow: true, singleLink: true }),
        listManagedFiles(home, scopeEntries),
      ]);
      if (!bounded) return fail("备份不是普通文件（或为符号链接），已拒绝打开。");
      const content = bounded.bytes.toString("utf8");
      return {
        name,
        content: sliceCodePoints(content, 1_000_000),
        sizeBytes: s.size,
        modifiedAt: fmtShanghai(s.mtimeMs),
        sourcePath: matchSourcePath(
          guessSourceName(name),
          listed.files.map((f) => f.path),
        ),
        // Consistent with the 1,000,000-char slice above: a larger
        // backup is truncated and must never be restored from here.
        truncated: s.size > 1_000_000 || codePointLength(content) > 1_000_000,
        error: "",
      };
    } catch (e) {
      return fail(`打开备份失败：${e instanceof Error ? e.message : String(e)}`);
    }
  },

  readCollectedSnapshot: async ({ scopeEntries, sinceCapturedAt, knownHashes, knownBackups }) => {
    const empty = {
      ok: false, unchanged: false, capturedAt: "", fingerprint: "",
      groupOrder: [] as string[],
      memoryChars: 0, topicCount: 0, dailyCount: 0, peopleCount: 0,
      auditOk: null as boolean | null, auditOutput: "", auditWarnings: [] as string[], auditDegradedReasons: [] as string[],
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
        sourcePath: string; truncated: boolean; contentHash: string;
        content: string; changed: boolean;
      }>,
      backupDir: BACKUP_DIR_DISPLAY, droppedEntries: 0, error: "",
    };
    // Prefer a home candidate that actually contains the collected
    // snapshot: the privileged runtime may expose a sandbox copy of
    // home (MEMORY.md + workspace/) without memory-tools, and picking
    // it made every import fail the realpath check (file simply absent
    // there, misreported as a path escape).
    let home = await resolveHome();
    for (const candidate of homeCandidates()) {
      try {
        await access(join(candidate, "workspace/memory-tools/memory-snapshot.json"));
        home = candidate;
        break;
      } catch {
        // keep looking
      }
    }
    let raw: string;
    try {
      const snapshotAbs = join(home, "workspace/memory-tools/memory-snapshot.json");
      const lst = await lstat(snapshotAbs).catch(() => null);
      if (!lst) {
        return { ...empty, error: "脚本采集的快照文件不存在（~/workspace/memory-tools/memory-snapshot.json，特权通道看不到该文件或钩子尚未采集），已拒绝导入。" };
      }
      if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink > 1) {
        return { ...empty, error: "脚本采集的快照不是普通文件（或为符号链接/硬链接），已拒绝导入。" };
      }
      if (!(await realpathWithin(home, snapshotAbs, "workspace/memory-tools"))) {
        return { ...empty, error: "脚本采集的快照文件真实路径不在 ~/workspace/memory-tools/ 内，已拒绝导入。" };
      }
      // Collector caps its output at 8 MB; anything far beyond that is
      // not a snapshot we should pull across the channel. Bounded
      // fd read: the cap binds to bytes read, not a racy stat.
      const bounded = await readBoundedBytes(
        snapshotAbs,
        16 * 1024 * 1024,
        { nofollow: true, singleLink: true },
      );
      if (!bounded) {
        return { ...empty, error: "脚本采集的快照不是普通文件（或为符号链接），已拒绝导入。" };
      }
      if (bounded.size > 16 * 1024 * 1024 || bounded.bytes.length > 16 * 1024 * 1024) {
        return { ...empty, error: `脚本采集的快照文件过大（${(bounded.size / 1024 / 1024).toFixed(1)} MB），已拒绝导入。` };
      }
      raw = bounded.bytes.toString("utf8");
    } catch (e) {
      return { ...empty, error: `读不到脚本采集的快照文件：${e instanceof Error ? e.message : String(e)}` };
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { ...empty, error: "脚本采集的快照文件不是合法 JSON，已拒绝导入。" };
    }
    const capturedAt = typeof data.capturedAt === "string" ? data.capturedAt : "";
    const fingerprint = typeof data.fingerprint === "string" ? data.fingerprint : "";
    const filesIn = Array.isArray(data.files) ? data.files : [];
    if (!capturedAt || filesIn.length === 0 || typeof data.memoryChars !== "number" || data.memoryChars <= 0) {
      return { ...empty, error: "脚本采集的快照为空或不完整，已拒绝导入。" };
    }
    // Full-import gate (not just the unchanged/audit-slice path): an
    // empty, over-cap, or unparseable capturedAt must never cross
    // the channel — stored, it would poison every later notOlder
    // comparison. Reject before the sinceCapturedAt verdict so the
    // audit slice of a garbage collect is never mirrored either.
    if (!isValidCapturedAt(capturedAt)) {
      return { ...empty, error: `脚本采集的快照 capturedAt 不可解析或超过上限（${capturedAt.slice(0, 80)}），已拒绝导入。` };
    }
    if (filesIn.length > 2000) {
      return { ...empty, error: `脚本采集的快照文件数 ${filesIn.length} 超过上限 2000，已拒绝导入。` };
    }
    // Same or older capture than the server already stores: transfer
    // nothing. Compare as instants (UTC ISO8601 Z), not raw strings, so
    // legacy-format stored values still compare correctly.
    const capturedMs = parseCapturedAtMs(capturedAt);
    const sinceMs = parseCapturedAtMs(sinceCapturedAt);
    // capturedMs is finite (gate above). An unparseable
    // sinceCapturedAt (legacy garbage already stored) never judges
    // this collect unchanged by string order — fall through to the
    // full import so the stored value heals.
    // Stored-incomplete re-transfer defeats the unchanged
    // verdict: the collect may be no newer, but if it now
    // carries complete content for a file/backup whose stored
    // copy is budget-omitted, that content must cross.
    const knownIncompleteNeedsTransfer = ((): boolean => {
      const knownByPath = new Map(knownHashes.map((k) => [k.path, k]));
      for (const f of filesIn) {
        if (!f || typeof f !== "object") continue;
        const r = f as Record<string, unknown>;
        const knownEntry =
          typeof r.path === "string" ? knownByPath.get(r.path) : undefined;
        if (!knownEntry || knownEntry.hasContent) continue;
        const content = typeof r.content === "string" ? r.content : "";
        if (
          r.truncated !== true &&
          typeof r.chars === "number" &&
          r.chars === codePointLength(content) &&
          typeof r.contentHash === "string" &&
          r.contentHash === knownEntry.hash
        ) {
          return true;
        }
      }
      const knownBackupByName = new Map(
        knownBackups.map((k) => [k.name, k]),
      );
      const backupsRaw = Array.isArray(data.backups) ? data.backups : [];
      for (const b of backupsRaw) {
        if (!b || typeof b !== "object") continue;
        const r = b as Record<string, unknown>;
        const knownEntry =
          typeof r.name === "string"
            ? knownBackupByName.get(r.name)
            : undefined;
        if (!knownEntry || knownEntry.hasContent) continue;
        if (
          r.truncated !== true &&
          typeof r.content === "string" &&
          r.content !== "" &&
          r.contentHash === knownEntry.hash
        ) {
          return true;
        }
      }
      return false;
    })();
    if (
      sinceCapturedAt &&
      Number.isFinite(sinceMs) &&
      capturedMs <= sinceMs &&
      !knownIncompleteNeedsTransfer
    ) {
      // No file payload crosses, but the audit slice does: a
      // fingerprint-equal import refreshes the audit_state mirror
      // from the newest collect instead of leaving a stale badge.
      return {
        ...empty, ok: true, unchanged: true, capturedAt, fingerprint,
        auditOk: typeof data.auditOk === "boolean" ? data.auditOk : null,
        auditOutput: typeof data.auditOutput === "string" ? data.auditOutput : "",
        auditWarnings: Array.isArray(data.auditWarnings)
          ? data.auditWarnings.filter((w): w is string => typeof w === "string")
          : [],
        auditDegradedReasons: Array.isArray(data.auditDegradedReasons)
          ? data.auditDegradedReasons.filter((w): w is string => typeof w === "string")
          : [],
        hooks: parseCollectedHooks(data.hooks),
      };
    }
    const known = new Map(knownHashes.map((k) => [k.path, k]));
    const knownBackupMap = new Map(knownBackups.map((k) => [k.name, k]));
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    // Duplicate paths/names reject the whole collect: first/last
    // wins differed between import maps and read scans.
    const dupFile = duplicateSnapshotKey(
      filesIn
        .filter((f) => f && typeof f === "object")
        .map((f) => str((f as Record<string, unknown>).path))
        .filter(Boolean),
    );
    if (dupFile) {
      return { ...empty, error: `脚本采集的快照含重复文件路径：${dupFile}，已拒绝导入。` };
    }
    const files: typeof empty.files = [];
    let responseChars = 0;
    let droppedEntries = 0;
    for (const f of filesIn) {
      if (!f || typeof f !== "object") {
        droppedEntries += 1;
        continue;
      }
      const r = f as Record<string, unknown>;
      const path = str(r.path);
      // Out-of-inventory entries (e.g. their custom盘点 entry was
      // just deleted and the grace window passed) are FILTERED and
      // counted, never whole-snapshot rejection.
      if (!path || normalizeManagedPath(path, scopeEntries) !== path) {
        droppedEntries += 1;
        continue;
      }
      const contentHash = str(r.contentHash);
      const carried = str(r.content);
      const knownEntry = known.get(path);
      // Transfer verdict (serverLogic.collectedFileTransfer):
      // hash moved, or stored copy incomplete and collect now
      // complete; chars/content disagreement without a hash
      // proof marks the entry truncated, never complete-empty.
      const transfer = collectedFileTransfer({
        knownHash: knownEntry?.hash,
        knownHasContent: knownEntry?.hasContent ?? false,
        contentHash,
        chars: num(r.chars),
        content: carried,
        truncated: r.truncated === true,
        contentHashMatchesContent:
          /^[0-9a-f]{64}$/.test(contentHash) &&
          createHash("sha256").update(carried).digest("hex") === contentHash,
      });
      const content = transfer.changed ? carried : "";
      responseChars += content.length;
      files.push({
        path, group: str(r.group), scene: str(r.scene),
        sizeBytes: num(r.sizeBytes), chars: transfer.chars,
        modifiedAt: str(r.modifiedAt),
        readonly: r.readonly === true || isReadonlyScriptPath(path),
        truncated: transfer.truncated, contentHash,
        // Incremental: unchanged files carry no content across the channel.
        content,
        changed: transfer.changed,
      });
    }
    const backupsIn = Array.isArray(data.backups) ? data.backups : [];
    if (backupsIn.length > 1000) {
      return { ...empty, error: `脚本采集的快照备份数 ${backupsIn.length} 超过上限 1000，已拒绝导入。` };
    }
    const dupBackup = duplicateSnapshotKey(
      backupsIn
        .filter((b) => b && typeof b === "object")
        .map((b) => str((b as Record<string, unknown>).name))
        .filter(Boolean),
    );
    if (dupBackup) {
      return { ...empty, error: `脚本采集的快照含重复备份名：${dupBackup}，已拒绝导入。` };
    }
    const backups: typeof empty.backups = [];
    for (const b of backupsIn) {
      if (!b || typeof b !== "object") {
        droppedEntries += 1;
        continue;
      }
      const r = b as Record<string, unknown>;
      const name = str(r.name);
      const sourcePath = str(r.sourcePath);
      if (!isAllowedSnapshotBackup(name, sourcePath, scopeEntries)) {
        droppedEntries += 1;
        continue;
      }
      const contentHash = str(r.contentHash);
      const knownBackup = knownBackupMap.get(name);
      // Non-empty backup with no carried content is incomplete
      // even if the collect forgot the truncated flag.
      const truncated =
        r.truncated === true ||
        (num(r.sizeBytes) > 0 && str(r.content) === "");
      // Changed when: unknown name, hash differs/missing on either
      // side (legacy), or content is now available untruncated
      // but the stored copy has none (budget-omitted earlier).
      const changed =
        !knownBackup ||
        !contentHash ||
        !knownBackup.hash ||
        knownBackup.hash !== contentHash ||
        (!truncated && str(r.content) !== "" && !knownBackup.hasContent);
      const content = changed ? str(r.content) : "";
      responseChars += content.length;
      backups.push({
        name, sizeBytes: num(r.sizeBytes), modifiedAt: str(r.modifiedAt),
        sourcePath, truncated, contentHash,
        content,
        changed,
      });
    }
    // Response size cap: changed content crossing the channel stays
    // bounded even if the collector file itself was within limits.
    if (responseChars > 8_000_000) {
      return { ...empty, error: `脚本采集的快照变化内容过大（约 ${(responseChars / 1024 / 1024).toFixed(1)} MB），已拒绝导入。` };
    }
    const hooks = parseCollectedHooks(data.hooks);
    return {
      ok: true, unchanged: false, capturedAt, fingerprint,
      groupOrder: Array.isArray(data.groupOrder) ? data.groupOrder.map(str) : [],
      memoryChars: num(data.memoryChars), topicCount: num(data.topicCount),
      dailyCount: num(data.dailyCount), peopleCount: num(data.peopleCount),
      auditOk: typeof data.auditOk === "boolean" ? data.auditOk : null,
      auditOutput: str(data.auditOutput),
      auditWarnings: Array.isArray(data.auditWarnings) ? data.auditWarnings.map(str) : [],
      auditDegradedReasons: Array.isArray(data.auditDegradedReasons) ? data.auditDegradedReasons.map(str) : [],
      hooks, files, backups,
      backupDir: str(data.backupDir) || BACKUP_DIR_DISPLAY,
      droppedEntries,
      error: files.length === 0 ? "脚本采集的快照文件全部不在管理范围内，已拒绝导入。" : "",
    };
  },

  readSchemeVersion: async () => {
    const fail = (error: string) => ({
      ok: false, version: 0, commit: "", deployedAt: "", source: "", repoDir: "", error,
    });
    // Prefer a home candidate that actually contains the stamp (same
    // sandbox-copy caveat as readCollectedSnapshot).
    let home = await resolveHome();
    for (const candidate of homeCandidates()) {
      try {
        await access(join(candidate, "workspace/memory-tools/scheme-version.json"));
        home = candidate;
        break;
      } catch {
        // keep looking
      }
    }
    const abs = join(home, "workspace/memory-tools/scheme-version.json");
    try {
      const lst = await lstat(abs).catch(() => null);
      if (!lst) return fail("版本戳不存在（~/workspace/memory-tools/scheme-version.json）。");
      if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink > 1) {
        return fail("版本戳不是普通文件（或为符号链接/硬链接），已拒绝读取。");
      }
      if (!(await realpathWithin(home, abs, "workspace/memory-tools"))) {
        return fail("版本戳真实路径不在 ~/workspace/memory-tools/ 内，已拒绝读取。");
      }
      // readStampText re-verifies dev/ino/size/mtime + realpath
      // after the read, so a parent swap between the checks
      // above and the open cannot smuggle an outside stamp in.
      const stampText = await readStampText(home);
      if (stampText === null)
        return fail("版本戳文件过大、不可读或读取期间被替换，已拒绝读取。");
      const parsed: unknown = JSON.parse(stampText);
      if (!parsed || typeof parsed !== "object") return fail("版本戳不是 JSON 对象。");
      const stamp = parsed as Record<string, unknown>;
      // Normalize legacy shapes exactly like check_update.py
      // (normalizeSchemeStamp mirrors normalize_stamp, incl.
      // tolerating legacy naive deployedAt): the About page
      // and the update check must reach the same verdict.
      const normalized = normalizeSchemeStamp(stamp);
      if (!normalized.ok) return fail(normalized.error);
      const { commit, deployedAt, source, repoDir } = normalized;
      return { ok: true, version: 1, commit, deployedAt, source, repoDir, error: "" };
    } catch (e) {
      return fail(`读不到版本戳：${e instanceof Error ? e.message : String(e)}`);
    }
  },

  searchMemoryFiles: async ({ keyword, scopeEntries }) => {
    const home = await resolveHome();
    try {
      const { files } = await listManagedFiles(home, scopeEntries);
      const needle = keyword.toLowerCase();
      const hits: Array<{ path: string; line: number; snippet: string }> = [];
      let total = 0;
      for (const f of files) {
        const rel = f.path.replace(/^~\//, "");
        const found = await searchInventoried(
          home, rel, needle, scopeEntries, Math.max(0, 80 - hits.length),
        );
        total += found.total;
        for (const h of found.hits)
          hits.push({ path: f.path, line: h.line, snippet: h.snippet });
      }
      return { hits, total, error: "" };
    } catch (e) {
      return { hits: [], total: 0, error: `检索失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },
});
export { BACKUP_DIR_DISPLAY } from "./privileged/inventory";
