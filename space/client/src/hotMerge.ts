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
 * dropped. Here failure keeps the old merged version (next poll
 * re-offers the same target), and a newer target seen mid-merge
 * is queued and merged right after the current one settles.
 */
export interface HotMergeTracker {
  /** Version last merged successfully (null = none yet). */
  mergedVersion(): string | null;
  /** Seed from the initially loaded overview (no merge needed). */
  seed(version: string): void;
  /**
   * Observe a polled version. Returns the version to merge now,
   * or null when already merged / a merge is busy (the target is
   * queued in that case and returned by settle()).
   */
  observe(polledVersion: string): string | null;
  /**
   * Settle the in-flight merge for `version`. On success the
   * merged version advances; on failure it does not, so the next
   * poll re-offers the target. Returns the next queued version
   * to merge immediately, or null.
   */
  settle(version: string, ok: boolean): string | null;
}

export function createHotMergeTracker(): HotMergeTracker {
  let merged: string | null = null;
  let busy = false;
  let queued: string | null = null;
  return {
    mergedVersion: () => merged,
    seed(version: string) {
      if (merged === null && version) merged = version;
    },
    observe(polledVersion: string) {
      if (!polledVersion || polledVersion === merged) return null;
      if (busy) {
        queued = polledVersion;
        return null;
      }
      busy = true;
      return polledVersion;
    },
    settle(version: string, ok: boolean) {
      busy = false;
      if (ok) merged = version;
      const next = queued;
      queued = null;
      // A queued target that is already merged (or the failed
      // target itself — the next poll re-offers it) needs no
      // immediate merge.
      if (!next || next === merged || next === version) return null;
      busy = true;
      return next;
    },
  };
}
