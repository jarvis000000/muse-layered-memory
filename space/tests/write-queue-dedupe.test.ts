// Write-queue dedupe contract tests.
//
// actions.ts cannot be imported here (space SDK tarball), so the dedupe
// decision rule is mirrored as a pure function and the source is pinned
// by text assertions: recentDone must use the 30-minute window, and
// every state-type payload (whitelist-sync / evidence-card-setting /
// inventory-scope-setting / hook-toggle) must carry a unique
// settingId/setAt so a rollback (add -> remove -> re-add, off -> on)
// never hash-collides with the earlier done op and gets swallowed.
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
}

/** Mirror of enqueueWriteOp's recentDone decision. */
function isRecentDone(rows: Row[], payloadHash: string, now: number): boolean {
  return rows.some((r) => {
    if (r.status !== "done" || r.payloadHash !== payloadHash) return false;
    const doneAt = r.appliedAt ?? r.updatedAt ?? 0;
    return now - doneAt < DEDUPE_WINDOW_MS;
  });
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
  test("recentDone uses the 30-minute window in actions.ts", () => {
    expect(ACTIONS).toContain("DEDUPE_WINDOW_MS = 30 * 60 * 1000");
    expect(ACTIONS).toContain("r.appliedAt ?? r.updatedAt");
  });
  test("whitelist-sync payload is unique and clear-all is explicit", () => {
    const start = ACTIONS.indexOf("async function enqueueWhitelistSync");
    const body = ACTIONS.slice(start, start + 2600);
    expect(body).toContain("settingId: crypto.randomUUID()");
    expect(body).toContain("setAt: new Date().toISOString()");
    expect(body).toContain("all: true");
    expect(ACTIONS).toContain("enqueueWhitelistSync(ctx, { all: args.all })");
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
