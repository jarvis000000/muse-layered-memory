import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  SCRIPT_EXTRA,
  guessSourceName,
  isAllowedBackupName,
  isAllowedSnapshotBackup,
  isEvidenceLogName,
  isInventoried,
  isReadonlyScriptPath,
  normalizeManagedPath,
  type EffectiveScopeEntry,
} from "./pathPolicy";
import {
  AUDIT_OUTPUT_MAX_BYTES,
  codePointLength,
  collectedFileTransfer,
  sliceCodePoints,
  sliceCodePointsTail,
  duplicateSnapshotKey,
  auditChildEnv,
  auditVerdictFromRun,
  isValidCapturedAt,
  normalizeSchemeStamp,
  parseCapturedAtMs,
  repoDirWithinHome,
  resolveRepoDir,
  stampRepoDirEscapeWarning,
} from "./serverLogic";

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

const BACKUP_DIR_REL = "workspace/memory-tools/backups";
export const BACKUP_DIR_DISPLAY = `~/${BACKUP_DIR_REL}/`;

type BackupOut = {
  name: string; sizeBytes: number; modifiedAt: string; sourcePath: string;
  contentHash: string;
};

/** Streaming sha256 of a regular file (bounded chunks, FIFO-safe). */
async function streamHash(abs: string): Promise<string> {
  let handle;
  try {
    handle = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const st = await handle.stat();
    if (!st.isFile() || st.nlink > 1) return "";
    const hash = createHash("sha256");
    const buf = Buffer.alloc(262144);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => undefined);
  }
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

/** Display formatting only: Asia/Shanghai (UTC+8). Stored/transferred
    timestamps are UTC ISO8601 with Z; this renders them for the page. */
function fmtShanghai(epochMs: number): string {
  if (!epochMs) return "";
  return new Date(epochMs).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * Resolve `abs` and verify the real path stays inside the owner's home
 * (and, when `allowedRelDir` is given, inside that subdirectory).
 * Returns the home-relative real path (POSIX separators), or null when
 * the target escapes — e.g. an inventoried name that is a symlink to
 * somewhere outside the inventory/home. Every privileged file read
 * goes through this before IO (3.3).
 */
async function realpathWithin(
  home: string,
  abs: string,
  allowedRelDir?: string,
): Promise<string | null> {
  try {
    const targetReal = await realpath(abs);
    if (allowedRelDir) {
      // Compare against the allowed directory's OWN real path, not
      // homeReal + allowedRelDir: when workspace/ (or an intermediate
      // dir) is a bind mount / symlink in the privileged runtime, the
      // target's real path legitimately leaves homeReal while still
      // being inside the allowed directory. Resolving the allowed dir
      // itself keeps both sides in the same real namespace; a target
      // symlinked OUT of the allowed dir still fails this check.
      const allowedReal = await realpath(join(home, allowedRelDir));
      const relWithin = relative(allowedReal, targetReal).split(sep).join("/");
      if (!relWithin || relWithin === ".." || relWithin.startsWith("../")) {
        return null;
      }
      return `${allowedRelDir}/${relWithin}`;
    }
    const homeReal = await realpath(home);
    const rel = relative(homeReal, targetReal).split(sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../")) return null;
    return rel;
  } catch {
    return null;
  }
}

/**
 * Bounded regular-file read: O_NONBLOCK (a FIFO open never blocks
 * the privileged channel) + fstat S_ISREG on the opened handle
 * (check binds to the inode read, no lstat/open race) + at most
 * maxBytes+1 bytes read. Whole-file readFile on inventoried
 * paths let one huge/poisoned file (log, backup, snapshot)
 * blow the channel memory; every privileged read is bounded or
 * streaming now. Returns null on non-regular/oversize/error
 * when `rejectOversize`, else the bounded prefix/tail.
 */
async function readBoundedBytes(
  abs: string,
  maxBytes: number,
  opts: { nofollow?: boolean; tail?: boolean; singleLink?: boolean } = {},
): Promise<{ bytes: Buffer; size: number; mtimeMs: number } | null> {
  let handle;
  try {
    handle = await open(
      abs,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        (opts.nofollow ? constants.O_NOFOLLOW : 0),
    );
    const st = await handle.stat();
    if (!st.isFile() || (opts.singleLink && st.nlink > 1)) return null;
    const start = opts.tail ? Math.max(0, st.size - maxBytes) : 0;
    const want = Math.min(maxBytes + (opts.tail ? 0 : 1), st.size - start);
    const buf = Buffer.alloc(Math.max(0, want));
    let off = 0;
    while (off < want) {
      const { bytesRead } = await handle.read(buf, off, want - off, start + off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return { bytes: buf.subarray(0, off), size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readBoundedText(
  abs: string,
  maxBytes: number,
  opts: { nofollow?: boolean; tail?: boolean; singleLink?: boolean } = {},
): Promise<string | null> {
  const r = await readBoundedBytes(abs, maxBytes, opts);
  return r ? r.bytes.toString("utf8") : null;
}

/** Streaming inventoried-file metadata: sha256 over the raw
    bytes (collector parity, incl. the 8MB hash cap: oversize
    files hash prefix + "\0oversize\0<size>" and report chars as
    the byte size) + decoded char count, in 256KiB chunks —
    never the whole file in memory, never an unbounded read.
    O_NOFOLLOW binds the open to the checked path's final
    component (a swap to a symlink after realpathWithin is
    refused, not followed); a hardlink lists metadata only —
    no content hash (secret oracle), collector parity. */
const FILE_HASH_CAP_BYTES = 8_000_000;
async function inventoriedMeta(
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
async function searchInventoried(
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

/**
 * Deploy-stamp text with the check bound to the inode read.
 * Node has no openat, so a parent-directory swap between the
 * lstat/realpath check and the open cannot be prevented by
 * O_NOFOLLOW alone (it only covers the final component): the
 * stamp is therefore re-verified AFTER the read — same
 * dev/ino/size/mtime and the real path still inside
 * ~/workspace/memory-tools — and any change discards the text
 * instead of trusting a stamp that arrived through a swapped
 * parent. Hardlinked stamps are refused too (Python parity:
 * the other name is unknowable). Returns null for
 * missing/non-regular/symlink/hardlink/oversize/escaped/changed.
 */
async function readStampText(home: string): Promise<string | null> {
  const abs = join(home, "workspace/memory-tools/scheme-version.json");
  try {
    const lst = await lstat(abs);
    if (
      !lst.isFile() ||
      lst.isSymbolicLink() ||
      lst.nlink > 1 ||
      lst.size > 64 * 1024
    ) {
      return null;
    }
    if (!(await realpathWithin(home, abs, "workspace/memory-tools"))) {
      return null;
    }
    const text = await readBoundedText(abs, 64 * 1024, { nofollow: true });
    if (text === null || text.length > 64 * 1024) return null;
    const after = await lstat(abs);
    if (
      after.dev !== lst.dev ||
      after.ino !== lst.ino ||
      after.size !== lst.size ||
      after.mtimeMs !== lst.mtimeMs ||
      after.nlink > 1 ||
      !(await realpathWithin(home, abs, "workspace/memory-tools"))
    ) {
      return null;
    }
    return text;
  } catch {
    return null;
  }
}

/**
 * Audit repo resolution, collector/apply parity: the operator's
 * $MEMORY_REPO_DIR wins, else the deploy stamp's repoDir (archive
 * extract dir), else the default clone path. The escape warning
 * below names MEMORY_REPO_DIR as the way to declare an outside-
 * home repo, so this channel must read it (documented order
 * $MEMORY_REPO_DIR > stamp repoDir > default) or following the
 * warning could never clear the degraded verdict; when set, the
 * stamp repoDir is not consulted and cannot warn.
 * "~" expands against the resolved owner home, never the privileged
 * runtime's own $HOME. A missing/unreadable/symlink stamp falls back
 * to the clone path (the audit then reports degraded if absent).
 * Containment parity too: a stamp repoDir escaping home (absolute
 * outside, "~/..", symlink out) is ignored with one warning —
 * this channel passes --repo explicitly, so without the check the
 * audit would hash-compare against an attacker-chosen "repo" and
 * without the warning a legitimate outside-home repo would
 * degrade silently instead of pointing at MEMORY_REPO_DIR.
 */
async function resolveAuditRepoDir(
  home: string,
): Promise<{ repoDir: string; warning: string | null }> {
  const fallback = join(home, "workspace/muse-layered-memory");
  const envRepo = process.env.MEMORY_REPO_DIR;
  if (
    typeof envRepo === "string" &&
    envRepo &&
    envRepo.length <= 500 &&
    !/[\u0000-\u001f]/.test(envRepo)
  ) {
    return { repoDir: resolveRepoDir(home, envRepo), warning: null };
  }
  try {
    const stampText = await readStampText(home);
    if (stampText === null) return { repoDir: fallback, warning: null };
    const parsed: unknown = JSON.parse(stampText);
    const repoDir =
      parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>).repoDir
        : null;
    if (
      typeof repoDir !== "string" ||
      !repoDir ||
      repoDir.length > 500 ||
      /[\u0000-\u001f]/.test(repoDir)
    ) {
      return { repoDir: fallback, warning: null };
    }
    const candidate = resolveRepoDir(home, repoDir);
    if (!repoDirWithinHome(home, candidate)) {
      return { repoDir: fallback, warning: stampRepoDirEscapeWarning(repoDir) };
    }
    // Symlink escape: realpath the nearest existing ancestor
    // (the leaf may not exist yet) and require it inside the
    // real home, Python realpath parity.
    const homeReal = await realpath(home).catch(() => home);
    let ancestor = candidate;
    const rest: string[] = [];
    for (;;) {
      try {
        const ancestorReal = await realpath(ancestor);
        const real = rest.length
          ? join(ancestorReal, ...rest.reverse())
          : ancestorReal;
        if (!repoDirWithinHome(homeReal, real)) {
          return {
            repoDir: fallback,
            warning: stampRepoDirEscapeWarning(repoDir),
          };
        }
        break;
      } catch {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        rest.push(basename(ancestor));
        ancestor = parent;
      }
    }
    return { repoDir: candidate, warning: null };
  } catch {
    return { repoDir: fallback, warning: null };
  }
}

async function runAudit(home: string): Promise<{ ok: boolean | null; output: string; warnings: string[]; degradedReasons: string[] }> {
  // Resolve the stamp repoDir first so an escaping repoDir's one
  // warning rides every audit result (UI-visible degraded reason
  // + output head), including script-missing early returns.
  const { repoDir, warning: stampWarning } =
    await resolveAuditRepoDir(home);
  const finish = (result: {
    ok: boolean | null;
    output: string;
    warnings: string[];
    degradedReasons: string[];
  }) => {
    if (!stampWarning) return result;
    return {
      ok: result.ok === true ? false : result.ok,
      output: result.output
        ? `${stampWarning}\n${result.output}`
        : stampWarning,
      warnings: result.warnings,
      degradedReasons: [
        stampWarning,
        ...result.degradedReasons.filter((d) => d !== stampWarning),
      ],
    };
  };
  const scriptRel = "workspace/memory-tools/memory_audit.py";
  const realRel = await realpathWithin(home, join(home, scriptRel));
  if (!realRel || (realRel !== scriptRel && !isInventoried(realRel))) {
    return finish({ ok: null, output: "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", warnings: [], degradedReasons: [] });
  }
  // Collector parity: empty script is a failure, never ok=true.
  try {
    const text = await readBoundedText(join(home, scriptRel), 8192, {
      nofollow: true,
      singleLink: true,
    });
    if (text === null) throw new Error("unreadable");
    if (!text.trim()) {
      const msg = "错误：审计脚本为空（~/workspace/memory-tools/memory_audit.py），未运行审计";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
  } catch {
    return finish({ ok: null, output: "审计脚本不存在或读不到（~/workspace/memory-tools/memory_audit.py）", warnings: [], degradedReasons: [] });
  }
  // Canonical hash parity, fail-closed: the deployed script
  // must byte-match the repo canonical before execution — a
  // drifted/tampered audit is never run and never reports OK.
  // A canonical that is missing, a symlink/hardlink,
  // unreadable, oversize, or whose real path escapes the repo
  // (intermediate symlink) is NOT a reason to skip the check
  // and run unverified (the old `if (canonical)` did exactly
  // that): the audit does not run and reports the failure.
  try {
    const canonicalAbs = join(repoDir, "tools/memory_audit.py");
    const [repoReal, canonicalReal] = await Promise.all([
      realpath(repoDir).catch(() => null),
      realpath(canonicalAbs).catch(() => null),
    ]);
    const canonicalRel =
      repoReal && canonicalReal
        ? relative(repoReal, canonicalReal).split(sep).join("/")
        : "";
    if (canonicalRel !== "tools/memory_audit.py") {
      const msg =
        "错误：审计 canonical 不存在或真实路径不在仓库内（完整性校验无法完成），未运行审计、未报通过；请确认仓库克隆完整后按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
    const canonical = await readBoundedBytes(canonicalAbs, 4_000_000, {
      nofollow: true,
      singleLink: true,
    });
    if (!canonical || canonical.size > 4_000_000) {
      const msg =
        "错误：审计 canonical 不可读（缺失/符号链接/硬链接/过大，完整性校验无法完成），未运行审计、未报通过；请确认仓库克隆完整后按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
    const deployed = await readBoundedBytes(join(home, scriptRel), 4_000_000, {
      nofollow: true,
      singleLink: true,
    });
    const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    if (
      !deployed ||
      deployed.size > 4_000_000 ||
      hash(canonical.bytes) !== hash(deployed.bytes)
    ) {
      const msg =
        "错误：部署审计脚本与仓库 canonical 不一致（完整性校验失败），未运行审计、未报通过；请按 repo->deployed 方向同步";
      return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
    }
  } catch {
    const msg = "错误：审计 canonical 不可信，未运行审计";
    return finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] });
  }
  const integrityToken = crypto.randomUUID();
  const expectedIntegrity =
    "AUDIT-INTEGRITY: " +
    createHash("sha256").update(integrityToken).digest("hex");
  // Explicit --home/--repo plus pinned env, collector parity:
  // residual MEMORY_TOOLS_HOME must not redirect the audit home;
  // the repo is the resolved one above ($MEMORY_REPO_DIR operator
  // declaration, else containment-checked stamp repoDir with its
  // one warning, else the default clone).
  return new Promise((resolve) => {
    execFile(
      "python3",
      [
        join(home, "workspace/memory-tools/memory_audit.py"),
        "--home", home,
        "--repo", repoDir,
      ],
      // Same 30s budget as the collector's run_audit.
      {
        timeout: 30_000,
        maxBuffer: AUDIT_OUTPUT_MAX_BYTES,
        env: auditChildEnv(process.env, home, repoDir, integrityToken),
      },
      (err, stdout, stderr) => {
        const rawOutput = `${stdout ?? ""}${stderr ?? ""}`.trim();
        // Output overflow is a failure, never a pass and never
        // misreported as a timeout (execFile kills on maxBuffer
        // too, so check it before the killed/timeout branch).
        if (err && /maxBuffer/i.test(err.message)) {
          const msg = "错误：审计输出超过上限，未报通过";
          resolve(finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] }));
          return;
        }
        const outputLines = rawOutput ? rawOutput.split("\n") : [];
        if (!outputLines.some((l) => l.trim() === expectedIntegrity)) {
          if (err && (err as { killed?: boolean }).killed) {
            resolve(finish({ ok: null, output: "审计脚本运行失败：超时（30s）", warnings: [], degradedReasons: [] }));
            return;
          }
          if (!rawOutput && err) {
            resolve(finish({ ok: null, output: `审计脚本运行失败：${err.message}`, warnings: [], degradedReasons: [] }));
            return;
          }
          const msg = "错误：审计完整性 token 校验失败（脚本未按协议回显本次 token），未报通过";
          resolve(finish({ ok: false, output: msg, warnings: [msg], degradedReasons: [] }));
          return;
        }
        const output = outputLines
          .filter((l) => l.trim() !== expectedIntegrity)
          .join("\n")
          .trim();
        // Timeout parity with the collector: subprocess timeout is
        // ok=null (inconclusive) regardless of partial output.
        if (err && (err as { killed?: boolean }).killed) {
          resolve(finish({ ok: null, output: "审计脚本运行失败：超时（30s）", warnings: [], degradedReasons: [] }));
          return;
        }
        if (!output && err) {
          resolve(finish({ ok: null, output: `审计脚本运行失败：${err.message}`, warnings: [], degradedReasons: [] }));
          return;
        }
        // No "can't open file" pre-emption: the script's existence
        // was checked above, so such text in output is audit
        // content and goes through the verdict like the collector.
        // Same verdict as the collector's run_audit, never exit-code
        // alone: exit 0 + WARNING/DEGRADED or "- " warning lines, a
        // degraded exit 2, and exit 0 with no OK conclusion are all
        // ok=false (degraded reasons separate from warnings).
        const exitCode =
          err === null ? 0 : typeof err.code === "number" ? err.code : null;
        const verdict = auditVerdictFromRun(exitCode, output);
        resolve(finish({
          ok: verdict.ok,
          output,
          warnings: verdict.warnings,
          degradedReasons: verdict.degradedReasons,
        }));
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

function nextFormalAt(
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

async function readHook(home: string, def: (typeof HOOKS)[number]): Promise<HookOut> {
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

async function listManagedFiles(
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

function parseCollectedHooks(raw: unknown) {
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
