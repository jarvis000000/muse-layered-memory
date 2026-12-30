// Round-3 TS self-audit fixes: behaviour tests for the pure
// decision helpers plus wiring pins for actions/privileged/client.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CAPTURED_AT_MAX_FUTURE_MS,
  DONE_DEDUPE_EXEMPT_KINDS,
  auditChildEnv,
  createKeyedSerializer,
  supersededSettingRowIds,
  isSweepableRunStatus,
  isValidCapturedAt,
  mergeFlushingFailureSiblingPayload,
  planAuditMirrorRefresh,
  settleEnqueuedSummary,
  shouldPublishSnapshotVersion,
  snapshotVersionCounter,
  sortOverlayOps,
} from "../server/src/serverLogic";
import {
  isOwnSaveEcho,
  shouldApplyFetchedOverview,
} from "../client/src/hotMerge";
import { backupRestoreProblem } from "../client/src/restoreGuard";

const read = (rel: string) =>
  readFileSync(join(import.meta.dir, "..", rel), "utf8");
const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const PRIVILEGED = readSourceConcat("server/src/privileged.ts", "server/src/privileged");
const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const H = (c: string) => c.repeat(64);

describe("future capturedAt poison", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  test("far-future rejected, small skew allowed", () => {
    expect(isValidCapturedAt("9999-01-01T00:00:00Z", now)).toBe(false);
    expect(isValidCapturedAt("2027-06-01T00:00:00Z", now)).toBe(false);
    expect(
      isValidCapturedAt(
        new Date(now + CAPTURED_AT_MAX_FUTURE_MS - 1000).toISOString(),
        now,
      ),
    ).toBe(true);
    expect(isValidCapturedAt("2026-12-28T00:00:00Z", now)).toBe(true);
  });
  test("audit mirror refresh rejects future collect", () => {
    const latest = {
      capturedAt: "2026-12-28T00:00:00Z",
      auditOutput: "",
      hooks: [] as unknown[],
    };
    const plan = planAuditMirrorRefresh(
      latest,
      {
        auditOk: true,
        auditWarnings: [],
        auditDegradedReasons: [],
        auditOutput: "OK:",
        capturedAt: "9999-01-01T00:00:00Z",
        hooks: [],
      },
      now,
    );
    expect(plan.action).toBe("reject");
  });
});

describe("cross-kind chained repair", () => {
  test("save -> delete-file re-bases with result as alternate", () => {
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingKind: "save-file",
      siblingKind: "delete-file",
      flushingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v1", baseHash: H("a"), newHash: H("b"),
      }),
      siblingPayloadJson: JSON.stringify({ path: "~/a.md", baseHash: H("b") }),
    });
    const payload = JSON.parse(merged!.payloadJson);
    expect(payload.baseHash).toBe(H("a"));
    expect(payload.altBaseHashes).toEqual([H("b")]);
  });
  test("delete-file -> save recreate accepts delete base or missing", () => {
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "delete-file",
      flushingKind: "delete-file",
      siblingKind: "save-file",
      flushingPayloadJson: JSON.stringify({ path: "~/a.md", baseHash: H("a") }),
      siblingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "back", baseHash: "",
        baseMissing: true, createIfMissing: true,
      }),
    });
    const payload = JSON.parse(merged!.payloadJson);
    expect(payload.baseHash).toBe(H("a"));
    expect(payload.createIfMissing).toBe(true);
    expect(payload.baseMissing).toBeUndefined();
  });
  test("delete-lines -> save/delete re-bases to first stage base", () => {
    const flushing = JSON.stringify({
      stages: [{
        path: "~/a.md", baseHash: H("a"), afterHash: H("b"),
        items: [{ contextHash: "x" }],
      }],
    });
    for (const siblingKind of ["save-file", "delete-file"]) {
      const merged = mergeFlushingFailureSiblingPayload({
        kind: "delete-lines",
        flushingKind: "delete-lines",
        siblingKind,
        flushingPayloadJson: flushing,
        siblingPayloadJson: JSON.stringify({
          path: "~/a.md", content: "v", baseHash: H("b"),
        }),
      });
      const payload = JSON.parse(merged!.payloadJson);
      expect(payload.baseHash).toBe(H("a"));
      expect(payload.altBaseHashes).toEqual([H("b")]);
    }
  });
  test("save -> delete-lines re-bases matching stages only", () => {
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingKind: "save-file",
      siblingKind: "delete-lines",
      flushingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v1", baseHash: H("a"), newHash: H("b"),
      }),
      siblingPayloadJson: JSON.stringify({
        stages: [
          { path: "~/a.md", baseHash: H("b"), afterHash: H("c"), items: [{ contextHash: "x" }] },
          { path: "~/other.md", baseHash: H("d"), afterHash: H("e"), items: [{ contextHash: "y" }] },
        ],
      }),
    });
    const payload = JSON.parse(merged!.payloadJson);
    expect(payload.stages[0].baseHash).toBe(H("a"));
    expect(payload.stages[0].altBaseHashes).toEqual([H("b")]);
    expect(payload.stages[1].baseHash).toBe(H("d"));
  });
  test("unrelated sibling base is never blindly re-based", () => {
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingKind: "save-file",
        siblingKind: "delete-file",
        flushingPayloadJson: JSON.stringify({
          path: "~/a.md", baseHash: H("a"), newHash: H("b"),
        }),
        siblingPayloadJson: JSON.stringify({ path: "~/a.md", baseHash: H("z") }),
      }),
    ).toBeNull();
  });
  test("altBaseHashes cap keeps most recent proven states", () => {
    // Stored alt lists are most-recent first (apply caps
    // raw[:4] on that basis): sibling alt [4,3,2,1] means 4
    // is newest. The cap keeps the flushing result plus the
    // newest three and drops the oldest (1) — reversing the
    // stored list kept [f,1,2,3] and dropped 4 instead.
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: JSON.stringify({
        path: "~/a.md", baseHash: H("a"), newHash: H("f"),
      }),
      siblingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v2", baseHash: H("f"),
        altBaseHashes: [H("4"), H("3"), H("2"), H("1")],
      }),
    });
    const payload = JSON.parse(merged!.payloadJson);
    expect(payload.altBaseHashes).toEqual([H("f"), H("4"), H("3"), H("2")]);
  });
});

describe("enqueue summary / done-dedupe / overlay / version", () => {
  test("summary failure degrades, never throws past a queued op", async () => {
    await expect(
      settleEnqueuedSummary(
        () => Promise.reject(new Error("db down")),
        "fallback",
      ),
    ).resolves.toBe("fallback");
    await expect(settleEnqueuedSummary(async () => "real", "fb")).resolves.toBe("real");
  });
  test("delete-backups is done-dedupe exempt like other file actions", () => {
    for (const k of ["save-file", "delete-file", "delete-lines", "delete-backups"]) {
      expect(DONE_DEDUPE_EXEMPT_KINDS.has(k)).toBe(true);
    }
    expect(DONE_DEDUPE_EXEMPT_KINDS.has("whitelist-sync")).toBe(false);
  });
  test("overlay: done-after-capture included, effective order", () => {
    const t = (iso: string) => new Date(iso);
    const rows = [
      { id: 1, kind: "save-file", status: "pending", createdAt: t("2026-12-29T03:00:00Z"), appliedAt: null },
      { id: 2, kind: "delete-file", status: "done", createdAt: t("2026-12-29T01:00:00Z"), appliedAt: t("2026-12-29T02:00:00Z") },
      { id: 3, kind: "save-file", status: "done", createdAt: t("2026-12-28T01:00:00Z"), appliedAt: t("2026-12-28T02:00:00Z") },
      { id: 4, kind: "whitelist-sync", status: "done", createdAt: t("2026-12-29T01:00:00Z"), appliedAt: t("2026-12-29T04:00:00Z") },
    ];
    const sorted = sortOverlayOps(rows, "2026-12-29T00:00:00Z");
    expect(sorted.map((r) => r.id)).toEqual([2, 1]);
  });
  test("overlay: late-landing done save never resurrects over a later-authored delete", () => {
    const t = (iso: string) => new Date(iso);
    // Save authored 01:00, landed 10:00 (receipt/flush late);
    // delete authored 05:00 against the saved content, still
    // queued. Ordering done-by-appliedAt vs active-by-createdAt
    // replayed delete-then-save on the old snapshot and
    // resurrected the file; authored order replays save->delete.
    const rows = [
      { id: 1, kind: "save-file", status: "done", createdAt: t("2026-12-29T01:00:00Z"), appliedAt: t("2026-12-29T10:00:00Z") },
      { id: 2, kind: "delete-file", status: "pending", createdAt: t("2026-12-29T05:00:00Z"), appliedAt: null },
    ];
    expect(
      sortOverlayOps(rows, "2026-12-29T00:00:00Z").map((r) => r.id),
    ).toEqual([1, 2]);
    // Symmetric: late-landing delete vs recreate authored after it.
    const rows2 = [
      { id: 3, kind: "delete-file", status: "done", createdAt: t("2026-12-29T01:00:00Z"), appliedAt: t("2026-12-29T10:00:00Z") },
      { id: 4, kind: "save-file", status: "pending", createdAt: t("2026-12-29T05:00:00Z"), appliedAt: null },
    ];
    expect(
      sortOverlayOps(rows2, "2026-12-29T00:00:00Z").map((r) => r.id),
    ).toEqual([3, 4]);
  });
  test("snapshot version publish never regresses counter", () => {
    expect(snapshotVersionCounter("2026-12-29T00:00:00Z|7")).toBe(7);
    expect(shouldPublishSnapshotVersion("x|7", 6)).toBe(false);
    expect(shouldPublishSnapshotVersion("x|7", 7)).toBe(true);
    expect(shouldPublishSnapshotVersion("", 1)).toBe(true);
  });
  test("cancelled runs are not sweepable", () => {
    expect(isSweepableRunStatus("cancelled")).toBe(false);
    expect(isSweepableRunStatus("running")).toBe(false);
    expect(isSweepableRunStatus("done")).toBe(true);
    expect(isSweepableRunStatus("failed")).toBe(true);
  });
  test("audit child env strips injection vars, pins home/repo/token", () => {
    const env = auditChildEnv(
      {
        PATH: "/usr/bin", PYTHONPATH: "/evil", GIT_DIR: "/evil",
        LD_PRELOAD: "/evil.so", DYLD_INSERT_LIBRARIES: "/evil.dylib",
        HOME: "/wrong",
      },
      "/home/owner",
      "/home/owner/repo",
      "tok",
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PYTHONPATH).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(env.HOME).toBe("/home/owner");
    expect(env.MEMORY_REPO_DIR).toBe("/home/owner/repo");
    expect(env.MEMORY_AUDIT_INTEGRITY_TOKEN).toBe("tok");
  });
});

describe("client hot-merge / restore guards", () => {
  test("fetched overview applies only when cache unchanged in flight", () => {
    const a = { v: 1 };
    expect(shouldApplyFetchedOverview(a, a)).toBe(true);
    expect(shouldApplyFetchedOverview(a, { v: 1 })).toBe(false);
  });
  test("own-save echo is exact content only", () => {
    expect(isOwnSaveEcho("mine", "mine")).toBe(true);
    expect(isOwnSaveEcho("ai edit", "mine")).toBe(false);
    expect(isOwnSaveEcho("mine", null)).toBe(false);
  });
  test("restore refuses truncated / short / sourceless backups", () => {
    const backup = { sourcePath: "~/a.md", truncated: false, sizeBytes: 5 };
    const read = {
      content: "hello", sizeBytes: 5, sourcePath: "~/a.md",
      truncated: false, error: "",
    };
    expect(backupRestoreProblem(backup, read)).toBeNull();
    expect(backupRestoreProblem({ ...backup, truncated: true }, read)).toContain("截断");
    expect(backupRestoreProblem(backup, { ...read, truncated: true })).toContain("截断");
    expect(backupRestoreProblem(backup, { ...read, content: "hel" })).toContain("短于");
    expect(
      backupRestoreProblem(
        { ...backup, sourcePath: "" },
        { ...read, sourcePath: "" },
      ),
    ).toContain("来源未识别");
    // Multibyte content measured in bytes, not chars.
    expect(
      backupRestoreProblem(
        { sourcePath: "~/a.md", truncated: false, sizeBytes: 6 },
        { ...read, content: "中文", sizeBytes: 6 },
      ),
    ).toBeNull();
  });
});

describe("serializer / superseded-setting behaviour (was wiring pins)", () => {
  test("same key serializes in call order; other keys run concurrently; failure does not poison", async () => {
    const s = createKeyedSerializer();
    const order: string[] = [];
    const slow = s.run("file-write", async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push("slow");
      return 1;
    });
    const queued = s.run("file-write", async () => {
      order.push("queued");
      return 2;
    });
    const otherKey = s.run("sync:whitelist", async () => {
      order.push("other");
      return 3;
    });
    await expect(otherKey).resolves.toBe(3);
    // The other key finished while file-write was still busy,
    // and the queued same-key run had not started.
    expect(order).toEqual(["other"]);
    await expect(slow).resolves.toBe(1);
    await expect(queued).resolves.toBe(2);
    expect(order).toEqual(["other", "slow", "queued"]);
    await expect(
      s.run("file-write", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(s.run("file-write", async () => 4)).resolves.toBe(4);
  });

  test("superseded setting rows: only pending/failed with a different settingId", () => {
    const row = (id: number, status: string, settingId: string) => ({
      id,
      status,
      payloadJson: JSON.stringify({ settingId }),
    });
    expect(
      supersededSettingRowIds("new", [
        row(1, "pending", "old"),
        row(2, "failed", "old"),
        row(3, "pending", "new"),
        row(4, "flushing", "old"),
        row(5, "done", "old"),
        { id: 6, status: "pending", payloadJson: "{nope" },
      ]),
    ).toEqual([1, 2, 6]);
    expect(supersededSettingRowIds(null, [row(1, "pending", "old")])).toEqual([]);
  });

  // Remaining pins: actions.ts/privileged.ts/App.tsx cannot be
  // imported by bun test (space SDK + @space alias), so the
  // wiring that has no pure helper stays pinned by source text.
  // Everything with a helper is behaviour-tested above or in
  // write-queue-transitions / review-500 / audit-fixes.
  test("unimportable wiring still pinned (privileged audit + client guards)", () => {
    expect(PRIVILEGED).toContain("maxBuffer: AUDIT_OUTPUT_MAX_BYTES");
    expect(PRIVILEGED).toContain("auditChildEnv(process.env, home, repoDir, integrityToken)");
    expect(PRIVILEGED).toContain("expectedIntegrity");
    expect(PRIVILEGED).toContain("singleLink: true");
    // Canonical fail-closed + image O_NOFOLLOW (round-4 fixes).
    expect(PRIVILEGED).toContain("canonicalRel !== \"tools/memory_audit.py\"");
    expect(PRIVILEGED).not.toContain("if (canonical) {");
    expect(PRIVILEGED).toContain("join(home, realRel)");
    expect(APP).toContain("backupRestoreProblem(backup, read)");
    expect(APP).toContain("isOwnSaveEcho(next, ownSaveRef.current)");
    expect(APP).toContain("resolveFetchedOverview(before, current, fresh)");
    expect(ACTIONS).toContain("settleEnqueuedSummary(");
    expect(ACTIONS).toContain("DONE_DEDUPE_EXEMPT_KINDS.has(kind)");
  });
});
