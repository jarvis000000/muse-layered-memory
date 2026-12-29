// Round-3 TS self-audit fixes: behaviour tests for the pure
// decision helpers plus wiring pins for actions/privileged/client.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CAPTURED_AT_MAX_FUTURE_MS,
  DONE_DEDUPE_EXEMPT_KINDS,
  auditChildEnv,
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
const ACTIONS = read("server/src/actions.ts");
const PRIVILEGED = read("server/src/privileged.ts");
const APP = read("client/src/App.tsx");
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
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: JSON.stringify({
        path: "~/a.md", baseHash: H("a"), newHash: H("f"),
      }),
      siblingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v2", baseHash: H("f"),
        altBaseHashes: [H("1"), H("2"), H("3"), H("4")],
      }),
    });
    const payload = JSON.parse(merged!.payloadJson);
    expect(payload.altBaseHashes[0]).toBe(H("f"));
    expect(payload.altBaseHashes).toContain(H("4"));
    expect(payload.altBaseHashes).not.toContain(H("1"));
    expect(payload.altBaseHashes.length).toBe(4);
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

describe("wiring pins", () => {
  test("file-class handlers serialized on one key", () => {
    expect(ACTIONS.match(/keyedSerializer\.run\("file-write"/g)?.length).toBe(4);
  });
  test("whitelist/mirror sync serialized read->enqueue", () => {
    expect(ACTIONS).toContain('keyedSerializer.run("sync:whitelist"');
    expect(ACTIONS).toContain('keyedSerializer.run("sync:pending-mirror"');
  });
  test("enqueue replace resets attempts + createdAt; summary settles", () => {
    expect(ACTIONS).toContain("attempts: 0,\n        createdAt: now,");
    expect(ACTIONS).toContain("settleEnqueuedSummary(");
    expect(ACTIONS).toContain("DONE_DEDUPE_EXEMPT_KINDS.has(kind)");
  });
  test("cross-kind sibling discovery + cancel", () => {
    expect(ACTIONS).toContain("relatedKeys");
    expect(ACTIONS).toContain("crossCancel");
    expect(ACTIONS).toContain("flushingKind: row.kind");
  });
  test("superseded sweep rechecks desired at cancel time", () => {
    expect(ACTIONS).toContain("stillSuperseded");
    expect(ACTIONS).toContain("loadDesired(desired.kind)");
  });
  test("privileged audit env/maxBuffer/integrity + hardlink guards", () => {
    expect(PRIVILEGED).toContain("maxBuffer: AUDIT_OUTPUT_MAX_BYTES");
    expect(PRIVILEGED).toContain("auditChildEnv(process.env, home, repoDir, integrityToken)");
    expect(PRIVILEGED).toContain("expectedIntegrity");
    expect(PRIVILEGED).toContain("s.nlink > 1");
    expect(PRIVILEGED).toContain("singleLink: true");
  });
  test("client restore + conflict wiring", () => {
    expect(APP).toContain("backupRestoreProblem(backup, read)");
    expect(APP).toContain("isOwnSaveEcho(next, ownSaveRef.current)");
    expect(APP).toContain("shouldApplyFetchedOverview(before, current)");
  });
});
