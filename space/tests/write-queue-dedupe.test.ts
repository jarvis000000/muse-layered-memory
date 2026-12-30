// Write-queue dedupe contract tests.
//
// actions.ts cannot be imported here (space SDK tarball), so the
// enqueue decision rule is mirrored as a pure function and the
// source is pinned by text assertions. The rule (enqueueWriteOp):
// the pending/failed slot is decided first (identical queued state
// is kept, a different queued state is replaced — latest wins,
// even when the new state equals the flushing one: A flushing +
// B pending + A again replaces B); with nothing queued, an
// identical flushing state is a no-op, a different flushing state
// queues behind it (A done + B flushing + A again must land after
// B, never dedupe against the done row); only with nothing
// flushing/queued does the done dedupe apply, and only against
// the LATEST done op within 30 minutes — an A -> B -> A rollback
// inside the window is NOT swallowed by the older A row.
// save-file/delete-file/delete-lines never recentDone-dedupe
// (explicit owner actions; the apply script arbitrates).
// whitelist-sync is CONTENT-ADDRESSED (deterministic
// settingId/setAt from the entries hash) so re-enqueueing the
// state identical to the latest done op adds no pending op at any
// age, while a rollback still lands because the intervening state
// is then the latest done one; force/all markers are authorization,
// not state, and a marker upgrade always queues.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");

const DEDUPE_WINDOW_MS = 30 * 60 * 1000;

interface Row {
  status: string;
  payloadHash: string;
  appliedAt: number | null;
  updatedAt: number;
  settingId?: string;
  marker?: boolean;
}

type Decision = "keep-existing" | "replace-existing" | "insert" | "skip";

/** Mirror of enqueueWriteOp's decision (rows newest-first, as the
 *  server query orders them). */
function enqueueDecision(
  rows: Row[],
  next: { payloadHash: string; settingId?: string; marker?: boolean },
  now: number,
  kind = "pending-mirror",
): Decision {
  const sameWhitelistState = (r: Row): boolean =>
    kind === "whitelist-sync" &&
    !!next.settingId &&
    r.settingId === next.settingId;
  const flushing = rows.find((r) => r.status === "flushing");
  const flushingSame =
    flushing &&
    (flushing.payloadHash === next.payloadHash ||
      (sameWhitelistState(flushing) && (!next.marker || flushing.marker)))
      ? flushing
      : undefined;
  const existing = rows.find(
    (r) => r.status === "pending" || r.status === "failed",
  );
  if (
    existing &&
    ((existing.status === "pending" &&
      existing.payloadHash === next.payloadHash) ||
      (sameWhitelistState(existing) && !(next.marker && !existing.marker)))
  ) {
    return "keep-existing";
  }
  if (existing) return "replace-existing";
  if (flushingSame) return "skip";
  const latestDone = rows.find((r) => r.status === "done");
  const recentDone =
    flushing ||
    kind === "save-file" ||
    kind === "delete-file" ||
    kind === "delete-lines" ||
    !latestDone ||
    latestDone.payloadHash !== next.payloadHash
      ? undefined
      : now - (latestDone.appliedAt ?? latestDone.updatedAt ?? 0) <
          DEDUPE_WINDOW_MS
        ? latestDone
        : undefined;
  const whitelistAlreadyLanded =
    !flushing && !!latestDone && sameWhitelistState(latestDone);
  return recentDone || whitelistAlreadyLanded ? "skip" : "insert";
}

const NOW = 1_800_000_000_000;
const done = (hash: string, agoMs: number, extra: Partial<Row> = {}): Row => ({
  status: "done",
  payloadHash: hash,
  appliedAt: NOW - agoMs,
  updatedAt: NOW - agoMs,
  ...extra,
});
const live = (status: string, hash: string, extra: Partial<Row> = {}): Row => ({
  status,
  payloadHash: hash,
  appliedAt: null,
  updatedAt: NOW,
  ...extra,
});

describe("write-queue dedupe: latest-done only (A -> B -> A)", () => {
  test("identical payload done 5 minutes ago is deduped", () => {
    expect(enqueueDecision([done("h", 5 * 60_000)], { payloadHash: "h" }, NOW)).toBe("skip");
  });
  test("rollback A->B->A inside the window is NOT swallowed by old A", () => {
    // B landed last (1 min ago); A also landed inside the window
    // (10 min ago). Re-enqueueing A must insert: B is on disk.
    const rows = [done("b", 60_000), done("a", 10 * 60_000)];
    expect(enqueueDecision(rows, { payloadHash: "a" }, NOW)).toBe("insert");
    expect(enqueueDecision(rows, { payloadHash: "b" }, NOW)).toBe("skip");
  });
  test("whitelist A->B->A rollback lands; identical to latest done skips at any age", () => {
    const rows = [
      done("y", 60_000, { settingId: "whitelist-b" }),
      done("x", 10 * 60_000, { settingId: "whitelist-a" }),
    ];
    expect(
      enqueueDecision(rows, { payloadHash: "x", settingId: "whitelist-a" }, NOW, "whitelist-sync"),
    ).toBe("insert");
    const old = [done("x", 7 * 24 * 3600_000, { settingId: "whitelist-a" })];
    expect(
      enqueueDecision(old, { payloadHash: "x", settingId: "whitelist-a" }, NOW, "whitelist-sync"),
    ).toBe("skip");
    // Marker difference is not a state difference for dedupe.
    expect(
      enqueueDecision(old, { payloadHash: "x2", settingId: "whitelist-a", marker: true }, NOW, "whitelist-sync"),
    ).toBe("skip");
  });
  test("rollback reproducing a payload done 2 hours ago is NOT swallowed", () => {
    expect(enqueueDecision([done("h", 2 * 3600_000)], { payloadHash: "h" }, NOW)).toBe("insert");
  });
  test("falls back to updatedAt when appliedAt is null", () => {
    const recent: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: null, updatedAt: NOW - 60_000 },
    ];
    expect(enqueueDecision(recent, { payloadHash: "h" }, NOW)).toBe("skip");
    const old: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: null, updatedAt: NOW - 31 * 60_000 },
    ];
    expect(enqueueDecision(old, { payloadHash: "h" }, NOW)).toBe("insert");
  });
  test("save-file/delete-file/delete-lines never recentDone-dedupe", () => {
    const rows = [done("h", 60_000)];
    for (const kind of ["save-file", "delete-file", "delete-lines"]) {
      expect(enqueueDecision(rows, { payloadHash: "h" }, NOW, kind)).toBe("insert");
    }
    expect(enqueueDecision(rows, { payloadHash: "h" }, NOW, "pending-mirror")).toBe("skip");
  });
  test("pending/failed/flushing rows never count as done", () => {
    for (const status of ["pending", "failed", "flushing"]) {
      // Identical live row: kept/replaced/skipped per slot, never
      // a done-dedupe skip for a different payload.
      expect(
        enqueueDecision([live(status, "other")], { payloadHash: "h" }, NOW),
      ).not.toBe("skip");
    }
    expect(enqueueDecision([], { payloadHash: "h" }, NOW)).toBe("insert");
  });
});

describe("write-queue dedupe: flushing combinations", () => {
  test("A flushing + A again skips; A flushing + B queues behind", () => {
    const rows = [live("flushing", "a"), done("z", 60_000)];
    expect(enqueueDecision(rows, { payloadHash: "a" }, NOW)).toBe("skip");
    expect(enqueueDecision(rows, { payloadHash: "b" }, NOW)).toBe("insert");
  });
  test("A flushing + B pending + A again replaces B (rollback lands last)", () => {
    const rows = [live("pending", "b"), live("flushing", "a")];
    expect(enqueueDecision(rows, { payloadHash: "a" }, NOW)).toBe("replace-existing");
    expect(enqueueDecision(rows, { payloadHash: "b" }, NOW)).toBe("keep-existing");
    expect(enqueueDecision(rows, { payloadHash: "c" }, NOW)).toBe("replace-existing");
  });
  test("A done + B flushing + A again queues behind B, not deduped", () => {
    const rows = [live("flushing", "b"), done("a", 60_000)];
    expect(enqueueDecision(rows, { payloadHash: "a" }, NOW)).toBe("insert");
    // Whitelist form: latest done is A, B flushing, A again inserts.
    const wl = [
      live("flushing", "y", { settingId: "whitelist-b" }),
      done("x", 60_000, { settingId: "whitelist-a" }),
    ];
    expect(
      enqueueDecision(wl, { payloadHash: "x", settingId: "whitelist-a" }, NOW, "whitelist-sync"),
    ).toBe("insert");
  });
  test("whitelist marker upgrade while flushing queues; unmarked re-enqueue skips", () => {
    const rows = [live("flushing", "x", { settingId: "whitelist-a" })];
    expect(
      enqueueDecision(rows, { payloadHash: "x2", settingId: "whitelist-a", marker: true }, NOW, "whitelist-sync"),
    ).toBe("insert");
    expect(
      enqueueDecision(rows, { payloadHash: "x", settingId: "whitelist-a" }, NOW, "whitelist-sync"),
    ).toBe("skip");
    const marked = [live("flushing", "x2", { settingId: "whitelist-a", marker: true })];
    expect(
      enqueueDecision(marked, { payloadHash: "x", settingId: "whitelist-a" }, NOW, "whitelist-sync"),
    ).toBe("skip");
  });
  test("queued slot wins over done dedupe (failed/pending different state)", () => {
    // A done latest + B failed + A again: replaces the failed slot
    // so A lands; never swallowed as already-done.
    expect(
      enqueueDecision([live("failed", "b"), done("a", 60_000)], { payloadHash: "a" }, NOW),
    ).toBe("replace-existing");
    expect(
      enqueueDecision([live("pending", "b"), done("a", 60_000)], { payloadHash: "a" }, NOW),
    ).toBe("replace-existing");
    // Identical failed payload re-enqueues (retry), identical
    // pending is kept untouched.
    expect(enqueueDecision([live("failed", "a")], { payloadHash: "a" }, NOW)).toBe("replace-existing");
    expect(enqueueDecision([live("pending", "a")], { payloadHash: "a" }, NOW)).toBe("keep-existing");
  });
});

describe("state-type payloads carry unique settingId/setAt (source pin)", () => {
  test("recentDone: latest done only, 30-minute window, save/delete/delete-lines exempt", () => {
    expect(ACTIONS).toContain("DEDUPE_WINDOW_MS = 30 * 60 * 1000");
    expect(ACTIONS).toContain("latestDone.appliedAt ?? latestDone.updatedAt");
    expect(ACTIONS).toContain('const latestDone = rows.find((r) => r.status === "done")');
    expect(ACTIONS).toContain("latestDone.payloadHash !== payloadHash");
    expect(ACTIONS).toContain('kind === "delete-lines"');
    // Flushing combinations: queued slot decided first, a
    // different flushing state blocks done dedupe.
    expect(ACTIONS).toContain("A flushing + B pending + A again replaces");
    expect(ACTIONS).toContain("sameWhitelistState(latestDone)");
    expect(ACTIONS).toContain("DONE_DEDUPE_EXEMPT_KINDS.has(kind)");
    expect(ACTIONS).toContain('kind === "save-file" ||');
    expect(ACTIONS).toContain('kind === "delete-file" ||');
    expect(ACTIONS).toContain("whitelistAlreadyLanded");
    expect(ACTIONS).toContain("sameWhitelistState");
  });
  test("whitelist-sync is content-addressed; deletions carry force/all", () => {
    const start = ACTIONS.indexOf("async function enqueueWhitelistSync");
    const end = ACTIONS.indexOf("async function pruneStaleWhitelist", start);
    const body = ACTIONS.slice(start, end);
    // Deterministic settingId/setAt from the entries content hash:
    // same state re-enqueued = same identity = no new pending op.
    expect(body).toContain("sha256Hex(JSON.stringify(entries))");
    expect(body).toContain("settingId: `whitelist-${contentHash}`");
    expect(body).toContain("parseInt(contentHash.slice(0, 12), 16)");
    expect(body).not.toContain("crypto.randomUUID()");
    expect(body).not.toContain("setAt: new Date().toISOString()");
    expect(body).toContain("force: true");
    expect(body).toContain("all: true");
    // Markers only for verified intentional deletions (removed /
    // pruned > 0); unmarked empty exports stay guard-blocked.
    expect(ACTIONS).toContain("enqueueWhitelistSync(ctx, { force: pruned > 0 })");
    expect(ACTIONS).toContain("force: !args.all && removed > 0");
    expect(ACTIONS).toContain("all: args.all && removed > 0");
    expect(ACTIONS).not.toContain("enqueueWhitelistSync(ctx, { all: args.all })");
  });
  test("hook-toggle payload is unique (off -> on rollback lands)", () => {
    const start = ACTIONS.indexOf('kind: "hook-toggle"');
    const body = ACTIONS.slice(start, start + 700);
    expect(body).toContain("settingId: crypto.randomUUID()");
    expect(body).toContain("setAt: new Date().toISOString()");
  });
  test("evidence-card / praise-memory / inventory-scope payloads stay unique", () => {
    // Slice to the next top-level function, not a fixed window:
    // comment growth must not push the assertion target out.
    const fnBody = (fn: string) => {
      const start = ACTIONS.indexOf(`async function ${fn}`);
      expect(start).toBeGreaterThan(-1);
      const next = ACTIONS.indexOf("\nasync function ", start + 1);
      return ACTIONS.slice(start, next === -1 ? undefined : next);
    };
    // Evidence/inventory settingIds are minted by the set handler
    // and persisted WITH the desired state (reconciliation proof),
    // the enqueue helpers only carry that same id into the op —
    // still unique per change, so OFF->ON->OFF cannot dedupe
    // against the first landed OFF.
    for (const fn of ["enqueueEvidenceCardSetting", "enqueueInventoryScopeSetting"]) {
      expect(fnBody(fn)).toContain("settingId");
      expect(fnBody(fn)).toContain("setAt: new Date().toISOString()");
    }
    expect(ACTIONS).toContain("settingId: crypto.randomUUID()");
    // Praise-memory op construction lives in praiseMemorySetting.ts
    // (payload shape + reconciliation behaviour-tested in
    // praise-memory-setting tests); the settingId is minted by
    // the set runner and persisted with the desired state, the
    // enqueue helper only carries it into the op.
    const body = fnBody("enqueuePraiseMemorySetting");
    expect(body).toContain("buildPraiseMemorySettingOp(");
    expect(body).toContain("settingId,");
    expect(body).toContain("new Date().toISOString()");
    expect(ACTIONS).toContain("mintSettingId: () => crypto.randomUUID()");
  });
});
