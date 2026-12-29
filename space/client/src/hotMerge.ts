/**
 * Hot-merge version tracker: decides when a polled external
 * snapshot version needs an in-place overview merge, and — the
 * part that used to lose updates — only advances the merged
 * version after a merge actually succeeds.
 *
 * The old code stamped the polled version into the ref BEFORE
 * merging, so a failed getOverview (network blip) was never
 * retried: the next poll saw ref == polled and skipped, leaving
 * the page on the stale snapshot until the version moved again.
 * A version change arriving while a merge was busy was likewise
 * dropped. Here failure keeps the old merged version (a later
 * poll re-offers the target), and a newer target seen mid-merge
 * is queued and merged right after the current one settles.
 *
 * Persistent failure backs off exponentially: without it, a
 * merge that keeps failing (server down, open file unreadable)
 * was retried on every 6-12s poll forever, each attempt a full
 * getOverview (+ open file/backup) round trip. Consecutive
 * failures delay the next attempt by BASE * 2^(failures-1),
 * capped at MAX; the first delay (~one poll interval) still
 * retries a transient blip promptly. Any success resets the
 * backoff. The delay is global, not per version: a newer
 * version arriving during backoff waits too (the poll keeps
 * re-offering the latest version, so nothing is lost), which
 * stops version churn from hammering a failing server.
 */
export const HOT_MERGE_BACKOFF_BASE_MS = 6_000;
export const HOT_MERGE_BACKOFF_MAX_MS = 300_000;

export interface HotMergeTracker {
  /** Version last merged successfully (null = none yet). */
  mergedVersion(): string | null;
  /** Seed from the initially loaded overview (no merge needed). */
  seed(version: string): void;
  /**
   * Observe a polled version. Returns the version to merge now,
   * or null when already merged, a merge is busy (the target is
   * queued in that case and returned by settle()), or failure
   * backoff has not yet elapsed (a later poll re-offers it).
   */
  observe(polledVersion: string, now?: number): string | null;
  /**
   * Settle the in-flight merge for `version`. On success the
   * merged version advances and backoff resets; on failure it
   * does not, and the next attempt is delayed exponentially.
   * Returns the next queued version to merge immediately, or
   * null (on failure a queued target waits out the backoff and
   * is re-offered by the next poll).
   */
  settle(version: string, ok: boolean, now?: number): string | null;
}

export function createHotMergeTracker(): HotMergeTracker {
  let merged: string | null = null;
  let busy = false;
  let queued: string | null = null;
  let failures = 0;
  let retryNotBefore = 0;
  return {
    mergedVersion: () => merged,
    seed(version: string) {
      if (merged === null && version) merged = version;
    },
    observe(polledVersion: string, now: number = Date.now()) {
      if (!polledVersion || polledVersion === merged) return null;
      if (busy) {
        queued = polledVersion;
        return null;
      }
      if (now < retryNotBefore) return null;
      busy = true;
      return polledVersion;
    },
    settle(version: string, ok: boolean, now: number = Date.now()) {
      busy = false;
      const next = queued;
      queued = null;
      if (!ok) {
        failures += 1;
        const delay = Math.min(
          HOT_MERGE_BACKOFF_BASE_MS * 2 ** (failures - 1),
          HOT_MERGE_BACKOFF_MAX_MS,
        );
        retryNotBefore = now + delay;
        return null;
      }
      merged = version;
      failures = 0;
      retryNotBefore = 0;
      // A queued target that is already merged needs no
      // immediate merge.
      if (!next || next === merged || next === version) return null;
      busy = true;
      return next;
    },
  };
}

/**
 * A fetched overview may replace the cache only when the cache
 * did not change while the fetch was in flight. An optimistic
 * mutation patch (save/delete/whitelist…) landing during the
 * fetch would otherwise be overwritten by the stale fetch
 * result; the caller re-fetches instead (the server snapshot
 * then includes the mutation) rather than patching stale data.
 */
export function shouldApplyFetchedOverview<T>(
  capturedBeforeFetch: T,
  current: T,
): boolean {
  return capturedBeforeFetch === current;
}

/**
 * Own-save echo detection for the file conflict prompt: only the
 * exact content this page just saved is an echo. A boolean flag
 * swallowed the NEXT external change too when it arrived in the
 * same batch as the save patch — the conflict prompt never
 * showed and the AI version silently replaced the saved one.
 */
export function isOwnSaveEcho(
  nextContent: string,
  ownSavedContent: string | null,
): boolean {
  return ownSavedContent !== null && nextContent === ownSavedContent;
}
