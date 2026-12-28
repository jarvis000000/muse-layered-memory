// Server behaviour tests for the pure decision logic in
// server/src/serverLogic.ts (+ pathPolicy evidence charset).
// These replace source-text pins for the areas below: the functions
// are imported and exercised, not grepped for.
import { describe, expect, test } from "bun:test";
import {
  decideUpdateCheckClaim,
  fingerprintUpToDate,
  mergeDeleteBackupsPayload,
  parseAuditStateMirror,
  pickWriteQueueLastError,
  planRefreshMemory,
  resolveAuditState,
  updateCheckClaimHolder,
} from "../server/src/serverLogic";
import {
  isEvidenceLogName,
  isEvidenceLogPath,
  isInventoried,
  isReadonlyScriptPath,
} from "../server/src/pathPolicy";

describe("refreshMemory force bypasses fingerprint upToDate", () => {
  const upToDate = { ok: true, unchanged: true, upToDate: true };
  test("force never settles for upToDate, whatever the import said", () => {
    expect(planRefreshMemory(true, upToDate)).toBe(
      "force-reimport-and-recollect",
    );
    expect(planRefreshMemory(true, { ok: true, unchanged: false, upToDate: false })).toBe(
      "force-reimport-and-recollect",
    );
    expect(planRefreshMemory(true, null)).toBe("force-reimport-and-recollect");
    expect(
      planRefreshMemory(true, { ok: false, unchanged: false, upToDate: false }),
    ).toBe("force-reimport-and-recollect");
  });
  test("non-force: fingerprint-equal is upToDate, import lands, else wake", () => {
    expect(planRefreshMemory(false, upToDate)).toBe("up-to-date");
    expect(
      planRefreshMemory(false, { ok: true, unchanged: false, upToDate: false }),
    ).toBe("imported");
    expect(
      planRefreshMemory(false, { ok: true, unchanged: true, upToDate: false }),
    ).toBe("wake-recollect");
    expect(
      planRefreshMemory(false, { ok: false, unchanged: false, upToDate: false }),
    ).toBe("wake-recollect");
  });
  test("fingerprint verdict: equal only counts non-force, missing never equal", () => {
    expect(fingerprintUpToDate("abc", "abc", false)).toBe(true);
    expect(fingerprintUpToDate("abc", "abc", true)).toBe(false);
    expect(fingerprintUpToDate("abc", "def", false)).toBe(false);
    expect(fingerprintUpToDate("", "", false)).toBe(false);
    expect(fingerprintUpToDate("abc", undefined, false)).toBe(false);
    expect(fingerprintUpToDate("", "abc", false)).toBe(false);
  });
});

describe("delete-backups merge: pending only, failed names never merge", () => {
  const queued = (status: string, names: string[], all = false) => ({
    status,
    payloadJson: JSON.stringify({ names, all }),
  });
  test("pending op unions names and carries all", () => {
    expect(
      mergeDeleteBackupsPayload(queued("pending", ["a.bak", "b.bak"], true), ["b.bak", "c.bak"], false),
    ).toEqual({ names: ["a.bak", "b.bak", "c.bak"], all: true });
    expect(
      mergeDeleteBackupsPayload(queued("pending", ["a.bak"]), ["b.bak"], true),
    ).toEqual({ names: ["a.bak", "b.bak"], all: true });
  });
  test("failed op names/all are dropped, fresh payload alone (delete-lines threshold)", () => {
    expect(
      mergeDeleteBackupsPayload(queued("failed", ["poison.bak"], true), ["c.bak"], false),
    ).toEqual({ names: ["c.bak"], all: false });
  });
  test("flushing/cancelled/done/absent/corrupt merge nothing", () => {
    for (const status of ["flushing", "cancelled", "done"]) {
      expect(
        mergeDeleteBackupsPayload(queued(status, ["a.bak"], true), ["c.bak"], false),
      ).toEqual({ names: ["c.bak"], all: false });
    }
    expect(mergeDeleteBackupsPayload(null, ["c.bak"], true)).toEqual({
      names: ["c.bak"],
      all: true,
    });
    expect(
      mergeDeleteBackupsPayload(
        { status: "pending", payloadJson: "{corrupt" },
        ["c.bak"],
        false,
      ),
    ).toEqual({ names: ["c.bak"], all: false });
  });
});

describe("startUpdateCheckWake claim: fixed minimum id, no mutual cancel", () => {
  test("holder is the smallest running id regardless of order", () => {
    expect(updateCheckClaimHolder([])).toBeNull();
    expect(updateCheckClaimHolder([11, 10, 12])).toBe(10);
    expect(updateCheckClaimHolder([7])).toBe(7);
  });
  test("two concurrent starters: exactly one proceeds", () => {
    const running = [10, 11];
    const decisions = running.map((id) => decideUpdateCheckClaim(running, id));
    expect(decisions.filter((d) => d.proceed)).toHaveLength(1);
    expect(decideUpdateCheckClaim(running, 10)).toEqual({ proceed: true });
    expect(decideUpdateCheckClaim(running, 11)).toEqual({
      proceed: false,
      reuseId: 10,
    });
  });
  test("sole starter proceeds; later starter reuses the holder", () => {
    expect(decideUpdateCheckClaim([42], 42)).toEqual({ proceed: true });
    expect(decideUpdateCheckClaim([], 42)).toEqual({ proceed: true });
    expect(decideUpdateCheckClaim([5, 42], 42)).toEqual({
      proceed: false,
      reuseId: 5,
    });
  });
});

describe("write-queue lastError: cancelled never masks earlier failed", () => {
  test("newer cancelled + older failed reports the failed error", () => {
    expect(
      pickWriteQueueLastError([
        { id: 9, status: "cancelled", error: "只读不可落盘" },
        { id: 3, status: "failed", error: "落盘失败保留重试" },
      ]),
    ).toBe("落盘失败保留重试");
  });
  test("cancelled reason shows only when nothing failed", () => {
    expect(
      pickWriteQueueLastError([
        { id: 9, status: "cancelled", error: "只读不可落盘" },
        { id: 3, status: "done", error: "" },
      ]),
    ).toBe("只读不可落盘");
    expect(pickWriteQueueLastError([])).toBe("");
  });
  test("newest failed wins; empty errors ignored", () => {
    expect(
      pickWriteQueueLastError([
        { id: 3, status: "failed", error: "旧失败" },
        { id: 8, status: "failed", error: "新失败" },
        { id: 9, status: "failed", error: "" },
        { id: 10, status: "cancelled", error: "已取消" },
      ]),
    ).toBe("新失败");
  });
});

describe("getRuns audit_state: corrupt mirror backfills stored snapshot", () => {
  const snap = {
    auditOk: false,
    auditWarnings: ["drift x"],
    auditDegradedReasons: [],
    capturedAt: "2026-12-28T00:00:00Z",
  };
  test("valid mirror wins, no backfill", () => {
    const raw = JSON.stringify({
      auditOk: true,
      auditWarnings: [],
      auditDegradedReasons: [],
      capturedAt: "2026-12-28T01:00:00Z",
    });
    expect(parseAuditStateMirror(raw)).toEqual({
      auditOk: true,
      auditWarnings: [],
      auditDegradedReasons: [],
      capturedAt: "2026-12-28T01:00:00Z",
    });
    expect(resolveAuditState(raw, snap)).toEqual({
      state: {
        auditOk: true,
        auditWarnings: [],
        auditDegradedReasons: [],
        capturedAt: "2026-12-28T01:00:00Z",
      },
      backfill: false,
    });
  });
  test("corrupt JSON backfills from the snapshot", () => {
    expect(parseAuditStateMirror("{not json")).toBeNull();
    expect(resolveAuditState("{not json", snap)).toEqual({
      state: snap,
      backfill: true,
    });
  });
  test("missing or wrongly-shaped mirror backfills too", () => {
    for (const raw of [
      "",
      null,
      undefined,
      JSON.stringify({ auditOk: "yes", auditWarnings: [], capturedAt: "x" }),
      JSON.stringify({ auditOk: true, auditWarnings: [1], capturedAt: "x" }),
      JSON.stringify(["not", "an", "object"]),
      "{}",
      JSON.stringify({ foo: 1 }),
    ]) {
      expect(resolveAuditState(raw, snap)).toEqual({
        state: snap,
        backfill: true,
      });
    }
  });
  test("no mirror and no snapshot: empty state, nothing to backfill", () => {
    expect(resolveAuditState("{corrupt", null)).toEqual({
      state: { auditOk: null, auditWarnings: [], auditDegradedReasons: [], capturedAt: "" },
      backfill: false,
    });
  });
});

describe("evidence filename charset unified incl. combining marks", () => {
  // e + U+0301 combining acute: a decomposed-accent chat id.
  const combining = "evidence-cafe\u0301x-1.md";
  test("combining-mark name accepted by every predicate", () => {
    expect(isEvidenceLogName(combining)).toBe(true);
    expect(isEvidenceLogPath(`~/memory/${combining}`)).toBe(true);
    expect(isEvidenceLogPath(`memory/${combining}`)).toBe(true);
    expect(isInventoried(`~/memory/${combining}`)).toBe(true);
    expect(isReadonlyScriptPath(`~/memory/${combining}`)).toBe(true);
  });
  test("ordinary evidence names still accepted, malformed rejected", () => {
    expect(isEvidenceLogName("evidence-abcdef12.md")).toBe(true);
    expect(isEvidenceLogPath("~/memory/evidence-abcdef12.md")).toBe(true);
    for (const bad of [
      "evidence-.md",
      "evidence-a/b.md",
      "evidence-a.md.bak",
      "evidence-a b.md",
      "xevidence-a.md",
    ]) {
      expect(isEvidenceLogName(bad)).toBe(false);
    }
    expect(isEvidenceLogPath("~/memory/topics/evidence-a.md")).toBe(false);
    expect(isEvidenceLogPath("~/memory/evidence-a.txt")).toBe(false);
  });
});
