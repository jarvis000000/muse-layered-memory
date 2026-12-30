// serverLogic/snapshot.ts — moved verbatim from serverLogic.ts (move-only refactor, stage 1).
import { codePointLength, isOlderCapturedAt } from "./misc";

/* ---------------- refreshMemory / fingerprint verdict ---------------- */

export interface CollectedImportVerdict {
  ok: boolean;
  unchanged: boolean;
  upToDate: boolean;
}

/**
 * What refreshMemory does with a collected-snapshot import attempt.
 *
 * force=true NEVER settles for the fingerprint upToDate verdict: the
 * collected snapshot is re-imported bypassing the fingerprint check
 * (refreshing the stored snapshot + audit_state mirror from the
 * newest collect), and Muse is still woken to truly re-collect from
 * disk — the collected file may itself be older than the disk.
 * Non-force: fingerprint-equal is upToDate (no wake); a real import
 * is done; anything else (missing/corrupt/unchanged-legacy) falls
 * through to the wake-recollect fallback.
 */
export function planRefreshMemory(
  force: boolean,
  imported: CollectedImportVerdict | null,
): "force-reimport-and-recollect" | "up-to-date" | "imported" | "wake-recollect" {
  if (force) return "force-reimport-and-recollect";
  if (imported?.upToDate) return "up-to-date";
  if (imported?.ok && !imported.unchanged) return "imported";
  return "wake-recollect";
}

/**
 * Fingerprint equality between the collected snapshot and the stored
 * one. A missing fingerprint on either side (legacy snapshot) never
 * counts as equal. force bypasses the verdict entirely.
 */
export function fingerprintUpToDate(
  collectedFingerprint: string,
  storedFingerprint: string | undefined,
  force: boolean,
): boolean {
  if (force) return false;
  return (
    !!collectedFingerprint &&
    !!storedFingerprint &&
    collectedFingerprint === storedFingerprint
  );
}

/**
 * Response fields when storeSnapshot refuses a rollback: report
 * the snapshot that actually stands (its capturedAt and file
 * count), never the refused collect's. A null existing (refusal
 * raced a delete) reports empty/0 rather than inventing values
 * from the refused candidate.
 */
export function snapshotRefusalReport(
  existing: { capturedAt: string; files: unknown[] } | null,
): { capturedAt: string; totalFiles: number } {
  return existing
    ? { capturedAt: existing.capturedAt, totalFiles: existing.files.length }
    : { capturedAt: "", totalFiles: 0 };
}

/** Snapshot content completeness for prune/scan proof: not flagged
 * truncated, carried content covers the declared char count, and
 * a declared sha256 contentHash (when the caller computed the
 * carried content's hash) actually matches. */
export function snapshotContentComplete(file: {
  truncated: boolean;
  chars: number;
  content: string;
  contentHash: string;
  carriedHash?: string;
}): boolean {
  if (file.truncated) return false;
  if (file.chars > codePointLength(file.content)) return false;
  if (
    /^[0-9a-f]{64}$/.test(file.contentHash) &&
    file.carriedHash !== undefined &&
    file.carriedHash !== file.contentHash
  ) {
    return false;
  }
  return true;
}

/* ---------------- snapshot version publish guard ----------------- */

/** Counter suffix of a composed snapshot version "capturedAt|N". */
export function snapshotVersionCounter(version: string): number {
  const m = /\|(\d+)$/.exec(version);
  return m ? Number(m[1]) : 0;
}

/**
 * A bump may publish its composed version only when its counter
 * is at least the standing one: concurrent bumps assign counters
 * atomically but publish afterwards, so an older bump finishing
 * last must not regress the version the poll compares against.
 */
export function shouldPublishSnapshotVersion(
  existingVersion: string,
  candidateCounter: number,
): boolean {
  return candidateCounter >= snapshotVersionCounter(existingVersion);
}

/* ---------------- snapshot integrity (round-5 audit) ------------- */

/**
 * A snapshot file may be treated as complete/editable only when it
 * is not flagged truncated AND the carried content length equals
 * the declared char count. Budget-omitted content used to ride in
 * as content="" + truncated=false + full chars/hash (the stored
 * copy was empty, so incremental backfill produced nothing), which
 * the UI then offered as an editable empty file. Any mismatch is
 * incomplete: callers mark it truncated (never editable) and the
 * next incremental import re-transfers it (known hasContent=false).
 */
export function snapshotFileContentComplete(file: {
  truncated: boolean;
  chars: number;
  content: string;
}): boolean {
  return !file.truncated && file.chars === codePointLength(file.content);
}

/** First duplicated key in a snapshot entry list, or null.
 * Duplicate file paths / backup names are rejected outright:
 * first-wins vs last-wins differed between the map-building
 * import path and the list-scanning read paths. */
export function duplicateSnapshotKey(
  keys: readonly string[],
): string | null {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

/**
 * Incremental-transfer verdict for one collected file. Content
 * must cross the channel when the hash moved OR when the stored
 * copy is incomplete (budget-omitted earlier) and the collect now
 * carries the complete text — hash equality alone used to keep
 * the empty stored copy forever. A collect entry whose declared
 * chars disagree with its carried content (and whose content does
 * not hash-verify as the complete text) is incomplete by
 * definition: it is reported truncated, never as a complete file.
 * When the content DOES hash-verify, chars is healed to the real
 * length instead of truncating a provably complete file.
 */
export function collectedFileTransfer(input: {
  knownHash: string | undefined;
  knownHasContent: boolean;
  contentHash: string;
  chars: number;
  content: string;
  truncated: boolean;
  contentHashMatchesContent: boolean;
}): { changed: boolean; truncated: boolean; chars: number } {
  let { chars, truncated } = input;
  const contentChars = codePointLength(input.content);
  if (!truncated && chars !== contentChars) {
    if (input.contentHashMatchesContent) {
      chars = contentChars;
    } else {
      truncated = true;
    }
  }
  const completeAvailable =
    !truncated && chars === contentChars;
  const changed =
    !input.contentHash ||
    input.knownHash !== input.contentHash ||
    (completeAvailable && input.knownHash !== undefined && !input.knownHasContent);
  return { changed, truncated, chars };
}

/* ---------------- restriction scan cache completeness ------------ */

/**
 * Cache verdict for one file's restriction hits. Only a complete
 * file (not truncated, chars == carried length, and a declared
 * sha256 that matches the carried content when computed) may
 * reuse or populate the scan cache: partial hits cached under the
 * full contentHash used to be replayed as the complete result
 * once the budget recovered. The key embeds completeness (and a
 * version bump) so pre-fix partial rows can never match.
 */
export function restrictionScanCachePlan(file: {
  truncated: boolean;
  chars: number;
  content: string;
  contentHash: string;
  carriedHash?: string;
  fallbackHash: string;
}): { complete: boolean; cacheKey: string | null } {
  const complete =
    snapshotFileContentComplete(file) &&
    !(
      /^[0-9a-f]{64}$/.test(file.contentHash) &&
      file.carriedHash !== undefined &&
      file.carriedHash !== file.contentHash
    );
  if (!complete) return { complete: false, cacheKey: null };
  return {
    complete: true,
    cacheKey: `full-line-v3:complete:${file.contentHash || file.fallbackHash}`,
  };
}

/* ---------------- storeSnapshot side-effect freshness ------------ */

/**
 * Side effects of a stored snapshot (whitelist prune, meta,
 * version bump, audit mirror, refresh-error clear) may run only
 * while no NEWER snapshot stands: a slow store finishing after a
 * newer one landed must not prune/overwrite/clear against its
 * stale view. Equal capturedAt still applies (force re-import);
 * an unparseable standing value does not block (it heals on the
 * next store, and this store just CAS-won over it or it appeared
 * after — either way it is not provably newer).
 */
export function snapshotSideEffectsFresh(
  standingCapturedAt: string | null,
  ownCapturedAt: string,
): boolean {
  if (!standingCapturedAt) return true;
  return !isOlderCapturedAt(ownCapturedAt, standingCapturedAt);
}
