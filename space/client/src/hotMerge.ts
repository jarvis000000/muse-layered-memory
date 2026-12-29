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
 *
 * Reset path: success through THIS tracker is not the only
 * proof the server is reachable again — a manual sync /
 * foreground refresh can advance the cached overview past the
 * merged version while backoff is running. seed() is called
 * with the cached version on every poll. A COMPLETE seed (no
 * open file/backup whose content still needs merging) adopts
 * the cached version as merged and clears backoff. An
 * INCOMPLETE seed (a file/backup is open: the overview cache
 * advancing proves nothing about that file's content) never
 * advances merged — a partial merge (overview patched, open
 * file read failed) used to be adopted by the next poll's seed
 * and the retry was swallowed forever. Incomplete seed only
 * clears backoff when the cache moved PAST the failed target
 * (server provably reachable again); seeding the failed target
 * itself changes nothing, so its backoff stands.
 */
export const HOT_MERGE_BACKOFF_BASE_MS = 6_000;
export const HOT_MERGE_BACKOFF_MAX_MS = 300_000;

/**
 * Order two snapshot versions ("capturedAt|counter", composed
 * server-side; the counter is the publish sequence and the
 * primary key, capturedAt breaks counter ties). Returns
 * negative/zero/positive, or null when the pair carries no
 * comparable order (opaque strings with no shared numeric
 * shape) — callers then fall back to plain inequality, the
 * pre-ordering behaviour. A stale poll response (an older
 * getRuns landing after a newer one) must never regress the
 * merged version or clear failure backoff: without an order
 * comparison, seed(V2) clearing backoff followed by a stale
 * observe(V1) merged V1 back over the V2 cache.
 */
export function compareSnapshotVersions(
  a: string,
  b: string,
): number | null {
  if (a === b) return 0;
  const parse = (v: string) => {
    const m = /^(.*)\|(\d+)$/.exec(v);
    return m ? { head: m[1]!, counter: Number(m[2]) } : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa && pb) {
    if (pa.counter !== pb.counter) return pa.counter - pb.counter;
    const ma = capturedAtMs(pa.head);
    const mb = capturedAtMs(pb.head);
    if (Number.isFinite(ma) && Number.isFinite(mb)) return ma - mb;
    return pa.head < pb.head ? -1 : pa.head > pb.head ? 1 : 0;
  }
  if (pa || pb) return null;
  const ma = capturedAtMs(a);
  const mb = capturedAtMs(b);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma - mb;
  // Opaque versions sharing a prefix and differing only in a
  // trailing number ("v1" / "v2") still order numerically.
  const na = /^(.*?)(\d+)$/.exec(a);
  const nb = /^(.*?)(\d+)$/.exec(b);
  if (na && nb && na[1] === nb[1]) return Number(na[2]) - Number(nb[2]);
  return null;
}

/** capturedAt instant: UTC ISO8601, or legacy Asia/Shanghai
 *  "YYYY/MM/DD HH:mm:ss" wall time. NaN if neither. */
function capturedAtMs(value: string): number {
  if (!value) return Number.NaN;
  if (value.includes("T")) return Date.parse(value);
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!m) return Number.NaN;
  return (
    Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) -
    8 * 3600_000
  );
}

/** True when `candidate` is provably not newer than `standing`. */
function notNewer(candidate: string, standing: string | null): boolean {
  if (standing === null) return false;
  if (candidate === standing) return true;
  const cmp = compareSnapshotVersions(candidate, standing);
  return cmp !== null && cmp <= 0;
}

export interface HotMergeTracker {
  /** Version last merged successfully (null = none yet). */
  mergedVersion(): string | null;
  /**
   * Seed from the cached overview version (called every poll).
   * complete=true (default): another path already advanced the
   * whole cache — adopt as merged, reset backoff.
   * complete=false: an open file/backup still needs its content
   * merged, so the overview version alone proves nothing —
   * never adopt; only clear backoff if the cache moved past
   * the last failed target. Seeding the merged version itself,
   * a stale older one, or the failed target changes nothing.
   */
  seed(version: string, complete?: boolean): void;
  /**
   * Observe a polled version. Returns the version to merge now,
   * or null when already merged (or stale — not newer than the
   * merged version), a merge is busy (a newer target is queued
   * in that case and returned by settle()), or failure backoff
   * has not yet elapsed (a later poll re-offers it).
   */
  observe(polledVersion: string, now?: number): string | null;
  /**
   * Settle the in-flight merge for `version`. On success the
   * merged version advances (never regresses past a newer
   * seeded version) and backoff resets; on failure it does
   * not, and the next attempt is delayed exponentially.
   * Returns the next queued version to merge immediately, or
   * null (on failure a queued target waits out the backoff and
   * is re-offered by the next poll).
   */
  settle(version: string, ok: boolean, now?: number): string | null;
}

export function createHotMergeTracker(): HotMergeTracker {
  let merged: string | null = null;
  let busy = false;
  let inFlight: string | null = null;
  let queued: string | null = null;
  let failures = 0;
  let retryNotBefore = 0;
  // Cache advanced past the in-flight merge target via seed():
  // settle() must not regress merged back to its older target.
  // (Kept alongside the order comparison for version pairs
  // with no comparable order.)
  let seededWhileBusy: string | null = null;
  // Last target whose merge failed: an incomplete seed of this
  // exact version is the partial-merge cache, not proof of a
  // complete merge or of server recovery.
  let failedTarget: string | null = null;
  return {
    mergedVersion: () => merged,
    seed(version: string, complete = true) {
      if (!version || notNewer(version, merged)) return;
      if (!complete) {
        // Open file/backup unmerged: do not adopt. Cache past
        // the failed target proves reachability — clear backoff
        // so the (complete) merge of the latest version runs on
        // this poll instead of waiting out the old failure.
        if (failedTarget === null || !notNewer(version, failedTarget)) {
          if (failedTarget === null || version !== failedTarget) {
            failures = 0;
            retryNotBefore = 0;
          }
        }
        if (
          busy &&
          !notNewer(version, inFlight) &&
          !notNewer(version, queued)
        ) {
          queued = version;
        }
        return;
      }
      merged = version;
      failures = 0;
      retryNotBefore = 0;
      if (failedTarget !== null && notNewer(failedTarget, version)) {
        failedTarget = null;
      }
      if (queued !== null && notNewer(queued, version)) queued = null;
      if (busy) seededWhileBusy = version;
    },
    observe(polledVersion: string, now: number = Date.now()) {
      // Stale poll: ignore outright — never merge backwards,
      // never queue over a newer target, never touch backoff.
      if (!polledVersion || notNewer(polledVersion, merged)) return null;
      if (busy) {
        if (
          !notNewer(polledVersion, inFlight) &&
          !notNewer(polledVersion, queued)
        ) {
          queued = polledVersion;
        }
        return null;
      }
      if (now < retryNotBefore) return null;
      busy = true;
      inFlight = polledVersion;
      return polledVersion;
    },
    settle(version: string, ok: boolean, now: number = Date.now()) {
      busy = false;
      inFlight = null;
      const next = queued;
      queued = null;
      const seeded = seededWhileBusy;
      seededWhileBusy = null;
      // The cache already advanced past this target by another
      // path: this settle proves nothing about the current
      // version — success must not regress merged, failure
      // must not re-arm the backoff the seed just cleared.
      // But a seed OLDER than the in-flight target (busy merging
      // V3, cache seeded V2 over merged V1) does not supersede
      // V3: comparable versions decide by order, and only an
      // opaque pair falls back to the seeded-equality rule.
      // Without this, settle(V3, ok) left merged at V2 and the
      // next poll re-merged V3; settle(V3, fail) wrongly
      // cleared the backoff V3's failure should arm.
      const seededCmp =
        seeded !== null && merged === seeded
          ? compareSnapshotVersions(version, seeded)
          : null;
      const superseded =
        (seeded !== null &&
          merged === seeded &&
          (seededCmp === null || seededCmp <= 0)) ||
        (merged !== null &&
          merged !== version &&
          notNewer(version, merged));
      if (!ok) {
        if (superseded) {
          failures = 0;
          retryNotBefore = 0;
          if (!next || notNewer(next, merged)) return null;
          busy = true;
          inFlight = next;
          return next;
        }
        failures += 1;
        failedTarget = version;
        const delay = Math.min(
          HOT_MERGE_BACKOFF_BASE_MS * 2 ** (failures - 1),
          HOT_MERGE_BACKOFF_MAX_MS,
        );
        retryNotBefore = now + delay;
        return null;
      }
      if (!superseded) merged = version;
      if (failedTarget !== null && notNewer(failedTarget, version)) {
        failedTarget = null;
      }
      failures = 0;
      retryNotBefore = 0;
      // A queued target that is already merged (or stale
      // against it) needs no immediate merge.
      if (!next || notNewer(next, merged)) return null;
      busy = true;
      inFlight = next;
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

/**
 * Unified version/identity guard for BOTH overview fetch paths
 * (hot merge and background refresh): a fetched overview may
 * replace the cache only when it is not provably older than the
 * standing cache AND the cache did not change while the fetch
 * was in flight. An older response landing late (background
 * refresh racing a hot merge) must never regress the cache; a
 * cache that changed mid-fetch (optimistic mutation patch, a
 * newer merge) must not be overwritten by a fetch that started
 * before it — the caller retries (hot merge) or keeps the
 * standing cache and re-pends the refresh (background).
 */
export type FetchedOverviewDecision =
  | "apply"
  | "keep-current-stale"
  | "retry-changed";

export function decideFetchedOverview<T extends { snapshotVersion: string }>(
  beforeFetch: T | undefined,
  current: T | undefined,
  fresh: T,
): FetchedOverviewDecision {
  if (current) {
    const cmp = compareSnapshotVersions(
      fresh.snapshotVersion,
      current.snapshotVersion,
    );
    if (cmp !== null && cmp < 0) return "keep-current-stale";
  }
  if (beforeFetch !== current) return "retry-changed";
  return "apply";
}

/** Resolve a fetched overview against the standing cache:
 * the value the cache should hold after the fetch settles. */
export function resolveFetchedOverview<T extends { snapshotVersion: string }>(
  beforeFetch: T | undefined,
  current: T | undefined,
  fresh: T,
): { decision: FetchedOverviewDecision; value: T } {
  const decision = decideFetchedOverview(beforeFetch, current, fresh);
  return {
    decision,
    value: decision === "apply" || !current ? fresh : current,
  };
}

/**
 * Leave-flush throttle (per tab): visibilitychange(hidden) and
 * pagehide fire back-to-back on leave, and repeated tab
 * switching used to send a leave flush per switch (each one
 * retrying failed ops server-side). One leave flush per window;
 * ops enqueued inside the window still land via the next leave,
 * manual flush, or the stranded-queue recovery. Cross-tab
 * failed-op retries are additionally backed off server-side.
 */
export const LEAVE_FLUSH_THROTTLE_MS = 30_000;

export function shouldFlushOnLeave(
  lastFlushAtMs: number,
  nowMs: number,
): boolean {
  return nowMs - lastFlushAtMs >= LEAVE_FLUSH_THROTTLE_MS;
}
