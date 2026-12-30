// Round-5 audit regression tests (TS space surface): incremental
// import completeness, hot-merge partial failure (App integration
// layer, not just the tracker pure functions), CAS overlay retry,
// cross-kind sibling absence guard, restriction scan cache
// completeness, corrupt desired state, stranded-flush backoff,
// storeSnapshot side-effect freshness, inventory added/removed
// overlap parity, and the low-severity batch.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  codePointLength,
  collectedFileTransfer,
  duplicateSnapshotKey,
  failedFlushBackoffMs,
  leaveFlushIncludesFailed,
  parseBoolDesiredState,
  pendingClaimReport,
  queuedSiblingGuardSql,
  restrictionScanCachePlan,
  snapshotFileContentComplete,
  snapshotSideEffectsFresh,
  strandedFlushEligible,
} from "../server/src/serverLogic.ts";
import {
  parseInventoryScopeState,
  scopePathsOverlap,
  validateInventoryScopeEdit,
} from "../server/src/pathPolicy.ts";
import {
  createHotMergeTracker,
  resolveFetchedOverview,
  shouldFlushOnLeave,
  LEAVE_FLUSH_THROTTLE_MS,
  HOT_MERGE_BACKOFF_BASE_MS,
} from "../client/src/hotMerge.ts";
import { runHotMergeSnapshot } from "../client/src/App.tsx";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const PRIVILEGED = readSourceConcat("server/src/privileged.ts", "server/src/privileged");
const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");

describe("高2 incremental import completeness", () => {
  const hash = "a".repeat(64);
  test("stored-incomplete + collect complete re-transfers despite same hash", () => {
    expect(
      collectedFileTransfer({
        knownHash: hash,
        knownHasContent: false,
        contentHash: hash,
        chars: 5,
        content: "hello",
        truncated: false,
        contentHashMatchesContent: true,
      }),
    ).toEqual({ changed: true, truncated: false, chars: 5 });
  });
  test("stored-complete + same hash stays incremental", () => {
    expect(
      collectedFileTransfer({
        knownHash: hash,
        knownHasContent: true,
        contentHash: hash,
        chars: 5,
        content: "hello",
        truncated: false,
        contentHashMatchesContent: true,
      }).changed,
    ).toBe(false);
  });
  test("empty content with full chars/hash is truncated, never complete", () => {
    const t = collectedFileTransfer({
      knownHash: hash,
      knownHasContent: false,
      contentHash: hash,
      chars: 120,
      content: "",
      truncated: false,
      contentHashMatchesContent: false,
    });
    expect(t.truncated).toBe(true);
    expect(
      snapshotFileContentComplete({ truncated: false, chars: 120, content: "" }),
    ).toBe(false);
    expect(
      snapshotFileContentComplete({ truncated: false, chars: 0, content: "" }),
    ).toBe(true);
  });
  test("hash-verified content heals wrong chars instead of truncating", () => {
    expect(
      collectedFileTransfer({
        knownHash: "b".repeat(64),
        knownHasContent: true,
        contentHash: hash,
        chars: 999,
        content: "hello",
        truncated: false,
        contentHashMatchesContent: true,
      }),
    ).toEqual({ changed: true, truncated: false, chars: 5 });
  });
  test("astral chars: code-point chars is complete, real truncation still flags", () => {
    // 🍷 is 1 code point / 2 UTF-16 units; collector chars counts
    // code points (IDENTITY.md: chars 1782 vs JS length 1783).
    const content = "薇拉🍷".repeat(10);
    expect(codePointLength(content)).toBe(30);
    expect(content.length).toBe(40);
    expect(
      snapshotFileContentComplete({ truncated: false, chars: 30, content }),
    ).toBe(true);
    expect(
      collectedFileTransfer({
        knownHash: hash,
        knownHasContent: false,
        contentHash: hash,
        chars: 30,
        content,
        truncated: false,
        contentHashMatchesContent: true,
      }),
    ).toEqual({ changed: true, truncated: false, chars: 30 });
    // Genuinely short carried content still truncates.
    expect(
      snapshotFileContentComplete({ truncated: false, chars: 31, content }),
    ).toBe(false);
    expect(
      collectedFileTransfer({
        knownHash: hash,
        knownHasContent: true,
        contentHash: hash,
        chars: 31,
        content,
        truncated: false,
        contentHashMatchesContent: false,
      }).truncated,
    ).toBe(true);
  });
  test("wiring: known hasContent, fingerprint cannot swallow changed, unchanged bypass", () => {
    expect(ACTIONS).toContain("hasContent: snapshotFileContentComplete(f)");
    expect(ACTIONS).toContain("const hasChangedEntries =");
    expect(ACTIONS).toContain("if (!snapshotFileContentComplete(f)) f.truncated = true;");
    expect(PRIVILEGED).toContain("knownIncompleteNeedsTransfer");
    expect(PRIVILEGED).toContain("hasContent: z.boolean().default(false)");
  });
});

describe("高3 hot merge partial failure (App integration)", () => {
  const V = (n: number) => `2026-12-29T00:00:00Z|${n}`;
  function harness(fileError: () => string) {
    const tracker = createHotMergeTracker();
    tracker.seed(V(1));
    let overviewCache: {
      snapshotVersion: string;
      files: Array<{ path: string }>;
      backups: Array<{ name: string }>;
    } = {
      snapshotVersion: V(1),
      files: [{ path: "~/MEMORY.md" }],
      backups: [],
    };
    let fileCache: unknown = { content: "old", error: "" };
    const deps = {
      tracker,
      getOverview: async () => ({
        snapshotVersion: V(2),
        files: [{ path: "~/MEMORY.md" }],
        backups: [] as Array<{ name: string }>,
      }),
      readFile: async () => ({ content: "new", error: fileError() }),
      readBackup: async () => ({ content: "", error: "" }),
      getOverviewCache: () => overviewCache,
      setOverviewCache: (o: typeof overviewCache) => {
        overviewCache = o;
      },
      getFileCache: () => fileCache,
      setFileCache: (_p: string, f: unknown) => {
        fileCache = f;
      },
      getBackupCache: () => undefined,
      setBackupCache: () => undefined,
      getView: () => ({ type: "file" as const, path: "~/MEMORY.md" }),
    };
    return {
      tracker,
      deps,
      overview: () => overviewCache,
      file: () => fileCache as { content: string },
    };
  }

  test("overview ok + open file fails: cache unpatched, seed cannot swallow, retry merges", async () => {
    let failing = true;
    const h = harness(() => (failing ? "read failed" : ""));
    expect(h.tracker.observe(V(2), 0)).toBe(V(2));
    await runHotMergeSnapshot(h.deps, V(2));
    // Partial failure: overview cache NOT advanced to V2, merged
    // stays V1, file cache untouched.
    expect(h.overview().snapshotVersion).toBe(V(1));
    expect(h.file().content).toBe("old");
    expect(h.tracker.mergedVersion()).toBe(V(1));
    // Next poll seeds the (still V1) cache incompletely and the
    // target is re-offered after backoff — not swallowed.
    h.tracker.seed(h.overview().snapshotVersion, false);
    expect(h.tracker.observe(V(2), 1)).toBeNull(); // backoff
    failing = false;
    const retryAt = Date.now() + HOT_MERGE_BACKOFF_BASE_MS + 1000;
    expect(h.tracker.observe(V(2), retryAt)).toBe(V(2));
    await runHotMergeSnapshot(h.deps, V(2));
    expect(h.overview().snapshotVersion).toBe(V(2));
    expect(h.file().content).toBe("new");
    expect(h.tracker.mergedVersion()).toBe(V(2));
  });

  test("incomplete seed of the failed target never adopts or clears backoff", () => {
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(2), 0)).toBe(V(2));
    expect(t.settle(V(2), false, 0)).toBeNull();
    // Simulate a cache that DID advance to V2 (background
    // refresh) while a file is open: incomplete seed must not
    // adopt V2 as merged nor clear the failure backoff.
    t.seed(V(2), false);
    expect(t.mergedVersion()).toBe(V(1));
    expect(t.observe(V(2), 1)).toBeNull();
    expect(t.observe(V(2), HOT_MERGE_BACKOFF_BASE_MS)).toBe(V(2));
  });

  test("cache changing under the fetch never settles success unapplied", async () => {
    const h = harness(() => "");
    let reads = 0;
    const deps = {
      ...h.deps,
      readFile: async () => {
        reads += 1;
        // File cache identity changes during every read.
        h.deps.setFileCache("~/MEMORY.md", { content: `edit${reads}`, error: "" });
        return { content: "new", error: "" };
      },
    };
    expect(h.tracker.observe(V(2), 0)).toBe(V(2));
    await runHotMergeSnapshot(deps, V(2));
    expect(reads).toBe(3); // bounded pair retries
    expect(h.overview().snapshotVersion).toBe(V(1)); // not applied
    expect(h.tracker.mergedVersion()).toBe(V(1)); // not settled ok
  });

  test("background-refresh guard: stale response and mid-fetch change keep cache", () => {
    const v2 = { snapshotVersion: V(2) };
    const v1 = { snapshotVersion: V(1) };
    const v3 = { snapshotVersion: V(3) };
    expect(resolveFetchedOverview(v2, v2, v1)).toEqual({
      decision: "keep-current-stale",
      value: v2,
    });
    expect(resolveFetchedOverview(v1, v2, v3)).toEqual({
      decision: "retry-changed",
      value: v2,
    });
    expect(resolveFetchedOverview(v2, v2, v3)).toEqual({
      decision: "apply",
      value: v3,
    });
    // Both paths share the guard in App wiring.
    expect(APP).toContain("resolveFetchedOverview(before, current, fresh)");
    expect(APP).toContain("resolveFetchedOverview(\n          beforeOverview,");
  });
});

describe("中11 storeSnapshot CAS overlay retry", () => {
  test("overlay on a fresh clone per attempt cannot double-delete", () => {
    // Simulate the delete-lines overlay: remove first matching
    // line. Re-overlaying the same object removes the second
    // identical line too; a pristine clone per attempt does not.
    const pristine = { content: "dup\nkeep\ndup\n" };
    const overlay = (snap: { content: string }) => {
      const lines = snap.content.split("\n");
      lines.splice(lines.indexOf("dup"), 1);
      snap.content = lines.join("\n");
    };
    const attempt1 = JSON.parse(JSON.stringify(pristine));
    overlay(attempt1); // CAS loses
    const attempt2 = JSON.parse(JSON.stringify(pristine));
    overlay(attempt2); // retry from pristine
    expect(attempt2.content).toBe("keep\ndup\n");
    expect(pristine.content).toBe("dup\nkeep\ndup\n");
  });
  test("wiring: pristine clone per CAS attempt", () => {
    expect(ACTIONS).toContain("const pristine = JSON.parse(JSON.stringify(parsed))");
    expect(ACTIONS).toContain(
      "const candidate = JSON.parse(JSON.stringify(pristine))",
    );
    expect(ACTIONS).not.toContain(
      "await applyPendingWriteOpsToSnapshot(ctx, parsed);",
    );
  });
});

describe("中12 cross-kind sibling absence guard", () => {
  test("absence guard SQL blocks transition when a cross-kind sibling appears", () => {
    const db = new Database(":memory:");
    db.exec(
      "create table write_queue (id integer primary key, dedupe_key text, status text, payload_hash text)",
    );
    db.exec(
      "insert into write_queue values (1, 'save-file:~/a.md', 'flushing', 'x')",
    );
    const guard = queuedSiblingGuardSql(null, "delete-file:~/a.md");
    const transition = () =>
      db
        .query(
          `update write_queue set status='failed' where id=1 and status='flushing' and ${guard} returning id`,
        )
        .all();
    // No cross-kind sibling yet: transition lands.
    expect(transition().length).toBe(1);
    // Reset, queue a cross-kind sibling: guard blocks.
    db.exec("update write_queue set status='flushing' where id=1");
    db.exec(
      "insert into write_queue values (2, 'delete-file:~/a.md', 'pending', 'y')",
    );
    expect(transition().length).toBe(0);
    db.close();
  });
  test("wiring: absence guard for every related key, not just same-key", () => {
    expect(ACTIONS).toContain("for (const key of relatedKeys)");
    expect(ACTIONS).toContain("if (!seenKeys.has(key))");
  });
});

describe("中13 restriction scan cache completeness", () => {
  const hash = "c".repeat(64);
  test("partial files neither reuse nor populate the cache", () => {
    expect(
      restrictionScanCachePlan({
        truncated: true,
        chars: 100,
        content: "",
        contentHash: hash,
        carriedHash: "d".repeat(64),
        fallbackHash: "fb",
      }),
    ).toEqual({ complete: false, cacheKey: null });
    expect(
      restrictionScanCachePlan({
        truncated: false,
        chars: 100,
        content: "short",
        contentHash: hash,
        fallbackHash: "fb",
      }).complete,
    ).toBe(false);
    // Hash mismatch: carried content is not the hashed bytes.
    expect(
      restrictionScanCachePlan({
        truncated: false,
        chars: 5,
        content: "hello",
        contentHash: hash,
        carriedHash: "d".repeat(64),
        fallbackHash: "fb",
      }).complete,
    ).toBe(false);
  });
  test("complete files cache under a completeness-keyed v3 key", () => {
    expect(
      restrictionScanCachePlan({
        truncated: false,
        chars: 5,
        content: "hello",
        contentHash: hash,
        carriedHash: hash,
        fallbackHash: "fb",
      }),
    ).toEqual({ complete: true, cacheKey: `full-line-v3:complete:${hash}` });
    expect(ACTIONS).toContain("restrictionScanCachePlan({");
    expect(ACTIONS).not.toContain("full-line-v2:");
  });
});

describe("中14 corrupt desired state", () => {
  test("bool desired: garbage corrupt, legacy valid, absent default", () => {
    expect(parseBoolDesiredState("garbage", true).corrupt).toBe(true);
    expect(parseBoolDesiredState('{"enabled":"yes"}', false).corrupt).toBe(true);
    expect(parseBoolDesiredState("[1]", false).corrupt).toBe(true);
    expect(parseBoolDesiredState("0", true)).toMatchObject({
      enabled: false,
      corrupt: false,
    });
    expect(parseBoolDesiredState("", true)).toMatchObject({
      enabled: true,
      present: false,
      corrupt: false,
    });
  });
  test("inventory desired: corrupt JSON/shape is corrupt, not empty-authoritative", () => {
    expect(parseInventoryScopeState("{nope").corrupt).toBe(true);
    expect(parseInventoryScopeState('{"added":"x"}').corrupt).toBe(true);
    expect(
      parseInventoryScopeState('{"added":[{"path":42,"kind":"file"}]}').corrupt,
    ).toBe(true);
    expect(parseInventoryScopeState("").corrupt).toBe(false);
    expect(
      parseInventoryScopeState(
        '{"added":[{"path":"notes/","kind":"dir"}],"removedDefaults":[],"settingId":"s1","updatedAt":"t"}',
      ),
    ).toMatchObject({ corrupt: false, settingId: "s1" });
    // Legacy state missing optional fields still parses.
    expect(parseInventoryScopeState('{"added":[]}').corrupt).toBe(false);
  });
  test("wiring: reads never migrate/write; corrupt errors preserve raw", () => {
    expect(ACTIONS).not.toContain("migrateLegacy");
    expect(ACTIONS).toContain("parseInventoryScopeState(raw)");
    expect(ACTIONS).toContain("已保留原值未覆盖");
  });
});

describe("中15 stranded flush backoff and batching", () => {
  const now = 10 * 60_000;
  const row = (
    status: string,
    attempts: number,
    createdAgo: number,
    updatedAgo: number,
  ) => ({
    status,
    attempts,
    createdAtMs: now - createdAgo,
    updatedAtMs: now - updatedAgo,
  });
  test("just-failed op does not re-wake on the next poll", () => {
    const justFailed = row("failed", 1, 10 * 60_000, 6_000);
    expect(strandedFlushEligible([justFailed], now, 120_000)).toBe(false);
    const backedOff = row("failed", 1, 10 * 60_000, failedFlushBackoffMs(1));
    expect(strandedFlushEligible([backedOff], now, 120_000)).toBe(true);
    // Second failure backs off longer.
    expect(failedFlushBackoffMs(2)).toBeGreaterThan(failedFlushBackoffMs(1));
    expect(
      strandedFlushEligible(
        [row("failed", 2, 10 * 60_000, failedFlushBackoffMs(1))],
        now,
        120_000,
      ),
    ).toBe(false);
  });
  test("attempts-exhausted failed never triggers fresh pending", () => {
    const exhausted = row("failed", 3, 60 * 60_000, 60 * 60_000);
    const freshPending = row("pending", 0, 5_000, 5_000);
    expect(
      strandedFlushEligible([exhausted, freshPending], now, 120_000),
    ).toBe(false);
    expect(strandedFlushEligible([exhausted], now, 120_000, true)).toBe(false);
  });
  test("stranded pending triggers; fresh pending batches", () => {
    expect(
      strandedFlushEligible([row("pending", 0, 121_000, 121_000)], now, 120_000),
    ).toBe(true);
    expect(
      strandedFlushEligible([row("pending", 0, 5_000, 5_000)], now, 120_000),
    ).toBe(false);
  });
  test("leave flush skips failed ops inside backoff (multi-tab)", () => {
    expect(leaveFlushIncludesFailed(row("failed", 1, 600_000, 1_000), now)).toBe(
      false,
    );
    expect(
      leaveFlushIncludesFailed(
        row("failed", 1, 600_000, failedFlushBackoffMs(1)),
        now,
      ),
    ).toBe(true);
  });
});

describe("中16 storeSnapshot side-effect freshness", () => {
  test("older store side effects are blocked by a newer standing snapshot", () => {
    expect(
      snapshotSideEffectsFresh(
        "2026-12-29T02:00:00Z",
        "2026-12-29T01:00:00Z",
      ),
    ).toBe(false);
    expect(
      snapshotSideEffectsFresh(
        "2026-12-29T01:00:00Z",
        "2026-12-29T01:00:00Z",
      ),
    ).toBe(true);
    expect(snapshotSideEffectsFresh(null, "2026-12-29T01:00:00Z")).toBe(true);
  });
  test("wiring: every side effect re-checks freshness", () => {
    expect(ACTIONS).toContain("const sideEffectsFresh = async ()");
    expect(
      ACTIONS.split("await sideEffectsFresh()").length - 1,
    ).toBeGreaterThanOrEqual(5);
    expect(ACTIONS).toContain("stillFresh: sideEffectsFresh");
  });
});

describe("中17 inventory added/removed overlap parity (Python)", () => {
  test("added dir ancestor of removed pattern is rejected", () => {
    const r = validateInventoryScopeEdit(
      ["memory/"],
      ["memory/topics/*.md"],
      true,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("重叠");
  });
  test("overlap predicate mirrors Python _scope_matches both directions", () => {
    expect(scopePathsOverlap("memory", "memory/topics/*.md")).toBe(true);
    expect(scopePathsOverlap("notes", "memory/topics/*.md")).toBe(false);
    expect(scopePathsOverlap("memory/topics/foo.md", "memory/topics/*.md")).toBe(
      true,
    );
  });
  test("non-overlapping edit still passes", () => {
    expect(
      validateInventoryScopeEdit(["notes/"], ["memory/topics/*.md"], true).ok,
    ).toBe(true);
  });
});

describe("low batch", () => {
  test("duplicate snapshot paths/names are detected for rejection", () => {
    expect(duplicateSnapshotKey(["~/a.md", "~/b.md", "~/a.md"])).toBe("~/a.md");
    expect(duplicateSnapshotKey(["~/a.md", "~/b.md"])).toBeNull();
    expect(ACTIONS).toContain("快照含重复文件路径");
    expect(PRIVILEGED).toContain("脚本采集的快照含重复文件路径");
  });
  test("pending claim: mirror failure reported, capped honest", () => {
    expect(
      pendingClaimReport({ candidateCount: 150, cap: 100, mirrorError: "" }),
    ).toEqual({ capped: true, error: "" });
    // Candidates over cap is capped even if this call won fewer.
    expect(
      pendingClaimReport({ candidateCount: 101, cap: 100, mirrorError: "db down" })
        .capped,
    ).toBe(true);
    const r = pendingClaimReport({
      candidateCount: 3,
      cap: 100,
      mirrorError: "db down",
    });
    expect(r.capped).toBe(false);
    expect(r.error).toContain("领取结果有效");
    expect(ACTIONS).toContain("pendingClaimReport({");
  });
  test("leave flush throttle: repeated tab switches deduped", () => {
    expect(shouldFlushOnLeave(0, 100_000)).toBe(true);
    expect(shouldFlushOnLeave(100_000, 100_000 + 1_000)).toBe(false);
    expect(
      shouldFlushOnLeave(100_000, 100_000 + LEAVE_FLUSH_THROTTLE_MS),
    ).toBe(true);
    expect(APP).toContain("shouldFlushOnLeave(lastFlushOnLeaveRef.current, now)");
  });
});
