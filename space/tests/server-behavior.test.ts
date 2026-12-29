// Server behaviour tests for the pure decision logic in
// server/src/serverLogic.ts (+ pathPolicy evidence charset).
// These replace source-text pins for the areas below: the functions
// are imported and exercised, not grepped for.
import { describe, expect, test } from "bun:test";
import {
  auditVerdictFromRun,
  decideUpdateCheckClaim,
  fingerprintUpToDate,
  isOlderCapturedAt,
  isValidCapturedAt,
  mergeDeleteBackupsPayload,
  parseCapturedAtMs,
  parseAuditStateMirror,
  pickWriteQueueLastError,
  planAuditMirrorCasWrite,
  planAuditMirrorRefresh,
  planRefreshMemory,
  resolveAuditState,
  repoDirWithinHome,
  resolveRepoDir,
  stampRepoDirEscapeWarning,
  snapshotRefusalReport,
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

describe("parseAuditStateMirror: all four fields present and typed", () => {
  const full = {
    auditOk: true,
    auditWarnings: ["w"],
    auditDegradedReasons: ["WARNING: x"],
    capturedAt: "2026-12-28T01:00:00Z",
  };
  test("complete mirror parses, auditOk null is legitimate", () => {
    expect(parseAuditStateMirror(JSON.stringify(full))).toEqual(full);
    expect(
      parseAuditStateMirror(JSON.stringify({ ...full, auditOk: null })),
    ).toEqual({ ...full, auditOk: null });
  });
  test("any single missing field is corrupt, not defaulted", () => {
    for (const field of Object.keys(full)) {
      const partial: Record<string, unknown> = { ...full };
      delete partial[field];
      expect(parseAuditStateMirror(JSON.stringify(partial))).toBeNull();
    }
    // Legacy mirror predating auditDegradedReasons backfills instead
    // of reporting 告警 0 / 验证完整 from defaulted fields.
    const snap = {
      auditOk: false,
      auditWarnings: ["drift x"],
      auditDegradedReasons: ["DEGRADED: hashes skipped"],
      capturedAt: "2026-12-28T00:00:00Z",
    };
    const legacy = JSON.stringify({
      auditOk: true,
      auditWarnings: [],
      capturedAt: "2026-12-28T01:00:00Z",
    });
    expect(resolveAuditState(legacy, snap)).toEqual({
      state: snap,
      backfill: true,
    });
  });
  test("any single wrongly-typed field is corrupt", () => {
    for (const bad of [
      { ...full, auditOk: "yes" },
      { ...full, auditOk: 1 },
      { ...full, auditWarnings: "w" },
      { ...full, auditWarnings: [1] },
      { ...full, auditDegradedReasons: null },
      { ...full, auditDegradedReasons: [{}] },
      { ...full, capturedAt: 123 },
      { ...full, capturedAt: null },
    ]) {
      expect(parseAuditStateMirror(JSON.stringify(bad))).toBeNull();
    }
  });
});

describe("capturedAt validity + rollback ordering (review 3/5)", () => {
  test("valid: UTC ISO Z (collector), offset ISO, legacy Shanghai wall time", () => {
    for (const ok of [
      "2026-12-28T01:00:00Z",
      "2026-12-28T01:00:00.123456Z",
      "2026-12-28T09:00:00+08:00",
      "2026/12/28 09:00:00",
    ]) {
      expect(isValidCapturedAt(ok)).toBe(true);
    }
  });
  test("invalid: empty, garbage, over-cap, nonexistent legacy wall time", () => {
    for (const bad of [
      "",
      "zzzzzzzz",
      "not-a-date",
      "2026-12-28T01:00:00Z".padEnd(41, "x"),
      "2026/13/28 09:00:00",
      "2026/12/40 09:00:00",
      "2026/12/28 99:00:00",
      "2026/02/30 09:00:00",
    ]) {
      expect(isValidCapturedAt(bad)).toBe(false);
      expect(Number.isFinite(parseCapturedAtMs(bad))).toBe(false);
    }
  });
  test("mirror with invalid capturedAt is corrupt and backfills", () => {
    const snap = {
      auditOk: false,
      auditWarnings: ["drift x"],
      auditDegradedReasons: [] as string[],
      capturedAt: "2026-12-28T00:00:00Z",
    };
    for (const capturedAt of ["", "zzzzzzzz", "2026-12-28T01:00:00Z".padEnd(41, "x")]) {
      const raw = JSON.stringify({
        auditOk: true, auditWarnings: [], auditDegradedReasons: [], capturedAt,
      });
      expect(parseAuditStateMirror(raw)).toBeNull();
      expect(resolveAuditState(raw, snap)).toEqual({ state: snap, backfill: true });
    }
  });
  test("isOlderCapturedAt: strict, equal stores, invalid existing heals", () => {
    expect(isOlderCapturedAt("2026-12-28T00:00:00Z", "2026-12-28T01:00:00Z")).toBe(true);
    expect(isOlderCapturedAt("2026-12-28T01:00:00Z", "2026-12-28T01:00:00Z")).toBe(false);
    expect(isOlderCapturedAt("2026-12-28T02:00:00Z", "2026-12-28T01:00:00Z")).toBe(false);
    // Legacy Shanghai 09:00 == 01:00Z: equal, not older; 08:59:59 is.
    expect(isOlderCapturedAt("2026-12-28T01:00:00Z", "2026/12/28 09:00:00")).toBe(false);
    expect(isOlderCapturedAt("2026-12-28T00:59:59Z", "2026/12/28 09:00:00")).toBe(true);
    // Unparseable existing never blocks a valid incoming (heals);
    // unparseable incoming is a validation error, not judged older.
    expect(isOlderCapturedAt("2026-12-28T01:00:00Z", "zzzzzzzz")).toBe(false);
    expect(isOlderCapturedAt("zzzzzzzz", "2026-12-28T01:00:00Z")).toBe(false);
  });
});

describe("auditVerdictFromRun: collector parity, never exit-code alone", () => {
  test("exit 0 + OK conclusion + no warning/degraded lines is the only pass", () => {
    expect(auditVerdictFromRun(0, "OK: memory architecture clean")).toEqual({
      ok: true,
      warnings: [],
      degradedReasons: [],
    });
    expect(
      auditVerdictFromRun(0, "checked 12 files\nOK: clean"),
    ).toEqual({ ok: true, warnings: [], degradedReasons: [] });
  });
  test("exit 0 + WARNING/DEGRADED lines: ok=false, warnings stay empty", () => {
    for (const line of ["WARNING: no clone", "DEGRADED: hashes skipped"]) {
      expect(auditVerdictFromRun(0, `${line}\nOK: clean`)).toEqual({
        ok: false,
        warnings: [],
        degradedReasons: [line],
      });
    }
  });
  test("exit 0 + warning lines: ok=false with inconsistency warning appended", () => {
    const v = auditVerdictFromRun(0, "- drift x\nOK: clean");
    expect(v.ok).toBe(false);
    expect(v.warnings[0]).toBe("drift x");
    expect(v.warnings).toHaveLength(2);
    expect(v.warnings[1]).toContain("exit 0 但输出含告警行");
  });
  test("exit 2 degraded: ok=false, reasons separate from warnings", () => {
    expect(
      auditVerdictFromRun(2, "WARNING: no clone\nDEGRADED: hashes skipped"),
    ).toEqual({
      ok: false,
      warnings: [],
      degradedReasons: ["WARNING: no clone", "DEGRADED: hashes skipped"],
    });
    // Exit 2 with real warnings too is a failure, warnings reported.
    const v = auditVerdictFromRun(2, "- drift x\nDEGRADED: hashes skipped");
    expect(v.ok).toBe(false);
    expect(v.warnings[0]).toBe("drift x");
    expect(v.warnings.at(-1)).toContain("审计执行失败（exit 2）");
    expect(v.degradedReasons).toEqual(["DEGRADED: hashes skipped"]);
    // Exit 2 without degraded lines is a plain failure.
    expect(auditVerdictFromRun(2, "boom").ok).toBe(false);
  });
  test("exit 0 with no OK conclusion is not a pass", () => {
    for (const output of ["", "all good", "OK", "checked files"]) {
      const v = auditVerdictFromRun(0, output);
      expect(v.ok).toBe(false);
      expect(v.warnings.at(-1)).toContain("无 OK 结论");
    }
  });
  test("exit 1 with warnings reports them; other exits fail", () => {
    expect(auditVerdictFromRun(1, "- drift x\n- drift y")).toEqual({
      ok: false,
      warnings: ["drift x", "drift y"],
      degradedReasons: [],
    });
    expect(
      auditVerdictFromRun(1, "- drift x\nDEGRADED: hashes skipped"),
    ).toEqual({
      ok: false,
      warnings: ["drift x"],
      degradedReasons: ["DEGRADED: hashes skipped"],
    });
    for (const [code, output] of [
      [1, "no warnings here"],
      [3, "traceback"],
      [null, "partial output"],
    ] as const) {
      const v = auditVerdictFromRun(code, output);
      expect(v.ok).toBe(false);
      expect(v.warnings.at(-1)).toContain("审计执行失败");
    }
  });
});

describe("planAuditMirrorRefresh: latest-row content, caps, notOlder", () => {
  const latest = {
    capturedAt: "2026-12-28T01:00:00Z",
    auditOk: false,
    auditOutput: "old output",
    auditWarnings: ["old"],
    auditDegradedReasons: [] as string[],
    hooks: [{ id: "a", lastFormalAt: "old" }],
    files: [{ path: "~/MEMORY.md", content: "concurrent edit" }],
    marker: "landed-after-import-start",
  };
  const collected = {
    auditOk: true,
    auditWarnings: [] as string[],
    auditDegradedReasons: [] as string[],
    auditOutput: "OK: clean",
    capturedAt: "2026-12-28T02:00:00Z",
    hooks: [{ id: "a", lastFormalAt: "new" }],
  };
  test("merge keeps latest snapshot content, replaces hooks + audit slice", () => {
    const plan = planAuditMirrorRefresh(latest, collected);
    expect(plan.action).toBe("apply");
    if (plan.action !== "apply") throw new Error("unreachable");
    expect(plan.mirror).toEqual({
      auditOk: true,
      auditWarnings: [],
      auditDegradedReasons: [],
      capturedAt: "2026-12-28T02:00:00Z",
    });
    expect(plan.merged).toEqual({
      ...latest,
      hooks: collected.hooks,
      auditOk: true,
      auditWarnings: [],
      auditDegradedReasons: [],
      auditOutput: "OK: clean",
      capturedAt: "2026-12-28T02:00:00Z",
    });
    // The concurrent edit that landed after import start survives:
    // merged content is the latest row's, not the import-start read.
    expect(plan.merged?.marker).toBe("landed-after-import-start");
    expect(plan.merged?.files).toEqual(latest.files);
  });
  test("notOlder is judged against the latest snapshot", () => {
    // Newer than an import-start read would be, older than latest.
    const stale = { ...collected, capturedAt: "2026-12-28T00:30:00Z" };
    expect(planAuditMirrorRefresh(latest, stale).action).toBe("skip-older");
    // Equal capturedAt still applies (unchanged-collect path).
    expect(
      planAuditMirrorRefresh(latest, {
        ...collected,
        capturedAt: latest.capturedAt,
      }).action,
    ).toBe("apply");
    // Legacy Shanghai wall-time latest compares as an instant.
    const legacyLatest = { ...latest, capturedAt: "2026/12/28 09:00:00" };
    expect(
      planAuditMirrorRefresh(legacyLatest, {
        ...collected,
        capturedAt: "2026-12-28T01:00:00Z",
      }).action,
    ).toBe("apply");
    expect(
      planAuditMirrorRefresh(legacyLatest, {
        ...collected,
        capturedAt: "2026-12-28T00:59:59Z",
      }).action,
    ).toBe("skip-older");
  });
  test("unparseable stored capturedAt heals on parseable collect", () => {
    const badLatest = { ...latest, capturedAt: "zzzzzzzz" };
    expect(planAuditMirrorRefresh(badLatest, collected).action).toBe("apply");
  });
  test("hooks unchanged or empty: mirror only, snapshot untouched", () => {
    for (const hooks of [latest.hooks, []]) {
      const plan = planAuditMirrorRefresh(latest, { ...collected, hooks });
      expect(plan.action).toBe("apply");
      if (plan.action !== "apply") throw new Error("unreachable");
      expect(plan.merged).toBeNull();
      expect(plan.mirror.capturedAt).toBe(collected.capturedAt);
    }
  });
  test("over-cap slice is truncated to snapshot-schema caps", () => {
    const plan = planAuditMirrorRefresh(latest, {
      ...collected,
      auditOk: false,
      auditWarnings: Array.from({ length: 150 }, () => "w".repeat(600)),
      auditDegradedReasons: Array.from({ length: 30 }, () => "d".repeat(600)),
      auditOutput: "o".repeat(25_000),
      hooks: Array.from({ length: 12 }, (_, i) => ({ id: `h${i}` })),
    });
    expect(plan.action).toBe("apply");
    if (plan.action !== "apply") throw new Error("unreachable");
    expect(plan.mirror.auditWarnings).toHaveLength(100);
    expect(plan.mirror.auditWarnings[0]).toHaveLength(500);
    expect(plan.mirror.auditDegradedReasons).toHaveLength(20);
    expect(plan.mirror.auditDegradedReasons[0]).toHaveLength(500);
    expect(plan.merged?.auditWarnings).toEqual(plan.mirror.auditWarnings);
    expect(plan.merged?.auditDegradedReasons).toEqual(
      plan.mirror.auditDegradedReasons,
    );
    expect(plan.merged?.auditOutput).toHaveLength(20_000);
    expect(plan.merged?.hooks).toHaveLength(10);
    // The truncated mirror is itself a legal four-field mirror.
    expect(parseAuditStateMirror(JSON.stringify(plan.mirror))).toEqual(
      plan.mirror,
    );
  });
  test("empty auditOutput keeps latest; untruncatable capturedAt rejects", () => {
    const plan = planAuditMirrorRefresh(latest, {
      ...collected,
      auditOutput: "",
    });
    expect(plan.action).toBe("apply");
    if (plan.action !== "apply") throw new Error("unreachable");
    expect(plan.merged?.auditOutput).toBe("old output");
    for (const capturedAt of ["", "2026-12-28T02:00:00Z".padEnd(41, "x"), "not-a-date", "zzzzzzzz"]) {
      expect(
        planAuditMirrorRefresh(latest, { ...collected, capturedAt }).action,
      ).toBe("reject");
    }
  });
});

describe("resolveRepoDir: canonical TS/Python parity", () => {
  const home = "/home/owner";
  test("only ~/ expands, against deployment home", () => {
    expect(resolveRepoDir(home, "~")).toBe(home);
    expect(resolveRepoDir(home, "~/workspace/archive")).toBe(
      "/home/owner/workspace/archive",
    );
  });
  test("~user is relative under home, never expanded", () => {
    expect(resolveRepoDir(home, "~root/repo")).toBe("/home/owner/~root/repo");
    expect(resolveRepoDir(home, "~other/workspace/repo")).toBe(
      "/home/owner/~other/workspace/repo",
    );
  });
  test("escaping stamp repoDir is contained + warned once", () => {
    expect(repoDirWithinHome(home, "/home/owner/workspace/archive")).toBe(true);
    expect(repoDirWithinHome(home, home)).toBe(true);
    expect(repoDirWithinHome(home, "/srv/repo")).toBe(false);
    expect(repoDirWithinHome(home, "/home/owner/../etc")).toBe(false);
    expect(repoDirWithinHome(home, "/home/owner2/repo")).toBe(false);
    const warning = stampRepoDirEscapeWarning("~/../../etc");
    expect(warning).toContain("stamp repoDir escapes home");
    expect(warning).toContain("MEMORY_REPO_DIR");
  });
  test("root home and trailing slash do not break containment/join", () => {
    expect(repoDirWithinHome("/", "/workspace/repo")).toBe(true);
    expect(repoDirWithinHome("/", "/")).toBe(true);
    expect(resolveRepoDir("/", "~/workspace/repo")).toBe("/workspace/repo");
    expect(resolveRepoDir("/home/owner/", "~/workspace/repo")).toBe(
      "/home/owner/workspace/repo",
    );
    expect(resolveRepoDir("/home/owner/", "")).toBe(
      "/home/owner/workspace/muse-layered-memory",
    );
  });
  test("absolute passes, relative under home, empty falls back", () => {
    expect(resolveRepoDir(home, "/srv/repo")).toBe("/srv/repo");
    expect(resolveRepoDir(home, "workspace/repo")).toBe(
      "/home/owner/workspace/repo",
    );
    for (const bad of ["", null, undefined, 42, {}]) {
      expect(resolveRepoDir(home, bad)).toBe(
        "/home/owner/workspace/muse-layered-memory",
      );
    }
  });
});

describe("planAuditMirrorCasWrite decisions", () => {
  const mirror = {
    auditOk: true,
    auditWarnings: [],
    auditDegradedReasons: [],
    capturedAt: "2026-12-28T02:00:00Z",
  };
  test("invalid candidate never lands", () => {
    expect(planAuditMirrorCasWrite("", { ...mirror, capturedAt: "junk" })).toBe(
      "drop-invalid",
    );
    expect(planAuditMirrorCasWrite("", { ...mirror, capturedAt: "" })).toBe(
      "drop-invalid",
    );
  });
  test("identical is already-stored, newer existing wins", () => {
    expect(planAuditMirrorCasWrite(JSON.stringify(mirror), mirror)).toBe(
      "already-stored",
    );
    const newer = { ...mirror, capturedAt: "2026-12-28T03:00:00Z" };
    expect(planAuditMirrorCasWrite(JSON.stringify(newer), mirror)).toBe(
      "drop-newer-exists",
    );
  });
  test("absent/corrupt/older existing writes (stored:false path heals)", () => {
    expect(planAuditMirrorCasWrite("", mirror)).toBe("write");
    expect(planAuditMirrorCasWrite("{broken", mirror)).toBe("write");
    expect(planAuditMirrorCasWrite("{}", mirror)).toBe("write");
    const older = { ...mirror, capturedAt: "2026-12-28T01:00:00Z" };
    expect(planAuditMirrorCasWrite(JSON.stringify(older), mirror)).toBe(
      "write",
    );
  });
});

describe("snapshotRefusalReport reports the standing snapshot", () => {
  test("existing values, never the refused collect's", () => {
    expect(
      snapshotRefusalReport({
        capturedAt: "2026-12-28T03:00:00Z",
        files: [{}, {}, {}],
      }),
    ).toEqual({ capturedAt: "2026-12-28T03:00:00Z", totalFiles: 3 });
  });
  test("null existing reports empty/0, invents nothing", () => {
    expect(snapshotRefusalReport(null)).toEqual({
      capturedAt: "",
      totalFiles: 0,
    });
  });
});
