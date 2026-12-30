// privileged/fs.ts — moved verbatim from privileged.ts (move-only refactor, stage 2).
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";

/**
 * The privileged runtime's homedir() may not be the owner's home (and "~"
 * is never expanded by fs). Try each candidate and use the first one that
 * actually contains MEMORY.md; fall back to homedir() so errors stay honest.
 */
export function homeCandidates(): string[] {
  return [homedir(), process.env.HOME ?? "", "/home/hatch"].filter(
    (v, i, a) => v && a.indexOf(v) === i,
  );
}

export async function resolveHome(): Promise<string> {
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

/** Files larger than this are listed truncated and cannot be edited in the
    space (editing truncated content would destroy the rest). */
export const CONTENT_CAP = 950_000;

/** Streaming sha256 of a regular file (bounded chunks, FIFO-safe). */
export async function streamHash(abs: string): Promise<string> {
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
export function matchSourcePath(sourceName: string, managedPaths: string[]): string {
  if (!sourceName) return "";
  const exact = managedPaths.find((p) => p === `~/${sourceName}`);
  if (exact) return exact;
  const matches = managedPaths.filter((p) => basename(p) === sourceName);
  return matches.length === 1 ? (matches[0] ?? "") : "";
}

/** Display formatting only: Asia/Shanghai (UTC+8). Stored/transferred
    timestamps are UTC ISO8601 with Z; this renders them for the page. */
export function fmtShanghai(epochMs: number): string {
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
export async function realpathWithin(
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
export async function readBoundedBytes(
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

export async function readBoundedText(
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
export const FILE_HASH_CAP_BYTES = 8_000_000;
