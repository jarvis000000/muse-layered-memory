// Write-queue dedupe contract tests.
//
// actions.ts cannot be imported here (space SDK tarball), so the dedupe
// decision rule is mirrored as a pure function and the source is pinned
// by text assertions: recentDone must use the 30-minute window but
// never applies to save-file/delete-file (explicit owner actions);
// setting-type payloads (evidence-card-setting /
// inventory-scope-setting / hook-toggle) carry a unique
// settingId/setAt so a rollback (off -> on) never hash-collides with
// the earlier done op and gets swallowed; whitelist-sync is instead
// CONTENT-ADDRESSED (deterministic settingId/setAt from the entries
// hash) so re-enqueueing the identical state adds no new pending op,
// while a rollback still lands because the intervening state is the
// latest done one.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIONS = readFileSync(
  join(import.meta.dir, "../server/src/actions.ts"),
  "utf8",
);

const DEDUPE_WINDOW_MS = 30 * 60 * 1000;

interface Row {
  status: string;
  payloadHash: string;
  appliedAt: number | null;
  updatedAt: number;
  settingId?: string;
}

/** Mirror of enqueueWriteOp's recentDone decision. */
function isRecentDone(
  rows: Row[],
  payloadHash: string,
  now: number,
  kind = "pending-mirror",
): boolean {
  if (kind === "save-file" || kind === "delete-file") return false;
  return rows.some((r) => {
    if (r.status !== "done" || r.payloadHash !== payloadHash) return false;
    const doneAt = r.appliedAt ?? r.updatedAt ?? 0;
    return now - doneAt < DEDUPE_WINDOW_MS;
  });
}

/** Mirror of the whitelist-sync latest-done dedupe: identical
 *  content-addressed state as the last landed op = already on disk,
 *  regardless of age or force/all markers. */
function isWhitelistAlreadyLanded(rows: Row[], settingId: string): boolean {
  const latestDone = rows.find((r) => r.status === "done");
  return !!latestDone && latestDone.settingId === settingId;
}

describe("write-queue dedupe window (mirror)", () => {
  const now = 1_800_000_000_000;
  test("identical payload done 5 minutes ago is deduped", () => {
    const rows: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: now - 5 * 60_000, updatedAt: now - 5 * 60_000 },
    ];
    expect(isRecentDone(rows, "h", now)).toBe(true);
  });
  test("rollback reproducing a payload done 2 hours ago is NOT swallowed", () => {
    const rows: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: now - 2 * 3600_000, updatedAt: now - 2 * 3600_000 },
    ];
    expect(isRecentDone(rows, "h", now)).toBe(false);
  });
  test("falls back to updatedAt when appliedAt is null", () => {
    const rows: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: null, updatedAt: now - 60_000 },
    ];
    expect(isRecentDone(rows, "h", now)).toBe(true);
    const old: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: null, updatedAt: now - 31 * 60_000 },
    ];
    expect(isRecentDone(old, "h", now)).toBe(false);
  });
  test("save-file/delete-file never recentDone-dedupe, even minutes later", () => {
    const rows: Row[] = [
      { status: "done", payloadHash: "h", appliedAt: now - 60_000, updatedAt: now - 60_000 },
    ];
    expect(isRecentDone(rows, "h", now, "save-file")).toBe(false);
    expect(isRecentDone(rows, "h", now, "delete-file")).toBe(false);
    expect(isRecentDone(rows, "h", now, "pending-mirror")).toBe(true);
  });
  test("whitelist identical to latest done is already landed at any age", () => {
    const old: Row[] = [
      { status: "done", payloadHash: "x", appliedAt: now - 7 * 24 * 3600_000, updatedAt: now, settingId: "whitelist-a" },
    ];
    expect(isWhitelistAlreadyLanded(old, "whitelist-a")).toBe(true);
    // Rollback: an intervening different state landed last, so the
    // restored state must enqueue again.
    const rolledBack: Row[] = [
      { status: "done", payloadHash: "y", appliedAt: now - 60_000, updatedAt: now, settingId: "whitelist-b" },
      ...old,
    ];
    expect(isWhitelistAlreadyLanded(rolledBack, "whitelist-a")).toBe(false);
    expect(isWhitelistAlreadyLanded([], "whitelist-a")).toBe(false);
  });
  test("pending/failed/flushing rows never count as done", () => {
    for (const status of ["pending", "failed", "flushing"]) {
      const rows: Row[] = [
        { status, payloadHash: "h", appliedAt: now, updatedAt: now },
      ];
      expect(isRecentDone(rows, "h", now)).toBe(false);
    }
  });
});

describe("state-type payloads carry unique settingId/setAt (source pin)", () => {
  test("recentDone uses the 30-minute window, exempting save/delete-file", () => {
    expect(ACTIONS).toContain("DEDUPE_WINDOW_MS = 30 * 60 * 1000");
    expect(ACTIONS).toContain("r.appliedAt ?? r.updatedAt");
    expect(ACTIONS).toContain(
      'kind === "save-file" || kind === "delete-file"',
    );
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
  test("evidence-card / inventory-scope payloads stay unique", () => {
    for (const fn of ["enqueueEvidenceCardSetting", "enqueueInventoryScopeSetting"]) {
      const start = ACTIONS.indexOf(`async function ${fn}`);
      expect(start).toBeGreaterThan(-1);
      const body = ACTIONS.slice(start, start + 1200);
      expect(body).toContain("settingId: crypto.randomUUID()");
    }
  });
});
