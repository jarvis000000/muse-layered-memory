// Round-4 external-review TS fixes: hot-merge version order,
// deploy-stamp legacy parity, inventory-scope draft guard,
// non-blank summary SQL. Pure helpers exercised directly;
// App.tsx wiring for the scope panel is pinned minimally
// (component cannot be imported without the space runtime).
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOT_MERGE_BACKOFF_BASE_MS,
  compareSnapshotVersions,
  createHotMergeTracker,
} from "../client/src/hotMerge.ts";
import {
  applyScopeEdit,
  clearPreservedScopeDraft,
  effectiveScopeAdded,
  isScopeDraftDirty,
  peekPreservedScopeDraft,
  preserveScopeDraft,
  type ScopeDraftState,
} from "../client/src/inventoryScopeDraft.ts";
import {
  NON_BLANK_SUMMARY_SQL,
  normalizeSchemeStamp,
} from "../server/src/serverLogic.ts";

const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");

describe("hot-merge version order (stale poll never regresses)", () => {
  const V = (counter: number, at = "2026-12-29T00:00:00Z") =>
    `${at}|${counter}`;

  test("compare: counter primary, capturedAt tiebreak, opaque fallback", () => {
    expect(compareSnapshotVersions(V(2), V(1))).toBeGreaterThan(0);
    expect(compareSnapshotVersions(V(1), V(2))).toBeLessThan(0);
    // Counter wins over an older capturedAt (publish sequence).
    expect(
      compareSnapshotVersions(V(3, "2026-12-28T00:00:00Z"), V(2)),
    ).toBeGreaterThan(0);
    expect(
      compareSnapshotVersions(V(2, "2026-12-29T01:00:00Z"), V(2)),
    ).toBeGreaterThan(0);
    expect(compareSnapshotVersions(V(2), V(2))).toBe(0);
    expect(compareSnapshotVersions("v2", "v10")).toBeLessThan(0);
    expect(compareSnapshotVersions("alpha", "beta")).toBeNull();
  });

  test("seed(V2) then stale observe(V1): merged stays V2, nothing merges", () => {
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(2), 0)).toBe(V(2));
    expect(t.settle(V(2), false, 0)).toBeNull(); // backoff armed
    // Manual refresh advanced the cache to V2: seed adopts it
    // and clears backoff...
    t.seed(V(2));
    expect(t.mergedVersion()).toBe(V(2));
    // ...then a stale poll response carrying V1 lands. It must
    // not merge V1 back over the V2 cache.
    expect(t.observe(V(1), 1)).toBeNull();
    expect(t.mergedVersion()).toBe(V(2));
    // A genuinely newer version still merges immediately.
    expect(t.observe(V(3), 1)).toBe(V(3));
    expect(t.settle(V(3), true, 1)).toBeNull();
    expect(t.mergedVersion()).toBe(V(3));
  });

  test("stale seed/observe never reset failure backoff", () => {
    const t = createHotMergeTracker();
    t.seed(V(2));
    expect(t.observe(V(3), 0)).toBe(V(3));
    expect(t.settle(V(3), false, 0)).toBeNull(); // backoff until BASE
    // Stale observations/seeds inside the window change nothing.
    expect(t.observe(V(1), 1)).toBeNull();
    t.seed(V(1));
    t.seed(V(2));
    expect(t.mergedVersion()).toBe(V(2));
    expect(t.observe(V(3), HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    expect(t.observe(V(3), HOT_MERGE_BACKOFF_BASE_MS)).toBe(V(3));
  });

  test("stale poll while busy does not overwrite the queued newer target", () => {
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(2), 0)).toBe(V(2));
    expect(t.observe(V(4), 0)).toBeNull(); // queued
    expect(t.observe(V(3), 0)).toBeNull(); // stale vs queued: ignored
    expect(t.observe(V(1), 0)).toBeNull(); // stale vs merged: ignored
    expect(t.settle(V(2), true, 0)).toBe(V(4));
    expect(t.settle(V(4), true, 0)).toBeNull();
    expect(t.mergedVersion()).toBe(V(4));
  });

  test("seed older than in-flight target does not supersede it", () => {
    // Busy merging V3 over merged V1; cache seeds V2 (newer
    // than V1, older than V3). Success must advance merged to
    // V3 — the old seeded-equality rule left merged at V2 and
    // the next poll re-merged V3.
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(3), 0)).toBe(V(3));
    t.seed(V(2));
    expect(t.settle(V(3), true, 0)).toBeNull();
    expect(t.mergedVersion()).toBe(V(3));
    expect(t.observe(V(3), 1)).toBeNull(); // no duplicate merge
  });

  test("seed older than in-flight: failure still arms backoff", () => {
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(3), 0)).toBe(V(3));
    t.seed(V(2));
    expect(t.settle(V(3), false, 0)).toBeNull();
    // V3 is still the current target and it failed: backoff
    // applies (the seed must not clear it as "superseded").
    expect(t.observe(V(3), HOT_MERGE_BACKOFF_BASE_MS - 1)).toBeNull();
    expect(t.observe(V(3), HOT_MERGE_BACKOFF_BASE_MS)).toBe(V(3));
  });

  test("seed newer than in-flight still supersedes (no regress)", () => {
    const t = createHotMergeTracker();
    t.seed(V(1));
    expect(t.observe(V(2), 0)).toBe(V(2));
    t.seed(V(3));
    expect(t.settle(V(2), true, 0)).toBeNull();
    expect(t.mergedVersion()).toBe(V(3));
    // Failure of the superseded merge arms no backoff.
    const u = createHotMergeTracker();
    u.seed(V(1));
    expect(u.observe(V(2), 0)).toBe(V(2));
    u.seed(V(3));
    expect(u.settle(V(2), false, 0)).toBeNull();
    expect(u.observe(V(4), 1)).toBe(V(4));
  });
});

describe("deploy stamp legacy parity (check_update.py normalize_stamp)", () => {
  const SHA = "a".repeat(40);
  test("legacy naive deployedAt accepted verbatim (commitSha shape)", () => {
    const got = normalizeSchemeStamp({
      commitSha: SHA,
      deployedAt: "2026-12-20T10:00:00",
      mode: "normal",
    });
    expect(got).toEqual({
      ok: true,
      version: 1,
      commit: SHA,
      deployedAt: "2026-12-20T10:00:00",
      source: "archive",
      repoDir: "",
    });
  });

  test("legacy via source normalization only also tolerates naive time", () => {
    // Canonical commit+version, but source comes from mode:
    // the script marks this legacy too; the old TS only marked
    // commit-legacy, so this stamp read as broken on About.
    const got = normalizeSchemeStamp({
      version: 1,
      commit: SHA,
      deployedAt: "2026-12-20 10:00:00",
      mode: "maintainer",
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.source).toBe("clone");
  });

  test("SHA-in-version legacy shape with naive time", () => {
    const got = normalizeSchemeStamp({
      version: SHA,
      deployedAt: "2026-12-20T10:00:00",
      mode: "maintainer",
    });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.commit).toBe(SHA);
      expect(got.source).toBe("clone");
    }
  });

  test("canonical stamp still requires a timezone", () => {
    const got = normalizeSchemeStamp({
      version: 1,
      commit: SHA,
      deployedAt: "2026-12-20T10:00:00",
      source: "archive",
    });
    expect(got.ok).toBe(false);
    const zoned = normalizeSchemeStamp({
      version: 1,
      commit: SHA,
      deployedAt: "2026-12-20T10:00:00+08:00",
      source: "archive",
    });
    expect(zoned.ok).toBe(true);
  });

  test("garbage / overflow deployedAt rejected even for legacy", () => {
    for (const deployedAt of [
      "not-a-time",
      "2026-02-30T10:00:00",
      "2026-12-20T99:00:00",
      "Dec 20 2026",
    ]) {
      expect(
        normalizeSchemeStamp({ commitSha: SHA, deployedAt, mode: "normal" })
          .ok,
      ).toBe(false);
    }
  });

  test("version/source/repoDir verdicts match the script", () => {
    expect(
      normalizeSchemeStamp({
        version: 2,
        commitSha: SHA,
        deployedAt: "2026-12-20T10:00:00Z",
        mode: "normal",
      }).ok,
    ).toBe(false);
    expect(
      normalizeSchemeStamp({
        version: true,
        commit: SHA,
        deployedAt: "2026-12-20T10:00:00Z",
        source: "archive",
      }).ok,
    ).toBe(false);
    expect(
      normalizeSchemeStamp({
        version: 1,
        commit: SHA,
        deployedAt: "2026-12-20T10:00:00Z",
        source: "bogus",
      }).ok,
    ).toBe(false);
    expect(
      normalizeSchemeStamp({
        version: 1,
        commit: SHA,
        deployedAt: "2026-12-20T10:00:00Z",
        source: "archive",
        repoDir: "bad\npath",
      }).ok,
    ).toBe(false);
    expect(
      normalizeSchemeStamp({
        version: 1,
        commit: SHA,
        deployedAt: "2026-12-20T10:00:00Z",
        source: "archive",
        repoDir: null,
      }).ok,
    ).toBe(true);
  });

  test("strict grammar parity: whitespace/offset/basic-format", () => {
    // Same bad/good lists as the Python suite
    // (StampParityAndBootstrapGitdirTest): both sides reject
    // surrounding whitespace, >=24h offsets, basic format,
    // arbitrary separators, week dates, +0800:00.
    const bad = [
      " 2026-12-26T00:00:00+08:00",
      "2026-12-26T00:00:00+08:00 ",
      "2026-12-26T00:00:00+99:99",
      "2026-12-26T00:00:00+24:00",
      "2026-12-26T00:00:00+23:59:60",
      "20261226T000000+08:00",
      "2026-12-26X00:00:00+08:00",
      "2026-W52-6T00:00:00+08:00",
      "2026-12-26T00:00:00+0800:00",
      "2026-02-30T00:00:00+08:00",
      // Trailing newline, non-ASCII digits, year 0: the
      // Python grammar used to accept the first two.
      "2026-12-26T00:00:00Z\n",
      "\u0662\u0660\u0662\u0666-\u0661\u0662-\u0662\u0666" +
        "T\u0660\u0660:\u0660\u0660:\u0660\u0660Z",
      "0000-01-01T00:00:00Z",
    ];
    const good = [
      "2026-12-26T00:00:00+08:00",
      "2026-12-26 00:00+0800",
      "2026-12-26T00:00:00.123456789Z",
      "2026-12-26T00:00:00+23:59",
      "2026-12-26T00:00:00 +08:00",
      // Years < 100 literal (Date.UTC mapped them to 19xx).
      "0099-01-01T00:00:00Z",
      "0001-01-01T00:00:00Z",
    ];
    for (const deployedAt of bad) {
      expect(
        normalizeSchemeStamp({
          version: 1, commit: SHA, deployedAt, source: "archive",
        }).ok,
        deployedAt,
      ).toBe(false);
    }
    for (const deployedAt of good) {
      expect(
        normalizeSchemeStamp({
          version: 1, commit: SHA, deployedAt, source: "archive",
        }).ok,
        deployedAt,
      ).toBe(true);
    }
    // Commit with trailing newline: rejected as a SHA,
    // falls back to commitSha like the script.
    expect(
      normalizeSchemeStamp({
        version: 1, commit: SHA + "\n",
        deployedAt: "2026-12-26T00:00:00Z", source: "archive",
      }).ok,
    ).toBe(false);
    expect(
      normalizeSchemeStamp({
        version: 1, commit: SHA + "\n", commitSha: SHA,
        deployedAt: "2026-12-26T00:00:00Z", source: "archive",
      }).ok,
    ).toBe(true);
    // Empty/blank repoDir rejects like the script (null ok).
    for (const repoDir of ["", "   "]) {
      expect(
        normalizeSchemeStamp({
          version: 1,
          commit: SHA,
          deployedAt: "2026-12-26T00:00:00Z",
          source: "archive",
          repoDir,
        }).ok,
      ).toBe(false);
    }
  });
});

describe("inventory scope draft: cleared edit + leave preservation", () => {
  const base: ScopeDraftState = {
    serverAdded: ["notes/", "extra.md"],
    serverRemoved: [],
    draftAdded: null,
    draftRemoved: null,
    newEntry: "",
    editIndex: -1,
    editValue: "",
  };

  test("clearing the inline edit removes the entry and stays dirty", () => {
    const cleared = { ...base, editIndex: 0, editValue: "" };
    expect(isScopeDraftDirty(cleared)).toBe(true);
    // Save submits the remaining entries — no empty row for
    // the server to reject.
    expect(effectiveScopeAdded(cleared)).toEqual(["extra.md"]);
    const clearedWs = { ...base, editIndex: 1, editValue: "  \t " };
    expect(isScopeDraftDirty(clearedWs)).toBe(true);
    expect(effectiveScopeAdded(clearedWs)).toEqual(["notes/"]);
  });

  test("applyScopeEdit: clear removes, edit replaces, no-edit copies", () => {
    expect(applyScopeEdit(["a/", "b.md"], 0, "")).toEqual(["b.md"]);
    expect(applyScopeEdit(["a/", "b.md"], 1, " c.md ")).toEqual([
      "a/",
      "c.md",
    ]);
    expect(applyScopeEdit(["a/"], -1, "")).toEqual(["a/"]);
    // Reverting an edit to the original value is clean again.
    expect(
      isScopeDraftDirty({ ...base, editIndex: 0, editValue: "notes/" }),
    ).toBe(false);
  });

  test("preserved draft round-trips and is copy-isolated", () => {
    clearPreservedScopeDraft();
    expect(peekPreservedScopeDraft()).toBeNull();
    const draft = {
      draftAdded: ["notes/", "new/"],
      draftRemoved: ["daily"],
      newEntry: "typed.md",
      editIndex: 1,
      editValue: "",
    };
    preserveScopeDraft(draft);
    draft.draftAdded.push("mutated/");
    const peeked = peekPreservedScopeDraft();
    expect(peeked).toEqual({
      draftAdded: ["notes/", "new/"],
      draftRemoved: ["daily"],
      newEntry: "typed.md",
      editIndex: 1,
      editValue: "",
    });
    peeked!.draftAdded!.push("mutated2/");
    expect(peekPreservedScopeDraft()!.draftAdded).toEqual([
      "notes/",
      "new/",
    ]);
    clearPreservedScopeDraft();
    expect(peekPreservedScopeDraft()).toBeNull();
  });

  test("App wires preservation, unload guard, and cleared-edit commit", () => {
    expect(APP).toContain("peekPreservedScopeDraft()");
    expect(APP).toContain("preserveScopeDraft({");
    expect(APP).toContain("clearPreservedScopeDraft()");
    expect(APP).toContain("applyScopeEdit(added, i, editValue)");
    // beforeunload guard inside the scope manager itself: the
    // file editor's own guard must not satisfy this (a bare
    // occurrence count passed even with the scope guard gone).
    const scopeStart = APP.indexOf("function InventoryScopeManager()");
    // Anchors must match the real declarations
    // (function InventoryPanel({ ...): "InventoryPanel()"
    // finds nothing, slice(start, -1) then runs to EOF and
    // the file editor's guard satisfies the assertion even
    // with the scope guard deleted.
    const scopeEnd = APP.indexOf("function InventoryPanel(", scopeStart);
    expect(scopeStart).toBeGreaterThanOrEqual(0);
    expect(scopeEnd).toBeGreaterThan(scopeStart);
    const scopeBlock = APP.slice(scopeStart, scopeEnd);
    expect(scopeBlock).toContain(
      'window.addEventListener("beforeunload", onBeforeUnload)',
    );
    expect(scopeBlock).toContain(
      'window.removeEventListener("beforeunload", onBeforeUnload)',
    );
    const fileStart = APP.indexOf("function FileDetail(");
    const fileEnd = APP.indexOf("function AboutPanel(", fileStart);
    expect(fileStart).toBeGreaterThanOrEqual(0);
    expect(fileEnd).toBeGreaterThan(fileStart);
    expect(APP.slice(fileStart, fileEnd)).toContain(
      'window.addEventListener("beforeunload", onBeforeUnload)',
    );
  });
});

describe("non-blank summary SQL (legacy sweep candidates)", () => {
  test("whitespace-only summaries never occupy sweep slots", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE task_runs (id INTEGER PRIMARY KEY, summary TEXT)");
    const rows: Array<[number, string]> = [
      [1, "\n\t"],
      [2, "  \r\n "],
      [3, "　 "], // ideographic + no-break space (JS trim set)
      [4, ""],
      [5, "结论"],
      [6, "\n 结论 \t"],
    ];
    for (const [id, summary] of rows) {
      db.run("INSERT INTO task_runs VALUES (?, ?)", [id, summary]);
    }
    const got = db
      .query(
        `SELECT id FROM task_runs WHERE ${NON_BLANK_SUMMARY_SQL} ORDER BY id`,
      )
      .all() as Array<{ id: number }>;
    expect(got.map((r) => r.id)).toEqual([5, 6]);
    db.close();
  });
});
