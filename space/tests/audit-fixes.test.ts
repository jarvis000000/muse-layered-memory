// Audit-fix behavior tests (2026-12-28 round): whitelist prune
// guard, optimistic-update rollback wiring, dedupe unique index,
// done-proof retention, setting reconciliation, isOwner explicit
// false, non-owner redaction, update-check overwrite guard,
// pending-push claim, hookDesired clear guard, task-status guards,
// force-refresh dedupe, client hot-merge retry, limit truncation.
// Pure verdicts are exercised directly; actions.ts cannot be
// imported here (space SDK tarball), so its wiring is pinned by
// text assertions, and the partial unique index semantics are
// exercised against an in-memory SQLite database.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PUSH_CLAIM_TTL_MS,
  cappedList,
  casMutate,
  isOwnerViewer,
  markPushedDecision,
  pushClaimable,
  selectDoneRowsToPrune,
  settingReconciliation,
  shouldClearHookDesired,
  snapshotContentComplete,
  updateCheckingMayOverwrite,
  updateResultMayOverwrite,
  whitelistPruneVerdict,
} from "../server/src/serverLogic.ts";
import {
  HOT_MERGE_BACKOFF_BASE_MS,
  HOT_MERGE_BACKOFF_MAX_MS,
  createHotMergeTracker,
} from "../client/src/hotMerge.ts";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const SCHEMA = readFileSync(
  join(import.meta.dir, "../server/src/schema.ts"),
  "utf8",
);

describe("1 whitelist prune guard", () => {
  const base = {
    linePresent: false,
    filePresent: true,
    contentComplete: true,
    hasUnlandedWrite: false,
    hasLandedDelete: false,
  };
  test("line still present keeps the record", () => {
    expect(whitelistPruneVerdict({ ...base, linePresent: true })).toBe(
      "keep-valid",
    );
  });
  test("missing file without landed-delete proof is not pruned", () => {
    expect(whitelistPruneVerdict({ ...base, filePresent: false })).toBe(
      "keep-unproven",
    );
  });
  test("missing file with landed delete proof prunes", () => {
    expect(
      whitelistPruneVerdict({
        ...base,
        filePresent: false,
        hasLandedDelete: true,
      }),
    ).toBe("prune-stale");
  });
  test("truncated/incomplete content never proves a line gone", () => {
    expect(whitelistPruneVerdict({ ...base, contentComplete: false })).toBe(
      "keep-unproven",
    );
  });
  test("unlanded save/delete/delete-lines blocks pruning", () => {
    expect(
      whitelistPruneVerdict({ ...base, hasUnlandedWrite: true }),
    ).toBe("keep-unproven");
    expect(
      whitelistPruneVerdict({
        ...base,
        filePresent: false,
        hasLandedDelete: true,
        hasUnlandedWrite: true,
      }),
    ).toBe("keep-unproven");
  });
  test("complete file with the line gone prunes", () => {
    expect(whitelistPruneVerdict(base)).toBe("prune-stale");
  });
  test("snapshotContentComplete: truncated/chars/hash mismatch", () => {
    const ok = {
      truncated: false,
      chars: 3,
      content: "abc",
      contentHash: "",
    };
    expect(snapshotContentComplete(ok)).toBe(true);
    expect(snapshotContentComplete({ ...ok, truncated: true })).toBe(false);
    expect(snapshotContentComplete({ ...ok, chars: 10 })).toBe(false);
    const hash = "a".repeat(64);
    expect(
      snapshotContentComplete({ ...ok, contentHash: hash, carriedHash: hash }),
    ).toBe(true);
    expect(
      snapshotContentComplete({
        ...ok,
        contentHash: hash,
        carriedHash: "b".repeat(64),
      }),
    ).toBe(false);
  });
  test("prune queries active writes unbounded + landed deletes by path", () => {
    expect(ACTIONS).toContain("Two bounded queries instead of one capped scan");
    expect(ACTIONS).toContain("whitelistPaths.map((path) => `delete-file:${path}`)");
  });
});

describe("2 optimistic update / enqueue atomicity", () => {
  test("save/delete roll back snapshot and restore cancelled ops", () => {
    expect(ACTIONS).toContain("rollbackSnapshotFile");
    expect(ACTIONS).toContain("restoreCancelledWriteOps");
    expect(ACTIONS).toContain("保存入队失败，已回滚空间快照、未保存");
  });
  test("deleteFile defers whitelist pruning until the delete lands", () => {
    const start = ACTIONS.indexOf("deleteFile: defineAction");
    const end = ACTIONS.indexOf("deleteBackups: defineAction", start);
    const body = ACTIONS.slice(start, end);
    expect(body).not.toContain("pruneStaleWhitelist(");
    expect(body).toContain("prunedWhitelist: 0");
  });
  test("hook desired / backups / delete-lines roll back on enqueue failure", () => {
    expect(ACTIONS).toContain("未删除");
    expect(ACTIONS).toContain("stageDrafts");
  });
});

describe("3 dedupe unique constraint / race", () => {
  test("partial unique index semantics in SQLite", () => {
    const db = new Database(":memory:");
    db.run(
      "CREATE TABLE write_queue (id INTEGER PRIMARY KEY, dedupe_key TEXT, status TEXT, payload_hash TEXT)",
    );
    db.run(
      "CREATE UNIQUE INDEX write_queue_active_dedupe_key ON write_queue (dedupe_key) WHERE status IN ('pending', 'failed')",
    );
    db.run(
      "INSERT INTO write_queue VALUES (1, 'save-file:a', 'pending', 'h1')",
    );
    // Second active op for the same key is rejected.
    expect(() =>
      db.run(
        "INSERT INTO write_queue VALUES (2, 'save-file:a', 'failed', 'h2')",
      ),
    ).toThrow();
    // One flushing + one queued behind is allowed.
    db.run("UPDATE write_queue SET status='flushing' WHERE id=1");
    db.run(
      "INSERT INTO write_queue VALUES (2, 'save-file:a', 'pending', 'h2')",
    );
    // Done history never blocks.
    db.run("UPDATE write_queue SET status='done' WHERE id=1");
    db.run("UPDATE write_queue SET status='done' WHERE id=2");
    db.run(
      "INSERT INTO write_queue VALUES (3, 'save-file:a', 'pending', 'h3')",
    );
    db.close();
  });
  test("schema declares the index; enqueue ensures it and retries races", () => {
    expect(SCHEMA).toContain('uniqueIndex("write_queue_active_dedupe_key")');
    expect(ACTIONS).toContain("ensureWriteQueueDedupeIndex");
    expect(ACTIONS).toContain("ENQUEUE_RACE");
    expect(ACTIONS).toContain("payloadHash");
  });
});

describe("4 done-proof retention + setting reconciliation", () => {
  test("latest proof per setting kind survives the keep-100 prune", () => {
    const rows: Array<{ id: number; kind: string; dedupeKey: string }> = [];
    for (let i = 0; i < 150; i++) {
      rows.push({ id: 1000 - i, kind: "save-file", dedupeKey: `save-file:${i}` });
    }
    // Proof rows older than the newest 100 done rows.
    rows.push({ id: 10, kind: "praise-memory-setting", dedupeKey: "praise" });
    rows.push({ id: 9, kind: "evidence-card-setting", dedupeKey: "evidence" });
    rows.push({ id: 8, kind: "inventory-scope-setting", dedupeKey: "inv" });
    rows.push({ id: 7, kind: "whitelist-sync", dedupeKey: "whitelist" });
    rows.push({ id: 6, kind: "praise-memory-setting", dedupeKey: "praise" });
    const prune = selectDoneRowsToPrune(rows, 100);
    expect(prune).not.toContain(10);
    expect(prune).not.toContain(9);
    expect(prune).not.toContain(8);
    expect(prune).not.toContain(7);
    // Older proof for the same key is prunable.
    expect(prune).toContain(6);
    expect(prune.length).toBe(51);
  });
  const row = (status: string, settingId: string, enabled?: boolean) => ({
    status,
    payloadJson: JSON.stringify({ settingId, enabled }),
  });
  test("done proof with matching settingId/enabled is landed", () => {
    expect(
      settingReconciliation(
        { settingId: "s1", present: true, enabled: true },
        [row("done", "s1", true)],
        false,
      ),
    ).toBe("");
    // Same settingId but opposite boolean proves nothing.
    expect(
      settingReconciliation(
        { settingId: "s1", present: true, enabled: true },
        [row("done", "s1", false)],
        false,
      ),
    ).toBe("unconfirmed");
  });
  test("active desired op reports pending/flushing/failed", () => {
    for (const status of ["pending", "flushing", "failed"] as const) {
      expect(
        settingReconciliation(
          { settingId: "s1", present: true, enabled: false },
          [row(status, "s1", false)],
          false,
        ),
      ).toBe(status);
    }
  });
  test("active other / legacy / missing proof is never landed", () => {
    expect(
      settingReconciliation(
        { settingId: "s1", present: true, enabled: true },
        [row("pending", "other", true)],
        false,
      ),
    ).toBe("unconfirmed");
    expect(
      settingReconciliation({ settingId: null, present: true }, [], false),
    ).toBe("unconfirmed");
    expect(
      settingReconciliation(
        { settingId: "s1", present: true },
        [],
        true,
      ),
    ).toBe("enqueue-failed");
  });
  test("never-set default is landed unless a done op contradicts it", () => {
    expect(
      settingReconciliation(
        { settingId: null, present: false, enabled: true },
        [],
        false,
      ),
    ).toBe("");
    expect(
      settingReconciliation(
        { settingId: null, present: false, enabled: true },
        [row("done", "old", false)],
        false,
      ),
    ).toBe("unconfirmed");
  });
  test("evidence/inventory wiring carries settingId + pendingStatus", () => {
    expect(ACTIONS).toContain("evidence_card_enqueue_failed");
    expect(ACTIONS).toContain("inventory_scope_enqueue_failed");
    expect(ACTIONS).toContain("loadEvidencePendingStatus");
    expect(ACTIONS).toContain("loadInventoryPendingStatus");
    expect(APP).toContain("evidenceRetryable");
    expect(APP).toContain("scopeRetryable");
  });
});

describe("5 isOwner explicit false + non-owner redaction", () => {
  test("explicit false never falls back to local owner userId", () => {
    expect(
      isOwnerViewer({
        isOwner: false,
        source: "local",
        userId: "owner-1",
        ownerUserId: "owner-1",
      }),
    ).toBe(false);
    expect(isOwnerViewer({ isOwner: true, source: "peer" })).toBe(true);
  });
  test("missing flag keeps the legacy local-owner heuristic", () => {
    expect(
      isOwnerViewer({
        source: "local",
        userId: "owner-1",
        ownerUserId: "owner-1",
      }),
    ).toBe(true);
    expect(
      isOwnerViewer({
        source: "local",
        userId: "someone-else",
        ownerUserId: "owner-1",
      }),
    ).toBe(false);
    expect(isOwnerViewer(null)).toBe(false);
    expect(isOwnerViewer(undefined)).toBe(false);
  });
  test("checkUpdate non-owner returns empty About, never loadAbout", () => {
    const start = ACTIONS.indexOf("checkUpdate: defineAction");
    const body = ACTIONS.slice(start, start + 2000);
    expect(body).toContain('emptyAbout("只有用户能检查更新。")');
    // The only loadAbout call left is the owner path after start.
    expect(body.indexOf("loadAbout(ctx)")).toBeGreaterThan(
      body.indexOf("startUpdateCheckWake"),
    );
  });
  test("inventory scope non-owner is redacted, prev never echoed", () => {
    expect(ACTIONS).toContain("redact");
    const start = ACTIONS.indexOf("setInventoryScope: defineAction");
    const body = ACTIONS.slice(start, start + 3000);
    // Non-owner branch returns before the stored scope is even read.
    expect(body.indexOf("redact: true")).toBeLessThan(
      body.indexOf("loadInventoryScopeState(ctx)"),
    );
    expect(body).toContain("Never echo the stored scope back to a non-owner.");
  });
});

describe("6 update-check overwrite race + pending-push claim", () => {
  test("old run result cannot overwrite a newer check state", () => {
    expect(updateResultMayOverwrite(undefined, 5)).toBe(true);
    expect(updateResultMayOverwrite(5, 5)).toBe(true);
    expect(updateResultMayOverwrite(6, 5)).toBe(false);
  });
  test("checking stamp cannot overwrite a landed result", () => {
    expect(updateCheckingMayOverwrite({ status: "unknown" }, 5)).toBe(true);
    expect(
      updateCheckingMayOverwrite({ checkRunId: 5, status: "checking" }, 5),
    ).toBe(true);
    expect(
      updateCheckingMayOverwrite({ checkRunId: 5, status: "up-to-date" }, 5),
    ).toBe(false);
    expect(
      updateCheckingMayOverwrite({ checkRunId: 6, status: "checking" }, 5),
    ).toBe(false);
  });
  test("CAS mutate: committed only when the desired state lands", async () => {
    // Injected in-memory store: raw string + CAS on raw equality,
    // exactly the app_state contract actions.ts wires in.
    const makeStore = (initial: string) => {
      let raw = initial;
      return {
        deps: {
          readRaw: async () => raw,
          parse: (r: string) => (r ? JSON.parse(r) : { v: 0 }),
          cas: async (prevRaw: string, next: { v: number }) => {
            if (raw !== prevRaw) return false;
            raw = JSON.stringify(next);
            return true;
          },
        },
        raw: () => raw,
      };
    };
    // Lands first try.
    const a = makeStore("");
    expect(await casMutate(a.deps, () => ({ v: 1 }))).toEqual({
      state: { v: 1 },
      committed: true,
    });
    expect(a.raw()).toBe('{"v":1}');
    // Null verdict (a newer writer owns the state): not committed,
    // state untouched — a caller must not report success.
    const b = makeStore('{"v":9}');
    expect(await casMutate(b.deps, () => null)).toEqual({
      state: { v: 9 },
      committed: false,
    });
    expect(b.raw()).toBe('{"v":9}');
    // Already the desired state: committed without a write.
    const c = makeStore('{"v":3}');
    expect(await casMutate(c.deps, () => ({ v: 3 }))).toEqual({
      state: { v: 3 },
      committed: true,
    });
    // Lost race once, recompute from the freshest state, then land.
    const d = makeStore('{"v":1}');
    let casCalls = 0;
    const flaky = {
      ...d.deps,
      cas: async (prevRaw: string, next: { v: number }) => {
        casCalls += 1;
        if (casCalls === 1) {
          // Concurrent writer lands between read and CAS.
          await d.deps.cas(prevRaw, { v: 2 });
          return false;
        }
        return d.deps.cas(prevRaw, next);
      },
    };
    const seen: number[] = [];
    const landed = await casMutate(flaky, (prev) => {
      seen.push(prev.v);
      return { v: prev.v + 10 };
    });
    expect(seen).toEqual([1, 2]);
    expect(landed).toEqual({ state: { v: 12 }, committed: true });
    // Retry exhaustion: callback ran (a side-effect flag inside it
    // would read true) but nothing landed — committed=false and
    // the standing state is reported, never the desired one.
    const e = makeStore('{"v":1}');
    let callbackRan = false;
    const exhausted = await casMutate(
      { ...e.deps, cas: async () => false },
      () => {
        callbackRan = true;
        return { v: 99 };
      },
    );
    expect(callbackRan).toBe(true);
    expect(exhausted).toEqual({ state: { v: 1 }, committed: false });
    expect(e.raw()).toBe('{"v":1}');
    // Null on a later attempt (newer state arrived mid-retry)
    // also stops uncommitted.
    const f = makeStore('{"v":5}');
    let attempts = 0;
    const superseded = await casMutate(
      { ...f.deps, cas: async () => false },
      (prev) => (++attempts === 1 ? { v: 6 } : null),
    );
    expect(superseded).toEqual({ state: { v: 5 }, committed: false });
  });
  test("pushClaimable: pending/failed, claim expiry, legacy kind", () => {
    const now = 1_000_000_000;
    const row = (status: string, kind = "cleanup", updatedAtMs = now) => ({
      status,
      kind,
      updatedAtMs,
    });
    expect(pushClaimable(row("pending"), now)).toBe(true);
    expect(pushClaimable(row("failed"), now)).toBe(true);
    expect(pushClaimable(row("claimed"), now)).toBe(false);
    expect(
      pushClaimable(row("claimed", "cleanup", now - PUSH_CLAIM_TTL_MS), now),
    ).toBe(true);
    expect(pushClaimable(row("pushed"), now)).toBe(false);
    expect(pushClaimable(row("pending", "update-main-chat"), now)).toBe(false);
  });
  test("markPushed fencing: only the exact claim receipts", () => {
    // The claim that listPendingPushes handed out (attempts=2).
    expect(markPushedDecision({ status: "claimed", attempts: 2 }, 2)).toBe(
      "transition",
    );
    // Stale claimer (claim expired, re-claimed as attempts=3):
    // its receipt must not land over the new claim.
    expect(markPushedDecision({ status: "claimed", attempts: 3 }, 2)).toBe(
      "reject-stale-claim",
    );
    // Pushed idempotency is generation-scoped: the generation
    // that pushed may re-receipt, a stale one may not claim the
    // success.
    expect(markPushedDecision({ status: "pushed", attempts: 3 }, 3)).toBe(
      "already-pushed",
    );
    expect(markPushedDecision({ status: "pushed", attempts: 3 }, 2)).toBe(
      "reject-stale-claim",
    );
    // Never claimed (or claim already receipted failed): no
    // receipt without a fresh claim first, whatever attempts say.
    expect(markPushedDecision({ status: "pending", attempts: 0 }, 0)).toBe(
      "reject-not-claimed",
    );
    expect(markPushedDecision({ status: "failed", attempts: 2 }, 2)).toBe(
      "reject-not-claimed",
    );
  });
});

describe("7 low-risk guards", () => {
  test("shouldClearHookDesired", () => {
    expect(
      shouldClearHookDesired({
        desiredEnabled: true,
        landedEnabled: true,
        activeToggleOps: 0,
      }),
    ).toBe(true);
    expect(
      shouldClearHookDesired({
        desiredEnabled: false,
        landedEnabled: true,
        activeToggleOps: 0,
      }),
    ).toBe(false);
    expect(
      shouldClearHookDesired({
        desiredEnabled: true,
        landedEnabled: true,
        activeToggleOps: 1,
      }),
    ).toBe(false);
    expect(
      shouldClearHookDesired({
        desiredEnabled: null,
        landedEnabled: true,
        activeToggleOps: 0,
      }),
    ).toBe(false);
  });
  test("task status transitions are guarded", () => {
    const guards = ACTIONS.match(
      /eq\(schema\.taskRuns\.status, "running"\)/g,
    );
    expect((guards?.length ?? 0) >= 8).toBe(true);
    expect(ACTIONS).toContain("shouldClearHookDesired({");
  });
  test("force refresh is not deduped away by a non-force refresh", () => {
    expect(ACTIONS).toContain('!force || active.input.includes("强制")');
  });
  test("cappedList reports truncation", () => {
    expect(cappedList([1, 2, 3], 2)).toEqual({ items: [1, 2], capped: true });
    expect(cappedList([1, 2], 2)).toEqual({ items: [1, 2], capped: false });
    expect(cappedList([], 2)).toEqual({ items: [], capped: false });
  });
  test("limit truncation is surfaced server + client", () => {
    expect(ACTIONS).toContain("runsCapped");
    expect(APP).toContain("仅显示最近 500 条任务，更早记录已截断");
    expect(APP).toContain("仅列出最新 2000 条");
    expect(APP).toContain("列表已截断：仅显示最新 500 项");
  });
});

describe("client hot-merge retry", () => {
  test("failed merge does not advance; poll re-offers after backoff", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v1", 0)).toBeNull();
    expect(t.observe("v2", 0)).toBe("v2");
    expect(t.settle("v2", false, 0)).toBeNull();
    expect(t.mergedVersion()).toBe("v1");
    // Inside the first backoff window the poll is turned away;
    // once it elapses the same target is re-offered.
    expect(t.observe("v2", HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    expect(t.observe("v2", HOT_MERGE_BACKOFF_BASE_MS)).toBe("v2");
    expect(t.settle("v2", true, HOT_MERGE_BACKOFF_BASE_MS)).toBeNull();
    expect(t.mergedVersion()).toBe("v2");
    expect(t.observe("v2", HOT_MERGE_BACKOFF_BASE_MS)).toBeNull();
  });
  test("persistent failure backs off exponentially, capped, reset on success", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    let now = 0;
    // Delays: BASE, 2*BASE, 4*BASE, ... capped at MAX.
    for (let failures = 1; failures <= 10; failures++) {
      expect(t.observe("v2", now)).toBe("v2");
      expect(t.settle("v2", false, now)).toBeNull();
      const delay = Math.min(
        HOT_MERGE_BACKOFF_BASE_MS * 2 ** (failures - 1),
        HOT_MERGE_BACKOFF_MAX_MS,
      );
      expect(t.observe("v2", now + delay - 1)).toBeNull();
      // A newer version during backoff waits too (no churn bypass).
      expect(t.observe("v3", now + delay - 1)).toBeNull();
      now += delay;
    }
    // Success resets: the next failure starts again at BASE.
    expect(t.observe("v2", now)).toBe("v2");
    expect(t.settle("v2", true, now)).toBeNull();
    expect(t.observe("v4", now)).toBe("v4");
    expect(t.settle("v4", false, now)).toBeNull();
    expect(t.observe("v4", now + HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    expect(t.observe("v4", now + HOT_MERGE_BACKOFF_BASE_MS)).toBe("v4");
  });
  test("queued target waits out backoff after a failed merge", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v2", 0)).toBe("v2");
    expect(t.observe("v3", 0)).toBeNull(); // queued mid-merge
    // Failure: queued v3 is not merged immediately; the poll
    // re-offers the latest version once backoff elapses.
    expect(t.settle("v2", false, 0)).toBeNull();
    expect(t.observe("v3", HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    expect(t.observe("v3", HOT_MERGE_BACKOFF_BASE_MS)).toBe("v3");
    expect(t.settle("v3", true, HOT_MERGE_BACKOFF_BASE_MS)).toBeNull();
    expect(t.mergedVersion()).toBe("v3");
  });
  test("version arriving mid-merge is queued, not dropped", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v2")).toBe("v2");
    expect(t.observe("v3")).toBeNull();
    expect(t.settle("v2", true)).toBe("v3");
    expect(t.settle("v3", true)).toBeNull();
    expect(t.mergedVersion()).toBe("v3");
  });
  test("queued target equal to failed target waits for backoff", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v2", 0)).toBe("v2");
    expect(t.observe("v2", 0)).toBeNull();
    expect(t.settle("v2", false, 0)).toBeNull();
    expect(t.observe("v2", HOT_MERGE_BACKOFF_BASE_MS)).toBe("v2");
  });
  test("seed from an externally-advanced cache resets global backoff", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v2", 0)).toBe("v2");
    expect(t.settle("v2", false, 0)).toBeNull();
    // Seeding the still-old cached version must NOT reset the
    // backoff the failure just armed.
    t.seed("v1");
    expect(t.observe("v2", HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    // Manual sync advanced the cache to v2: next poll seeds v2,
    // backoff clears and v2 needs no merge; a newer v3 merges
    // immediately instead of waiting out the old backoff.
    t.seed("v2");
    expect(t.mergedVersion()).toBe("v2");
    expect(t.observe("v2", 1)).toBeNull();
    expect(t.observe("v3", 1)).toBe("v3");
    expect(t.settle("v3", true, 1)).toBeNull();
  });
  test("seed while busy: settle neither regresses merged nor re-arms backoff", () => {
    const t = createHotMergeTracker();
    t.seed("v1");
    expect(t.observe("v2", 0)).toBe("v2");
    // Foreground refresh lands v3 in cache mid-merge.
    t.seed("v3");
    expect(t.settle("v2", false, 0)).toBeNull();
    expect(t.mergedVersion()).toBe("v3");
    // No backoff from the superseded failure.
    expect(t.observe("v4", 1)).toBe("v4");
    t.seed("v5");
    expect(t.settle("v4", true, 1)).toBeNull();
    expect(t.mergedVersion()).toBe("v5");
  });
  test("App wires the tracker and background-refresh failure retry", () => {
    expect(APP).toContain("createHotMergeTracker()");
    expect(APP).toContain("hotMergeTracker.current.observe");
    expect(APP).toContain("overviewRefreshPending = true");
  });
});
